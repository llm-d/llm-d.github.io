---
title: "Know Where Your Adapters Live: Residency-Aware LoRA Routing in llm-d"
description: "The lora-residency-scorer keeps a router-side estimate of which LoRA adapters each vLLM pod holds on GPU and in its CPU cache, and routes each request to the pod where serving its adapter costs the least, evictions included. On 4 x H100 it had lower LoRA TTFT and fewer adapter loads than the existing lora-affinity-scorer in every paired comparison, at unchanged throughput."
slug: lora-residency-aware-routing
date: 2026-12-16T09:00

authors:
  - assertantawi
  - michaelkalantar
  - vishakharamani

tags: [blog, scheduling, inference, vllm]
---


# Know Where Your Adapters Live: Residency-Aware LoRA Routing in llm-d

*A router-side model of vLLM's adapter caches, and what it buys when adapters outnumber GPU slots*

Serving many LoRA adapters on one base model is one of the cheapest ways to run many specialized
models: one copy of the base weights, and a few tens to hundreds of megabytes per adapter. vLLM
makes this practical by keeping a small number of adapters active on the GPU (`--max-loras`), a
larger number in CPU memory (`--max-cpu-loras`), and loading the rest from storage on demand.
The price is paid on a miss. A request whose adapter is not on the GPU waits for it to be copied
from CPU memory, or loaded from storage, and the load may evict an adapter that the next request
needs.

Which pod a request lands on decides whether it hits or misses. llm-d's router already has a LoRA
scorer, `lora-affinity-scorer`, which prefers pods where the adapter is currently running. This
post introduces a second one, **`lora-residency-scorer`**, that goes further: it estimates where
each adapter *resides*, on GPU, in the CPU cache, or nowhere, and prices each candidate pod by the
cost of serving the request there, including the cost of whatever the load would evict.

:::tip[Key takeaways]

On 4 x H100 with vLLM v0.31.0, Llama-3.1-8B-Instruct and 32 adapters behind 4 GPU slots per pod,
`lora-residency-scorer` beat both a profile with no LoRA scorer and `lora-affinity-scorer` (at two
weights) on p99 LoRA TTFT, mean LoRA TTFT and adapter loads from storage in **all 54 paired
comparisons, in 3 of 3 seeds**. Past the latency knee (12 req/s) it cut mean LoRA TTFT **4.0-9.2x**
and p99 **2.2-3.8x** against `lora-affinity-scorer`, across both CPU cache sizes; with a 16-adapter
CPU cache it did **4.4-5.2x fewer** loads from storage at 2 and 8 req/s. Throughput was unchanged:
every arm kept up with the offered load. At 2 req/s, where a since-fixed bug in
`lora-affinity-scorer` showed, we reran that comparison on llm-d-router v1.1.0, and the result held.

:::

It is not a universal win. When all adapters fit in the GPU slots there is nothing to estimate,
and `lora-affinity-scorer` is the simpler choice. We did not benchmark that case; the guidance
below on choosing between the two scorers covers it.

<!-- truncate -->

## The Gap: Running Is Not Resident

vLLM tracks adapters in two nested LRU caches:

- up to `max_loras` adapters **on GPU**, where a request can use them immediately;
- up to `max_cpu_loras` adapters **in CPU memory**, one copy away from the GPU;
- everything else **on storage**, a full load away.

The costs are very different. On an idle H100 pod with our test adapters:

![Bar chart: load from storage to CPU takes 52, 95, 181 and 336 ms for ranks 8, 16, 32 and 64; the CPU-to-GPU copy takes 9-12 ms at every rank](/img/blogs/lora-residency-aware-routing/fig1-adapter-miss-cost.png)

<small>*__FIGURE 1__: Cost of an adapter miss on an idle H100 pod, by adapter rank: a load from storage into the CPU cache, and a copy from the CPU cache to the GPU.*</small>

A load from storage grows with adapter size (about 1 GB/s here); the copy is about 10 ms at every
rank. And a miss rarely costs just one load: when a pod's GPU slots are full, the loaded adapter
demotes the least recently used idle one, and when the CPU cache is full, one is dropped to
storage, to be loaded again by the next request that needs it.

To avoid misses, the router has to know which adapters each pod holds. What vLLM exposes is
`vllm:lora_requests_info`, whose labels list the adapters of the requests that are **running or
waiting** on the pod, plus `max_lora`, the number of GPU slots. llm-d scrapes these into each
endpoint's `ActiveModels`, `WaitingModels` and `MaxActiveModels`.

That signal describes activity, not residency. An adapter whose last request finished a second
ago is still on the GPU, but it is gone from the labels. An adapter evicted to the CPU cache looks
exactly like one never loaded. `lora-affinity-scorer` scores from this signal alone, and it is
stateless: 1.0 if the adapter is running on the pod, 0.8 if the pod has fewer active adapters than
`max_lora` (or has not reported `max_lora` yet), and 0.0 otherwise.

This works well when every adapter fits on every pod, or when traffic per adapter is high enough
that it is almost always running somewhere. It breaks down in the case that makes multi-LoRA
serving attractive: **many more adapters than GPU slots**, with a skewed popularity. There, most
adapters are idle most of the time, so the scorer cannot tell the pod that served an adapter a
moment ago (a hit) from a pod that never saw it (a load from storage), nor a pod holding it in
the CPU cache (a 10 ms copy) from one that would have to read it from disk. And a 0.8 for "a free
slot" says nothing about *which* adapter the load would push out, or how soon it will be needed
again.

## How `lora-residency-scorer` Works

The scorer keeps, per pod, an estimate of vLLM's two caches and prices each candidate in units of
one load from storage.

![Three candidate pods for a request for adapter X: pod A has X on GPU, cost 0, score 1.0; pod B has X in its CPU cache and activating it demotes a cold adapter, cost 0.2 plus a small eviction term; pod C does not have X and loading it demotes a hot adapter, cost 1.0 plus a large eviction term, score 0.0](/img/blogs/lora-residency-aware-routing/fig2-cost-model.png)

<small>*__FIGURE 2__: How `lora-residency-scorer` prices three candidate pods for one request: the tier cost of bringing the adapter to the GPU, plus the cost of what the load would evict.*</small>

### Estimating residency from what the router sees

The estimate mirrors vLLM's two LRU tiers and is built only from events the router already
observes for the requests it routes:

- **Routed:** the request is pending on the pod. Nothing moves yet, because vLLM can leave a
  waiting request queued while its adapter does not fit.
- **Started** (first successful response chunk): the adapter executed on the pod, so it is on the
  GPU and becomes most recently used.
- **Finished:** a started request touches the adapter again; one that never started leaves no
  trace.

The scraped `max_lora` sets the pod's GPU slot count. `ActiveModels` is used only to keep adapters
that are running or queued from being picked as eviction victims, and to tell when every slot is
busy; it is never taken as evidence that an adapter is loaded. A pod that is deleted or replaced
starts empty.

### Pricing a placement

For each candidate pod:

```text
cost = 0                                          adapter on GPU
cost = tierCost                                   otherwise, where tierCost is
         pendingCost (0.1)                          a request for it is already loading here
         copyCost    (0.2)                          adapter only in the CPU cache
         loadCost    (1.0)                          adapter absent
     + blockedCost   (1.0)                        if every GPU slot is running or queued
     + evictionWeight x  share(victim) x  cost of bringing the victim back
```

The victims follow vLLM's own load order: an absent adapter is first loaded into the CPU cache,
dropping that cache's oldest idle entry to storage, then activated, demoting the oldest idle GPU
adapter to the CPU cache. **`share(victim)`** is the victim's fraction of recent requests, an
exponentially decaying rate with a 60 s half-life. Evicting an adapter nobody has asked for
recently is nearly free; evicting the hottest adapter is not.

Costs are min-max normalized across the candidates, so the cheapest pod scores 1.0 and the
costliest 0.0. Base-model requests score every pod equally, leaving the decision to the other
scorers in the profile.

## Experimental Setup

- **Hardware and engine:** 4 x H100-80GB on OpenShift, one vLLM v0.31.0 replica per GPU,
  `--max-loras 4 --max-lora-rank 64`, and `--max-cpu-loras` 4 or 16.
- **Model and adapters:** Llama-3.1-8B-Instruct, with 32 synthetic all-linear float16 adapters at
  ranks 8, 16, 32 and 64.
- **Router:** the llm-d router EPP from the `llm-d-router-standalone` chart. Every arm uses the
  same profile, `queue-scorer` 2, `kv-cache-utilization-scorer` 2 and `prefix-cache-scorer` 3, and
  differs only in its LoRA scorer:
  - **no LoRA scorer;**
  - **lora-affinity w2 / w6:** `lora-affinity-scorer` at weight 2 and at weight 6;
  - **lora-residency w4:** `lora-residency-scorer` at weight 4.
- **Workload:** open-loop Poisson arrivals. Each request picks an adapter from a Zipf(1.0)
  popularity over the 32 adapters, with 20% going to the base model. Every request decodes exactly
  256 tokens, so arms do the same decode work. Runs are paired: within a seed, every arm sees the
  same requests at the same times, from restarted vLLM pods and a restarted EPP.
- **Grid:** 4 arms x 2 CPU-cache sizes x 3 rates (2, 8 and 12 req/s) x 3 seeds, 72 runs of about
  180 s of arrivals each.

A rate sweep placed the three rates relative to `lora-affinity-scorer`'s latency knee: 2 req/s is
healthy (p99 LoRA TTFT 0.8 s), 8 req/s is at the knee (3.5 s) and 12 req/s is past it (14 s).

In the figures below, each line is the mean over 3 seeds and the faint points are the individual
seeds.

## Results

### Latency

![Mean LoRA TTFT against offered load, log scale, for CPU cache 4 and 16. lora-residency is lowest at every point; at 12 req/s it is 0.36 s and 0.27 s, against 2.4-3.2 s and 1.1-2.5 s for lora-affinity](/img/blogs/lora-residency-aware-routing/fig3-ttft-mean.png)

<small>*__FIGURE 3__: Mean LoRA TTFT against offered load, with a 4-adapter and a 16-adapter CPU cache (log scale). Lines are the mean over 3 seeds; faint points are individual seeds.*</small>

![p99 LoRA TTFT against offered load, log scale, for CPU cache 4 and 16. lora-residency is lowest at every point; at 8 req/s with CPU cache 16 it is 0.58 s against 2.8 s for lora-affinity](/img/blogs/lora-residency-aware-routing/fig4-ttft-p99.png)

<small>*__FIGURE 4__: p99 LoRA TTFT against offered load, with a 4-adapter and a 16-adapter CPU cache (log scale).*</small>

- **The lead grows with load.** Against `lora-affinity-scorer` at either weight, the mean is
  1.8-2.6x lower at 2 req/s, and 4.0-9.2x lower at 12 req/s.
- **The CPU cache matters most at the knee.** At 8 req/s with a 16-adapter CPU cache, p99 drops
  from 2.8 s to 0.58 s (4.8-4.9x); with a 4-adapter cache the same point improves 1.4-1.5x.
- **Raising `lora-affinity-scorer`'s weight helps, but not enough.** Weight 6 improves past the
  knee (mean 2.4 s from 3.2 s at CPU cache 4) and is mixed below it. `lora-residency-scorer` stays
  ahead of both weights at every point.

### Adapter loads

![Adapter loads from storage per run, log scale. With CPU cache 16, lora-residency does 20, 47 and 122 loads at 2, 8 and 12 req/s, against 87-381 for lora-affinity](/img/blogs/lora-residency-aware-routing/fig5-loads.png)

<small>*__FIGURE 5__: Adapter loads from storage per run, with a 4-adapter and a 16-adapter CPU cache (log scale).*</small>

With a 16-adapter CPU cache, `lora-residency-scorer` does 4.4-5.2x fewer loads from storage than
`lora-affinity-scorer` at 2 and 8 req/s. It also does the fewest CPU-to-GPU copies of any arm at
every point, so it is not trading loads for copies: it routes requests back to the pods that hold
their adapters, in either tier.

### Throughput

Every arm completed requests at the offered rate, within noise, at every point. The gains are in
latency and in work avoided, not in capacity.

### How sure are we?

All 54 comparisons (3 other arms x 3 metrics x 3 rates x 2 cache sizes) went the same way in each
of the 3 seeds. A replicate of one seed showed how much a single run moves: p99 by up to 1.4x, the
mean by 0.84-1.13x and the load count by 0.92-1.09x. Against that:

- the mean-TTFT and load wins are well clear of the noise everywhere (the smallest per-seed margins
  are 1.51x and 1.45x);
- at CPU cache 4, five of the six p99 wins at 2 and 8 req/s fall inside the replicate spread, so
  read those as direction only.

We cross-checked two points with llm-d-benchmark's inference-perf harness against the same
deployment, at 8 and 12 req/s with a 4-adapter CPU cache. The ordering held, and the
`lora-residency-scorer` numbers reproduced within noise.

The grid ran on an EPP built from the plugin's development tree. We reran the comparison
against `lora-affinity-scorer` (weight 2, 4-adapter CPU cache, all three rates, 3 seeds) on an
EPP built from the pull request itself: `lora-residency-scorer` again had the lowest p99 TTFT,
mean TTFT and loads in 3 of 3 seeds at every rate, by margins close to the grid's.

Finally, we reran the 2 req/s comparison against `lora-affinity-scorer` (both weights, both CPU
cache sizes, 3 seeds) on llm-d-router v1.1.0 as released, which fixes the idle-pod bug described
under Load Distribution. `lora-residency-scorer` again had the lowest p99 TTFT, mean TTFT and loads
in 3 of 3 seeds: mean TTFT 1.7-2.5x lower, and 2.0x fewer loads from storage with a 4-adapter CPU
cache and 4.8x fewer with a 16-adapter one. The p99 gains, 1.3-1.5x, are near the replicate
spread, so read them as direction only. The figures show the original grid.

## Load Distribution

Routing requests to where their adapters are concentrates load. The scorer has no load term of its
own, so only the queue and KV-cache scorers in the profile push back. Across the grid, its busiest
pod carried 1.16-1.46x the mean in-flight load (1.00 is perfectly even), against 1.02-1.08 with no
LoRA scorer. It never left a pod idle. Within its runs, the busiest pod had lower LoRA TTFT than the
other three on the mean at every point and on p99 at 5 of 6, consistent with that pod holding the
hot adapters. This compares pods within one arm; it does not show what the same requests would
have cost spread evenly.

`lora-affinity-scorer` balanced worst at low load: at 2 req/s, **one pod served no requests in 10
of its 12 runs**. The cause is the idle-pod case: vLLM v0.31.0 publishes `vllm:lora_requests_info`,
and with it `max_lora`, only after an engine step. A pod that has never served a request therefore
reports `MaxActiveModels` 0 and scores 0.0 on every LoRA request, and at low load the other scorers
cannot outweigh that. This was
[llm-d/llm-d-router#3361](https://github.com/llm-d/llm-d-router/issues/3361), and it is fixed in
v1.1.0 by [#3379](https://github.com/llm-d/llm-d-router/pull/3379): a pod that has not reported
`max_lora` now scores 0.8. The runs in the figures predate the fix. Rerun at 2 req/s on v1.1.0,
`lora-affinity-scorer` used all four pods (82-98 of about 360 requests each), yet its loads and
mean TTFT barely moved, and `lora-residency-scorer` kept its lead (see How sure are we?). At 8 and
12 req/s no pod was left idle in the original runs.
`lora-residency-scorer` treats a missing `max_lora` as "not reported yet" and assumes one GPU slot.

## A Note on Starvation

With few GPU slots, vLLM can starve a cold adapter: its scheduler skips a waiting request whose
adapter would exceed `max_loras`, so if hot adapters keep every slot busy on every pod, the cold
request waits ([llm-d/llm-d-router#709](https://github.com/llm-d/llm-d-router/issues/709)). We
checked that the scorer does not make this worse, in a separate, smaller study on the same rig:
`--max-loras 2`, two hot adapters taking 90% of LoRA traffic, 12 req/s, 3 seeds. It served each
adapter on one pod and removed the starvation (cold p99 about 0.2 s, against 7-8 s with no LoRA
scorer), including after a warm start and an EPP restart. `lora-affinity-scorer` also removed it,
with adapters spread over more pods (cold p99 0.35-1.8 s). When busy adapters outnumber the
slots, no choice of pod can help, and cold adapters starve under every scorer; that needs placement,
which is #709's subject.

## Using It

The plugin ships as alpha in [llm-d-router v1.1.0](https://github.com/llm-d/llm-d-router/releases/tag/v1.1.0)
and needs `--allow-experimental-plugins`:

```yaml
plugins:
  - type: lora-residency-scorer
    name: lora-residency
    parameters:
      baseModels: ["meta-llama/Llama-3.1-8B-Instruct"]
      maxCpuLoras: 16          # match the pods' --max-cpu-loras
schedulingProfiles:
  - name: default
    plugins:
      - pluginRef: lora-residency
        weight: 4
      # ... your queue / KV-cache / prefix scorers
```

`baseModels` is required, because a base-model request cannot be told apart from a request for a
cold adapter by the metrics alone. Configure one LoRA scorer, not both.

**Which one?**

- **`lora-affinity-scorer`:** adapters fit in the pods' GPU slots, or traffic reaches the pods
  through more than one path. It is stateless and reads only scraped metrics.
- **`lora-residency-scorer`:** many more adapters than GPU slots, so misses and evictions decide
  latency, and this EPP routes all traffic to the pods.

**Things to know:**

- **The estimate is never reconciled with the pods.** Requests that bypass this EPP, adapters
  loaded through vLLM's API, and evictions vLLM makes on its own are invisible to it. An EPP
  restart, or a new leader with several replicas, starts empty; in our restart test that cost
  nothing measurable, but the error from unseen traffic does not decay.
- **It does not consider load.** A hot adapter stays on its pod even if that pod runs past
  capacity, and queue-depth scorers may not notice, because vLLM grows its batch instead of
  queueing. Pair it with `running-requests-size-scorer` if that matters for your traffic.
- **The default costs are not tuned.** On our H100s a CPU-to-GPU copy cost 0.03-0.24 of a load from
  storage, falling with rank, against the default ratio of 0.2.

## Limits of This Study

- One model (Llama-3.1-8B-Instruct) on 4 x H100 with vLLM v0.31.0.
- One adapter population: 32 synthetic adapters at ranks 8-64, Zipf 1.0, 20% base-model traffic.
- Short synthetic prompts and a fixed 256-token decode, so input-length effects are not exercised.
- Our own load generator, cross-checked with inference-perf at two points.
- 3 seeds per cell.
- The full grid ran on a pre-merge build of the plugin; the build under review was rechecked at
  one cache size and one `lora-affinity-scorer` weight.
- The grid's `lora-affinity-scorer` runs predate the v1.1.0 idle-pod fix (#3379). Only the 2 req/s
  cell, where the bug showed, was rerun on v1.1.0; at 8 and 12 req/s no pod was left idle.
- Loads from storage may be partly served from the node's page cache, so the measured load cost is
  a lower bound.
- Concentration is untested past 12 req/s.

## What's Next

- **Grounding the estimate.** vLLM is adding gauges that report which adapters each engine holds,
  on GPU and in the CPU cache
  ([vllm-project/vllm#51433](https://github.com/vllm-project/vllm/pull/51433), under review).
  They would let this scorer correct its estimate against what the pods actually hold, and see
  traffic it did not route. Reconciling the two is tracked in
  [llm-d/llm-d-router#3558](https://github.com/llm-d/llm-d-router/issues/3558).
- **Placement.** Deciding how many pods a hot adapter should be on, and keeping a slot free for
  cold adapters, are placement questions. A placement filter that runs in front of this scorer is
  being designed on #709, against an independent benchmark. A placement controller that loads
  adapters ahead of demand would pair naturally with this scorer, provided it tells the scorer what
  it loaded.
- **More workloads.** Steeper popularity curves, real adapters, longer prompts and larger pools.

If you serve many adapters on llm-d, we'd like to hear how this behaves on your traffic. Find us in
[SIG Router](/community/sigs#sig-router-formerly-inference-scheduler) on the
[llm-d Slack](/slack), or on
[llm-d/llm-d-router#3391](https://github.com/llm-d/llm-d-router/issues/3391).

## Further Reading

- Plugin README:
  [`loraresidency/README.md` at v1.1.0](https://github.com/llm-d/llm-d-router/blob/v1.1.0/pkg/epp/framework/plugins/scheduling/scorer/loraresidency/README.md)
- Design discussion: [llm-d/llm-d-router#3391](https://github.com/llm-d/llm-d-router/issues/3391),
  [#3392](https://github.com/llm-d/llm-d-router/pull/3392)

## Get Involved with llm-d

The llm-d project thrives on community contributions, and there are many ways to get involved:

- **Explore the code** → Browse our [GitHub organization](https://github.com/llm-d) and dig into the projects powering this stack
- **Join our Slack** → [Get your invite](/slack) and connect with maintainers and contributors
- **Attend community calls** → All meetings are open! Add our [public calendar](https://red.ht/llm-d-public-calendar) and join the conversation
- **Follow project updates** → Stay current on [Twitter/X](https://twitter.com/_llm_d_), [Bluesky](https://bsky.app/profile/llm-d.ai), and [LinkedIn](https://www.linkedin.com/company/llm-d)
- **Watch demos and recordings** → Subscribe to the [llm-d YouTube channel](https://www.youtube.com/@llm-d-project) for community call recordings and feature walkthroughs
- **Read the docs** → Visit our [community page](/community) to find SIGs, contribution guides, and upcoming events
