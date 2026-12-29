---
title: "Semantic Routing for Coding Agents: Measurements from 500 SWE-bench Tasks"
description: "We routed 500 SWE-bench Verified coding-agent tasks across Qwen3-Coder-480B and 30B using prompt classifiers, reactive escalation policies, System-1 decision models, and a self-labeled CPU head. Here is what passed a 95% quality gate, why real savings cap at 13–17%, and what it means for llm-d."
slug: semantic-routing-for-coding-agents
date: 2026-12-29T09:00

authors:
  - nicolexin
  - zetxqx
  - fisayof
  - rdoddaia

tags: [blog, agentic-inference, semantic-routing, benchmarking, kv-cache, scheduling, inference]
---

# Semantic Routing for Coding Agents: Measurements from 500 SWE-bench Tasks

*Comparing multi-tier routing policies behind a LiteLLM gateway across 500 SWE-bench Verified tasks.*

:::info[Key takeaways]

- **Prompt classifiers and reactive escalation failed on this coding-agent benchmark.** Single-turn complexity classifiers routed 0–2.4% of live agent traffic (or collapsed quality to 70%); reactive stage-rule and post-hoc LLM-judge escalation fell to 52–66% of baseline quality.
- **Step-level System-1 decision models cleared the 95% quality gate across three independent open-weight ecosystems.** Asking a calibrated 2B–4B model one question per step—*"is the agent's next action routine exploration?"*—routed 24–33% of calls to the small model at 95–100% of baseline quality, for under $1 per 500-task run on an L4 GPU.
- **End-to-end savings are real, but bounded to roughly a sixth of the bill (13–17% self-hosted or on Alibaba, 5–8% on Bedrock).** Prefix caching on the large model already captured 97% of repeated input tokens at zero quality loss, leaving semantic routing to compete for the short, low-stakes exploration steps.

:::

<!-- truncate -->

---

## 1. Why We Ran This Experiment

Teams running coding agents face an obvious cost problem: frontier models are expensive, yet a single coding task turns into dozens of sequential LLM calls—many of them simple `ls`, `grep`, and file-reading turns. The intuitive fix is a semantic router that sends easy work to a smaller self-hosted model while keeping hard reasoning on the frontier tier.

On paper, the back-of-the-envelope math looks huge:

```text
savings ≈ f × (1 − 1/R) − classifier cost
```

where `f` is the share of workload moved to the small model and `R` is the cost ratio between the large and small tiers. If `R = 10` and you offload half the traffic, you expect a ~45% cut.

We wanted to measure what actually happens on **real multi-turn coding-agent traffic** under strict unit-test grading—no LLM judges, no synthetic chat prompts—and answer one concrete question:

> **What fraction of agentic coding work can a small model absorb while holding at least 95% of the large model's resolved rate, under which routing policy, and how much money does that actually save?**

---

## 2. Experimental Setup and Baseline

### Model Pair

We paired two open-weight models from the same family and release, giving us reproducible self-hosted GPU measurements alongside public API pricing:

- **Large tier:** `Qwen3-Coder-480B-A35B-Instruct-FP8` (served on 8× H100)
- **Small tier:** `Qwen3-Coder-30B-A3B-Instruct-FP8` (served on 1× H100)

On Qwen's [published model card](https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct) (OpenHands, 100 turns), the pair has a meaningful but realistic gap across every agentic benchmark: **67.0% vs. 51.6%** (+15.4 pts) on SWE-bench Verified, +20.0 pts on SWE-bench Multilingual, and +28.5 pts on Aider-Polyglot. A small model that scores near zero cannot carry routable traffic; a pair with no gap answers the routing question trivially. Here, the 480B stands in for a frontier endpoint—a stronger frontier model would widen the gap and make maintaining a 95% relative quality gate harder, not easier.

### Benchmark, Harness, and Quality Gate

- **Benchmark:** [SWE-bench Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) — 500 human-validated GitHub issues across 12 Python repositories.
- **Agent harness:** [mini-swe-agent](https://github.com/swe-agent/mini-swe-agent) — a ~300-line single-loop bash agent with a plain chat history and a 100-step cap. We chose it over heavier scaffolds like OpenHands for the main sweep because OpenHands prompts are ~3× larger and its history condenser dropped large-model prefix-cache hit rates to 12–22% in our pilot, entangling context management with routing.
- **Grading:** SWE-bench's own Docker unit tests (`FAIL_TO_PASS` and `PASS_TO_PASS`). There is no LLM judge in the grading path.
- **Quality gate:** **≥ 95% of the all-480B baseline resolved rate** (a relative bar—≥ 269 of 500 tasks resolved, or 53.8%—not a 5-percentage-point drop).
- **Gateway harness:** Every routing policy (except the standalone escalation arm) ran behind a LiteLLM gateway configured to send `SIMPLE` traffic to the 30B tier and everything else to the 480B tier.

### Baseline Run: A Lopsided Discordant Set

Running all 500 tasks exclusively on each tier established the ground truth for the entire study:

| Metric | Qwen3-Coder-480B (8× H100) | Qwen3-Coder-30B (1× H100) |
| :--- | ---: | ---: |
| **Resolved (of 500)** | **283 (56.6%)** | **159 (31.8%)** |
| **Gap** | **+24.8 pts** | — |
| **No patch (hit 100-step limit)** | 73 | 56 |
| **Patch failed to apply** | 2 | **104** |

Per-task agreement reveals the structural shape of the problem:

- **69.2% concordant:** both models solved 144 tasks; neither solved 202. On these tasks, routing makes no difference to the outcome.
- **30.8% discordant:** **139 tasks solved only by 480B** vs. **15 solved only by 30B** (a 9.3:1 asymmetry).

Look at that `patch failed to apply` row: **104 vs. 2**. The 30B model often localizes the relevant code just fine, then fails when generating or applying the actual edit. In a multi-step agent trajectory, one bad edit poisons the task.

---

## 3. What Failed on Coding-Agent Traffic (and Why)

Before testing trajectory-aware decision models, we evaluated the two paradigms most teams reach for first: **prompt/complexity classifiers** and **reactive escalation policies**. On this coding-agent benchmark, both broke down for clear structural reasons.

### 3.1 Prompt and Complexity Classifiers

These systems inspect request text and assign a difficulty label (`SIMPLE` through `REASONING`) or embedding similarity against easy/hard phrase anchors. We tested three implementations—including our own incubating classifier:

| Classifier (default tier mapping: `SIMPLE → 30B`) | Scope | Routed to 30B | Resolved | vs. 480B | Gate (≥ 95%) |
| :--- | :--- | ---: | ---: | ---: | :--- |
| **[`llm-d-semantic-classifier`](https://github.com/llm-d-incubation/llm-d-semantic-classifier) v0.1** (`complexity`, 256-tok MiniLM)* | Per-task | 2.4% | 56.4% | 99.6% | ⚠️ Routes ~nothing |
| **LiteLLM `heuristic`** (keyword scorer, newest `user` msg)* | Per-task | 14.0% | 54.4% | 96.1% | ⚠️ Stripped only (0% live) |
| **LiteLLM `heuristic_v2`** (UltraFeedback cohort lookup)* | Per-task | 69.4% | 39.4% | 69.6% | ❌ Fail |
| **[vLLM Semantic Router](https://github.com/vllm-project/semantic-router) v0.4** (`balance` recipe, Vela 1.0 encoders) | Per-step live | **0.0%** (0 / 5,085) | — | — | ❌ Routes nothing |

*\*Stripped of the `mini-swe-agent` instruction template. With the live agent instruction template included, LiteLLM's built-in heuristics classified 100% of tasks as `COMPLEX` (0% routed). Offline per-step replay without the template dropped `llm-d-sc` to 1.9% and LiteLLM `heuristic` to 6.5%. We also tested mapping `SIMPLE + MEDIUM → 30B` across every tier-based classifier; it failed everywhere, routing 65–100% of tasks and collapsing resolve rates to 56–71% of baseline.*

Why did every single request classifier stall out or collapse here?

1. **Agent instruction templates drown out the signal.** Multi-turn coding harnesses wrap every task in lengthy system/user formatting instructions and bash examples. Fixed keyword scorers and anchor-similarity encoders see code blocks and multi-step instructions on every turn and label the request hard.
2. **Single-turn interfaces cannot see agent trajectories.** LiteLLM's built-in complexity router walks the message list from the end and inspects only the newest `user` message—by design, it ignores assistant turns and tool outputs. That works for single-turn chat, but on a coding agent the newest `user` message is either the original issue statement or a raw terminal dump.
3. **The task description does not predict per-step safety.** Even with the scaffold template stripped, `llm-d-semantic-classifier` v0.1 (which sees only the first 256 tokens) routed just 2.4% of tasks, while `heuristic_v2` matched "short + contains code" to `SIMPLE`, sent 69.4% of tasks to the 30B, and crashed resolve rate to 69.6% of baseline. Running full-conversation encoder stacks on CPU also carried steep latency: vLLM-SR v0.4's Vela signal stack took **2,218 ms p50 / 2,905 ms p90** over ~14K-token agent histories.

### 3.2 Reactive Stage-Rule Routing and Post-Hoc LLM-Judge Escalation

If classifying the prompt upfront fails, the natural next idea is **optimistic small-first routing**: start on the 30B model and escalate to the 480B only when the agent gets stuck. We benchmarked both standard reactive architectures live on all 500 tasks:

| Reactive Pattern | Calls → 30B | Tokens → 30B | Resolved | vs. 480B | Added Latency (p50 / p90) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Stage-rule routing** (`efficient_first`, 3-turn tool-output rules) | 88.2% | 87.2% | 29.2% | **51.6%** | 15 ms / 20 ms |
| **Post-hoc LLM-judge escalation** (30B judge over 28-msg window; 2 confirms latch to 480B) | 93.1% | 84.4% | 37.6% | **66.4%** | **379 ms / 503 ms** |

Both failed the quality gate by wide margins—and exposed two important architectural traps:

- **Steady edits look like progress to stage rules.** A rule-based stage router escalates on errors, repeated failures, or prolonged exploration, and keeps smooth write/edit turns on the small tier. On SWE-bench, that is inverted: the 30B model generates broken diffs without throwing shell errors until tests fail, producing **140 patch-apply failures** (vs. 2 in the 480B baseline) and landing below the 30B-only baseline (29.2% vs. 31.8%).
- **Post-hoc LLM judges break both latency and cost.** Checking each small-tier answer with a 30B judge latched 112 of 500 tasks to the 480B, still suffered 60 apply failures, and added **379 ms p50 / 503 ms p90** per step. Worse, the judge ran 24,467 times over an uncached ~3.2K–5.1K-token transcript window, consuming **126M extra prompt tokens** on the 30B—making the run cost **more than sending everything to the 480B** on hosted API pricing.

---

## 4. What Worked: Step-Level System-1 Decision Models

### 4.1 The Shift: One Per-Step Question Instead of Prompt Difficulty

The breakthrough came from changing **both the model class and the routing question**.

Instead of asking *"is this request simple or complex?"* (or *"can a 30B model solve this whole issue?"*, which failed per-task even with a 27B decision model at 94.0% quality), we moved to **per-step routing with [System-1 decision models](https://typesafe.ai/blog/introducing-system-one-models-and-jev)**—small models trained to return a calibrated probability for a constrained yes/no question in a single forward pass.

On every agent step, our lightweight gateway plugin extracts only the **latest step delta** (the agent's most recent reasoning, the shell command it ran, and that command's output) and asks one question:

> *"Is the agent's next action routine exploration—reading, searching, or navigating—rather than a decision that changes code, runs tests, or concludes the task?"*

If `P(yes)` exceeds a configured threshold, the gateway routes that step to `Qwen3-Coder-30B`; otherwise it stays on `Qwen3-Coder-480B`. Why this specific question works:

1. **It targets the safe steps directly.** Listing directories, opening files, and grepping symbols are low-stakes: a suboptimal read costs one wasted turn, whereas a bad edit kills the task.
2. **It is portable.** The question describes the *agent's next action*, not a specific model pair.
3. **It is self-labelable.** You can verify whether step `N` was actually a read just by inspecting the tool call in request `N+1`—which we take advantage of in Section 6.

### 4.2 Live Results Across Three Open-Weight Ecosystems

We started with a large decision model—**[OpenJev](https://github.com/kyegomez/open-jev) 27B**—as our initial proof-of-concept reference to verify that the per-step question worked. Once it cleared the 95% gate cleanly, we tested whether much smaller open-weight models (0.8B–4B) across three independent ecosystems could match it: **Kev**, **[vLLM Semantic Router](https://github.com/vllm-project/semantic-router) Decision 1.0 & 2.0** (the same project whose encoder stack routed 0% in Section 3—illustrating the paradigm shift inside one ecosystem), and **AWS's `strands-decider-2B`** (`StrandsAgents/strands-decider-2B-hobson-v21`).

Because each decision model outputs probabilities on its own calibration scale, the chart and table below report each model's **best live operating threshold** (typically `P > 0.5` or `P > 0.6`); we unpack why thresholds differ—and where models start failing—right below.

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/semantic-routing-for-coding-agents/quality-vs-routed.png" alt="Live Routing Performance: Quality Retention vs. Share of Live Calls Sent to 30B across 500 SWE-bench Verified tasks. Every 2B–4B System-1 decision model asked the per-step routine exploration question clears the 95% quality gate at 11.5%–33.4% routed calls, while vLLM-SR v0.4 and LiteLLM live route 0%, Kev-0.8B falls below the gate at 94.0%, and reactive stage-rule and LLM-judge escalation collapse to 51.6% and 66.4%." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 1: Live quality retention (relative to all-480B baseline) versus share of live calls routed to 30B across 500 SWE-bench Verified tasks. System-1 decision models evaluate the per-step question “is the agent's next action routine exploration?”</figcaption>
</figure>

| Model (per-step exploration question) | Role / Family | Params | Best Threshold | Calls → 30B | Resolved vs. 480B | H100 Overhead (p50 / p90) | Gate (≥ 95%) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **OpenJev 27B** | Initial reference | 27B | `P > 0.6` | 18.6% | 100.7%* | 52 ms / 116 ms | ✅ Pass |
| **Kev-4B** | OpenJev / Kev | 4B | `P > 0.6` | 11.5% | 100.4%* | 41 ms / 80 ms | ✅ Pass |
| **AWS `strands-decider-2B`** | Strands Agents | 2B | `P > 0.5` | 20.0% | 95.1% | 85 ms / 168 ms | ✅ Pass |
| **vLLM-SR Decision-2.0 Sol-2B** | vLLM-SR 2.0 | 2B | `P > 0.5` | **23.7%** | **100.0%** | **46 ms / 72 ms** | ✅ Pass — 0% quality loss |
| **vLLM-SR Decision-1.0 Nox-4B** | vLLM-SR 1.0 | 4B | `P > 0.6` | **27.9%** | **97.5%** | 63 ms / 109 ms | ✅ Pass — strong headroom |
| **vLLM-SR Decision-2.0 Nox-4B** | vLLM-SR 2.0 | 4B | `P > 0.6` | 33.4% | 95.1% | 60 ms / 104 ms | ✅ Pass — at 95% gate |
| *Kev-0.8B* | OpenJev / Kev | 0.8B | `P > 0.55` | 7.1% | 94.0% | 25 ms / 37 ms | ❌ Fail |

*\*Values slightly above 100% reflect per-task run variance (e.g., OpenJev 27B lost 37 tasks the baseline solved and gained 39 it hadn't).*

Every **2B–4B** System-1 model we tested live cleared the 95% quality gate—and both `Sol-2B` (2B) and `Nox-4B` (4B) moved more safe traffic than the 27B reference model.

### 4.3 Three Boundaries We Hit: Model Size, Workload Ceiling, and Threshold Drift

Sweeping across model sizes and thresholds revealed three hard limits that shape production deployments:

1. **A model size floor around 2B—and bigger isn't better past 2B–4B.** At 0.8B parameters, `Kev-0.8B` could not reliably separate safe reads from risky edits, missing the 95% gate even when routing only 7.1% of calls (94.0% of baseline). Past 2B–4B, however, larger parameter counts bought nothing: both 2B `Sol-2B` and 4B `Nox-4B` moved more safe traffic than 27B `OpenJev`.
2. **A workload ceiling around 25–33% of calls.** Lowering the threshold to push *any* classifier past roughly a third of calls starts handing code-editing steps to the 30B and breaks quality: `Decision-2.0 Nox-4B` drops from 95.1% at 33.4% routed (`P > 0.6`) to **74.9%** at 43.6% routed (`P > 0.5`), `OpenJev-27B` drops to 91.9% at 43.7%, and `Kev-4B` drops to 93.3% at 34.4%. The ceiling belongs to the workload, not the classifier.
3. **Raw probability thresholds do not transfer across versions.** Upgrading from vLLM-SR Decision 1.0 to 2.0 shifted 4B probabilities downward (`P > 0.8` dropped from 15.5% to 2.2% routed) and 2B probabilities upward (`P > 0.5` jumped from 8.5% to 23.7%). Hard-coding a static probability threshold like `P > 0.6` in production config will silently shift your routed share whenever you upgrade the classifier.

---

## 5. The Honest Cost Math: Why Savings Cap at 13–17%

Counting routed calls overstates real savings, because exploration turns are shorter than edit turns and input tokens are heavily cached. To measure true economics, we priced the **entire 500-task run** (`cost(480B) + cost(30B) + cost(classifier)`) for every passing off-the-shelf model from Section 4 against the all-480B baseline across three real price sheets:

- **Self-hosted on Google Cloud (`us-east4` on-demand H100 + L4):** Rather than assuming static per-token costs, we measured saturated prefill throughput across 4K–48K context lengths (2K-wide buckets, accounting for attention scaling on uncached tail tokens over cached prefixes) and saturated decode throughput at the workload's 13K mean context. Measured self-hosted unit prices per 1M tokens came out to **$0.98–$1.31 input / $8.35 output** for 480B vs. **$0.052–$0.139 input / $0.74 output** for 30B—an **~11.8× GPU-time ratio**. The 2B–4B classifiers are priced on a single L4 GPU (**under $1 per 500-task run**, or 1–3% of total spend) and the 27B reference on one H100.
- **Alibaba Model Studio** (`qwen3-coder-plus` vs. `qwen3-coder-flash`): $1.00/$5.00 vs. $0.30/$1.50 per 1M tokens (**3.3× spread**), 20% implicit cache-hit billing (`c = 0.20`), and the 1.8× / 1.67× >32K context pricing tier applied call by call.
- **Amazon Bedrock:** $0.22/$1.80 vs. $0.15/$0.60 per 1M tokens (**1.5× input spread**), with no prompt-cache read discount listed for Qwen (`c = 1.0`).

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/semantic-routing-for-coding-agents/cost-savings.png" alt="End-to-End Cost Savings Across Pricing Models for all six passing off-the-shelf System-1 models across Self-Hosted (11.8x GPU ratio), Alibaba Model Studio (3.3x API spread), and Amazon Bedrock (1.5x input spread). Top models achieve 15–17% self-hosted savings, 13–16% on Alibaba, and 5–8% on Bedrock." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 2: End-to-end cost delta versus the all-480B baseline (including 480B, 30B, and classifier cost) across three pricing regimes.</figcaption>
</figure>

| Passing Off-the-Shelf Policy | Calls → 30B | Quality vs. 480B | Δ Self-Hosted (11.8×) | Δ Alibaba (3.3×) | Δ Bedrock (1.5×) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **All-480B baseline** | 0% | 100.0% | — | — | — |
| **vLLM-SR Decision-1.0 Nox-4B (`P > 0.6`)** | 27.9% | 97.5% | **−17%** | **−16%** | **−8%** |
| **vLLM-SR Decision-2.0 Nox-4B (`P > 0.6`)** | 33.4% | 95.1% | **−17%** | −13% | −5% |
| **vLLM-SR Decision-2.0 Sol-2B (`P > 0.5`)** | 23.7% | **100.0%** | **−15%** | −13% | −6% |
| **AWS `strands-decider-2B` (`P > 0.5`)** | 20.0% | 95.1% | −10% | −4% | +1% |
| **Kev-4B (`P > 0.6`)** | 11.5% | 100.4% | −7% | −2% | +2% |
| **OpenJev 27B (`P > 0.6`)** | 18.6% | 100.7% | −6% | −9% | −3% |

### Three Structural Reasons Savings Stop Near One-Sixth

Why did our top passing models all cluster at **15–17% self-hosted** (and **13–16% on Alibaba**)? Because three structural constraints cap the workload itself:

1. **Safe exploration turns are the short ones.** Moving 27.9% of calls to the 30B with Nox-4B 1.0 moved only **20.7% of tokens**; moving 23.7% of calls with Sol-2B moved **17.4% of tokens**. Pushing Nox-4B 2.0 further to 33.4% saved *no more* self-hosted (−17% for both) and *less* on Alibaba (−13% vs. −16%) because extra routed turns caused minor trajectory detours rather than cleanly replacing 480B work.
2. **Prefix caching already took the biggest win at zero quality cost.** Coding-agent traffic is overwhelmingly repeated prompt history. In our runs, the 480B achieved a **97% prefix-cache hit rate**, leaving its marginal cost per turn dominated by output tokens and a short uncached tail. Routing saves input tokens—the exact part caching already discounted—and every hand-off forces the 30B to re-prefill turns it missed, dropping its cache hit rate to **83–87%** (~1.5–2 percentage points of extra prefill tax).
3. **API list prices compress the compute ratio.** Self-hosted GPU time gave an 11.8× cost advantage to the 30B; Alibaba compressed that to 3.3×; Bedrock priced the 480B so aggressively ($0.22/1M vs. $0.15/1M) that the 1.5× input ratio left only single-digit headroom before paying for classifier inference.

---

## 6. Can We Do Better? Two Follow-Up Experiments

Seeing the ~17% ceiling and the operational cost of hosting a classifier GPU raised two immediate follow-up questions: *Can we beat the 17% ceiling by letting the agent delegate its own sub-tasks?* and *Can we eliminate the classifier GPU—and the threshold drift from Section 4.3—altogether?*

### 6.1 Letting the Agent Delegate (OpenHands V1 Pilot)

An external router has to guess what the agent is about to do from text; the agent itself already knows. Because `mini-swe-agent` has no sub-agent primitive, we ran a 20-task pilot (8 easy, 9 medium, 3 hard) on the [OpenHands](https://github.com/All-Hands-AI/OpenHands) V1 SDK (`1.27.0`, 100 iterations) with `--enable-delegation` and the shipped `code-explorer` sub-agent pointed at our 30B model:

| Arm (20-task SWE-bench pilot) | Graded | Resolved | Main-Agent Calls / Task | Prompt Tokens / Task | Delegations Triggered |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **OpenHands baseline (480B)** | 20 | 12 (60%) | 71 | 2.8M | — |
| **OpenHands + `code-explorer` → 30B** | 19* | 13 (68%) | 71 | 2.8M | **1 in 20 tasks** |

*\*1 task hit the 100-step limit; on the same 19 tasks the baseline resolved 12 (+1 is within run noise).*

**Out of the box, the agent almost never delegated.** With its shipped tool description, the 480B invoked `code-explorer` **once across all 20 tasks** (at step 593 of a long Django trajectory, where the 30B sub-agent ran 27 exploration calls and returned a clean summary). Across the whole arm, the 30B received 27 calls versus ~1,400 to the 480B. Harness-level delegation (as demonstrated in setups like [Spotify Portal](https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90)) clearly has a higher theoretical ceiling because sub-agent work stays out of the main context—but **pointing an existing sub-agent at a cheaper model does nothing unless the harness and prompting actively induce delegation.**

### 6.2 Replacing the Classifier GPU: A Self-Labeled Linear Head on CPU

Because our exploration label is observable one turn later, a gateway that sees request `N` and request `N+1` of a session can **label step `N` automatically with zero human effort**:

- For bash agents: read-only commands (`grep`, `find`, `ls`, `cat`, `sed -n`, `head`, `tail`, `git log/show/blame`) vs. everything else.
- For structured tool harnesses: `Read` / `Grep` / `Glob` vs. `Edit` / `Write` / test execution.

Training a tiny linear head on those trajectory-derived labels ran on **1 vCPU** (~1¢ per 500-task run) and matched the best GPU decision models from Sections 4–5 at a fraction of the latency:

| Policy | Hardware | Added Latency (p50 / p90) | Calls → 30B | Quality vs. 480B | Δ Self-Hosted | Δ Alibaba | Δ Bedrock |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Self-labeled CPU head (`P > 0.6`)** *(in-domain)* | **1 vCPU** | **17 ms / 37 ms** | 23.8% | **98.6%** | **−16%** | **−15%** | −7% |
| *vLLM-SR Decision-2.0 Sol-2B (GPU reference)* | GPU (L4 costed) | 46 ms / 72 ms *(H100)* | 23.7% | 100.0% | −15% | −13% | −6% |
| *vLLM-SR Decision-1.0 Nox-4B (GPU reference)* | GPU (L4 costed) | 63 ms / 109 ms *(H100)* | 27.9% | 97.5% | −17% | −16% | −8% |

Notice it hits the exact same ~16–17% ceiling (pushing it to `P > 0.5` / 28.7% calls also dropped it below the gate to 93.6%). The honest caveat is that this head was evaluated in-domain, so a static linear model can overfit to one harness's vocabulary. In production, two lightweight operational patterns solve both cross-harness onboarding and the threshold drift we saw in Section 4.3:

1. **Pin a rolling-quantile share instead of a fixed probability.** Rather than configuring `P > 0.6` (which drifted silently between Decision 1.0 and 2.0), the operator sets a target offload share (say, 20%), and the gateway computes the live 80th percentile over the last few thousand scores.
2. **Shadow first, then optionally refit on a sliding window** (reusing the same buffered-sample sidecar pattern as llm-d's latency predictor): run shadow-only on day one to calibrate quantiles, gate active traffic on a downstream success signal (tests passing, retries, abandonment), and promote periodically retrained heads only when held-out AUC improves—with per-tool caps so a looping agent cannot skew the weights.

---

## 7. Architectural Takeaways for `llm-d` and AI Gateways

These measurements reinforce a clean architectural boundary between cross-model / cross-pool routing and intra-pool replica scheduling in the [llm-d](https://github.com/llm-d/llm-d) ecosystem.

<figure class="glm-figure glm-figure--wide">
  <img src="/img/blogs/semantic-routing-for-coding-agents/two-layer-architecture.png" alt="Two-Layer Routing architecture diagram showing Layer 1 (AI Gateway or llm-d IPP ModelSelector calling a System-1 Scorer—a 2B–4B decision model or CPU head—over the latest step to ask 'Is next action routine exploration?' separating reads and search from edits and tests, and combining that semantic signal with Session Affinity and Pool Saturation to pick a model or pool) decoupled from Layer 2 (Frontier and Small Pools where llm-d EPP uses Prefix Cache and Load signals to pick a pod inside each pool)." style="border: 1px solid var(--ifm-color-emphasis-200); border-radius: 6px;" />
  <figcaption>Figure 3: Two-layer routing architecture separating cross-model / cross-pool selection (Layer 1, where a System-1 scorer evaluates “is the next action routine exploration?” on the latest step) from intra-pool prefix-cache and load scheduling (Layer 2).</figcaption>
</figure>

### 7.1 Keep Model & Pool Selection Separate from Replica Scheduling

Cross-tier routing and intra-pool scheduling solve different problems and should remain decoupled:

- **Layer 1 — Model & Pool Selection (your AI gateway—such as LiteLLM, Kong, or Envoy AI Gateway—or Kubernetes-native [`llm-d-inference-payload-processor`](https://github.com/llm-d/llm-d-inference-payload-processor) / IPP `ModelSelector`):** Picks the logical model or target pool *once per request* after filtering, evaluates only the latest step via a fast System-1 scorer or trajectory-aware classifier asking whether the next action is routine exploration (reads/search vs. edits/tests), fails open to the frontier tier on timeout, and stays completely off the response stream so streaming TTFT and TPOT are untouched.
- **Layer 2 — Replica Scheduling (`llm-d-router` / EPP):** Keeps warm KV prefixes pinned to the right replicas inside each `InferencePool` and manages intra-pool load and flow control.

### 7.2 Compose Semantic Routing with Session Affinity and Pool Saturation

Our benchmark highlighted a tension that applies to **any** cross-tier or cross-pool router, not just single-cluster setups: switching an active coding session away from a warm pool carries a measurable re-prefill tax (here, dropping 30B KV-cache hit rate to 83–87% against the 480B's 97%).

A production model router therefore shouldn't make semantic decisions in isolation. Whether implemented in an enterprise AI gateway or via composable `Scorer` plugins in IPP `ModelSelector`, cross-tier and cross-pool decisions work best when semantic scores are weighed alongside **multi-turn session affinity** and **pool-level saturation signals**—keeping active sessions sticky to warm pools unless the cost savings or capacity headroom clearly outweigh re-prefilling the conversation history.

### 7.3 Practical Checklist If You Are Deploying Today

- **Deploy prefix-cache-aware routing before semantic routing.** Getting your frontier pool to ~97% KV-cache hit rate via [llm-d's well-lit paths](https://github.com/llm-d/llm-d/tree/main/guides) delivers larger, zero-quality-risk savings than model tiering—and sets the true baseline any semantic router must beat.
- **Check your price ratio `R` first.** If you self-host both tiers (10×+ compute ratio) or use APIs with a 3×+ spread, step-level System-1 routing can realistically save **13–17%** at 97–100% quality. If your hosted frontier tier is already priced within ~1.5× of the small tier, skip cross-model routing.
- **Route on step deltas and calibrate with rolling quantiles, not static thresholds.** Whether you deploy an off-the-shelf 2B–4B System-1 model (`Decision-2.0 Sol-2B` or `Decision-1.0 Nox-4B`), a self-labeled CPU head, or a future trajectory-aware taxonomy in [`llm-d-semantic-classifier`](https://github.com/llm-d-incubation/llm-d-semantic-classifier), inspect only the latest step delta, start in shadow mode, and pin a target offload share rather than a raw probability cutoff.

---

### Public References & Reproducibility

- **llm-d Core & Guides:** [github.com/llm-d/llm-d](https://github.com/llm-d/llm-d) · [Well-Lit Path Guides](https://github.com/llm-d/llm-d/tree/main/guides)
- **Inference Payload Processor (IPP) & `ModelSelector`:** [github.com/llm-d/llm-d-inference-payload-processor](https://github.com/llm-d/llm-d-inference-payload-processor)
- **llm-d Semantic Classifier (Incubating):** [github.com/llm-d-incubation/llm-d-semantic-classifier](https://github.com/llm-d-incubation/llm-d-semantic-classifier)
- **Benchmark & Harnesses:** [SWE-bench Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) · [mini-swe-agent](https://github.com/swe-agent/mini-swe-agent) · [OpenHands](https://github.com/All-Hands-AI/OpenHands)
- **Open-Weight Models & Decision Frameworks:** [Qwen3-Coder-30B-A3B-Instruct](https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct) · [vLLM Semantic Router](https://github.com/vllm-project/semantic-router) · [OpenJev](https://github.com/kyegomez/open-jev) · [System One Models](https://typesafe.ai/blog/introducing-system-one-models-and-jev) · [RouteLLM](https://arxiv.org/abs/2406.18665)
