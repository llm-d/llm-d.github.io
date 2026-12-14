---
title: "Benchmarking Multi-Turn Multimodal Serving in llm-d"
description: "Evaluating llm-d Router against a Kubernetes Service baseline across 60 runs (concurrency 8 to 4,096) on 16× NVIDIA H200 GPUs serving Qwen3-VL-32B-Instruct on MMShopBench with NVIDIA AIPerf."
slug: agentic-multimodal-benchmark-llm-d
date: 2026-11-16

authors:
  - chenghsiangchiu
  - xiyue
  - kaushikmitra

tags: [blog, multimodal, agentic-inference, scheduling, vllm]
---

# Benchmarking Multi-Turn Multimodal Serving in llm-d

*Benchmarking two-stage multimodal prefix affinity against a Kubernetes Service baseline on 16 NVIDIA H200 GPUs: up to 89.7% prefix-cache hit rate, +54% higher throughput, and 3.9×–5.5× lower tail time to first token (TTFT).*

In two recent posts, [*Sticky Until Saturated: Token-Aware Routing in llm-d*](/blog/sticky-until-saturated-token-aware-routing) and [*Serving Multimodal at Scale in llm-d*](/blog/serving-multimodal-at-scale-in-llm-d), we introduced the two core building blocks of llm-d Router for multimodal traffic:
1. **Dynamic multimodal token estimation (`token-producer`)**: Reads image dimensions from inline image headers in the request body and estimates each image's token count from its pixel area (for `Qwen3-VL`, 32 × 32 px = 1,024 px² per visual token), without running a GPU, Python tokenizer, or mounted model config on the routing path.
2. **Two-stage sticky multimodal affinity (`prefix-cache-affinity-filter` + `token-load-scorer`)**: Keeps multi-turn sessions pinned to the replica holding their prior key-value (KV) cache whenever prefix overlap clears a configured threshold (`affinityThreshold: 0.6`), up to a queueing latency cap (`maxTTFTPenaltyMs: 36000`).

Single-turn benchmarks with uniform images do not reflect how interactive multimodal assistants behave in production. Real users hold multi-turn conversations (3 to 19 turns), build up large text and image histories (7.82 : 1 server-side prompt-to-output token ratio), and upload new photos mid-conversation (on Turn 2 or later) to compare items or refine a search.

To measure llm-d Router on that workload, we ran a 60-run sweep on 16 × NVIDIA H200 (141 GB) GPUs arranged as 8 replicas with tensor parallelism (`TP=2`), serving `Qwen/Qwen3-VL-32B-Instruct` on vLLM `v0.30.0`. Using NVIDIA AIPerf (`v0.8.0`), we replayed multi-turn e-commerce shopping sessions from [**MMShopBench**](https://huggingface.co/datasets/kellyhao/mmshopbench) across 10 concurrency levels (`c = 8` to `4,096`, 3 iterations each, resetting all caches between runs). We compared two routing setups on the same 8 replicas:
* **llm-d Router** (`aggregation-epp` Endpoint Picker): `token-producer` (`factor: 1024`), `prefix-cache-affinity-filter` (`affinityThreshold: 0.6`, `maxTTFTPenaltyMs: 36000`), and `token-load-scorer`.
* **K8s Service** (`ClusterIP` baseline): Default Kubernetes `kube-proxy` load balancing across the same 8 vLLM replicas, each with vLLM's default automatic prefix caching enabled and a 20 GB CPU multimodal processor cache (`--mm-processor-cache-gb 20`).

:::info[Headline results]

* **Prefix-cache hit rate**: Across `c = 8..4,096`, llm-d Router stays at **85.3%–89.7%** (peaking at 89.7% at `c = 4,096`). At `c = 128..4,096`, where K8s Service spreads evenly across all 8 pods, K8s Service hits **49.0%–63.8%**—a gap of up to **+36.4 percentage points** (+74.2% relative) at `c = 256` (85.4% vs. 49.0%). At lower concurrency (`c = 8..64`), K8s Service reaches **68.7%–81.5%** because persistent HTTP keep-alive connections pin traffic to a subset of replicas (see Section 1 and Section 3).
* **Throughput and latency**: At `c = 4,096`, llm-d Router raises client-reported total throughput (text input plus output tokens, excluding visual tokens) by **+54.0%** (`121,280.2` vs. `78,759.3 tok/s`) and output throughput by **+53.9%** (`34,233.3` vs. `22,246.1 tok/s`). Median TTFT (p50) is up to **2.60× lower** (at `c = 256`), tail TTFT at `c = 4,096` drops **3.94× at p90** and **5.51× at p99**, and median inter-token latency (ITL p50) drops **34.8%** (`92.43` vs. `141.86 ms`).
* **Roofline accounting (server-side multimodal tokens)**: Modeling all 1,696 prompt tokens/turn (including visual tokens) at `c = 4,096`, K8s Service actually executes **1.38× more physical compute** per replica (`723.1` vs. `524.8` TFLOPS, or 36.6% vs. 26.5% of peak bfloat16) because 73.9% of its FLOPs go to compute-bound uncached prefill. llm-d Router does **27.4% fewer physical FLOPs**, allocates 55.2% of them to decode, and achieves `2,561.1` vs. `1,664.1` effective logical TFLOPS/replica once cached prefill is counted (**4.88×** vs. **2.30×** physical compute).

:::

<!-- truncate -->

---

## 1. The Workload and Benchmark Setup

Unlike single-turn image-captioning benchmarks with fixed prompt shapes, [`kellyhao/mmshopbench`](https://huggingface.co/datasets/kellyhao/mmshopbench) (*MMShopBench: A Real-Log Benchmark for Multimodal, Multi-Turn Shopping Agents*) captures e-commerce conversations in which users upload product photos and compare styles, prices, and attributes across multiple turns.

| Workload Property | MMShopBench Value | Routing Implication |
| :--- | :--- | :--- |
| Conversations and turns | 288 unique sessions (1,301 turns; 3–19 turns/session, mean 4.52) | Turn 1 (~22% of requests) starts cold; Turns 2–19 (~78%) carry growing text and image histories. |
| Product photos | 400 RGB JPEGs with varying resolutions and aspect ratios | Exercises `Qwen3-VL`'s dynamic spatial patch merger (32 × 32 px per visual token) instead of fixed-size inputs. |
| Multi-image sessions | 26.7% of sessions accumulate 2–5 images | Cumulative prompts grow to thousands of combined text and visual tokens by later turns. |
| Later-turn image uploads | 113 / 400 image turns (28.3%) occur on Turn 2+ | Adding a new uncached image on Turn 2+ lowers the cached prefix fraction of the request. |
| Input sequence length (ISL) | • Server-side multimodal (`vllm:prompt_tokens`): 1,696 mean tokens/turn (~552 text + ~1,144 visual patch tokens)<br/>• Client-side text-only (AIPerf): 552 mean tokens/turn (p50: 435, p90: 1,152–1,159, p99: 2,577–2,578) | Inline JPEG images expand into ~1,144 visual tokens/turn on the server, so actual prefill is roughly 3× larger than the text-only token count reported by AIPerf. |
| Output sequence length (OSL) and ratio | • Mean OSL: 217 tokens/turn (p50: 216, p90: 292–293, target range: 64–512)<br/>• Server-side multimodal ISL : OSL = 7.82 : 1<br/>• Client text-only ISL : OSL = 2.54 : 1 | Prefill tokens outnumber decode tokens by 7.82 : 1, so avoiding redundant KV recomputation has a large impact on both TTFT and throughput. |

### Run Sizing, Duration, and Session Repetition

We replayed MMShopBench with NVIDIA AIPerf `v0.8.0` (`--custom-dataset-type multi_turn`, `concurrency_burst` arrival, `--conversation-turn-delay-mean 2000` ms, `--extra-inputs '{"ignore_eos": true}'`). Each `(arm, concurrency)` point ran 3 iterations with matched random seeds (`42 + 100 * c + iter`). Before every run, we cleared all vLLM caches (`/reset_prefix_cache`, `/reset_mm_cache`, `/reset_encoder_cache`) on all 8 pods and restarted the llm-d Router deployment to wipe its in-memory prefix hash tree.

Because MMShopBench has only **288 unique sessions** (1,301 turns), AIPerf repeats those sessions in exact multiples of 288 via `--conversation-num` (`max(576, 2.25 * c)`):

| Concurrency (`c`) | Conversations (`--conversation-num`) | Copies of 288 Sessions | Target Requests / Run | Mean Duration: llm-d Router / K8s Service (s) |
| :---: | :---: | :---: | :---: | :---: |
| 8 | 576 | 2× | 2,602 | 810.9 / 816.2 |
| 16 | 576 | 2× | 2,602 | 419.0 / 428.1 |
| 32 | 576 | 2× | 2,602 | 223.0 / 228.6 |
| 64 | 576 | 2× | 2,602 | 125.3 / 132.6 |
| 128 | 576 | 2× | 2,602 | 82.1 / 92.2 |
| 256 | 576 | 2× | 2,602 | 64.6 / 78.1 |
| 512 | 1,152 | 4× | 5,204 | 79.9 / 100.8 |
| 1,024 | 2,304 | 8× | 10,408 | 105.8 / 143.5 |
| 2,048 | 4,608 | 16× | 20,816 | 154.9 / 233.1 |
| 4,096 | 9,216 | 32× | 41,632 | 264.0 / 405.8 |

Keep two replay effects in mind when reading the cache hit rates below:
* **Cross-session repetition at high concurrency**: At `c = 4,096`, each of the 288 sessions runs roughly 14.2 times concurrently (32 total passes over the dataset). That warms Turn 1 prefixes across replicas, lifting llm-d Router from 85.4% at `c = 256` to 89.7% at `c = 4,096`, and lifting K8s Service from 49.0% at `c = 256` back up to 63.8% at `c = 4,096`. On strictly unique sessions with no shared Turn 1 prompts, both arms would show lower absolute hit rates, though the per-session routing gap would stay wide.
* **Persistent TCP connections at low concurrency**: Kubernetes `ClusterIP` routes at Layer 4 (per new TCP connection), and AIPerf reuses HTTP keep-alive connections (`97.5%–99.7%` reuse at `c = 8..64`). At `c = 8` (iteration 1), all 8 connections under K8s Service landed on only 4 of the 8 pods (4 pods served 0 requests, while 2 served 967 and 970 requests). Combining that skew with 2× session replay gave K8s Service 81.5% cache hits at `c = 8` and 68.7%–76.3% at `c = 16..64`. Once `c ≥ 128`, pooled connections balanced across all 8 pods (for example, 274–379 requests/pod at `c = 256`), exposing cache misses on Turn 2+.

---

## 2. Routing Architecture

Both arms used the same 8 vLLM `v0.30.0` replicas serving `Qwen/Qwen3-VL-32B-Instruct` (`--tensor-parallel-size=2`, `--mm-processor-cache-gb 20`, default automatic prefix caching with 16-token blocks, `gpu_memory_utilization = 0.92`, and 758,176 KV-cache tokens per replica).

### Limitations of a Standard Kubernetes Service

Once traffic spreads across all 8 replicas (`c ≥ 128`), stateless L4 routing sends requests through the connection pool without knowing which replica holds a conversation's prior KV cache or how much prefill work is queued:
1. **Frequent Turn 2+ cache misses**: Without session or prefix affinity, a follow-up turn sent over a pooled connection lands on one of the other 7 replicas most of the time (7/8 on a cold fleet), even though every replica has prefix caching and a 20 GB CPU multimodal cache enabled.
2. **High miss cost for multimodal turns**: A cache miss requires the receiving replica to run `Qwen3-VL`'s 27-layer Vision Transformer (ViT) when image embeddings are not cached and recompute the full ~1,696-token language-model prefill, consuming GPU compute and High Bandwidth Memory 3e (HBM3e) bandwidth alongside active decode batches.
3. **No visibility into prompt size**: `kube-proxy` treats a 100-token text turn and a 3,500-token multi-image turn identically, which creates queueing spikes under concurrent bursts.

### How llm-d Router Handles Multimodal Traffic

llm-d Router uses a filter-then-score pipeline configured in the [Serve Multimodal Models guide](https://llm-d.ai/docs/well-lit-paths/foundations/serve-multimodal-models) and [`aggregation.values.yaml`](https://github.com/llm-d/llm-d/blob/main/guides/multimodal-serving/aggregation/router/aggregation.values.yaml):

```yaml
plugins:
  - type: token-producer
    parameters:
      estimate:
        image:
          mode: dynamic
          defaultResolution:
            width: 1280
            height: 720
          dynamic:
            factor: 1024          # 32x32 px per visual token for Qwen3-VL
  - type: approx-prefix-cache-producer
  - type: inflight-load-producer
  - type: prefix-cache-affinity-filter
    parameters:
      affinityThreshold: 0.6      # Lowered from 0.8 so Turn 2+ image uploads stay sticky
      peakPrefillThroughput: 15751
      maxTTFTPenaltyMs: 36000     # Doubled from 18s to absorb ViT encoding bursts
  - type: token-load-scorer
```

Three behaviors matter most on MMShopBench:
1. **In-flight image token estimation (`token-producer`)**: Instead of running a Python image processor in the router or mounting model weights and `config.json`, `token-producer` reads the `(width, height)` metadata from each inline Base64 JPEG/PNG header in the JSON request body, computes a content hash, and estimates the `Qwen3-VL` visual token count with `factor: 1024` (one token per 32 × 32 px merged patch). This is a fast estimate rather than an exact tokenizer count: as noted in `aggregation.values.yaml`, a `1280 × 720` image estimates to `900` tokens versus `880` measured tokens on the served model.
2. **Sticky affinity across Turn 2+ image uploads (`prefix-cache-affinity-filter`)**: When a shopper uploads a new ~1,144-token image on Turn 2 or 3 (28.3% of image turns), the cached prefix share drops from ~95% to roughly 65%–75%. Lowering `affinityThreshold` from the 0.8 default to 0.6 keeps those requests passing Stage 1, filtering out cold pods whenever the warm replica's estimated prefill wait stays within `maxTTFTPenaltyMs: 36000`.
3. **Multimodal load tracking and spillover (`inflight-load-producer` + `token-load-scorer`)**: `inflight-load-producer` tracks queued prefill load using text tokens plus estimated visual tokens (weighted 1:1). Stage 1 releases affinity when a warm replica's predicted wait exceeds `36000` ms, and Stage 2 (`token-load-scorer`) places new Turn 1 sessions and spillover requests on the replica with the lowest queued token load.

---

## 3. Benchmark Results (`c = 8` to `4,096`)

Each row reports the **3-iteration mean ± standard deviation** across the 60 runs (281,016 target requests per arm across 30 runs). llm-d Router completed 99.999% of requests (3 `503 Service Unavailable` errors total), and K8s Service completed 99.96% (108 transient `ServerDisconnectedError` / `ClientOSError` failures, 106 of them at `c = 1,024..4,096`).

**Note on throughput units:** `Client Total Throughput` follows AIPerf's definition (`(total_isl + total_osl) / benchmark_duration`) and counts **client text input tokens plus output tokens only**, excluding expanded visual tokens (matching the `2.54 : 1` client ratio). Including server-side visual tokens from `vllm:prompt_tokens`, `c = 4,096` processes `267,538` vs. `173,833` prompt tok/s (`301,771` vs. `196,079` server prompt + client output tok/s, +53.9%).

| `c` | Routing Arm | TTFT p50 (ms) | TTFT p90 (ms) | TTFT p99 (ms) | ITL p50 (ms) | Client Total Throughput (text+out, tok/s) | Output Throughput (tok/s) | vLLM Prefix Cache Hit (%) |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **8** | **llm-d Router** | 43.97 ± 0.56 | **132.96 ± 1.77** | 205.78 ± 6.50 | **10.99 ± 0.01** | **2,464.8 ± 2.6** | **695.8 ± 0.7** | **85.5%** |
| 8 | K8s Service | **43.34 ± 0.48** | 137.95 ± 0.87 | **205.69 ± 2.81** | 11.05 ± 0.08 | 2,451.9 ± 16.2 | 691.7 ± 4.9 | 81.5% |
| **16** | **llm-d Router** | **47.81 ± 0.41** | **135.18 ± 1.15** | **214.78 ± 2.44** | **11.13 ± 0.01** | **4,770.7 ± 14.4** | **1,346.4 ± 3.6** | **85.5%** |
| 16 | K8s Service | 53.35 ± 0.87 | 164.35 ± 4.35 | 301.82 ± 33.87 | 11.25 ± 0.05 | 4,672.6 ± 16.2 | 1,318.7 ± 4.3 | 68.8% |
| **32** | **llm-d Router** | 49.63 ± 0.14 | **137.45 ± 1.58** | **243.14 ± 8.28** | **11.45 ± 0.02** | **8,962.5 ± 5.2** | **2,529.9 ± 2.1** | **85.5%** |
| 32 | K8s Service | **48.82 ± 0.22** | 157.31 ± 1.95 | 382.42 ± 27.20 | 11.70 ± 0.11 | 8,754.5 ± 99.5 | 2,471.2 ± 26.8 | 76.3% |
| **64** | **llm-d Router** | **51.76 ± 0.17** | **145.89 ± 0.99** | **543.50 ± 44.10** | **12.10 ± 0.04** | **15,980.1 ± 102.9** | **4,510.0 ± 30.0** | **85.4%** |
| 64 | K8s Service | 56.28 ± 1.21 | 205.62 ± 2.09 | 623.06 ± 19.74 | 12.76 ± 0.14 | 15,073.7 ± 61.3 | 4,256.3 ± 15.8 | 68.7% |
| **128** | **llm-d Router** | **54.60 ± 0.57** | **160.26 ± 5.33** | **1,153.77 ± 87.90** | **13.40 ± 0.02** | **24,361.2 ± 121.1** | **6,878.6 ± 36.6** | **85.3%** |
| 128 | K8s Service | 114.78 ± 3.66 | 301.30 ± 2.92 | 1,194.26 ± 54.78 | 15.27 ± 0.06 | 21,696.2 ± 216.2 | 6,123.8 ± 55.7 | 59.2% |
| **256** | **llm-d Router** | **61.02 ± 0.23** | **259.16 ± 14.64** | **2,139.87 ± 32.45** | **15.19 ± 0.04** | **30,996.9 ± 306.3** | **8,746.7 ± 87.3** | **85.4%** |
| 256 | K8s Service | 158.41 ± 3.56 | 645.55 ± 51.82 | 2,199.87 ± 68.56 | 20.57 ± 0.15 | 25,599.5 ± 107.2 | 7,227.3 ± 29.3 | 49.0% |
| **512** | **llm-d Router** | **75.40 ± 0.44** | **388.62 ± 28.91** | **2,432.99 ± 94.55** | **19.24 ± 0.15** | **50,130.4 ± 234.6** | **14,140.6 ± 62.4** | **87.3%** |
| 512 | K8s Service | 166.48 ± 3.30 | 764.72 ± 55.06 | 3,751.86 ± 119.07 | 26.72 ± 0.16 | 39,637.8 ± 285.9 | 11,192.3 ± 76.8 | 58.6% |
| **1,024** | **llm-d Router** | **111.40 ± 0.49** | **542.66 ± 29.81** | **2,570.72 ± 66.51** | **27.99 ± 0.28** | **75,696.0 ± 1,749.2** | **21,362.9 ± 503.7** | **88.4%** |
| 1,024 | K8s Service | 209.62 ± 4.85 | 1,090.89 ± 80.65 | 6,463.35 ± 69.69 | 42.68 ± 0.44 | 55,687.6 ± 25.9 | 15,728.2 ± 4.4 | 60.9% |
| **2,048** | **llm-d Router** | **185.52 ± 1.60** | **824.97 ± 33.17** | **2,463.32 ± 22.97** | **47.93 ± 0.78** | **103,354.4 ± 1,894.8** | **29,171.3 ± 536.0** | **89.2%** |
| 2,048 | K8s Service | 308.09 ± 6.64 | 2,415.11 ± 153.07 | 10,499.43 ± 225.35 | 75.75 ± 1.28 | 68,622.0 ± 203.2 | 19,372.8 ± 58.9 | 62.1% |
| **4,096** | **llm-d Router** | **311.85 ± 1.61** | **1,014.91 ± 141.29** | **2,796.55 ± 50.28** | **92.43 ± 0.99** | **121,280.2 ± 2,853.3** | **34,233.3 ± 807.6** | **89.7%** |
| 4,096 | K8s Service | 490.01 ± 9.07 | 3,997.23 ± 197.30 | 15,411.12 ± 92.66 | 141.86 ± 0.54 | 78,759.3 ± 800.5 | 22,246.1 ± 228.0 | 63.8% |

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentic-multimodal-benchmarking/ttft_p50_vs_concurrency.png" alt="TTFT p50 vs. Concurrency across llm-d Router and K8s Service" style="width:100%; height:auto" />
</div>

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentic-multimodal-benchmarking/total_token_throughput_vs_concurrency.png" alt="Total Client Token Throughput (text plus output only, excluding visual tokens) vs. Concurrency across llm-d Router and K8s Service" style="width:100%; height:auto" />
</div>

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentic-multimodal-benchmarking/itl_p50_vs_concurrency.png" alt="Inter-Token Latency p50 vs. Concurrency across llm-d Router and K8s Service" style="width:100%; height:auto" />
</div>

### Key Takeaways from the Concurrency Sweep

1. **Median and tail TTFT diverge sharply at `c ≥ 128`**: Below `c = 64`, both arms have low latency because the fleet is lightly loaded and K8s Service's keep-alive connections accidentally concentrate traffic on fewer pods. Starting at `c = 128`, cache misses force K8s Service replicas to re-run prefill (and the 27-layer ViT on image misses) across earlier turns, pushing TTFT p50 to `2.10×` higher at `c = 128` and `2.60×` higher at `c = 256` (`158.41` vs. `61.02 ms`). At `c = 512..4,096`, llm-d Router keeps TTFT p99 nearly flat (`2.43–2.80 s`), while K8s Service climbs to `15.41 s` (`5.51×` higher at `c = 4,096`).
2. **Fewer prefill misses directly lower decode latency**: In aggregated serving, vision encoding, prefill, and decode share the same GPU streaming multiprocessors (SMs) and HBM3e bandwidth. Cutting redundant Turn 2+ prefills and balancing cold Turn 1 arrivals with `token-load-scorer` lowers ITL p50 across every high-concurrency point, ending 34.8% lower at `c = 4,096` while delivering +54.0% more client tokens per second.

---

## 4. Hardware and Serving Roofline Analysis (`TP=2` NVIDIA H200 SXM)

To understand where the +54% throughput gain comes from at the hardware level, we pair a first-order analytical Roofline model of a single `TP=2` replica (2 × NVIDIA H200 141 GB) with the serving throughput-versus-interactivity Pareto frontier.

### Hardware and Model Constants (1 Replica = 2 × NVIDIA H200 SXM)

* **Peak dense bfloat16 (BF16) compute (*P*<sub>peak</sub>)**: 2 × 989 = 1,978 tera floating-point operations per second (TFLOPS) per replica (15.82 PFLOPS across 8 replicas).
* **Peak HBM3e memory bandwidth (BW<sub>peak</sub>)**: 2 × 4.8 = 9.6 TB/s per replica (76.8 TB/s across 8 replicas).
* **Hardware ridge point (OI<sub>ridge</sub>)**: 1,978 TFLOPS / 9.6 TB/s ≈ **206.0 FLOPs/Byte** (operational intensity where compute and memory-bandwidth ceilings meet).
* **`Qwen/Qwen3-VL-32B-Instruct` (BF16) constants** (from `config.json`):
  * **Weights and KV cache**: The 64-layer language backbone (`hidden_size = 5,120`, `intermediate_size = 25,600`, 64 query heads, 8 KV heads, `head_dim = 128`, untied embeddings) holds 32.76B total parameters (65.5 GB in BF16). Excluding the input embedding lookup table, each decode step reads 31.98B matrix-multiply parameters (*W*<sub>dec</sub> = 64.0 GB in BF16). The KV cache is 64 × 2 × 8 × 128 × 2 = **262,144 Bytes/token** (262.1 KB / 256 KiB).
  * **FLOPs per token**: Using the measured mean server-side prompt length (*S*<sub>in</sub> = 1,696 tokens) and mean decode context (*S*<sub>ctx</sub> = 1,696 + 217/2 = 1,804.5 tokens):
    * **Decode (*C*<sub>decode</sub> ≈ 67.75 GFLOPs/token)**: 63.97 GFLOPs for linear projections plus `lm_head` (`2 × 31.98B`), plus 3.78 GFLOPs for causal attention (`4 × 64 × 64 × 128 × 1,804.5`).
    * **Uncached prefill (*C*<sub>prefill</sub> ≈ 67.91 GFLOPs/token)**: 62.41 GFLOPs for the 64 transformer layers' linear projections (`2 × 31.21B`; `lm_head` runs once per request) plus 1.78 GFLOPs for causal attention (mean prefix *S*<sub>in</sub> / 2 = 848) = **64.19 GFLOPs/token** for the language model alone. Adding the **27-layer** ViT (`vision_config.depth = 27`, `hidden_size = 1,152`, `intermediate_size = 4,304`, patch size 16, 2 × 2 spatial merge, plus 4 patch/DeepStack mergers; ~0.59B parameters) adds 5.52 GFLOPs per merged visual token (3.66 linear + 1.86 bidirectional attention at ~932 visual tokens/image), or **3.72 GFLOPs/prompt token** amortized across the 67.5% visual-token share, giving 67.91 GFLOPs/token.

For each replica, let *R*<sub>out</sub> be the output token rate, *R*<sub>in</sub> be the **server-side multimodal** prompt token rate (measured from `vllm:prompt_tokens / benchmark_duration / 8`, which includes visual tokens at the 7.82 : 1 ratio), and *h* ∈ [0, 1] be the prefix-cache hit rate. We separate **Physical Compute (*P*<sub>phys</sub>)** (FLOPs executed on the GPUs for decode plus uncached prefill) from **Effective Logical Compute (*P*<sub>eff</sub>)** (total logical FLOPs completed, counting cached prefill tokens skipped via prefix caching), along with modeled HBM3e traffic (BW<sub>eff</sub>) and **Operational Intensity (OI)**:

```text
P_phys (TFLOPS/replica) = [ C_decode × R_out + C_prefill × (1 − h) × R_in ] / 1,000
P_eff  (TFLOPS/replica) = [ C_decode × R_out + C_prefill × R_in ] / 1,000

BW_eff (TB/s/replica)   = [ f_step × (W_dec + B_dec × S_ctx × KV_bytes) + R_in × KV_bytes ] / 10^12
OI_phys = P_phys / BW_eff,    OI_eff = P_eff / BW_eff     (FLOPs/Byte)
```

where `f_step = 1,000 / ITL_p50` (steps/s) and `B_dec = R_out / f_step` (mean active decode batch size per replica). Because AIPerf ran with `--no-gpu-telemetry`, these are analytical estimates averaged over full runs (including ramp-up/ramp-down) rather than hardware performance counters; they omit activation traffic, KV-cache deduplication across shared prefixes, and `TP=2` NVLink AllReduce stalls.

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentic-multimodal-benchmarking/hardware_roofline.png" alt="Hardware Roofline analysis on TP=2 NVIDIA H200 SXM plotting both physical compute P_phys and effective logical compute P_eff against Operational Intensity using server-side multimodal tokens" style="width:100%; height:auto" />
</div>

### Two Operating Regimes (`c = 8..4,096`)

#### Regime 1: Memory-bandwidth bound at low concurrency (`c = 8..32`)
At `c = 8`, each replica runs with an active decode batch of *B*<sub>dec</sub> ≈ 1.0 (OI<sub>phys</sub> = 2.1 FLOPs/Byte on llm-d Router and 2.5 on K8s Service; across `c = 8..32`, OI<sub>phys</sub> stays in 2.1–10.7 FLOPs/Byte, well below OI<sub>ridge</sub> = 206.0). Streaming 64.0 GB of active BF16 weights at 7.2–7.7 TB/s takes 8.3–8.9 ms, plus roughly 1.0–1.5 ms for 128 `TP=2` NVLink AllReduce calls and scheduling overhead, yielding ~9.5–10.5 ms/token. Both arms sit right along the memory-bandwidth slope at `c = 8` (`10.99–11.05 ms` ITL p50, or `90.5–91.0 tok/s/user`).

#### Regime 2: High concurrency and the compute split (`c = 128..4,096`)
Evaluating the full multimodal token rates at `c = 4,096` (computed with exact 3-iteration means before rounding) shows how the two arms diverge:

| Metric per Replica at `c = 4,096` | llm-d Router | K8s Service |
| :--- | :---: | :---: |
| Server-side multimodal input rate (*R*<sub>in</sub>) | **33,442.3 tok/s** | 21,729.1 tok/s |
| Output token rate (*R*<sub>out</sub>) | **4,279.2 tok/s** | 2,780.8 tok/s |
| Prefix-cache hit rate (*h*) / miss fraction (1 − *h*) | **89.66% / 10.34%** | 63.76% / 36.24% (3.50× misses) |
| Physical compute (*P*<sub>phys</sub>)* | **524.8 TFLOPS** (26.5% peak) | 723.1 TFLOPS (36.6% peak) |
| — Decode FLOPs (`C_decode × R_out`) | **289.9 TFLOPS (55.2%)** | 188.4 TFLOPS (26.1%) |
| — Uncached prefill + ViT FLOPs | **234.9 TFLOPS (44.8%)** | 534.7 TFLOPS (73.9%) |
| Effective logical compute (*P*<sub>eff</sub>)* | **2,561.1 TFLOPS (4.88× *P*<sub>phys</sub>)** | 1,664.1 TFLOPS (2.30× *P*<sub>phys</sub>) |
| Operational intensity (OI<sub>phys</sub> / OI<sub>eff</sub>) | 192.6 / 939.8 FLOPs/Byte | 408.1 / 939.1 FLOPs/Byte |
| Client throughput per GPU (text + out, excl. visual) | **7,580.0 tok/s/H200** | 4,922.5 tok/s/H200 |

*\*If images hit vLLM's encoder/multimodal cache and ViT compute is excluded (`C_prefill = 64.19 GFLOPs/token`), `P_phys` is `511.9` vs. `693.8` TFLOPS/replica and `P_eff` is `2,436.6` vs. `1,583.2` TFLOPS/replica (within 4%–5%).*

Two observations stand out in the Roofline plot and table:
1. **The two arms do not share one flat physical TFLOPS ceiling**: Both carry the same active decode batch (*B*<sub>dec</sub> ≈ 395 tokens/step/replica), yet K8s Service executes **1.38× more physical compute** (`723.1` vs. `524.8` TFLOPS/replica). Because 73.9% of K8s Service's FLOPs go to uncached prefill, its workload sits past the ridge point (OI<sub>phys</sub> = 408.1 FLOPs/Byte) where large prefill matrix multiplications achieve higher FLOP utilization than memory-bandwidth-bound decode. llm-d Router stays near the ridge point (OI<sub>phys</sub> = 192.6 FLOPs/Byte), runs **27.4% fewer physical FLOPs**, and stays well below both roofline ceilings in physical terms (26.5% of dense BF16 peak, reflecting mixed decode bandwidth limits, chunked prefill-decode interleaving, and `TP=2` AllReduce overhead).
2. **Higher physical FLOPs did not translate into higher throughput**: K8s Service spends `2.28×` more physical compute recomputing missed prefixes (`534.7` vs. `234.9` TFLOPS/replica), leaving only 26.1% of its FLOPs (`188.4` TFLOPS) for decode. llm-d Router devotes 55.2% of its physical FLOPs (`289.9` TFLOPS) to decode. Only when skipped cached prefill is added in (*P*<sub>eff</sub>) does llm-d Router sit above the 1,978 TFLOPS hardware ceiling (`2,561.1` TFLOPS, 1.29× *P*<sub>peak</sub>), compared to `1,664.1` TFLOPS (0.84× *P*<sub>peak</sub>) for K8s Service—not because the GPUs execute faster than peak, but because 89.7% of prompt tokens avoid recomputation entirely.

### Serving Throughput–Interactivity Pareto Frontier

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentic-multimodal-benchmarking/serving_roofline_pareto.png" alt="Serving Pareto frontier plotting client text plus output throughput per H200 GPU (excluding visual tokens) against per-user decode interactivity for llm-d Router and K8s Service" style="width:100%; height:auto" />
</div>

Across the full concurrency sweep, llm-d Router shifts the Pareto frontier outward, providing both higher per-GPU throughput and higher per-user decode interactivity at every load level above `c = 32` without adding stateful sidecars or external cache tiers.

---

## Get Involved with llm-d

* Explore the llm-d Community Quickstart Guide: [Start here](https://github.com/llm-d/llm-d/blob/main/README.md)
* Read the multimodal serving guide: [Serve Multimodal Models](https://llm-d.ai/docs/well-lit-paths/foundations/serve-multimodal-models)
* Join our Slack: [Get your invite](https://inviter.co/llm-d-slack) and connect with maintainers and contributors (including SIG-Benchmarking and SIG-Scheduling)
* Explore the code: [Browse our GitHub organization](https://github.com/llm-d)
* Attend meetings: All meetings are open. Add our [public calendar](https://red.ht/llm-d-public-calendar)
