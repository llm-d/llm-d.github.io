---
title: "Session Admission and KV Hints for a Stable Agentic Fleet in llm-d"
description: "Agents pause and come back with long contexts. We let the llm-d router decide which sessions run and which KV the engines keep, and measured the effect on six B200 engines."
slug: kv-hints-agentic-stability
date: 2026-12-17T09:00
authors:
  - kaushikmitra
tags: [blog, kv-cache, scheduling, agentic-inference]
---

# Session Admission and KV Hints for a Stable Agentic Fleet in llm-d

This post shares our hypotheses, our experiment design and our early results on keeping an agentic fleet stable under load. The work is a proof of concept. It is not merged in llm-d. If you want to help design and build it, join us in [SIG Agentic Inference](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-agentic-inference) and [SIG Router](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-router-formerly-inference-scheduler).

Agents pause and come back with long contexts. If the engine has evicted a session's KV cache by then, it must compute that context again. On a busy fleet this feeds on itself. Recompute slows the engines, queues grow, and throughput collapses.

Our hypothesis is that the router can help, because it sees sessions and the engine does not. We let the llm-d router do two things:

- **Limit how many sessions run at once.**
- **Tell the engines which KV to keep.**

We tested this on six engines by replaying recorded coding-agent sessions. These are the early results.

- **Plain LRU eviction has a cliff.** On the first seed, throughput held up to 270 active developers. At 360 it had fallen by more than 60%.
- **Limiting sessions removed most of the cliff.** At 360 developers, the router's ThunderAgent plugin delivered 2.4 to 3.0 times the throughput of LRU.
- **Hints added to it.** ThunderAgent with CPU and GPU hints beat ThunderAgent alone in all four runs where we tested both. The gain was 8% to 19%.
- **ThunderAgent trades tail latency for stability.** It kept the median time to first token near 1 s at 360 developers. But the slowest 1% of turns waited 9 to 24 minutes. Hints cut that to 3 to 14 minutes.

You can also write your own policy. The last section shows how.

<!-- truncate -->

## Why agents are hard on the KV cache

An agent session resends its whole history on every turn. In our replay the median prompt was about 106,000 tokens. Only about 250 of those were new. The rest is cheap if the KV is still cached, and expensive if it is not.

Sessions also pause. Most pauses are short tool calls. Some are long, because the agent is waiting for a person.

| The turn ended with | Share of turns | Median time to next turn | Not back within 10 minutes, or ever |
|---|---|---|---|
| A tool call | 86% | 0.3 s | 0.4% |
| A final answer or a question to the user | 14% | 67 s | 19% |

The engine cannot see any of this. vLLM evicts the KV that was used least recently. It does not know whether a block belongs to a session that will return in a second or to a request that will never return.

None of this is specific to coding. Any agent with long contexts, pauses, and more sessions than the cache can hold should have the same problem. We have only tested coding agents.

## Three levers

**Session admission.** The experimental [ThunderAgent plugin](https://github.com/llm-d/llm-d-router/tree/main/pkg/epp/framework/plugins/thunderagent) in the llm-d router is based on the [ThunderAgent paper](https://arxiv.org/abs/2602.13692). It tracks how much KV each session needs. When an engine is full, it holds some sessions in the router until there is room. It also keeps each session on the engine that has its KV. It uses the router's flow control to hold requests. Plain flow control holds requests when the engines report that they are busy. ThunderAgent decides by session, from how much KV each one needs.

**CPU hints.** vLLM can copy KV to CPU memory. After each turn, the router sends a `cpu.retain` hint for that session. The hint is a 10-minute lease. It asks the engine to evict other KV first. Requests that do not belong to a session get no lease.

**GPU hints.** The `vllm.set_priority` hint does a similar job in GPU memory. It marks session KV as more important, so the engine evicts other KV first.

## How we tested

| | |
|---|---|
| Model | Qwen3-Coder-480B-A35B, FP8 |
| Fleet | 6 vLLM engines, 8 NVIDIA B200 GPUs each |
| Cache per engine | 3.3M tokens in GPU memory, 4.0M tokens in CPU memory (1 TB) |
| Baseline routing | llm-d, with precise prefix-cache and token-load awareness |
| Workload | [TraceLab](https://github.com/uw-syfi/TraceLab) sessions from Claude Code and Codex |
| Background load | One unrelated request for every four session turns, 60,000 tokens in and 500 out |
| Run length | 90 minutes, with the first 30 discarded |

- **Load** is the average number of developers active at once across the whole fleet.
- **LRU is not a weak baseline.** It already has CPU offload and cache-aware routing.
- **The replay waits for answers.** Each session sends its next turn only after it receives the previous answer and the recorded pause has passed.
- **The text is synthetic.** TraceLab publishes no prompt text. We send made-up tokens with the recorded lengths and prefix reuse.
- **We chose the background load.** It stands for traffic that no cache can help. It accounts for most of the tokens the engines compute, so it limits what any hint can gain.
- **A seed** picks which recorded sessions run and when they start. We ran two seeds.
- **Seeds are not equal.** Two seeds at the same load differed by as much as 29% in the work they offer. We compare arms only on the same seed and load.
- **We dropped the longest sessions.** A session was left out if any of its prompts was longer than 253,952 tokens, so that every prompt fits the model's context.
- **We reuse recorded work.** The recording has 52 developers, and our tests need up to 360 active at once. So we pick stretches of recorded work at random, and the same stretch can run more than once. Each copy gets its own session and its own text, so copies share no cache.

## Results

![Throughput against load for LRU, CPU hints, CPU and GPU hints, ThunderAgent, and ThunderAgent with both hints](../static/img/blogs/kv-hints-agentic-stability/throughput-vs-load.png)

*Session turns completed per second, per engine. Minutes 30 to 90. Higher is better. Each point is one run. Compare arms inside a panel, not across panels.*

### Below the cliff, hints save work but do not add throughput

At 240 and 270 developers, the fleet keeps up with or without hints. Throughput is set by how fast the agents send work. CPU hints gained 1% to 6% in the three paired runs at these loads. On the first seed they cut avoidable recompute by 55% and 60%. Total compute fell by only about 10%, because most computed tokens are new text.

### At 300 developers, the arms separate

| Arm | First seed, turns/s per engine | vs LRU | Second seed, turns/s per engine | vs LRU |
|---|---|---|---|---|
| LRU, no hints | 0.468 | | 0.268 | |
| GPU hints | 0.489 | +4% | not run | |
| CPU hints | 0.508 | +8% | 0.423 | 1.6x |
| ThunderAgent | 0.537 | +15% | 0.611 | 2.3x |
| CPU and GPU hints | 0.541 | +16% | 0.719 | 2.7x |
| ThunderAgent + CPU hints | 0.567 | +21% | not run | |
| **ThunderAgent + CPU and GPU hints** | **0.578** | **+23%** | **0.730** | **2.7x** |

The two seeds tell the same story at different strengths. On the first seed, LRU was just past its peak, and the gaps are modest. Treat gaps under about 10% there as noise. On the second seed, the same load label offered more work. LRU had already collapsed, and the gaps are large.

The order of the arms is the same on both seeds. ThunderAgent with both hints was 8% above ThunderAgent alone on the first seed and 19% above it on the second.

CPU and GPU hints without ThunderAgent did as well as ThunderAgent at this load. They matched it on the first seed. On the second seed they were 18% above it and within 2% of ThunderAgent with both hints.

Time to first token (TTFT) shows the same split.

| Arm | First seed, TTFT p50 / p90 | Second seed, TTFT p50 / p90 |
|---|---|---|
| LRU, no hints | 1.15 s / 29 s | 44 s / 237 s |
| CPU hints | 0.79 s / 19 s | 24 s / 62 s |
| CPU and GPU hints | 0.56 s / 5.3 s | 0.36 s / 2.6 s |
| ThunderAgent | 0.50 s / 5.6 s | 0.72 s / 9.4 s |
| ThunderAgent + CPU and GPU hints | 0.47 s / 3.1 s | 0.39 s / 2.9 s |

### What happens to the cache during a run

The chart below follows one load through a full run. It shows where the engines got their prompt tokens. This is 300 developers on the second seed, with one run per arm.

![Share of prompt tokens read from cache over time, for LRU, CPU hints, CPU and GPU hints, ThunderAgent, and ThunderAgent with both hints](../static/img/blogs/kv-hints-agentic-stability/cache-over-time.png)

*Share of prompt tokens read from cache, in a 5-minute rolling window, across the six engines. The rest were computed.*

All five arms look alike for the first 35 minutes. Between 75% and 85% of prompt tokens come from cache, almost all of it in GPU memory. Then they split.

- **LRU.** At about minute 40, running requests fill 95% of GPU memory. Idle sessions no longer keep their KV there. A few minutes later, under 1% of prompt tokens come from GPU memory. The CPU copy takes over for a while, and then it is evicted too. From minute 65, the engines compute every prompt token.
- **CPU hints.** GPU memory fills the same way, a few minutes later. The CPU copy holds. About half of all prompt tokens still come from it at the end of the run.
- **CPU and GPU hints.** GPU memory does not fill at this load. Running requests use about 70% of it. Between 80% and 86% of prompt tokens come from cache until minute 85. In the last five minutes the share from GPU memory drops to 53%.
- **ThunderAgent.** GPU memory never fills, because fewer sessions run at once. Running requests use about 80% of it. Between 68% and 79% of prompt tokens come from cache after the warm-up.
- **ThunderAgent with both hints.** Running requests use about 65% of GPU memory. Between 80% and 86% of prompt tokens come from cache.

So the levers protect different copies. Leases keep the CPU copy when GPU memory is lost. ThunderAgent keeps GPU memory from being lost. At this load, GPU hints did that too.

### At 360 developers, LRU has collapsed

| Arm | Turns/s per engine, seed 1 / seed 2 | Average |
|---|---|---|
| LRU, no hints | 0.211 / 0.179 | 0.195 |
| CPU hints | 0.335 / 0.298 | 0.317 |
| CPU and GPU hints | 0.322 / 0.294 | 0.308 |
| ThunderAgent | 0.497 / 0.543 | 0.520 |
| ThunderAgent + CPU hints | 0.543 / 0.493 | 0.518 |
| ThunderAgent + CPU and GPU hints | 0.560 / 0.587 | 0.574 |

Hints alone soften the collapse. They do not prevent it. With CPU and GPU hints and no ThunderAgent, throughput was the same as with CPU hints alone. The median TTFT was 46 s on one seed and 181 s on the other. By minute 20 of the second-seed run, almost no prompt tokens came from GPU memory.

ThunderAgent does most of the work here. Adding CPU hints to it gained 9% on one seed and lost 9% on the other. Adding both hints gained 13% and 8%.

So hints have a load limit. Below it, they can stand in for session admission. Above it, the engines need fewer sessions running at once, and only the router can do that.

ThunderAgent has a cost. It keeps the engines healthy by making some sessions wait. At 360 developers, the slowest 1% of its turns waited more than 9 minutes on one seed and more than 24 on the other. With both hints, that fell to a little over 3 minutes and to about 14 minutes.

![Median, 90th and 99th percentile time to first token at 360 developers, for LRU, CPU and GPU hints, ThunderAgent, and ThunderAgent with both hints](../static/img/blogs/kv-hints-agentic-stability/ttft-tail.png)

*Time to first token at 360 developers, on a log scale. Minutes 30 to 90. Each row is one run. A turn still waiting when the run ended counts at the wait it had reached.*

## What did not help much

**GPU hints alone.** They gained 4% at 300 developers on the first seed, which is within noise. They were more useful next to CPU hints. On the second seed at 300, CPU and GPU hints reached 0.719 turns per second per engine, against 0.423 for CPU hints alone. We did not run GPU hints alone on that seed.

**Dropping leases early.** With a fixed lease, 58% of the lease time went to sessions that did not come back before it ran out. So we tried ending leases sooner.

| Policy, 300 developers | Turns/s per engine |
|---|---|
| Fixed 10-minute lease | 0.508 |
| Also drop the lease when the session ends | 0.516 |
| Also drop it at the start of a pause longer than 10 minutes | 0.527 |

Both gains are within noise. The last policy is also a best case, because our replay knows how long each pause will be. A real agent does not.

## Try your own policy

We built the hints on a prototype of the [KV placement framework](https://github.com/llm-d/llm-d-router/pull/5206) proposed for the llm-d router. A policy says what should happen to a session's KV. An executor turns that into hints for the engine. The policy never talks to the engine.

A policy is a small Go plugin with one main method. This is the core of the lease policy we tested, slightly shortened:

```go
// Called once per request, after the router has picked an engine.
func (p *SessionRetention) Decide(_ context.Context, _ Trigger, s Snapshot) []Intent {
	if s.Session == "" {
		return nil // not part of a session, so no lease
	}
	return []Intent{{Action: ActionRetain, Lease: s.Session, TTL: p.ttl}}
}
```

You then name it in the router config:

```yaml
- type: session-retention-policy
  parameters: {ttl: 10m}
- type: kv-executor
  parameters: {policies: [session-retention-policy], tier: all} # cpu, gpu or all
```

A policy can also react when an agent reports that a session has paused or ended. Some ideas we have not tried:

- Drop the lease when the agent starts waiting for a person.
- Set the lease length from how long each tool usually takes.
- Give longer leases to sessions that cost more to recompute.

A policy is not limited to leases. We added an option that drops the KV of a request with no session as soon as it finishes, so it does not take cache space from sessions. We have not measured it.

Engines take hints only on a request today. So a hint about a paused session waits for the next request to that engine. Both vLLM ([#57103](https://github.com/vllm-project/vllm/issues/57103)) and SGLang ([#45189](https://github.com/sgl-project/sglang/issues/45189)) have open proposals for hints that arrive with no request. The prototype can also send hints straight to a tier that has its own endpoint, such as a cache daemon on the node. A session event can then act at once. For example, it can ask that tier to fetch a session's KV when the session resumes. We have tested this path only against a fake tier.

The prototype plugin is on [this branch](https://github.com/kaushikmitr/llm-d-inference-scheduler/tree/kv-placement-poc/pkg/epp/framework/plugins/requesthandling/kvplacement). It is not merged. The replay client is not public yet.

## Limits

- **One model, one workload, one fleet size.** Other agents may behave differently.
- **Two seeds, and not every arm on both.** Every point is one run. We did not run LRU at 270 developers on the second seed, so we cannot say where its peak is there.
- **The load label is rough.** Seeds at the same label differ in offered work, so only same-seed comparisons are fair.
- **No plain flow control arm.** We did not test the router's flow control without ThunderAgent.
- **One background mix.** We chose the share and size of the background requests, and we did not vary them. A different mix could raise or lower the gain from hints.
- **Not all of it is released.** The engines carried two open vLLM changes: [#68333](https://github.com/vllm-project/vllm/pull/68333), which accepts hints over HTTP, and [#38514](https://github.com/vllm-project/vllm/pull/38514), which adds GPU priorities. The second was installed for the runs with GPU hints and for the later second-seed runs at 300 developers. The placement plugins are a prototype.
- **A few requests failed.** The runs with GPU hints at 300 and 360 developers had at most 7 failures each, out of more than 17,000 requests. Most were dropped connections.

## What is next

We want to load a session's KV back into GPU memory before its next turn arrives. A first test on one idle engine suggests that this gain is small next to keeping the KV at all. With a 105,000-token context, the first token of the next turn took 0.13 s when the KV was still in GPU memory. It took 0.27 s when the KV was loaded from CPU memory on arrival, and 3.85 s when it was computed again. A one-token warm-up request sent ahead of the turn brought it back to 0.13 s. Under load the gap may be larger.

We also want to test other kinds of agents. Multi-agent workloads are one case. There, an agent's KV sits idle while other agents run. [CacheScout](https://arxiv.org/abs/2608.14624) learns when each agent will return and ranks KV by that, inside the engine. We have not tested a learned policy like that on GPUs. These are early results from one model and one workload. The design is still open. Join [SIG Agentic Inference](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-agentic-inference) or [SIG Router](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-router-formerly-inference-scheduler) to help shape it. You can also try a policy on your own traffic and comment on the [framework proposal](https://github.com/llm-d/llm-d-router/pull/5206).

## Acknowledgements

This work builds on the ThunderAgent authors' research, the TraceLab dataset from the University of Washington, and the vLLM contributors behind the KV hint changes. **[PENDING: names and reviewers.]**
