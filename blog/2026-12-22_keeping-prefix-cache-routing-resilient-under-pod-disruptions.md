---
title: "Keeping Prefix-Cache Routing Resilient Under Pod Disruptions in llm-d"
description: "How llm-d keeps prefix-cache-aware routing resilient under partial pod disruptions using queue-aware TTFT estimation, a cold-target KV guard, EPP Flow Control, and prefix-cache-aware admission—evaluated on 16× NVIDIA H200."
slug: keeping-prefix-cache-routing-resilient-under-pod-disruptions
date: 2026-12-22T09:00

authors:
  - chenghsiangchiu
  - abdullahgharaibeh
  - damodaryekkuluri
  - pavanipenumalla
  - kaushikmitra
  - robshaw

tags: [blog, scheduling, kv-cache, inference, long-context, vllm, gke, benchmarking]
---

# Keeping Prefix-Cache Routing Resilient Under Pod Disruptions in llm-d

*How routing guards, Flow Control, and cache-aware admission protect warm KV caches and sustain throughput during capacity drops*

In [*Sticky Until Saturated: Token-Aware Routing in llm-d*](/blog/sticky-until-saturated-token-aware-routing), we introduced the llm-d router's default scheduling model for prefill-bound workloads: pair `prefix-cache-affinity-filter` with `token-load-scorer`. Each request stays pinned to an endpoint holding its cached prefix unless the estimated time-to-first-token (TTFT) penalty exceeds a configured threshold. Past that limit, the filter fires a `load_override` and lets the scorer spill the request to a less-loaded endpoint—sustaining 2–3× round-robin throughput in steady state while preventing a single warm pod from becoming a bottleneck.

Running long-context, prefix-cache-heavy workloads raises a harder production reliability question: **what happens when a subset of pods is suddenly disrupted?** When warm throughput exceeds cold prefill capacity by roughly 3×–5×, a sudden loss of serving pods can turn `load_override` into a self-sustaining cascading overload ([llm-d-router#4042](https://github.com/llm-d/llm-d-router/issues/4042)). Per-pod waiting queues blow past the TTFT penalty threshold, spilling warm traffic onto cold or already-congested pods, evicting shared KV blocks across the fleet, and trapping completion rates near **30%–35%** even minutes after every replacement pod returns Ready.

To keep prefix-cache routing resilient through partial disruptions, llm-d combines four composable mitigations across the Endpoint Picker (EPP) request path: a **better TTFT estimator**, a **cold-target KV guard**, **EPP Flow Control**, and **prefix-cache-aware admission**. Evaluated on a **4-of-8 pod disruption** across 16× NVIDIA H200 GPUs (8 × TP=2, `Qwen/Qwen3-32B`), the cold-target guard cuts intra-outage `load_override` churn by **94.2%** (793 → 46); adding EPP Flow Control lifts completion from **33.8% → 90.2%** (with 0 HTTP 429s and **99.9%** late cache hit rate); and layering **prefix-cache-aware admission** reaches **91.5%** completion with **0 timeouts**, **0 `load_override`s**, **0.33 s / 0.71 s** TTFT p50/p90, and peak GPU waiting queue cut from **2,373 → 9**.

<!-- truncate -->

## Why Partial Disruptions Trigger Cascading Overload

Prefix-cache-heavy workloads—such as shared system prompts in enterprise assistants, coding agents, and multi-turn document workflows—often achieve 90%+ cache hit rates. In that regime, a cluster has two very different sustainable throughput limits: a high **warm** capacity `Q_warm` (when most prompt tokens are read from KV cache) and a much lower **cold** capacity `Q_cold` (when endpoints must recompute full prompts from scratch). In our 16× H200 benchmark (12k shared system prompt + 1.2k question + 300 output tokens, ~73% baseline KV occupancy across 253 prefix groups), warm capacity exceeds cold capacity by roughly **5×**.

Production clusters routinely run in the **bistable window** where offered load (`Q_load`) falls between those two limits: `Q_cold < Q_load < Q_warm`. When caches are warm, the cluster looks effortless—near-100% completion and sub-second TTFT. Now delete half the pods (for instance, during a node failure, preemption wave, or AZ disruption) without Flow Control enabled:

1. **Unbounded local queues:** Incoming traffic keeps landing directly in the surviving vLLM pods' waiting queues, plus cold misses for prefixes that lived on the disrupted pods.
2. **Sustained `load_override` storms:** Deep per-pod waiting queues and saturated KV caches push estimated TTFT far past the TTFT penalty threshold, causing `prefix-cache-affinity-filter` to break stickiness repeatedly—first across congested survivors, and then in a flood onto newly recreated empty pods the moment they pass readiness checks.
3. **Cache collapse and lock-in:** Unbounded cold prefills evict warm KV blocks across both surviving and replacement pods. Effective cluster throughput drops below `Q_load`, keeping queues pinned above 2,000 requests and preventing recovery even after all 8 pods are healthy again.

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/keeping-prefix-cache-routing-resilient-under-pod-disruptions/cascading-load-override.svg" alt="Cascading load-override feedback loop: a pod disruption creates deep vLLM waiting queues whose estimated TTFT exceeds the penalty threshold, triggering runaway load_override spillover onto busy and newly restarted empty pods, which causes a cold prefill flood and fleet-wide KV-cache eviction that drops effective cluster throughput below Q_load and locks queues deep." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Why a transient pod disruption traps an unprotected cluster in a self-sustaining cascade.</figcaption>
</figure>

## Four Mitigations in `llm-d-router`

Rather than packing ad-hoc heuristics into a single plugin, llm-d layers four composable mitigations along the Endpoint Picker (EPP) request path—upstream **Flow Control** queueing, post-dispatch **prefix-cache-aware admission**, and **Routing Guards** in the scheduler—each addressing a distinct bottleneck the previous one cannot handle alone:

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/keeping-prefix-cache-routing-resilient-under-pod-disruptions/epp-request-path.svg" alt="End-to-end EPP request path: Incoming Request flows into EPP Flow Control (Q=8, KV=0.85, maxBytes 10Gi), dispatches to prefix-cache-aware-admitter (which fast-fails cold priority below 0 misses with HTTP 429 shed_cold to Fast-Fail Client when normalized saturation reaches 0.85), then enters scheduling through prefix-cache-affinity-filter (ttftEstimate full, cold KV below 0.85) and token-load-scorer plus max-score-picker to the vLLM Endpoint. Dashed telemetry shows ZMQ KV-cache events feeding both prefix-cache-aware-admitter and prefix-cache-affinity-filter, and scraped queue and KV metrics feeding both EPP Flow Control and prefix-cache-aware-admitter." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>End-to-end request path through EPP (solid) and pod telemetry feedback (dashed): EPP Flow Control queues and dispatches requests upstream; after dispatch, <code>prefix-cache-aware-admitter</code> runs as a request-handling plugin ahead of scheduling—reading both ZMQ KV-cache events and scraped queue/KV metrics to shed cold lower-priority misses once normalized saturation reaches <code>0.85</code>; downstream in the scheduler, <code>prefix-cache-affinity-filter</code> guards <code>load_override</code> against congested cold targets.</figcaption>
</figure>

### 1. Better TTFT Estimation

The original estimator (`backlog` mode) estimated TTFT from in-flight prefill tokens. Starting in `llm-d-router` **v1.2+**, the updated default (`full` mode) additionally considers the arriving request's own cold prefill cost and waiting-queue delay once a pod reaches 95% KV usage or its concurrency limit—crediting warm pods for avoiding cold recomputation and surfacing congested pods earlier.

### 2. Cold-Target KV-Cache Guard

Breaking stickiness only helps when a non-sticky pod actually has KV-cache headroom to absorb the spilled prompt. During a wide disruption, surviving pods are all heavily loaded, so spilling from one saturated pod to another only causes thrashing and cache eviction. To stop this churn, starting in `llm-d-router` **v1.2+**, `prefix-cache-affinity-filter` excludes already-congested non-sticky pods (default `maxColdKVCacheUsage: 0.85`) from `load_override`—keeping requests sticky when the whole pool is saturated, while immediately allowing spillover onto freshly restarted pods with free KV headroom.

### 3. EPP Flow Control

Routing guards reduce peer-to-peer churn across saturated pods, but a routing filter still has to forward every request to some pod—so losing half the cluster still overflows vLLM's local waiting queues and floods replacement pods the moment they return Ready. [EPP Flow Control](https://llm-d.ai/docs/architecture/router/flow-control) intercepts traffic upstream of the scheduler, monitors pod queue depth and KV-cache utilization, and buffers excess requests in EPP memory whenever the serving pool is saturated. Keeping vLLM waiting queues shallow breaks the cascade and lets the cluster recover cleanly without rejecting requests while buffer and TTL limits hold.

### 4. Prefix-Cache-Aware Admission

Flow Control alone breaks the cascade, but cold misses targeting disrupted pods can still queue up and trickle onto surviving pods—evicting warm blocks and stretching tail latency. Running as a request-handling plugin after Flow Control dispatches a request and before scheduling, `prefix-cache-aware-admitter` always admits normal and high-priority traffic, and passes all requests when headroom is healthy. Once normalized fleet saturation crosses a threshold, it lets warm lower-priority requests pass while immediately shedding cold lower-priority misses, protecting warm KV caches and keeping tail latency sub-second.

:::note[Orthogonal approach: P2P KV caching]
The four mitigations above operate in the router/EPP layer. An orthogonal, complementary defense at the KV-cache layer is **peer-to-peer (P2P) KV caching**—for example, using vLLM's `OffloadingConnector` or `MooncakeStore`—which lets surviving and replacement pods fetch cached blocks instead of recomputing full cold prefills from scratch, narrowing the gap between `Q_cold` and `Q_warm` during disruptions. See llm-d's [P2P prefix-cache sharing guide](https://llm-d.ai/docs/well-lit-paths/foundations/enable-p2p-prefix-cache-sharing) for setup details.
:::

## Experimental Setup

We evaluated these mitigations on **16× NVIDIA H200 (141 GB)** GPUs on GKE—8 replicas of `Qwen/Qwen3-32B` at TP=2 (`vllm/vllm-openai:v0.31.0`, `--max-num-batched-tokens=8192`, `--block-size=64`, ZMQ KV events enabled)—fronted by a single EPP pod running `precise-prefix-cache-producer`, `inflight-load-producer`, `prefix-cache-affinity-filter`, `token-load-scorer`, and `max-score-picker`. All runs saw zero missing_signal filter outcomes.

<details>
<summary><strong>Full router settings and workload definitions</strong></summary>

- **Prefix-cache producer:** `precise-prefix-cache-producer` with default `speculativeIndexing: false` in Result 1, and `speculativeIndexing: true` / `speculativeLifecycleRelease: true` ([llm-d-router#4780](https://github.com/llm-d/llm-d-router/pull/4780)) in Result 2.
- **Affinity filter:** `affinityThreshold: 0.80`, `peakPrefillThroughput: 15981` (calibrated for H200 TP=2), `maxTTFTPenaltyMs: 5000` (stricter than the `18000 ms` plugin default to exercise the saturation gate), `explorationProbability: 0`, `maxNumSeqs: 0`, `queueWaitKVCacheThreshold: 0.95`.
- **Flow Control & admitter:** `utilization-detector` with `queueDepthThreshold: 8`, `kvCacheUtilThreshold: 0.85`, `metricsStalenessThreshold: "2s"`, `headroom: 0.0`. The admitter run sets `shedThreshold: 0.85`, `minHitRatio: 0.60`, with warmup at `priority: 0` and measurement traffic at `priority: -1`.
- **Workload (4/8 pod outage & recovery):** 253 shared-prefix groups (12k system prompt + 1.2k question + 300 output tokens, seed=42). Warmup at `12 QPS × 125 s`, followed by `20 QPS × 720 s` (`14,400` requests, `120 s` client timeout). At `+150 s`, 4 of 8 vLLM pods are force-deleted across GPU nodes (`167.5–171.4 s` outage until all 8 return `Ready` at `T_ready`). We report four windows: Pre-Outage (`0–150 s`), Outage (`T_kill..T_ready`), Recovery (`[T_ready, T_ready + 60 s]`), and Post-Recovery (`T_ready + 60 s..720 s`).

</details>

## Result 1: Routing Guards Alone (Flow Control OFF)

First, we ran the 4-of-8 pod disruption with Flow Control OFF. During the ~170-second outage (`T_kill..T_ready`), `backlog` triggered only **2** `load_override`s. Under the queue-aware TTFT estimator (without cold-target KV-cache guard), intra-outage `load_override`s spiked to **793**, pulling outage cache hit rate down from 50.5% to 46.2% and lowering completion from 33.3% to 30.4%.

The reason is straightforward. For a 12k-token prompt at 15,981 tok/s, pricing the cold prefill adds only **~0.8 s** to a non-sticky pod. Meanwhile, the 95% KV-cache queue-wait threshold jumps from **0 s** at 94% KV to **+20–200 s** at 96% KV. Whenever a sticky pod sat at 96% KV and a non-sticky survivor briefly dipped to 90% KV, the filter fired `load_override` and threw a 12k prompt onto an already-congested pod—evicting warm prefixes cached there.

Inspecting the 5-second per-pod KV trace for the unguarded run showed that **752 of the 793 intra-outage overrides (94.8%)** fired when *every single* surviving pod was already at ≥ 85% KV: **379 (47.8%)** straddled the 95% threshold (with the least-loaded pod between 85% and 94.9% KV), and **373 (47.0%)** occurred when all 4 surviving pods were already ≥ 95% KV (queue-wait variance alone exceeding 5 s).

Enabling the 85% cold-target KV-cache guard matched that trace prediction within 0.6 percentage points:

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/keeping-prefix-cache-routing-resilient-under-pod-disruptions/fig1-cold-target-guard-timeline.png" alt="Three-panel timeline comparing backlog (previous default), full without guard, and full with the cold-target KV-cache guard during a 4/8 pod outage with Flow Control OFF. Intra-outage load_overrides drop from 793 to 46 (-94.2%) versus 2 under backlog, outage and late-2m cache hit rates recover from 46.2%/51.6% to 50.5%/56.7%, and spillover onto empty 0%-KV replacement pods remains open at T_ready (500 to 549 overrides in 60s)." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 1: Comparing backlog (previous default, dotted), full without guard (dashed), and full with guard (85% cold-target KV limit, solid) under a 4/8 pod outage with Flow Control OFF. During the outage, the lowest pod KV usage stays at or above 85% and the guard blocks saturated-pod churn; at T_ready, fresh 0%-KV replacement pods immediately pass the guard.</figcaption>
</figure>

| Metric (4/8 outage, 14,400 reqs, FC OFF) | `backlog` | `full` (no guard) | `full` + guard |
| :--- | :---: | :---: | :---: |
| Intra-outage `load_override` (`T_kill..T_ready`) | 2 | 793 | **46 (−94.2%)** |
| Full-run `load_override` | 892 | 2,018 | **1,148 (−43.1%)** |
| Recovery (60 s) `load_override` | 500 | 524 | 549 |
| Outage / late-2m cache hit rate | 50.5% / 57.1% | 46.2% / 51.6% | **50.5% / 56.7%** |
| Recovery (60 s) hit rate / completion | 36.0% / 29.6% | 35.4% / 22.6% | **36.4% / 32.9%** |
| Completed (200 OK) | 4,796 (33.3%) | 4,381 (30.4%) | 4,698 (32.6%) |
| Peak GPU waiting queue (sum) | 2,248 | 2,320 | 2,215 |

Adding the cold-target KV-cache guard cuts intra-outage overrides from **793 → 46** (17.2× lower), fully restoring the estimator's outage hit rate (46.2% → 50.5%), late-2m hit rate (51.6% → 56.7%), and recovery completion (22.6% → 32.9%).

Equally important is what routing **cannot** do. Once 4 empty replacement pods join at 0% KV (< 85%), the cold-target guard intentionally allows spillover (500–549 overrides in the first 60 s)—and with Flow Control OFF, *every* routing configuration still finishes between **30.4% and 33.3%** 200 OK with **2,215–2,320** queued requests on the GPUs. Pricing a cold prefill (~0.8 s) cannot outweigh +30–200 s of backlog already sitting on the surviving pods.

## Result 2: Breaking the Cascade with Flow Control and Admission

Turning on EPP Flow Control (`utilization-detector`: `Q=8, KV=0.85`)—and optionally layering prefix-cache-aware admission—changes the picture completely. Showing both side by side answers the first question operators ask: whether Flow Control alone suffices when `HTTP 429` shedding is undesirable, or when the cache-aware admitter pays off.

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/keeping-prefix-cache-routing-resilient-under-pod-disruptions/fig2-flow-control-admitter-timeline.png" alt="Four-panel timeline comparing Flow Control OFF (routing guards), Flow Control ON, and Flow Control ON plus prefix-cache-aware admission across a 720-second 4/8 pod outage. Flow Control ON restores 100% rolling completion by recovery and reaches 99.9% late-2m cache hit rate with peak GPU queue 195. Adding the admitter keeps peak GPU queue at 9, outage cache hit rate above 80.4% (avg 84.8%), zero load_overrides, and zero timeouts." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 2: 4/8 pod outage timeline (20 QPS × 720 s). Flow Control bounds vLLM waiting queues and restores full completion; adding prefix-cache-aware-admitter holds outage cache hit rate ≥ 80.4% with zero timeouts and zero load_overrides. (Note: Flow Control ON phase counts 45 / 41 / 30 omit 10 overrides landing across 5 s Prometheus scrape boundaries; exact cumulative deltas are 46 outage / 50 recovery / 30 post = 126 total.)</figcaption>
</figure>

| Metric (4/8 outage, 14,400 reqs) | FC OFF (routing guards) | FC ON† | FC ON + Admitter† |
| :--- | :---: | :---: | :---: |
| Completed (200 OK) | 4,860 (33.8%) | **12,993 (90.2%)** | **13,170 (91.5%)** |
| 120 s timeouts / HTTP 429 / resets\* | 9,528 / 0 / 12 | 1,388 / **0** / 19 | **0** / 1,195 / 35 |
| Full-run TTFT p50 / p90 | 0.16 / 67.0 s | **0.15 s** / 69.1 s | **0.33 / 0.71 s** |
| Recovery (60 s) OK / TTFT p50 / p90 | 32.6% / 38.5 / 66.9 s | **100.0%** / 58.3 / 70.2 s | **100.0%** / **0.44 / 0.87 s** |
| Full-run `load_override` | 1,015 | 126 (bounded) | **0** |
| Cache hit rate (outage / 60 s rec / late 2m) | 51.5% / 43.2% / 59.6% | 61.0% / 82.4% / **99.9%** | **84.8% / 85.6%** / 93.1% |
| Peak GPU waiting queue (sum) | 2,373 | 195 | **9** |

*\*Resets are in-flight streams aborted when the 4 pods were force-deleted (`ClientPayloadError`, plus 1 `HTTP 503` on FC ON).*

*†Result 2 config notes: All three Result 2 runs enabled `speculativeIndexing` and `speculativeLifecycleRelease` ([llm-d-router#4780](https://github.com/llm-d/llm-d-router/pull/4780), both `false` by default in `precise-prefix-cache-producer` and disabled in Result 1), which accounts for the slight difference between the Result 1 and Result 2 `FC OFF` baselines (32.6% OK / 1,148 overrides vs. 33.8% OK / 1,015 overrides). In addition, `FC ON` and `FC ON + Admitter` ran just before the cold-target KV guard ([llm-d-router#5103](https://github.com/llm-d/llm-d-router/pull/5103)) merged, while `FC OFF` included it (`FC ON` saw 46 intra-outage overrides; `FC ON + Admitter` saw 0 even without the guard).*

Both Flow Control configurations also improved substantially over our earlier baseline runs using the previous `backlog` estimator:

- **Flow Control ON (no shedding):** Holding excess demand in EPP memory lifts completion from 33.8% to **90.2%** with **0 HTTP 429s** and drains GPU queues back to 0 by ~500 s (peak 195 vs. 2,373). Compared to our earlier `backlog` + Flow Control run (87.5% OK, 1,775 timeouts, 35.10 s TTFT p50, 93.7% late-2m hit rate), once Flow Control prevented storms, `full` triggered a small, bounded batch of post-`T_ready` `load_override`s (80 post-`T_ready` vs. 0 under `backlog`, or 126 total vs. ~30 total) that rebalanced hot prefixes onto the 4 empty replacement pods instead of leaving survivors pinned near 99% KV—cutting timeouts by **22%**, dropping median TTFT **228×** (35.10 s → 0.15 s), and pushing late-2m cache hit rate to **99.9%**. The trade-off: cold misses targeting the 4 dead pods still enter surviving pods during the outage, causing 1,388 timeouts and a 69.1 s TTFT p90 while the EPP queue drains.
- **Flow Control ON + prefix-cache-aware admission:** With all measurement traffic assigned `priority: -1` (making 100% of measured requests sheddable while warmup ran at `priority: 0`), fast-failing cold misses with HTTP 429 once normalized saturation `S` hits `shedThreshold: 0.85` (around 72.3% average KV when queues are empty, given `kvCacheUtilThreshold: 0.85`) lets the cluster complete **91.5%** of requests with **0 timeouts**, **0 `load_override`s**, a peak GPU waiting queue of **9**, and outage cache hit rate kept at **84.8%** (minimum 80.4%). Full-run TTFT p90 drops to **0.71 s** (**3.1×** lower than our earlier `backlog` + admitter run's 2.22 s), trading slightly lower completion (91.5% OK / 1,195 HTTP 429s vs. 93.5% OK / ~900 HTTP 429s under `backlog` + admitter), while the 60 s recovery window hits **100.0% OK** at 0.44 s / 0.87 s TTFT p50/p90.

## Try It Yourself

To make this setup easy to deploy and test without a 16-GPU cluster, we added **Use Case 3: Prefix-Cache Cascade Protection** to the [Flow Control guide](https://llm-d.ai/docs/dev/operations/traffic/flow-control#use-case-3-prefix-cache-cascade-protection). Both routing and admission work with either prefix-cache producer: the 16× H200 benchmarks above used `precise-prefix-cache-producer`, while the guide uses `approx-prefix-cache-producer` so you can try it without extra vLLM ZMQ event setup (swap in `precise-prefix-cache-producer` if your cluster already publishes KV events). Here is the core `EndpointPickerConfig` excerpt:

```yaml
apiVersion: llm-d.ai/v1
kind: EndpointPickerConfig
featureGates:
  - flowControl
plugins:
  - type: approx-prefix-cache-producer
  - type: inflight-load-producer
    parameters:
      prefixMatchInfoProducerName: approx-prefix-cache-producer
  # Recommended for fleet-wide outages (requires EPP flag --allow-experimental-plugins=true):
  - type: prefix-cache-aware-admitter
    parameters:
      saturationDetectorRef: utilization-detector
      shedThreshold: 0.85
      minHitRatio: 0.60
      prefixMatchInfoProducerName: approx-prefix-cache-producer
      inFlightLoadProducerName: inflight-load-producer
  - type: prefix-cache-affinity-filter
    parameters:
      prefixMatchInfoProducerName: approx-prefix-cache-producer
      affinityThreshold: 0.80
      # Uses llm-d-router v1.2+ defaults: ttftEstimate=full,
      # queueWaitKVCacheThreshold=0.95, maxColdKVCacheUsage=0.85.
      peakPrefillThroughput: 15928
      maxTTFTPenaltyMs: 5000
  - type: token-load-scorer
  - type: max-score-picker
  - type: round-robin-fairness-policy
  - type: fcfs-ordering-policy
  - type: utilization-detector
    parameters:
      queueDepthThreshold: 8
      kvCacheUtilThreshold: 0.85
      metricsStalenessThreshold: "2s"
      headroom: 0.0
schedulingProfiles:
  - name: default
    plugins:
      - pluginRef: prefix-cache-affinity-filter
      - pluginRef: token-load-scorer
      - pluginRef: max-score-picker
flowControl:
  saturationDetector:
    pluginRef: utilization-detector
  maxBytes: "10Gi"         # Cap globally below EPP's 16Gi memory limit
  maxRequests: 0
  defaultRequestTTL: "0s"  # Set below your client timeout in production (e.g. "60s")
  # Plus priorityBands for priorities 100, 0, and -10 (matching objectives.yaml)
```

## Get Involved with llm-d

- **Explore the code** → Browse our [GitHub organization](https://github.com/llm-d) and join [SIG Router](/community/sigs#sig-router-formerly-inference-scheduler)
- **Join our Slack** → [Get your invite](/slack) and talk with the maintainers and contributors
- **Attend community calls** → Add our [public calendar](https://red.ht/llm-d-public-calendar) (Wednesdays 12:30pm ET)
- **Read the docs** → Visit the [community page](/community) and the [Flow Control architecture docs](https://llm-d.ai/docs/architecture/router/flow-control)
