---
title: "Stopping Cascading Prefix-Cache Overload: Routing Guards, Flow Control, and Cache-Aware Admission in llm-d"
description: "How a partial pod outage can turn prefix-cache affinity's load_override into a cascading KV-cache collapse, and how full TTFT estimation, a cold-target KV guard, EPP Flow Control, and prefix-cache-aware admission fix it on 16× NVIDIA H200."
slug: stopping-cascading-prefix-cache-overload
date: 2026-12-14T09:00

authors:
  - chenghsiangchiu
  - abdullahgharaibeh
  - damodaryekkuluri
  - pavanipenumalla
  - dbtmpl
  - kaushikmitra

tags: [blog, scheduling, kv-cache, inference, long-context, vllm, gke, benchmarking]
---

# Stopping Cascading Prefix-Cache Overload: Routing Guards, Flow Control, and Cache-Aware Admission in llm-d

*Breaking the overload feedback loop when a partial pod outage hits a prefix-cache-heavy cluster*

In [*Sticky Until Saturated: Token-Aware Routing in llm-d*](/blog/sticky-until-saturated-token-aware-routing), we introduced the llm-d router's default scheduling model for prefill-bound workloads: pair `prefix-cache-affinity-filter` with `token-load-scorer`. Each request stays pinned to an endpoint holding its cached prefix unless the estimated time-to-first-token (TTFT) penalty exceeds `maxTTFTPenaltyMs`. Past that limit, the filter fires a `load_override` and lets the scorer spill the request to a less-loaded endpoint—sustaining 2–3× round-robin throughput in steady state while preventing a single warm pod from becoming a bottleneck.

Running long-context, prefix-cache-heavy workloads exposes a harder production reliability question: **what happens when a subset of pods is suddenly disrupted?** When warm throughput exceeds cold prefill capacity by roughly 3×–5×, a transient partial outage can turn `load_override` into a self-sustaining cascading overload ([llm-d-router#4042](https://github.com/llm-d/llm-d-router/issues/4042)). Per-pod waiting queues blow past `maxTTFTPenaltyMs`, spilling warm traffic onto cold or already-congested pods, evicting shared KV blocks across the fleet, and trapping completion rates near **30%–35%** even minutes after every replacement pod returns `Ready`.

On 16× NVIDIA H200 GPUs (8 × TP=2, `Qwen/Qwen3-32B`), we evaluated a **4-of-8 pod outage** step by step. In `prefix-cache-affinity-filter`, enabling `ttftEstimate: full` exposed a sharp `KV ≥ 0.95` cliff that spiked intra-outage `load_override`s from **2 → 793**; adding a zero-allocation cold-target KV guard (`maxColdKVCacheUsage: 0.85`) cuts that churn by **94%–97%**—yet routing alone still cannot absorb losing half the cluster's capacity (`33.8%` completion). Layering **EPP Flow Control** lifts completion to **90.2%** (with `0` HTTP `429`s and **99.9%** late cache hit rate), and adding **`prefix-cache-aware-admitter`** reaches **91.5%** completion with **0 timeouts**, **0 `load_override`s**, **0.33 s / 0.71 s** TTFT p50/p90, and peak GPU waiting queue cut from **2,373 → 9**.

<!-- truncate -->

:::note Scope of these measurements

All 16× H200 benchmark runs use `Qwen/Qwen3-32B` on `vLLM v0.31.0` (8 replicas × TP=2 on GKE) with `precise-prefix-cache-producer` (ZMQ KV-cache events) and a full rolling restart of EPP and all 8 model-server pods before each run. Each configuration is measured once; we report achieved values rather than confidence intervals. Note that `prefix-cache-aware-admitter` currently requires `--allow-experimental-plugins=true`.

:::

## At a Glance: 4-of-8 Pod Outage Results

| Configuration | What it solves | 16× H200 result (14,400 reqs, 20 QPS) |
| :--- | :--- | :--- |
| **Flow Control OFF + `maxColdKVCacheUsage: 0.85`** (`#5103`) | Stops survivors oscillating across `KV ≥ 0.95` from spilling onto other congested (`≥ 85%` KV) pods | Intra-outage `load_override` **`793 → 46`** (`−94.2%`), **`855 → 26`** (`−97.0%` with `#4780`); still saturates at `32.6%–33.8%` OK |
| **EPP Flow Control ON** (`utilization-detector`, `Q=8, KV=0.85`) | Buffers excess traffic in EPP memory to break the cascade with zero `429` rejections | **`90.2%`** OK (`1,388` timeouts, `0` HTTP `429`s), TTFT p50 **`0.15 s`**, `126` overrides, **`99.9%`** late-2m hit rate |
| **EPP Flow Control ON + `prefix-cache-aware-admitter`** (`#3465`) | Sheds cold sheddable requests (`priority < 0` by default) during saturation to protect warm KV caches and tail latency | **`91.5%`** OK, **`0` timeouts** (`1,195` fast-fail `429`s), **`0` overrides**, TTFT p50/p90 **`0.33 s / 0.71 s`**, peak GPU queue **`9`** |

## Why `load_override` Cascades in the Bistable Window

Prefix-cache-heavy workloads—such as shared system prompts in enterprise assistants, coding agents, and multi-turn document workflows—often achieve 90%+ cache hit rates. In that regime, a cluster has two very different sustainable throughput limits: a high **warm** capacity `Q_warm` (when most prompt tokens are read from KV cache) and a much lower **cold** capacity `Q_cold` (when endpoints must recompute full prompts from scratch). In our 16× H200 benchmark (`12k` shared system prompt + `1.2k` question + `300` output tokens, ~73% baseline KV occupancy across 253 prefix groups), warm capacity exceeds cold capacity by roughly **5×** (`4.97×`).

Production clusters routinely run in the **bistable window** between those two limits: `Q_cold < Q_test < Q_warm`. When caches are warm, the cluster looks effortless—near-100% completion and sub-second TTFT. Now delete half the pods (for instance, during a node failure, preemption wave, or AZ disruption) without Flow Control enabled:

1. **Unbounded local queues:** Incoming traffic keeps landing directly in the surviving vLLM pods' waiting queues, plus cold misses for prefixes that lived on the crashed pods.
2. **Sustained `load_override` storms:** Deep per-pod waiting queues and saturated KV caches push estimated TTFT far past `maxTTFTPenaltyMs`, causing `prefix-cache-affinity-filter` to break stickiness repeatedly—first across congested survivors, and then in a flood onto newly recreated empty pods the moment they pass readiness checks.
3. **Cache collapse and lock-in:** Unbounded cold prefills evict warm KV blocks across both surviving and replacement pods. Effective cluster throughput drops below `Q_test`, keeping queues pinned above 2,000 requests and preventing recovery even after all 8 pods are healthy again.

```mermaid
flowchart LR
    subgraph Off["Flow Control OFF (Cascade Loop)"]
        direction LR
        Q1["Deep vLLM Waiting Queue"] --> O1["Runaway load_override"]
        O1 --> C1["Cold Prefill Flood & KV Eviction"]
        C1 --> Q1
    end

    subgraph On["Flow Control ON + Cache-Aware Admission (Cascade Broken)"]
        direction LR
        A2["Admitter Sheds Cold (priority < 0)"] --> E2["Excess Held in EPP Queue"]
        E2 --> G2["Bounded vLLM GPU Queue"]
        G2 --> O2["Zero / Bounded load_override"]
        O2 --> W2["Cache Preserved & Clean Recovery"]
    end
```

*Why a transient pod outage traps an unprotected cluster in a self-sustaining cascade (left), and how upstream queuing plus cache-aware admission breaks the loop (right).*

## Why We Need Each Layer in `llm-d-router`

Rather than packing ad-hoc heuristics into a single plugin, `#4042` layers small, composable defenses across two parts of the Endpoint Picker (EPP) request path—**Routing Guards** in the scheduler and **Flow Control** (upstream queueing plus cache-aware admission) ahead of it—each solving a distinct failure mode exposed by the previous one:

```mermaid
flowchart LR
    Req["Incoming Request"] --> Adm["prefix-cache-aware-admitter (#3465)"]
    Adm -->|"HTTP 429 (shed_cold)"| Drop["Fast-Fail Client"]
    Adm -->|"admitted"| FC["EPP Flow Control (Q=8, KV=0.85, maxBytes 10Gi)"]
    FC -->|"dispatch"| Aff["prefix-cache-affinity-filter (full, cold KV < 0.85)"]
    Aff -->|"sticky or load_override"| Scorer["token-load-scorer + max-score-picker"]
    Scorer --> Pod["vLLM Endpoint"]
    Pod -. "KV events & metrics" .-> Aff
    Pod -. "queue & KV metrics" .-> FC
```

*End-to-end request path through EPP: within the Flow Control layer, cache-aware admission filters cold sheddable requests (`priority < 0`) once saturation reaches `0.85` while upstream queueing buffers excess demand; downstream in the scheduler, `prefix-cache-affinity-filter` guards `load_override` against congested cold targets.*

### 1. Adding Queue Wait to the TTFT Estimate (`#3514`, `#3421`, `#4846`)

**Why we need it:** Under `ttftEstimate: backlog`, `prefix-cache-affinity-filter` estimated an endpoint's TTFT only from the uncached prefill tokens already in flight. That missed two real costs: the cold prefill time of the *incoming* request itself, and **waiting-queue delay** when an endpoint stalls behind a full KV cache or its concurrency limit. Without queue wait, a pod pinned near 100% KV with a deep waiting queue still looked nearly as fast as an idle pod—trapping requests behind hidden stalls during hotspots and slowing rebalancing onto fresh pods after an outage. Together, [PR #3514](https://github.com/llm-d/llm-d-router/pull/3514), [PR #3421](https://github.com/llm-d/llm-d-router/pull/3421), and [PR #4846](https://github.com/llm-d/llm-d-router/pull/4846) define `ttftEstimate: full`:

- **Price the incoming request's cold prefill:** The estimate includes the uncached prompt tokens the arriving request would force on a non-sticky pod, giving warm sticky pods credit for skipping that prefix recomputation.
- **Add queue wait when a pod stalls:** Once a pod's KV cache reaches `queueWaitKVCacheThreshold` (default **`0.95`**) or its active requests exceed `maxNumSeqs`, the filter adds an estimated waiting-queue delay based on the endpoint's queue depth and recent completion rate—while discounting queued requests' prefill tokens so they are not double-counted.
- **React immediately—with a 95% threshold caveat:** Because `queueWaitKVCacheThreshold` activates as a sharp threshold at 95% KV utilization, it catches localized KV stalls immediately, but can also trigger sudden TTFT jumps whenever *every* surviving pod hovers around 95% KV.

### 2. Defaulting to `ttftEstimate: full` (`#4971`)

**Why we need it:** Leaving `ttftEstimate: full` opt-in meant default deployments still stayed blind to KV-bound waiting queues—suffering localized hotspot stalls and staying pinned on ~99%-KV survivors even after empty replacement pods came back online. [PR #4971](https://github.com/llm-d/llm-d-router/pull/4971) promoted `full` to the default so every `prefix-cache-affinity-filter` deployment gets queue-wait and uncached-prefill accounting out of the box (and can still opt back into `backlog` if needed).

### 3. Guarding `load_override` with `maxColdKVCacheUsage` (`#5103`)

**Why we need it:** Breaking stickiness only helps when a non-sticky endpoint actually has KV-cache headroom to absorb the spilled prompt. During a fleet-wide outage, all surviving pods hover between 85% and 100% KV; with the 95% step function in `full`, spilling from a 96%-KV pod to a 90%-KV pod does not relieve pressure—it triggers churn and evicts warm cache on the peer. [PR #5103](https://github.com/llm-d/llm-d-router/pull/5103) adds `maxColdKVCacheUsage` (default **`0.85`**, set `0` to disable) to `prefix-cache-affinity-filter`:

- Before evaluating the TTFT load gate, `eligibleColdTargets()` filters out non-sticky endpoints with `KVCacheUsagePercent >= maxColdKVCacheUsage` (using lazy copy-on-filter: zero allocations when all cold endpoints are uncongested or all are congested).
- Congested cold endpoints are excluded both from the `bestTTFT` comparison and from the candidate slice returned on `load_override`.
- If **no** eligible cold endpoint remains, the filter skips the load gate and returns `sticky`—keeping the request on its warm pod instead of evicting someone else's warm cache on an already-saturated peer.

### 4. Companion Bookkeeping: Speculative Lifecycle Release (`#4780`)

**Why we include it:** With `precise-prefix-cache-producer`, a spilled request routes to a cold pod *before* vLLM finishes prefilling and emits a `BlockStored` ZMQ event. `speculativeIndexing: true` tentatively records those blocks so concurrent requests sharing the prefix coalesce onto one pod instead of scattering across the pool, and [PR #4780](https://github.com/llm-d/llm-d-router/pull/4780) (`speculativeLifecycleRelease: true`) releases a request's speculative entries immediately on abort or failure—preventing ghost entries from lingering until TTL expiry during overload while keeping entries shared with other live requests intact.

### 5. EPP Flow Control (`utilization-detector`)

**Why we need it:** Routing guards stop pointless peer-to-peer churn, but a filter still has to send *every* request to *some* pod. When half the cluster disappears inside the bistable window, arrival rate exceeds surviving capacity: requests pile into vLLM's local waiting queues, and the moment fresh `0%`-KV replacement pods become `Ready`, the backlog floods them and locks the fleet in a cache-eviction cascade.

[EPP Flow Control](https://llm-d.ai/docs/architecture/router/flow-control) intercepts traffic upstream of the scheduler and buffers excess requests in EPP memory whenever `utilization-detector` (`queueDepthThreshold: 8` and `kvCacheUtilThreshold: 0.85`, checked every 50 ms) reports saturation. Keeping vLLM waiting queues shallow stops `load_override` storms and lets the cluster recover cleanly with zero `HTTP 429` rejections.

### 6. Prefix-Cache-Aware Admission (`#3465`)

**Why we need it:** Flow Control alone breaks the cascade, but during a multi-minute outage it still lets cold misses targeting the dead pods queue up and trickle onto surviving pods. Those expensive 12k cold prefills evict warm blocks, stretch tail latency, and leave clients waiting until their request timeout fires.

[PR #3465](https://github.com/llm-d/llm-d-router/pull/3465) adds `prefix-cache-aware-admitter`, which runs after screeners and before the scheduler:

- Requests at or above `sheddablePriorityBelow` (default `0`, configurable since [PR #5146](https://github.com/llm-d/llm-d-router/pull/5146)) are **always admitted**.
- When pool saturation is below `shedThreshold` (`0.85`), all sheddable requests pass.
- At or above `shedThreshold`, a sheddable request (`priority < 0` by default) is admitted if at least one candidate endpoint holds at least `minHitRatio` (`0.60`) of its prompt in KV cache (or the prompt is shorter than one KV block / `minUncachedTokens`). Otherwise it fails fast with **`HTTP 429`**.

| Layer | Change | PR / Feature | Role | Default on `main` |
| :--- | :--- | :--- | :--- | :--- |
| **Routing Guard** | Uncached prefill & queue wait in TTFT gate | [llm-d-router#3514](https://github.com/llm-d/llm-d-router/pull/3514), [#3421](https://github.com/llm-d/llm-d-router/pull/3421), [#4846](https://github.com/llm-d/llm-d-router/pull/4846) | Prices incoming cold prefill and adds waiting-queue delay when `KV ≥ 0.95` or `reqs > maxNumSeqs` | `queueWaitKVCacheThreshold: 0.95` (active under `full`) |
| **Routing Guard** | Default `ttftEstimate: full` | [llm-d-router#4971](https://github.com/llm-d/llm-d-router/pull/4971) | Switches filter default from `backlog` to `full` | `ttftEstimate: full` |
| **Routing Guard** | Cold-target KV guard | [llm-d-router#5103](https://github.com/llm-d/llm-d-router/pull/5103) | Excludes non-sticky pods with `KV ≥ 0.85` from `load_override` | `maxColdKVCacheUsage: 0.85` |
| **Routing Guard** | Speculative lifecycle release | [llm-d-router#4780](https://github.com/llm-d/llm-d-router/pull/4780) | Releases speculative prefix entries on request abort | Opt-in (`precise-prefix-cache-producer`) |
| **Flow Control** | Upstream queueing (`utilization-detector`) | [Flow Control](https://llm-d.ai/docs/architecture/router/flow-control) | Buffers excess requests in EPP memory when saturated | Opt-in (`featureGates: [flowControl]`) |
| **Flow Control** | Prefix-cache-aware admitter | [llm-d-router#3465](https://github.com/llm-d/llm-d-router/pull/3465), [#5146](https://github.com/llm-d/llm-d-router/pull/5146) | Sheds cold `priority < 0` requests when saturation `≥ 0.85` | Opt-in (`allow-experimental-plugins`) |

## Experimental Setup

We evaluated these defenses on **16× NVIDIA H200 (141 GB)** GPUs on GKE—8 replicas of `Qwen/Qwen3-32B` at TP=2 (`vllm/vllm-openai:v0.31.0`, `--max-num-batched-tokens=8192`, `--block-size=64`, ZMQ KV events enabled)—fronted by a single EPP pod running `precise-prefix-cache-producer`, `inflight-load-producer`, `prefix-cache-affinity-filter`, `token-load-scorer`, and `max-score-picker`. All runs saw zero `missing_signal` filter outcomes.

<details>
<summary><strong>Full router settings and workload definitions</strong></summary>

- **Affinity filter:** `affinityThreshold: 0.80`, `peakPrefillThroughput: 15981` (calibrated for H200 TP=2), `maxTTFTPenaltyMs: 5000` (stricter than the `18000 ms` plugin default to exercise the saturation gate), `explorationProbability: 0`, `maxNumSeqs: 0`, `queueWaitKVCacheThreshold: 0.95`. When `#4780` is enabled, `speculativeIndexing: true` (2 s TTL) and `speculativeLifecycleRelease: true`.
- **Flow Control & admitter:** `utilization-detector` with `queueDepthThreshold: 8`, `kvCacheUtilThreshold: 0.85`, `metricsStalenessThreshold: "2s"`, `headroom: 0.0`. The admitter run sets `shedThreshold: 0.85`, `minHitRatio: 0.60`, with warmup at `priority: 0` and measurement traffic at `priority: -1`.
- **Workload (4/8 pod outage & recovery):** 253 shared-prefix groups (`12k` system prompt + `1.2k` question + `300` output tokens, `seed=42`). Warmup at `12 QPS × 125 s`, followed by `20 QPS × 720 s` (`14,400` requests, `120 s` client timeout). At `+150 s`, 4 of 8 vLLM pods are force-deleted across GPU nodes (`167.5–171.4 s` outage until all 8 return `Ready` at `T_ready`). We report four windows: Pre-Outage (`0–150 s`), Outage (`T_kill..T_ready`), Recovery (`[T_ready, T_ready + 60 s]`), and Post-Recovery (`T_ready + 60 s..720 s`).
- **Router versions:** Baseline `backlog`, `full`, and `full + #4780` runs used `llm-d-router` `main`. Flow Control ON runs used `main` (including `#4971`, `#4780`, and `#3465`, right before `#5103` merged). Cold-target guard runs added `#5103` with `maxColdKVCacheUsage: 0.85`. Every run performed a full rolling restart of EPP and all 8 vLLM pods beforehand.

</details>

## Result 1: Routing Guard Alone (Flow Control OFF)

First, we ran the 4-of-8 pod outage with Flow Control OFF—and caught an unexpected regression from `ttftEstimate: full` (before `#5103`). During the ~170-second outage (`T_kill..T_ready`), `backlog` triggered only **2** `load_override`s. Under `full`, intra-outage `load_override`s spiked to **793** (and **855** with `#4780`), pulling outage cache hit rate down from `50.5%` to `46.2%` and lowering completion from `33.3%` to `30.4%`.

The math explains why. For a 12k-token prompt at `15,981 tok/s`, pricing the cold prefill adds only **`~0.8 s`** to a non-sticky pod. Meanwhile, `queueWaitKVCacheThreshold: 0.95` jumps from **`0 s`** at `94%` KV to **`+20–200 s`** at `96%` KV. Whenever a sticky pod sat at `96%` KV and a non-sticky survivor briefly dipped to `90%` KV, the filter fired `load_override` and threw a 12k prompt onto an already-congested pod—evicting warm prefixes cached there.

Inspecting the 5-second per-pod KV trace for the `full` run showed that **752 of the 793 intra-outage overrides (94.8%)** fired when *every single* surviving pod was already at `≥ 85%` KV: **379 (47.8%)** straddled the 95% threshold (`min KV` between 85% and 94.9%), and **373 (47.0%)** occurred when all 4 surviving pods were already `≥ 95%` KV (queue-wait variance alone exceeding 5 s).

Adding `maxColdKVCacheUsage: 0.85` ([PR #5103](https://github.com/llm-d/llm-d-router/pull/5103)) matched that trace prediction almost to the decimal:

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/stopping-cascading-prefix-cache-overload/fig1-cold-target-guard-timeline.png" alt="Three-panel timeline comparing before (dashed) and after (solid) PR #5103 during a 4/8 pod outage with Flow Control OFF. Intra-outage load_overrides drop from 793 to 46 (-94.2%) for full and from 855 to 26 (-97.0%) for full plus #4780, while spillover onto empty 0%-KV replacement pods remains open at T_ready (496 to 549 overrides in 60s)." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 1: Before (dashed) vs. after (solid) PR #5103 (maxColdKVCacheUsage: 0.85) under a 4/8 pod outage with Flow Control OFF. During the outage, min(KV) stays at or above 85% and the guard blocks saturated-pod churn; at T_ready, fresh 0%-KV replacement pods immediately pass the guard.</figcaption>
</figure>

| Metric (4/8 outage, 14,400 reqs, FC OFF) | `backlog` | `full` | `full` + `#5103` | `full` + `#4780` | `full` + `#4780` + `#5103` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Intra-outage `load_override` (`T_kill..T_ready`) | `2` | `793` | **`46` (`−94.2%`)** | `855` | **`26` (`−97.0%`)** |
| Full-run `load_override` | `892` | `2,018` | `1,148` (`−43.1%`) | `1,812` | `1,015` (`−44.0%`) |
| Recovery (60 s) `load_override` | `500` | `524` | `549` | `501` | `496` |
| Outage / late-2m cache hit rate | `50.5% / 57.1%` | `46.2% / 51.6%` | **`50.5% / 56.7%`** | `54.3% / 59.3%` | `51.5%` / **`59.6%`** |
| Recovery (60 s) hit rate / completion | `36.0% / 29.6%` | `35.4% / 22.6%` | `36.4%` / **`32.9%`** | `39.9% / 41.1%` | **`43.2%`** / `32.6%` |
| Completed (`200 OK`) | `4,796` (`33.3%`) | `4,381` (`30.4%`) | `4,698` (`32.6%`) | `5,026` (`34.9%`) | `4,860` (`33.8%`) |
| Peak GPU waiting queue (`sum`) | `2,248` | `2,320` | `2,215` | `2,276` | `2,373` |

PR `#5103` cuts intra-outage overrides from **`793 → 46`** (17.2× lower) and **`855 → 26`** (32.9× lower), fully restoring `full`'s outage hit rate (`46.2% → 50.5%`), late-2m hit rate (`51.6% → 56.7%`), and recovery completion (`22.6% → 32.9%`). (We also verified in a separate 0-pod-deleted localized-hotspot test that `#5103` adds zero regression when quiet peers have headroom—preserving `ttftEstimate: full`'s **7.9×–12.7×** TTFT p99 reduction over `backlog`.)

Equally important is what routing **cannot** do. Once 4 empty replacement pods join at `0%` KV (`< 85%`), `#5103` intentionally allows spillover (`496–549` overrides in the first 60 s)—and with Flow Control OFF, *every single* routing configuration still finishes between **30.4% and 34.9%** `200 OK` with **2,215–2,373** queued requests on the GPUs. Pricing a cold prefill (`~0.8 s`) cannot outweigh `+30–200 s` of backlog already sitting on the surviving pods.

## Result 2: Breaking the Cascade with Flow Control and Admission

Turning on EPP Flow Control (`utilization-detector`: `Q=8, KV=0.85`)—and optionally layering `prefix-cache-aware-admitter` (`#3465`)—changes the picture completely. Showing both side by side answers the first question operators ask: whether Flow Control alone suffices when `HTTP 429` shedding is undesirable, or when the cache-aware admitter pays off.

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/stopping-cascading-prefix-cache-overload/fig2-flow-control-admitter-timeline.png" alt="Four-panel timeline comparing Flow Control OFF, Flow Control ON, and Flow Control ON plus prefix-cache-aware-admitter across a 720-second 4/8 pod outage. Flow Control ON restores 100% rolling completion by recovery and reaches 99.9% late-2m cache hit rate with peak GPU queue 195. Adding the admitter keeps peak GPU queue at 9, outage cache hit rate above 80.4% (avg 84.8%), zero load_overrides, and zero timeouts." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 2: 4/8 pod outage timeline (20 QPS × 720 s). Flow Control bounds vLLM waiting queues and restores full completion; adding prefix-cache-aware-admitter holds outage cache hit rate ≥ 80.4% with zero timeouts and zero load_overrides. (Note: Flow Control ON phase counts 45 / 41 / 30 omit 10 overrides landing across 5 s Prometheus scrape boundaries; exact cumulative deltas are 46 outage / 50 recovery / 30 post = 126 total.)</figcaption>
</figure>

*Note on build alignment:* `FC ON` and `FC ON + Admitter` ran on `llm-d-router` `main` (with `full` and `#4780` enabled) right before PR `#5103` merged—`FC ON + Admitter` already recorded `0` `load_override`s—while `#5103` itself is directly validated in Result 1.

| Metric (4/8 outage, 14,400 reqs) | FC OFF (`full` + `#4780` + `#5103`) | FC ON (`full` + `#4780`) | FC ON + Admitter (`#3465`, `priority < 0`) |
| :--- | :---: | :---: | :---: |
| Completed (`200 OK`) | `4,860` (`33.8%`) | **`12,993` (`90.2%`)** | **`13,170` (`91.5%`)** |
| `120 s` timeouts / `HTTP 429` / resets\* | `9,528` / `0` / `12` | `1,388` / **`0`** / `19` | **`0`** / `1,195` / `35` |
| Full-run TTFT `p50 / p90` | `0.16 / 67.0 s` | **`0.15 s`** / `69.1 s` | **`0.33 / 0.71 s`** |
| Recovery (60 s) OK / TTFT `p50 / p90` | `32.6%` / `38.5 / 66.9 s` | **`100.0%`** / `58.3 / 70.2 s` | **`100.0%`** / **`0.44 / 0.87 s`** |
| Full-run `load_override` | `1,015` | `126` (bounded) | **`0`** |
| Cache hit rate (outage / 60 s rec / late 2m) | `51.5% / 43.2% / 59.6%` | `61.0% / 82.4%` / **`99.9%`** | **`84.8% / 85.6%`** / `93.1%` |
| Peak GPU waiting queue (`sum`) | `2,373` | `195` | **`9`** |

*\*Resets are in-flight streams aborted when the 4 pods were force-deleted (`ClientPayloadError`, plus 1 `HTTP 503` on FC ON).*

Both Flow Control configurations also improved on our earlier `ttftEstimate: backlog` reproduction runs on `#4042` (note that the newer `main` runs also enable `#4780` alongside `ttftEstimate: full`, so the comparison reflects both together rather than a single-variable ablation):

- **Flow Control ON (no shedding):** Holding excess demand in EPP memory lifts completion from `33.8%` to **`90.2%`** with **0 `HTTP 429`s** and drains GPU queues back to `0` by `~500 s` (peak `195` vs. `2,373`). Compared to our earlier `backlog` + Flow Control run (`87.5%` OK, `1,775` timeouts, `35.10 s` TTFT p50, `93.7%` late-2m hit rate), once Flow Control prevented storms, `full` triggered a small, bounded batch of post-recovery `load_override`s (`126` total vs. `0` post-recovery under `backlog`) that rebalanced hot prefixes onto the 4 empty replacement pods instead of leaving survivors pinned near 99% KV—cutting timeouts by **22%**, dropping median TTFT **228×** (`35.10 s → 0.15 s`), and pushing late-2m cache hit rate to **`99.9%`**. The trade-off: cold misses targeting the 4 dead pods still enter surviving pods during the outage, causing `1,388` timeouts and a `69.1 s` TTFT p90 while the EPP queue drains.
- **Flow Control ON + `prefix-cache-aware-admitter` (`#3465`):** By fast-failing cold `priority < 0` misses with `HTTP 429` once saturation hits `0.85`, the cluster completes **`91.5%`** of requests with **0 timeouts**, **0 `load_override`s**, a peak GPU waiting queue of **9**, and outage cache hit rate kept at **`84.8%`** (minimum `80.4%`). Full-run TTFT p90 drops to **`0.71 s`** (**3.1×** lower than our earlier `backlog` + admitter run's `2.22 s`), and the 60 s recovery window hits **`100.0%` OK** at `0.44 s / 0.87 s` TTFT p50/p90.

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/stopping-cascading-prefix-cache-overload/fig3-outage-summary.png" alt="Three-panel summary bar chart for the 4/8 pod outage on 16x H200. Panel A: full-run completion jumps from 33.8% (FC OFF) to 90.2% (FC ON) and 91.5% (FC ON + Admitter), and late-2m cache hit rate rises from 59.6% to 99.9% and 93.1%. Panel B: intra-outage load_override drops 793 to 46 (-94.2%) and 855 to 26 (-97.0%) with PR #5103. Panel C: peak GPU waiting queue drops from 2,373 (9,528 timeouts) to 195 (1,388 timeouts) to 9 (0 timeouts)." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 3: Summary of the 4/8 pod outage across all layers on 16× H200. Panel A compares completion and late-2m cache hit rate; Panel B isolates PR #5103's cold-target guard under Flow Control OFF; Panel C shows peak GPU waiting queue and timeout counts.</figcaption>
</figure>

## Try It Yourself

To make this setup easy to deploy and test without a 16-GPU cluster, we added **Use Case 3: Prefix-Cache Cascade Protection** to the [Flow Control guide](https://github.com/llm-d/llm-d/tree/main/guides/flow-control). Here is the core `EndpointPickerConfig` excerpt:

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
  # Recommended for fleet-wide outages (requires allow-experimental-plugins: true):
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
      # Uses llm-d-router defaults: ttftEstimate=full,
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

We also verified the guide's lightweight 2-replica (4 × H200) crash-and-recovery walkthrough end to end—confirming Flow Control buffering during a 1-of-2 pod kill (peak queue depth `20` on 30 requests in a fresh cold-prefix outage, `52` on 60 requests even when both prefixes were already warm), clean post-recovery drain (`60/60` `200 OK`, `60` `sticky`, `0` `load_override`), and selective `HTTP 429` shedding on cold `best-effort-traffic` requests (`15/15` warm `200 OK`, `5` cold `429` once saturation crossed `0.85`).

## Get Involved with llm-d

- **Explore the code** → Browse our [GitHub organization](https://github.com/llm-d) and join [SIG Router](/community/sigs#sig-router-formerly-inference-scheduler)
- **Join our Slack** → [Get your invite](/slack) and talk with the maintainers and contributors
- **Attend community calls** → Add our [public calendar](https://red.ht/llm-d-public-calendar) (Wednesdays 12:30pm ET)
- **Read the docs** → Visit the [community page](/community) and the [Flow Control architecture docs](https://llm-d.ai/docs/architecture/router/flow-control)
