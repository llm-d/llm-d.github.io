---
title: "llm-d in 2026: A Year Built Together"
description: "In 2026 the llm-d community joined the CNCF, shipped v1.0, and took distributed inference into production across model labs, clouds and enterprises. A look back at what we built together, and where we go next."
slug: llm-d-2026-year-in-review
date: 2026-12-18T09:00

authors:
  - llm-d-maintainers

tags: [blog, community, updates, llm-d]
---

# llm-d in 2026: A Year Built Together

llm-d started 2026 at v0.4, with a set of well-lit paths that showed how fast distributed inference could be. It ends the year as a Cloud Native Computing Foundation (CNCF) project with a 1.0 release behind it, serving production traffic for model labs, clouds and enterprises. The founding vision of any model, any accelerator, any cloud is now something teams run every day.

That took a community. More than 650 people have now had work merged into llm-d, nearly four times as many as a year ago. They come from model labs, clouds, accelerator vendors, enterprises and universities. In November 2025, 58 people had a pull request merged. In November 2026, 192 did. Over the year they shipped eight releases and close to 7,000 pull requests, not counting automated ones.

This post looks back at what we built together, how it is being used, and where we go next.

<!-- truncate -->

## A neutral home in the CNCF

**In March, llm-d became a CNCF Sandbox project.** The announcement came at KubeCon Europe in Amsterdam, and [the reasoning was simple](https://www.cncf.io/blog/2026/03/24/welcome-llm-d-to-the-cncf-evolving-kubernetes-into-sota-ai-infrastructure/): distributed inference should be a first-class cloud native workload, and the layer that coordinates it should belong to everyone who depends on it.

llm-d builds on Kubernetes, the Gateway API Inference Extension and LeaderWorkerSet, and it runs engines such as vLLM and SGLang. Joining the CNCF gave that work open governance and put it next to the projects it builds on.

## From fast to operable

**The year began with peak performance and ended with Day 2 operations.** The first months were about sustaining speed under load, with [KV cache tiers beyond GPU memory](https://llm-d.ai/blog/llm-d-v0.5-sustaining-performance-at-scale), LoRA-aware scheduling and scale-to-zero. Then the questions from users changed. They wanted to know how to deploy llm-d, how to share it between teams, and how to keep it running while everything around it changes.

- **Easier to adopt.** A [standalone mode, Kustomize-based guides and rebuilt documentation](https://llm-d.ai/blog/llm-d-v0.7-from-feature-introduction-to-production-hardening) shortened the path to a first deployment. Upstream vLLM images [became the default](https://llm-d.ai/blog/llm-d-v0.8-from-platform-to-control-plane), so new engine releases reach llm-d users directly.
- **Safe to share.** Flow control went from experiment to production, so that a burst from one team does not slow down everyone else. Limits on what each tenant can queue [followed in December](https://llm-d.ai/blog/llm-d-v1.1-deepening-day-2).
- **Able to change while serving.** [Router high availability and revision-aware rollouts](https://llm-d.ai/blog/llm-d-v0.9-hardened-for-scale) made it practical to upgrade a disaggregated deployment in place.

**[llm-d 1.0](https://llm-d.ai/blog/llm-d-v1.0-state-of-the-art-inference-ready-for-day-2) brought these threads together in October.** It added agent-aware serving and a v1 configuration API, a stable surface that platforms can standardize on. Serving a model fast was where llm-d started. Running it reliably, for many teams, is what it became this year.

## Ready for agents

**Agentic traffic became the workload that shaped our roadmap.** On OpenRouter, agentic API keys went [from about a fifth of all tokens in December 2025 to 79% in November 2026](https://openrouter.ai/state-of-ai). An agent returns to the same long context turn after turn, adding a little each time. When the next turn reaches a replica that already holds that context, only the new part needs computing. Prefix-cache-aware routing, tiered KV cache, prefill/decode disaggregation and flow control all work toward that outcome.

The community tested these pieces together on demanding workloads:

- **GLM-5.2.** We tuned and measured an [agentic serving path](https://llm-d.ai/blog/serving-glm-5-2-agentic-workloads-on-llm-d) on H200s. A separate deployment on [544 NVIDIA H100 GPUs](https://research.ibm.com/blog/running-open-models-on-h100-gpus-with-llmd) served up to 3,000 concurrent coding agents with no preemptions, at an estimated cost per token 5 to 10 times lower than equivalent commercial API pricing.
- **AgentX.** llm-d with vLLM is now [its own framework category](https://github.com/SemiAnalysisAI/InferenceX-app/pull/1679) in InferenceX, the open benchmark whose AgentX scenario replays long, multi-turn coding sessions. llm-d coordinated the disaggregated Qwen3.5 runs in the first [AgentX results on Google TPU v7](https://inferencex.semianalysis.com/blog/tpu-strikes-the-king), and [recipes for NVIDIA GB300](https://github.com/SemiAnalysisAI/InferenceX/pull/5149) followed.
- **Kimi K3.1 Pro.** Recipes for this model of about 2.8 trillion parameters were [ready on Day 0](https://llm-d.ai/blog/deploy-kimi-k3-1-pro-with-llm-d) for both TPUs and GPUs, built with the vLLM and SGLang communities.
- **Long context and multimodal.** Contributors measured disaggregated serving at 128k to 512k tokens of context on [AMD Instinct MI355X](https://llm-d.ai/blog/serving-long-context-workloads-with-llm-d-and-mori), and paired [Intel Arc Pro GPUs](https://llm-d.ai/blog/scaling-vision-heavy-kimi-vl-with-heterogeneous-epd) for vision encoding with an NVIDIA H200 for language.

## Built by many hands

**Everything in those releases came from people working across organizations, in the open.** Much of it took shape in the project's [special interest groups](https://llm-d.ai/community/sigs), and it reaches well beyond the headline features:

- **Routing and [flow control](https://llm-d.ai/docs/operations/traffic/flow-control)** grew from picking a good replica to balancing tenants, priorities and sessions across a shared fleet.
- **KV cache** became a shared resource, with [tiers](https://llm-d.ai/docs/well-lit-paths/foundations/tiered-prefix-cache) in CPU memory and storage, and [peer-to-peer sharing](https://llm-d.ai/docs/well-lit-paths/foundations/enable-p2p-prefix-cache-sharing) between replicas.
- **[Disaggregated serving](https://llm-d.ai/docs/well-lit-paths/foundations/pd-disaggregation)** gained coordinated rollouts through DisaggregatedSet, developed upstream in LeaderWorkerSet.
- **[Batch and async](https://llm-d.ai/docs/operations/batch-serving)** workloads, along with reinforcement learning, joined interactive traffic on the same infrastructure.
- **[Autoscaling](https://llm-d.ai/docs/operations/autoscaling), [observability](https://llm-d.ai/docs/operations/observability), benchmarking and simulation** gave operators the means to plan, measure and understand what they run.
- **[Hardware support](https://llm-d.ai/docs/getting-started/accelerators)** widened across GPUs, TPUs and NPUs, with nightly tests tracked in the [release matrix](https://github.com/llm-d/llm-d/tree/main/release#release-testing).

Contributors from across the project also shared what they learned on the [llm-d blog](https://llm-d.ai/blog), from deep dives on a single feature to measurements of full deployments.

The organizations behind this work are listed in [ADOPTERS.md](https://github.com/llm-d/llm-d/blob/main/ADOPTERS.md). If yours is missing, or its entry is out of date, please open a pull request.

## Running in production

**The clearest sign of progress is how many teams now depend on llm-d.** In the [v1.0 announcement](https://newsroom.ibm.com/2026-10-20-llm-d-1-0-advances-open,-cost-efficient-ai-inference-for-production-scale), organizations from across the community described how they use it. In alphabetical order:

- **Cohere** uses llm-d for large-scale reinforcement learning as well as for responsive serving in production.
- **CoreWeave** offers its customers llm-d on CoreWeave Kubernetes Service.
- **DigitalOcean** relies on llm-d for Serverless Inference and Managed Agents, serving trillions of tokens.
- **Google Cloud** is integrating llm-d 1.0 into Google Kubernetes Engine across its TPU and GPU portfolio.
- **JetBrains** runs llm-d in production behind its Junie Lite coding agent plan, with traffic that ranges from long agentic sessions to short requests.
- **Mistral AI** uses llm-d to enforce priority bands across its commercial tiers, so that paid traffic meets its latency targets during spikes.
- **Roblox** is building on llm-d for disaggregated serving and cache-aware routing across its cloud and on-premises GPUs.

Others published detailed results of their own:

- **AWS** reported [up to 70% more tokens per second](https://aws.amazon.com/blogs/machine-learning/introducing-disaggregated-inference-on-aws-powered-by-llm-d/) than a standard vLLM deployment in its disaggregation tests.
- **IBM Research** used open models on llm-d to [explore hardware designs for quantum error correction](https://research.ibm.com/blog/open-agent-factories-and-distributed-inference-for-chip-design), at 11.5 times lower inference cost than an all-proprietary configuration and with a prefix-cache hit rate of about 98%.
- **IBM Research and Red Hat** shared [measurements from a production pilot](https://llm-d.ai/blog/running-llm-d-in-production) that answered 22 million requests in one week, with 96% of input tokens served from cache.
- **Tesla and Red Hat** measured [3x the output tokens per second](https://llm-d.ai/blog/production-grade-llm-inference-at-scale-kserve-llm-d-vllm) and half the time to first token on one deployment after enabling prefix-cache-aware routing.

Production use also makes llm-d better. Real traffic finds the gaps, and the fixes land upstream for everyone. Many more teams run llm-d than we can list here, so if you have a story to tell, we would love to hear it.

## Meeting in person

**llm-d sits between the cloud native and PyTorch communities, and this year it was part of the conversation in both.** We joined the CNCF at KubeCon Europe and launched v1.0 at PyTorch Conference North America, where the [keynote demo](https://www.youtube.com/watch?v=No1o1o3FWcE) sent 1,000 agents to one llm-d endpoint backed by vLLM and SGLang on a mix of TPUs and GPUs. In November, [a clip of that demo](https://pytorch.org/blog/pytorch-foundation-projects-featured-in-the-cloud-native-ai-stack-at-kubecon-cloudnativecon-north-america-2026/) was shown in the keynotes at KubeCon North America.

The KubeCon program also showed how far llm-d has spread. Sessions covered a telecom's year of operating cache-aware inference, inference cost tracking with OpenCost, simulation without GPUs, and llm-d's prefill and decode pools managed through KAITO.

Interest reached well beyond the conferences. For an outside view of the year, see the coverage of the CNCF announcement from [Forrester](https://www.forrester.com/blogs/kubecon-europe-2026-the-not-so-unseen-engine-behind-ai-innovation/), [Pulumi](https://www.pulumi.com/blog/kubecon-eu-2026-recap/) and [SiliconANGLE](https://siliconangle.com/2026/03/24/red-hat-bets-big-kubernetes-inference-llm-d-kubeconeu/), and of v1.0 from [NAND Research](https://nand-research.com/llm-d-1-0-open-distributed-inference-for-production-ai/), [TechTarget](https://www.techtarget.com/it-infrastructure/news/366652343/CNCFs-llm-d-10-tackles-high-AI-inference-costs) and [Techstrong.ai](https://techstrong.ai/ai-infrastructure/llm-d-1-0-takes-open-source-kubernetes-ai-inference-into-production/).

## What is next

v1.0 was a foundation, and the next steps come from running it. In 2027 the community is working in three directions:

- **A lower barrier to entry.** More tested configurations for new models and accelerators, and simulation that helps teams plan a deployment before they reserve hardware.
- **Day 2 for more teams.** Active-active routers, multi-cluster serving, and guides for high availability and rolling upgrades.
- **Deeper support for agents.** Fairness and ordering that understand agent sessions, so the serving layer can treat a long-running conversation as one piece of work.

## Thank you

llm-d is the sum of many contributions, and most of them never make a headline. Thank you to everyone who wrote or reviewed code, improved a guide, kept a nightly green, filed a careful bug report, answered a question on Slack, or helped run a SIG. Thank you to the teams who trusted llm-d with real traffic and told us what broke. And thank you to the communities we build on, including vLLM, SGLang, Kubernetes, Gateway API, LeaderWorkerSet, KServe, LMCache, Mooncake and NIXL.

If you would like to be part of the next year, there is room for you:

- **Try it:** start from a [well-lit path](https://llm-d.ai/docs/well-lit-paths) for your model and accelerator.
- **Talk to us:** join the [Slack community](https://llm-d.ai/slack) or the community call, Wednesdays at 12:30pm ET ([calendar](https://red.ht/llm-d-public-calendar)).
- **Contribute:** find a [SIG](https://llm-d.ai/community/sigs) or pick up an issue on [GitHub](https://github.com/llm-d).

Happy holidays from the llm-d community. Come build with us in 2027.
