---
title: "State-of-the-Art Interactive Agentic Inference with llm-d on AgentX: From GPUs to TPUs"
description: "How llm-d v1.0 delivers state-of-the-art interactive agentic inference on SemiAnalysis InferenceX / AgentX across both NVIDIA GB300 GPUs and Google Cloud Ironwood TPU v7 — with deep dives into Data-Parallel Routing, load awareness, and soft session affinity."
slug: sota-agentic-inference-agentx-llm-d
date: 2026-12-01T09:00
authors:
  - anishshah
  - yangligt2
  - ashokchandrasekar
  - llm-d-maintainers
tags: [blog, agentic-inference, benchmarking, scheduling, kv-cache, disaggregation, heterogeneous, vllm]
---

# State-of-the-Art Interactive Agentic Inference with llm-d on AgentX: From GPUs to TPUs

Interactive coding agents are much harder to serve than standard chat. As an agent reads files and runs tools, its prompt grows with every turn. Almost all of that prompt is repeated from earlier turns. Traffic also arrives in bursts—pauses for tool calls followed by parallel sub-tasks. To keep agents responsive, the serving system must reuse cached history without letting prompt bursts stall active replies.

SemiAnalysis's **AgentX** benchmark (part of [**InferenceX**](https://inferencex.semianalysis.com/)) was built to measure this exact real-world pattern.[^inferencex] Instead of synthetic single-turn prompts, it replays real multi-turn coding sessions with hundreds of thousands of tokens of shared context and measures both responsiveness and throughput as traffic scales up.

**`llm-d` v1.0** tackles this with a single open-source, Kubernetes-native serving layer.[^llmd-repo] Its smart router[^llmd-scheduler] steers follow-up turns back to the servers that already hold a session's cached history, spreads sudden bursts away from overloaded machines, and separates prompt processing from token generation—all without tying you to one chip or vendor stack.

On AgentX, **`llm-d` matches NVIDIA Dynamo's state-of-the-art performance on NVIDIA GB300 GPUs** while **bringing the same open platform's state-of-the-art performance to other chips like Google Cloud Ironwood TPUs**—showing that teams do not have to give up top performance to run an open, multi-accelerator serving stack.

<!-- truncate -->

## One Control Plane, Every Accelerator

`llm-d` keeps **routing and orchestration** separate from **chip-specific execution**.[^llmd-repo] The same Envoy proxy and `llm-d` router run across NVIDIA GPUs (`GB300`), Google Cloud TPUs (`Ironwood TPU v7x`), and AMD GPUs (`Instinct MI355X`). Every fleet gets the exact same scheduling pipeline, prefill/decode coordination, and overload protection. Only the engine-side cache transfer and offload connectors change to match each chip's hardware:

```mermaid
flowchart LR
    Client["AgentX / Interactive Clients (x-session-id)"] --> Envoy["Envoy Proxy / Inference Gateway"]
    Envoy <--> EPP["llm-d Endpoint Picker (EPP v1.0)"]
    EPP --> Pool["Unified Filter -> Score -> Pick Pipeline"]

    subgraph GPU["NVIDIA GB300 (vLLM)"]
        GP["Prefill Pool (TP8/EP8 or DEP32)"] -->|NixlConnector RDMA/NVLink| GD["Decode Pool + llm-d-routing-sidecar"]
        GP <-->|Mooncake / OffloadingConnector| GDRAM["L2 Host / RDMA DRAM"]
    end

    subgraph TPU["Google Cloud TPU v7 (vLLM TorchTPU)"]
        TP["Prefill Pool (PP8)"] -->|TPURaidenConnector / TPU Sync| TD["Decode Pool (TP8 / DP4xTP2) + llm-d-routing-sidecar"]
        TP <-->|TPURaidenOffloadingConnector / TPU Sync| TDRAM["L2 Host DRAM"]
    end

    subgraph AMD["AMD Instinct MI355X (vLLM / ATOM)"]
        AP["Prefill Pool (Wide-EP)"] -->|MoRIIOConnector / NixlConnector| AD["Decode Pool + llm-d-routing-sidecar"]
        AP <-->|OffloadingConnector / LMCache| ADRAM["L2 Host / Shared KV Tier"]
    end

    Pool --> GPU
    Pool --> TPU
    Pool --> AMD
```

| Layer | NVIDIA GPUs (`GB300` / `GB200` / `H200`) | Google Cloud TPUs (`Ironwood TPU v7 / v7x`) | AMD GPUs (`Instinct MI355X`) |
| :--- | :--- | :--- | :--- |
| **Gateway & Router** | Envoy + `llm-d` EPP (`v1.0.0`) | Envoy + `llm-d` EPP (`v1.0.0`) | Envoy + `llm-d` EPP (`v1.0.0`) |
| **Orchestration** | Kubernetes `DisaggregatedSet` / `LWS` | Kubernetes `DisaggregatedSet` / `LWS` | Kubernetes `DisaggregatedSet` / `LWS` |
| **Serving Engines** | vLLM, SGLang | vLLM (TorchTPU), SGLang | vLLM, SGLang, ATOM |
| **P/D KV Transfer** | `NixlConnector`[^vllm-nixl] (NVLink / RoCE / IB) + `llm-d-routing-sidecar` (`--kv-connector=nixlv2`) | `TPURaidenConnector` (TPU Sync) + `llm-d-routing-sidecar` | `MoRIIOConnector` (RDMA READ/WRITE) or `NixlConnector` + `llm-d-routing-sidecar` |
| **L2 Host KV Offload** | `OffloadingConnector`, `MooncakeStoreConnector`, or `LMCacheConnectorV1` | `TPURaidenOffloadingConnector` (TPU Sync) | Native `OffloadingConnector` or `LMCacheConnectorV1` |

By keeping the router and orchestration surface identical across accelerators, improvements to agentic scheduling—like Data-Parallel Routing, soft session affinity, and token-aware spillover—immediately transfer from NVIDIA GPUs to Google Cloud TPUs and AMD GPUs without rewriting the control plane.

---

## Why Interactive Agentic Workloads Break Naive Routing

In our [earlier analysis of Claude Code traces](/blog/serving-glm-5-2-agentic-workloads-on-llm-d) and [token-aware routing study](/blog/sticky-until-saturated-token-aware-routing), three traits of coding agents stood out. Together, they break simple stateless load balancing:

1. **Prompts are huge, while replies are short.** On AgentX, over 99% of all tokens are input prompts (133K–326K input tokens vs. 1K–2K output tokens). Missing a cached prompt forces seconds of redundant work and delays waiting turns.
2. **Cache reuse spans chip memory and host RAM.** At low traffic, cached prompts fit inside chip memory (HBM). Under heavy load, caches spill into host RAM (such as Mooncake or TPU Sync). Sending a turn to the wrong worker misses local HBM—and when host RAM is local to each node, it misses both tiers and forces full recomputation.
3. **Traffic arrives in sudden bursts.** Coding agents pause between tool calls, then launch parallel sub-tasks that share the same session and codebase context.

This creates a clear routing trade-off:

| Routing Strategy | How It Routes Turns | Result |
| :--- | :--- | :--- |
| **Round-Robin** | Spreads back-to-back turns across all workers. | Breaks cache reuse. Prefill work jumps 5–10× when caches are node-local. |
| **Hard Session Pinning** | Locks every turn and parallel sub-task to one worker. | Creates hot spots during bursts. One worker backs up while others sit idle, spiking tail latency. |
| **Soft Affinity + Load Awareness (`llm-d`)** | Prefers the warm worker holding the cache, but spills overflow turns as load rises. | Keeps cache hit rates high during steady turns and absorbs bursts without latency spikes. |

---

## Configuration Deep-Dive: Tuning `llm-d` for AgentX

Every YAML snippet below comes from the `llm-d` v1.0 (`apiVersion: llm-d.ai/v1`) router recipes in [`llm-d/llm-d`](https://github.com/llm-d/llm-d/tree/main/guides)[^llmd-guides] and [`SemiAnalysisAI/InferenceX`](https://github.com/SemiAnalysisAI/InferenceX).

### 1. Data-Parallel Routing (DPR): Route Directly to Each DP Rank

At high concurrency, large MoE models often run attention across multiple data-parallel (DP) ranks per pod—such as our highest-throughput TPU v7x point (`c=600`, `4P3D DP4×TP2` decode) or Wide-EP `DEP32` deployments. Each DP rank owns its own KV cache and request queue. If the router only sees one pod endpoint, back-to-back turns scatter across ranks and miss cached prompts.

`llm-d` fixes this with **Data-Parallel Routing (DPR)**. Every DP rank registers as its own routable endpoint (`podIP:port`) in the Kubernetes `InferencePool`. The router tracks load per rank and steers follow-up turns straight back to the warm rank.

For example, in our TPU v7x `c=600` AgentX submission (`router/c600.values.yaml`), exposing all four decode DP ranks behind `llm-d-routing-sidecar` takes just a `targetPorts` list:

```yaml
router:
  modelServers:
    # Decode runs DP=4 x TP=2 behind llm-d-routing-sidecar on :8000..:8003
    targetPorts:
      - number: 8000
      - number: 8001
      - number: 8002
      - number: 8003
    matchLabels:
      llm-d.ai/guide: "qwen3-5-397b-agentx"
```

### 2. Separate Prefill and Decode Routing Profiles

Disaggregated serving creates two distinct routing problems:
- **Prefill** is compute- and cache-bound. The router must favor warm caches while avoiding queued workers.
- **Decode** is memory- and KV-capacity-bound. The router must spread active streams and protect KV headroom.

`llm-d` handles both in one routing cycle using `disagg-profile-handler` and `always-disagg-pd-decider` (or `prefix-based-pd-decider`[^llmd-pd] for short cached prompts), with separate `prefill` and `decode` `schedulingProfiles`. The optimal strategy depends on whether host RAM cache is shared across nodes or local to each node.

#### Pattern A: Shared L2 Host RAM (`Kimi-K3.1-Pro` on GB300 with Mooncake)

With Mooncake sharing host RAM across prefill replicas, overall cache hit rates remain very high even when turns move across workers. Because inter-turn intervals on AgentX typically exceed 1 second, burst handling comes primarily from giving higher weights to `active-request-scorer` (16) and `queue-scorer` (8) over `session-affinity-scorer` (4), spreading bursts cleanly across prefill replicas while using soft session affinity as a lightweight tie-breaker:

```yaml
apiVersion: llm-d.ai/v1
kind: EndpointPickerConfig
plugins:
  - type: always-disagg-pd-decider
  - type: disagg-profile-handler
    parameters:
      deciders:
        prefill: always-disagg-pd-decider
  - type: prefill-filter
  - type: decode-filter
  - type: inflight-load-producer
    parameters:
      addEstimatedOutputTokens: false     # Release in-flight load promptly on first chunk
      syncCrossReplicaState: false
  - type: session-affinity-scorer
    parameters:
      profileName: prefill
      strategy: session_id
      sessionIdConfig:
        sources:
          - header: x-session-id          # Passed by AgentX per coding session
        evictionTtlSeconds: 1             # Bounded tie-breaker window; load scorers handle bursts
        evictionSweepSeconds: 1
  - type: active-request-scorer
    parameters:
      idleThreshold: 0
      inFlightLoadProducerName: inflight-load-producer
  - type: queue-scorer
  - type: kv-cache-utilization-scorer
  - type: max-score-picker

schedulingProfiles:
  - name: prefill
    plugins:
      - pluginRef: prefill-filter
      - pluginRef: active-request-scorer
        weight: 16                        # Real-time router-side in-flight load
      - pluginRef: queue-scorer
        weight: 8                         # Worker waiting queue depth
      - pluginRef: session-affinity-scorer
        weight: 4                         # Lightweight tie-breaker toward warm session replica
      - pluginRef: max-score-picker
  - name: decode
    plugins:
      - pluginRef: decode-filter
      - pluginRef: active-request-scorer
        weight: 5                         # Spread active decode streams across workers/ranks
      - pluginRef: queue-scorer
        weight: 3
      - pluginRef: kv-cache-utilization-scorer
        weight: 3                         # Protect decode KV headroom on long contexts
      - pluginRef: max-score-picker
```

Notice why `active-request-scorer` outweighs `queue-scorer` (`16` vs. `8` on prefill; `5` vs. `3` on decode). Scraped worker metrics lag behind live traffic by one polling interval. `inflight-load-producer` updates instantly inside the router, stopping sub-task bursts from piling onto the same worker before the next scrape arrives.

#### Pattern B: Node-Local L2 Host RAM (`Qwen3.5-397B` on TPU v7x with TPU Sync)

On TPU v7x, each node owns its own HBM and host RAM. Because cache misses carry a much steeper recomputation penalty here, prefix-cache awareness and session affinity matter far more than on a shared RDMA store.

On lower- and mid-concurrency points (`c=88` through `c=368`), `llm-d` pairs `approx-prefix-cache-producer` (`autoTune: false`, sized across HBM + host RAM) with `prefix-cache-affinity-filter` and `token-load-scorer` on prefill. At the highest-concurrency point (`c=600`, `4P3D DP4×TP2`), where multiple decode DP ranks are active per pod, we layer **Data-Parallel Routing (`targetPorts: 8000..8003`)** plus decode `session-affinity-filter` and `utilization-filter` (`decode-headroom`) on top:

```yaml
apiVersion: llm-d.ai/v1
kind: EndpointPickerConfig
plugins:
  - type: always-disagg-pd-decider
  - type: disagg-profile-handler
    parameters:
      deciders:
        prefill: always-disagg-pd-decider
  - type: prefill-filter
  - type: decode-filter
  - type: approx-prefix-cache-producer
    parameters:
      autoTune: false                     # Size LRU for HBM + host RAM, not HBM alone
      blockSizeTokens: 64
      lruCapacityPerServer: 2000000
      maxPrefixTokensToMatch: 262144
  - type: inflight-load-producer
  - type: prefix-cache-affinity-filter
    parameters:
      maxTTFTPenaltyMs: 60000
      peakPrefillThroughput: 27000        # Sets saturation threshold for spilling bursts
  - name: decode-headroom
    type: utilization-filter
    parameters:
      conditions:
        - metric: kv-cache-utilization
          maxValue: 0.8
        - metric: running-requests
          maxValue: 26
      fallbackOnEmpty: true
  - name: session-affinity-decode
    type: session-affinity-filter
    parameters:
      strategy: session_id
      sessionIdConfig:
        evictionSweepSeconds: 30
        evictionTtlSeconds: 14400
        sources:
          - header: x-dynamo-session-id   # Pins multi-turn sessions to a warm decode DP rank
  - type: token-load-scorer
    parameters:
      queueThresholdTokens: 67108864
  - type: prefix-cache-scorer
  - type: active-request-scorer
  - type: running-requests-size-scorer
  - type: kv-cache-utilization-scorer
  - type: max-score-picker

schedulingProfiles:
  - name: prefill
    plugins:
      - pluginRef: prefill-filter
      - pluginRef: prefix-cache-affinity-filter
      - pluginRef: prefix-cache-scorer
        weight: 2
      - pluginRef: token-load-scorer
        weight: 1
      - pluginRef: max-score-picker
  - name: decode
    plugins:
      - pluginRef: decode-filter
      - pluginRef: decode-headroom
      - pluginRef: session-affinity-decode
      - pluginRef: prefix-cache-scorer
        weight: 2
      - pluginRef: active-request-scorer
        weight: 3
      - pluginRef: running-requests-size-scorer
        weight: 2
      - pluginRef: kv-cache-utilization-scorer
        weight: 1
      - pluginRef: max-score-picker
```

Setting `autoTune: false` and sizing `lruCapacityPerServer` across **HBM + host RAM** ensures the router keeps tracking cached blocks after they offload from HBM. `prefix-cache-affinity-filter` keeps turns sticky to warm prefill nodes until queuing passes the saturation limit, then `token-load-scorer` spills overflow traffic cleanly.

---

## Standalone `llm-d` Performance: Throughput & Latency Curves Across GPUs and TPUs

All results below come from the published **SemiAnalysis InferenceX AgentX** benchmark (`inferencex.semianalysis.com`, using InferenceX Hyperscaler TCO: `$2.31/GPU-hr` for GB300 and `$1.03/chip-hr` for TPU v7). Each run replays a full 1-hour multi-turn coding trace with `0%` errors.

### Track 1: NVIDIA GB300 (FP4) — `Kimi-K3.1-Pro` (2.8T MoE)

On GB300, `llm-d` runs vLLM with Mooncake host RAM offload behind **`llm-d-router v1.0.0`** (Figure 1). Topologies scale smoothly from aggregated serving at `c=1` up to 64-GPU disaggregated `DEP32` at `c=960`:

- **31.4× TCO throughput scaling with Dynamo parity:** Total Token Throughput / `$1` TCO scales from `2.88M` to **`90.4M tok/$`** at `c=960`, while P90 Interactivity spans **`595.2`** down to **`62.7 tok/s/user`**—matching NVIDIA Dynamo's throughput and latency (within `±0.6%` TCO throughput and `±2%` P90 E2E Latency across all six points).
- **~98% cache reuse and predictable latency:** Combined GPU HBM and Mooncake host RAM cache hits stay locked at **`97.7%–98.5%`**—within 1 point of the trace ceiling—while P90 E2E Latency ranges from **`7.2 s`** (`c=44`) to **`46.2 s`** (`c=960`), with better high-concurrency TTFT and tail latency driven by higher cache reuse.

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentx-llm-d/agentx-gb300-results.png" alt="NVIDIA GB300 FP4 Kimi-K3.1-Pro AgentX results on llm-d v1.0 showing Pareto Frontier, Tiered Cache Hit Rate, and P90 E2E Latency" style="width:100%; height:auto" />
  <p style="text-align:center"><em>Figure 1. Standalone <code>llm-d v1.0</code> AgentX results on NVIDIA GB300 (<code>Kimi-K3.1-Pro</code> FP4): Pareto frontier (left), L1 HBM + L2 Mooncake cache hit rate (middle), and P90 E2E Latency (right).</em></p>
</div>

### Track 2: Google Cloud Ironwood TPU v7 (FP8) — `Qwen3.5-397B-A17B`

On Ironwood TPU v7, the same `llm-d` control plane coordinates multiple prefill and decode nodes (`1P5D` through `4P3D DP4×TP2`) paired with **vLLM on TorchTPU** and **TPU Sync** host RAM offload (Figure 2):

- **State-of-the-art disaggregated performance:** Built on Ironwood TPU v7 and vLLM TorchTPU kernel optimizations, `llm-d` orchestrates multi-node prefill and decode pools to deliver up to **`304.7M total tok/$ TCO`** (`c=600`) and **`1,063.8 tok/s/user`** peak P90 Interactivity (`c=88`), sustaining **`101.9 tok/s/user`** even at `600` concurrent agents.
- **High cache reuse drives throughput and latency:** Prefix-aware routing (plus DPR at `c=600`) keeps combined HBM and TPU Sync host RAM cache hits at **`92.1%–93.4%`** (with `80.9%–87.0%` served directly from HBM). P90 E2E Latency stays between **`9.9 s`** (`c=88`) and **`24.3 s`** (`c=600`), holding flat near `13.1–14.1 s` across `c=208` to `c=368` as prefill pools scale.

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentx-llm-d/agentx-tpuv7-results.png" alt="Google Cloud Ironwood TPU v7 FP8 Qwen3.5-397B-A17B AgentX results on llm-d v1.0 showing Pareto Frontier, Tiered Cache Hit Rate, and P90 E2E Latency" style="width:100%; height:auto" />
  <p style="text-align:center"><em>Figure 2. Standalone <code>llm-d v1.0</code> AgentX results on Google Cloud Ironwood TPU v7 (<code>Qwen3.5-397B-A17B</code> FP8): Pareto frontier (left), L1 HBM + L2 TPU Sync cache hit rate (middle), and P90 E2E Latency (right).</em></p>
</div>

---

## Apples-to-Apples Comparison: `llm-d` v1.0 vs. NVIDIA Dynamo on GB300

To isolate the router and disaggregation layer, we compared **`llm-d` v1.0.0** against **NVIDIA Dynamo** across all six published GB300 `Kimi-K3.1-Pro` (FP4) AgentX points (`c=1` to `c=960`).

### Matched Setup

Both stacks ran under identical conditions:
- **Same hardware and topology:** Identical GB300 GPU counts (`16`, `48`, `56`, `64`), parallelism, and prefill/decode splits.
- **Same engine and cache:** Identical vLLM build, `DSpark` speculative drafter, and Mooncake host RAM offload.
- **Same workload:** Full 1-hour AgentX coding traces with `0%` errors.
- **Only the control plane changed:** Dynamo ran its frontend backed by `etcd` and `NATS`. `llm-d` ran Envoy + EPP `v1.0.0` + `llm-d-routing-sidecar` with no `etcd` or `NATS`.

<div style="text-align:center; margin:20px 0">
  <img src="/img/blogs/agentx-llm-d/agentx-llmd-vs-dynamo.png" alt="Apples-to-apples comparison of llm-d v1.0.0 vs NVIDIA Dynamo on GB300 FP4 Kimi-K3.1-Pro showing Total Token Throughput per $1 TCO, P90 Interactivity, P90 E2E Latency, and Cache Hit %" style="width:100%; height:auto" />
  <p style="text-align:center"><em>Figure 3. Apples-to-apples comparison of <code>llm-d v1.0.0</code> vs. NVIDIA Dynamo on GB300 FP4 (<code>Kimi-K3.1-Pro</code>). Left: Total Token Throughput / $1 TCO vs. P90 Interactivity. Right: P90 E2E Latency and cache hit highlights across all six points.</em></p>
</div>

### Key Takeaways

- **Matched Pareto frontier (`±0.6%` TCO throughput):** `llm-d` matches Dynamo across all six operating points (Figure 3, left), within `±0.6%` on Total Token Throughput / `$1` TCO (up to `90.4M` vs. `90.1M tok/$` at `c=960`) and matched on P90 Interactivity (`595.2` down to `62.7 tok/s/user`).
- **Up to `2.0%` lower P90 E2E Latency and higher cache reuse:** `llm-d` reduces P90 E2E Latency by `1.3%–2.0%` across `c=44`, `c=104`, `c=448`, and `c=960` (`46.2 s` vs. `47.1 s` at `c=960`), with corresponding TTFT reductions at high concurrency. This aligns with higher GPU HBM cache hits at `c=44` (`43.84%` vs. `43.58%`) and `c=104` (`34.07%` vs. `33.91%`), and higher combined HBM + Mooncake hits at `c=960` (`97.72%` vs. `97.60%`).

---

## Call to Action: Showcase Your Silicon on an Open, Production-Grade Stack

Our AgentX results across NVIDIA GPUs and Google Cloud TPUs show that open, Kubernetes-native serving delivers state-of-the-art performance without vendor lock-in. We invite hardware teams—including **AMD**, **AWS Trainium**, and **Intel**—to bring their AgentX recipes onto `llm-d` and publish results on **InferenceX**. Plug your native cache transport under `llm-d`'s shared control plane so customers can run the exact same stack in production that they see on the leaderboard.

### Get Started & Contribute

- **Core Platform & Well-Lit Paths:** [github.com/llm-d/llm-d](https://github.com/llm-d/llm-d) and [llm-d.ai](https://llm-d.ai)
- **Inference Router & Endpoint Picker (EPP):** [github.com/llm-d/llm-d-router](https://github.com/llm-d/llm-d-router) (consolidated from [llm-d-inference-scheduler](https://github.com/llm-d/llm-d-inference-scheduler))
- **AgentX Benchmark Recipes & Harness:** [github.com/SemiAnalysisAI/InferenceX](https://github.com/SemiAnalysisAI/InferenceX) (and `guides/` in `llm-d/llm-d` for Kubernetes deployment recipes)
- **Join the Community:** Connect with maintainers and SIG-Benchmarking in [llm-d Slack](https://llm-d.ai/slack) or join the [weekly llm-d community call](https://red.ht/llm-d-public-calendar).

---

[^inferencex]: SemiAnalysis InferenceX / AgentX public benchmark platform and open-source recipes: https://inferencex.semianalysis.com/ and https://github.com/SemiAnalysisAI/InferenceX (for Kubernetes SLO-gated goodput benchmarking in `llm-d` guides, see also `inference-perf`: https://github.com/kubernetes-sigs/inference-perf).
[^llmd-repo]: `llm-d` distributed inference architecture and open-source repository: https://github.com/llm-d/llm-d
[^llmd-scheduler]: Endpoint Picker (EPP) routing profiles, filters, scorers, and flow-control plugins: https://github.com/llm-d/llm-d-inference-scheduler (consolidated into https://github.com/llm-d/llm-d-router in v1.0).
[^vllm-nixl]: vLLM `NixlConnector` documentation for GPU P/D KV transfer: https://docs.vllm.ai/en/latest/features/nixl_connector_usage.html
[^llmd-guides]: `llm-d` well-lit path deployment guides and model recipes: https://github.com/llm-d/llm-d/tree/main/guides
[^llmd-pd]: `llm-d` Prefill/Decode Disaggregation well-lit path and `disagg-profile-handler` / `pd_decider` routing: https://github.com/llm-d/llm-d/tree/main/guides/pd-disaggregation
