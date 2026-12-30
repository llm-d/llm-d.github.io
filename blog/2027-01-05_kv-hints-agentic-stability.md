---
title: "ThunderAgent and KV Hints for a Stable Agentic Fleet in llm-d"
description: "Agents pause and come back with long contexts. We let the llm-d router decide which sessions run and which KV the engines keep, and measured the effect on six B200 engines."
slug: kv-hints-agentic-stability
date: 2027-01-05T09:00
authors:
  - kaushikmitra
  - hyunkyunmoon
  - animeshtrivedi
  - zetxqx
tags: [blog, kv-cache, scheduling, agentic-inference]
---

# ThunderAgent and KV Hints for a Stable Agentic Fleet in llm-d

This post shares our hypotheses, our experiment design and our early results on keeping an agentic fleet stable under load. The ThunderAgent plugin is in the llm-d router today as an experimental plugin. The KV hints are a proof of concept and are not merged. If you want to help design and build it, join us in [SIG Agentic Inference](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-agentic-inference) and [SIG Router](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-router-formerly-inference-scheduler).

Agents pause and come back with long contexts. If the engine has evicted a session's KV cache by then, it must compute that context again. On a busy fleet this feeds on itself. Recompute slows the engines, queues grow, and throughput collapses.

Our hypothesis is that the router can help, because it sees sessions and the engine does not. We let the llm-d router do two things:

- **Limit how many sessions run at once.**
- **Tell the engines which KV to keep.**

We tested this on six engines by replaying recorded coding-agent sessions. These are the early results.

- **Plain LRU eviction has a cliff.** Its throughput fell by 64% between 240 and 360 active developers.
- **ThunderAgent keeps the fleet stable.** This router plugin limits how many sessions run at once. At 360 developers it delivered 2.7 times the throughput of LRU, and the median time to first token was 1.2 s instead of 3.6 minutes.
- **The cost is tail latency.** ThunderAgent makes some sessions wait in the router until their engine has room. The slowest 1% of turns waited about 17 minutes, against 8 for LRU.
- **Adding KV hints improved both.** With CPU and GPU hints, ThunderAgent's throughput rose 8% to 19% across all four runs. At 360 developers, the wait of the slowest 1% fell to about 9 minutes.

You can also write your own policy. The section "Try your own policy" shows how.

<!-- truncate -->

## Why agents are hard on the KV cache

An agent session resends its whole history on every turn. In our replay the median prompt was about 106,000 tokens. Only about 250 of those were new. The rest is cheap if the KV is still cached, and expensive if it is not.

Sessions also pause. Most pauses are short tool calls. Some are long, because the agent is waiting for a person.

| The turn ended with | Share of turns | Median time to next turn | Not back within 10 minutes, or ever |
|---|---|---|---|
| A tool call | 86% | 0.3 s | 0.4% |
| A final answer or a question to the user | 14% | 67 s | 19% |

*Our analysis of the TraceLab sessions that we replay. The dataset is described below.*

The engine cannot see any of this. vLLM evicts the KV that was used least recently. It does not know whether a block belongs to a session that will return in a second or to a request that will never return.

None of this is specific to coding. Any agent with long contexts, pauses, and more sessions than the cache can hold should have the same problem. We have only tested coding agents.

## Three levers

**Session admission.** The experimental [ThunderAgent plugin](https://github.com/llm-d/llm-d-router/tree/main/pkg/epp/framework/plugins/thunderagent) in the llm-d router is based on the [ThunderAgent paper](https://arxiv.org/abs/2602.13692). It tracks how much KV each session needs. When an engine is full, it holds some sessions in the router until there is room. It also keeps each session on the engine that has its KV. It uses the router's flow control to hold requests. Plain flow control holds requests when the engines report that they are busy. ThunderAgent decides by session, from how much KV each one needs.

**CPU hints.** vLLM can copy KV to CPU memory. After each turn, the router sends a `cpu.retain` hint for that session. The hint is a 10-minute lease. It asks the engine to evict other KV first. Requests that do not belong to a session get no lease.

**GPU hints.** The `vllm.set_priority` hint does a similar job in GPU memory. It marks session KV as more important, so the engine evicts other KV first.

### How a hint reaches the engine

A hint rides on the session's own request. The router adds a `kv_hints` field to the request body before it forwards the request. The engine applies the hint to that request's KV. The client sends nothing extra, apart from a session header.

This is the field for one turn with both hints, shortened:

```json
"kv_hints": {
  "protocol_version": "0.1",
  "actions": [
    {"action_type": "cpu.retain",
     "payload": {"lease_id": "<session>", "ttl_s": 600}},
    {"action_type": "vllm.set_priority",
     "payload": {"location": "GPU", "priority": 50, "ttl_unit": "ms", "ttl_value": 600000}}
  ]
}
```

Every turn renews the lease, so an active session never loses it.

We chose 10 minutes from the pause table above. About 97% of turns are followed by the next turn within 10 minutes. We did not tune this value. A good value depends on how your agents pause and on how much cache you have. A longer lease protects more paused sessions, and it leaves less room for everything else.

## How we tested

| | |
|---|---|
| Model | Qwen3-Coder-480B-A35B, FP8 |
| Fleet | 6 vLLM engines, 8 NVIDIA B200 GPUs each |
| Cache per engine | 3.3M tokens in GPU memory, 4.0M tokens in CPU memory (1 TB) |
| Baseline routing | llm-d, with precise prefix-cache and token-load awareness |
| Flow control | Off in the LRU and hint-only arms. On in the ThunderAgent arms, with ThunderAgent as the saturation detector and the fairness policy. |
| Workload | [TraceLab](https://github.com/uw-syfi/TraceLab) sessions from Claude Code and Codex |
| Background load | One unrelated request for every four session turns, 60,000 tokens in and 500 out |
| Run length | 90 minutes, with the first 30 discarded |
| Runs | Two per arm and load, on different random draws of recorded work. We report the average. A few arms ran once, and we say so. |

**The workload in numbers**

- **Load** is the average number of developers active at once across the whole fleet. We tested 240, 300 and 360 on both draws, and 270 and 330 on one.
- **A developer has several sessions.** At 300 developers, 630 to 720 sessions start during a 90-minute run.
- **A session has many turns.** The median is about 18. One session in ten has about 100 or more.
- **Prompts are long and outputs are short.** One prompt in ten is above 200,000 tokens. The median output is about 200 tokens, and one in ten is above 1,000.
- **Most developers are pausing at any moment.** Each engine ran about 25 to 45 requests at once.

**How the replay works**

- **LRU is not a weak baseline.** It already has CPU offload and cache-aware routing.
- **The replay waits for answers.** Each session sends its next turn only after it receives the previous answer and the recorded pause has passed.
- **The text is synthetic.** TraceLab publishes no prompt text. We send made-up tokens with the recorded lengths and prefix reuse.
- **We chose the background load.** It stands for traffic that no cache can help. It accounts for most of the tokens the engines compute, so it limits what any hint can gain.
- **We dropped the longest sessions.** A session was left out if any of its prompts was longer than 253,952 tokens, so that every prompt fits the model's context.
- **We reuse recorded work.** The recording has 52 developers, and our tests need up to 360 active at once. So we pick stretches of recorded work at random, and the same stretch can run more than once. Each copy gets its own session and its own text, so copies share no cache.

## Results

![Throughput, median time to first token and 99th percentile time to first token against load, for LRU, CPU and GPU hints, ThunderAgent, and ThunderAgent with both hints](../static/img/blogs/kv-hints-agentic-stability/load-summary.png)

*Left: session turns completed per second, per engine. Higher is better. Middle and right: time to first token on a log scale. Lower is better. Minutes 30 to 90. Each point is the average of two runs. LRU ran at 240, 300 and 360 developers. The other three arms ran at 300 and 360 only. A turn still waiting when the run ended counts at the wait it had reached.*

The tables below use three measures.

- **Turns per second** is session turns completed per second, per engine.
- **Sessions per hour** is sessions that completed their last recorded turn, per hour and per engine.
- **TTFT** is the time to first token of a session turn, including any wait in the router.

### At 240 developers, hints save work but add little throughput

The fleet keeps up with or without hints. Throughput is set by how fast the agents send work. LRU completed 0.54 turns per second per engine, and CPU hints completed 0.56. The hints did cut recompute. Total compute fell only a little, because most computed tokens are new text.

### At 300 developers, the arms separate

At this load, LRU throughput has started to fall. It is 31% below its value at 240 developers.

| Arm | Turns per second | vs LRU | Sessions per hour | TTFT p50 | TTFT p90 |
|---|---|---|---|---|---|
| LRU, no hints | 0.368 | | 28 | 23 s | 133 s |
| CPU hints | 0.466 | 1.3x | 34 | 13 s | 41 s |
| ThunderAgent | 0.574 | 1.6x | 43 | 0.61 s | 7.5 s |
| CPU and GPU hints | 0.630 | 1.7x | 43 | 0.46 s | 4.0 s |
| **ThunderAgent + CPU and GPU hints** | **0.654** | **1.8x** | **46** | **0.43 s** | **3.0 s** |

ThunderAgent with both hints was 14% above ThunderAgent alone. It also had the lowest latency.

CPU and GPU hints without ThunderAgent did as well as ThunderAgent at this load.

### What happens to the cache during a run

The chart below follows one load through a full run. It shows where the engines got their prompt tokens. This is one set of runs at 300 developers, on the heavier of the two draws.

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

| Arm | Turns per second | vs LRU | Sessions per hour | TTFT p50 | TTFT p99 |
|---|---|---|---|---|---|
| LRU, no hints | 0.195 | | 16 | 3.6 min | 8 min |
| CPU hints | 0.316 | 1.6x | 27 | 1.8 min | 4 min |
| CPU and GPU hints | 0.308 | 1.6x | 27 | 1.9 min | 4 min |
| ThunderAgent | 0.520 | 2.7x | 52 | 1.2 s | 17 min |
| **ThunderAgent + CPU and GPU hints** | **0.573** | **2.9x** | **54** | **0.8 s** | **9 min** |

Hints alone soften the collapse. They do not prevent it. With CPU and GPU hints and no ThunderAgent, throughput was the same as with CPU hints alone, and the median turn waited about 2 minutes.

ThunderAgent does most of the work here. Adding both hints to it gained 10%.

So hints have a load limit. A hint only changes which KV is evicted first. It adds no cache, so past some load the protected sessions evict each other. Below the limit, hints can stand in for session admission. Above it, the engines need fewer sessions running at once, and only the router can do that.

### Why ThunderAgent hurts the tail, and why hints help

LRU spreads the pain. Every session loses its cache, so the median turn waits minutes. ThunderAgent concentrates it. Admitted sessions run at full speed, and when an engine is full, a paused session waits until its own engine has room. In our setup that wait can last up to 30 minutes. So the median turn takes about a second, and the slowest 1% wait about 17 minutes.

Hints cut that to about 9 minutes, and throughput rose 10%. We think the reason is that room frees up sooner. With hints, more of each prompt comes from cache, so turns finish faster and waiting sessions get in earlier. We did not measure this directly. The cache data at 300 developers fits: 80% to 86% of prompt tokens came from cache with hints, against 68% to 79% without.

Hints without ThunderAgent had a shorter tail, about 4 minutes. But that is because every turn was slow, not because the slow ones were fixed. The median turn took about 2 minutes, against 0.8 s with ThunderAgent and hints, and throughput was 46% lower.

## What did not help much

Most numbers in this section come from single runs.

**GPU hints alone.** In one run at 300 developers they gained 4% over LRU, which is within noise. They were more useful next to CPU hints, as the tables above show.

**CPU hints alone on top of ThunderAgent.** At 360 developers they gained 9% in one run and lost 9% in the other. The gain came when both hints were on.

**Dropping leases early.** With a fixed lease, 58% of the lease time went to sessions that did not come back before it ran out. So we tried ending leases sooner.

| Policy, one run each at 300 developers | Turns per second |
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
plugins:
- type: agent-identity # reads the session header
- type: session-retention-policy
  parameters: {ttl: 10m}
- type: kv-executor
  parameters: {policies: [session-retention-policy], tier: all} # cpu, gpu or all
```

That config sends hints only. Our best runs also used ThunderAgent. It is a separate plugin that plugs into the router's flow control:

```yaml
featureGates: [flowControl]
plugins:
- type: thunder-agent
  parameters: {fallbackCapacityTokens: 3272704, idleGracePeriod: 10s, forceAdmitTimeout: 30m}
# ... plus the three plugins above
flowControl:
  saturationDetector: {pluginRef: thunder-agent} # decides when the fleet is full
  defaultPriorityBand: {fairnessPolicyRef: thunder-agent} # picks which session goes next
```

`fallbackCapacityTokens` is the GPU cache size of one engine in tokens. The router uses it when the engine does not report its size.

The policy acts only on requests that carry a session header. The `agent-identity` plugin reads the headers that Claude Code, Codex and OpenCode send, such as `session-id`.

A policy can also react when an agent reports that a session has paused or ended. This needs the agent harness to send that signal to the router. Most harnesses do not send it today, and the router has no other way to know that a session has ended. In our tests the replay client sent it. Some ideas we have not tried:

- Drop the lease when the agent starts waiting for a person.
- Set the lease length from how long each tool usually takes.
- Give longer leases to sessions that cost more to recompute.

A policy is not limited to leases. We added an option that drops the KV of a request with no session as soon as it finishes, so it does not take cache space from sessions. We have not measured it.

Engines take hints only on a request today. So a hint about a paused session waits for the next request to that engine. Both vLLM ([#57103](https://github.com/vllm-project/vllm/issues/57103)) and SGLang ([#45189](https://github.com/sgl-project/sglang/issues/45189)) have open proposals for hints that arrive with no request. The prototype can also send hints straight to a tier that has its own endpoint, such as a cache daemon on the node. A session event can then act at once. For example, it can ask that tier to fetch a session's KV when the session resumes. We have tested this path only against a fake tier.

The prototype plugin is on [this branch](https://github.com/kaushikmitr/llm-d-inference-scheduler/tree/kv-placement-poc/pkg/epp/framework/plugins/requesthandling/kvplacement). It is not merged. The replay client is not public yet.

## Limits

- **One model, one workload, one fleet size.** Other agents may behave differently.
- **Two runs per point at most.** Chart points and table rows average two runs on different draws of recorded work. A few arms ran once. The appendix lists every run.
- **The load label is rough.** Draws at the same label differ in offered work, so only comparisons inside one draw are fair. We ran LRU at 270 and 330 developers on one draw only, so we cannot say exactly where its cliff starts.
- **No plain flow control arm.** We did not test the router's flow control without ThunderAgent.
- **One background mix.** We chose the share and size of the background requests, and we did not vary them. A different mix could raise or lower the gain from hints.
- **One lease length and one CPU tier size.** We did not tune either. An early [replay without GPUs](https://github.com/llm-d/llm-d.github.io/pull/568#issuecomment-8110861646) by sohom-cs suggests that the tier size matters more than the lease length.
- **Not all of it is released.** The engines carried two open vLLM changes: [#68333](https://github.com/vllm-project/vllm/pull/68333), which accepts hints over HTTP, and [#38514](https://github.com/vllm-project/vllm/pull/38514), which adds GPU priorities. The second was installed for the runs with GPU hints and for some later runs at 300 developers. The placement plugins are a prototype.
- **A few requests failed.** The runs with GPU hints at 300 and 360 developers had at most 7 failures each, out of more than 17,000 requests. Most were dropped connections.

## What is next

We want to load a session's KV back into GPU memory before its next turn arrives. A first test on one idle engine suggests that this gain is small next to keeping the KV at all. With a 105,000-token context, the first token of the next turn took 0.13 s when the KV was still in GPU memory. It took 0.27 s when the KV was loaded from CPU memory on arrival, and 3.85 s when it was computed again. A one-token warm-up request sent ahead of the turn brought it back to 0.13 s. Under load the gap may be larger.

We also want to test other kinds of agents. Multi-agent workloads are one case. There, an agent's KV sits idle while other agents run. [CacheScout](https://arxiv.org/abs/2608.14624) learns when each agent will return and ranks KV by that, inside the engine. We have not tested a learned policy like that on GPUs. These are early results from one model and one workload. The design is still open. Join [SIG Agentic Inference](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-agentic-inference) or [SIG Router](https://github.com/llm-d/llm-d/blob/main/SIGS.md#sig-router-formerly-inference-scheduler) to help shape it. You can also try a policy on your own traffic and comment on the [framework proposal](https://github.com/llm-d/llm-d-router/pull/5206).

## Acknowledgements

This work builds on the ThunderAgent authors' research, the TraceLab dataset from the University of Washington, and the vLLM contributors behind the KV hint changes. We thank [sohom-cs](https://github.com/sohom-cs) for the replay study of lease length and CPU tier size.

## Appendix: results per run

Each arm ran on up to two random draws of recorded work, A and B. A draw picks which recorded stretches run and when they start. Two draws at the same load differed by as much as 29% in the work they offer. So compare arms only inside one draw. On a single draw, treat gaps under about 10% as noise.

Session turns completed per second, per engine. Each cell is draw A / draw B. A dash means the arm did not run.

| Arm | 240 | 270 | 300 | 330 | 360 |
|---|---|---|---|---|---|
| LRU, no hints | 0.529 / 0.544 | 0.555 / - | 0.468 / 0.268 | 0.189 / - | 0.211 / 0.179 |
| GPU hints | - | - | 0.489 / - | - | - |
| CPU hints | 0.546 / 0.578 | 0.560 / - | 0.508 / 0.423 | 0.375 / - | 0.335 / 0.298 |
| CPU and GPU hints | - | - | 0.541 / 0.719 | - | 0.322 / 0.294 |
| ThunderAgent | - | - | 0.537 / 0.611 | - | 0.497 / 0.543 |
| ThunderAgent + CPU hints | - | - | 0.567 / - | - | 0.543 / 0.493 |
| ThunderAgent + CPU and GPU hints | - | - | 0.578 / 0.730 | - | 0.560 / 0.587 |

ThunderAgent with both hints beat ThunderAgent alone in all four runs: by 8% and 19% at 300 developers, and by 13% and 8% at 360.

At 360 developers, the slowest 1% of ThunderAgent turns waited 9 minutes on draw A and 24 minutes on draw B. With both hints that fell to 3 minutes and 14 minutes.
