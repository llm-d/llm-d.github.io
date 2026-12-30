---
title: DisaggregatedSet
custom_edit_url: https://github.com/kubernetes-sigs/lws/tree/main/site/content/en/docs/concepts/disaggregatedset
---

# DisaggregatedSet

:::note
This page is automatically mirrored from the [DisaggregatedSet documentation](https://lws.sigs.k8s.io/docs/concepts/disaggregatedset/) in [kubernetes-sigs/lws](https://github.com/kubernetes-sigs/lws). For day-2 operational guidance in llm-d (platform topology labels, router slice affinity, and Kueue), see [DisaggregatedSet Operations](../../operations/disaggregation/disaggregatedset.md).
:::


**DisaggregatedSet** is a Kubernetes controller and CRD (Custom Resource Definition) that extends
LeaderWorkerSet (LWS) to support **disaggregated inference** workloads — use cases where different
roles (e.g., prefill, decode, encode) need to run on separate, independently-scaled
groups of pods.

This is especially useful for large language model (LLM) inference services where:

- The **prefill** role (generating the initial KV cache from the input prompt) is compute-bound and benefits from larger pod groups.
- The **decode** role (token-by-token autoregressive generation) is memory-bandwidth-bound and can run on smaller groups.
- The **encode** role (optional context encoding) may have different resource requirements from either.

DisaggregatedSet was introduced in
[KEP-766](https://github.com/kubernetes-sigs/lws/tree/main/keps/766-DisaggregatedSet) to address
these multi-role, multi-resource serving patterns with a single, declarative Kubernetes resource.

![DisaggregatedSet concept](../../assets/lws/ds-concept.svg)

## Relationship to LeaderWorkerSet

DisaggregatedSet does **not** replace LeaderWorkerSet — it **orchestrates multiple LeaderWorkerSets**.

Each `role` defined in a `DisaggregatedSet` spec maps to an independent `LeaderWorkerSet`, deployed
in the same namespace. Child LeaderWorkerSets use a **slice index** and a **revision hash** in their names:

```
DisaggregatedSet "my-inference"
├── roles[0]: prefill  →  LeaderWorkerSet "my-inference-0-<rev>-prefill"
├── roles[1]: decode   →  LeaderWorkerSet "my-inference-0-<rev>-decode"
└── roles[2]: encode   →  LeaderWorkerSet "my-inference-0-<rev>-encode"
```

Naming format: `<DisaggregatedSet-name>-<slice>-<revision-hash>-<role-name>`.
The revision hash is dynamic — always select child resources with labels
(`disaggregatedset.x-k8s.io/name`, `disaggregatedset.x-k8s.io/role`,
`disaggregatedset.x-k8s.io/slice`) rather than hardcoding names.

Each child LWS inherits standard LWS capabilities such as subgroup policies,
exclusive placement, volume claim templates, and health monitoring. Rollout
strategy for the set is owned by the DisaggregatedSet controller (see below).

## Key Design Principles

1. **LWS-native** — DisaggregatedSet is built on top of LWS, not alongside it. This means LWS features (failure handling, subgroup topology, exclusive placement) are available per role. Note: rollout strategy is owned by the DisaggregatedSet controller, which replaces the per-LWS rollout to coordinate updates across roles.

2. **Coordinated rollouts** — Rollouts across roles are coordinated by DisaggregatedSet to preserve capacity ratios (e.g., prefill-to-decode ratio) throughout the update process. Each role's `rolloutStrategy.rollingUpdateConfiguration` sets its `maxSurge` and `maxUnavailable`, defaulting to `maxSurge: 0, maxUnavailable: 1` like a LeaderWorkerSet, so a rollout needs no capacity beyond the role's replicas. Set `maxSurge: 1, maxUnavailable: 0` on a role to bring the new revision up before the old one drains. A set-wide `canary.percent` can deliberately hold a rollout; see [One percentage for all roles](#one-percentage-for-all-roles). Native LWS partitions remain unsupported.

3. **Declarative** — The entire multi-role inference topology is expressed in a single YAML manifest, making it easy to version-control and apply via GitOps.

## Rollout availability

For a visual introduction to coordinated updates, see [Rollout Strategy](#rollout-strategy).
It explains the fractional coordination window and how it works alongside each role's `maxSurge` and `maxUnavailable`.

For routing requests while old and new revisions coexist, see [Revision Gating (with llm-d)](#revision-gating-with-llm-d).

Each role's `maxUnavailable` limits how many of its groups can be unavailable.
For fixed replica targets, its availability floor is
`max(0, replicas - maxUnavailable)`. If a required role still present in the target
has a floor of zero, the controller may remove its last old group without
waiting for every role in that old revision to retire together. Other roles
retain their own Ready-group floors, even while the old revision is incomplete.

This can interrupt service: a revision needs a Ready group in every required
role to serve traffic. For example, explicitly setting `maxUnavailable: 1`
permits a singleton Prefill role to be entirely unavailable, just like `100%`.
A fixed `1 Prefill / 2 Decode` update with explicit `maxSurge: 0` and
`maxUnavailable: 1` on both roles can drain old `1P/2D` to `0P/1D`, start new `1P/1D`,
then replace the remaining old Decode once the new Decode is Ready. Three
equal-size group slots suffice. The old Decode continues to count against its
own budget after Prefill is removed.

When every required current role has a positive floor, the controller also
preserves complete-revision serving capacity. A merely unhealthy peer does not
waive that protection. Keeping a singleton role continuously available requires
`maxUnavailable: 0` and a positive `maxSurge`, and can require spare capacity.
Bootstrap recovery can also require an extra group; scheduler rejection never
automatically lowers a positive availability floor to zero.

## Scaling during a rollout

For scale-up and scale-down comparisons, see [Role Scaling and Autoscaling](#scaling-during-a-rollout).

This applies to static `roles[].spec.replicas` and External [RoleScaler](#role-scaling-and-autoscaling) targets. Changing replicas or the scaling policy does not create a new revision.

| Setting under `scalingPolicy` | `Deferred` (default) | `Immediate` |
| --- | --- | --- |
| `scaleUpDuringRollout` | Grows the target through normal rollout batches. | Also fills the desired count minus replicas still requested in all old revisions, without waiting for the current batch to become Ready. |
| `scaleDownDuringRollout` | Defers shrinking already-created target replicas until old revisions drain. Old replicas can still retire. | Tries to remove excess old replicas first. If they must remain to serve traffic, it can shrink excess target replicas instead. |

To enable both Immediate behaviors:

```yaml
spec:
  scalingPolicy:
    scaleUpDuringRollout: Immediate
    scaleDownDuringRollout: Immediate
```

The fields are independent; omitting either preserves its `Deferred` behavior. Immediate scale-up fills requested capacity, not a readiness shortfall: loading groups already count, and losing readiness alone does not create another batch. It does not increase `maxSurge`, permit extra old reductions, or bypass renamed-role replacement safeguards. Immediate scale-down considers reductions now, but availability and startup safeguards can delay them.

For roles still required by the target, both old and target reductions protect `effective desired - maxUnavailable` Ready groups, with a minimum of zero. The effective count normally follows the latest request; under `scaleDownDuringRollout: Deferred`, an External role with overlapping old replicas keeps at least the already-created target count. Requesting more capacity raises this floor. If fewer groups are currently Ready, the controller preserves those groups while growing the target; a smaller old revision is not permission to reduce availability further.

If ordinary scale-up becomes blocked by coordination, the existing recovery rules can use one temporary extra group per eligible role. That role's existing target groups must all be Ready and its total Spec must be at its surge ceiling. The extra cannot stack while the role remains over its ceiling or waits for readiness. This does not enable `scaleDownDuringRollout: Deferred` to shrink the target in response to a lower replica request.

With `scaleDownDuringRollout: Immediate`, when the target revision has more replicas than its latest desired count, both Ordinal and Hash follow the same rule for each role:

- If any target Pod is assigned to a node, even if it is still loading, keep at least the final desired count. The same protection applies when scheduling information is incomplete.
- If every target group is confirmed unscheduled, the count may go below desired toward `desired + maxSurge - old replicas`. Availability checks and the first group of each required role still limit that reduction. This does not shrink a target already at or below desired.

For example, per role: old Spec/Ready 4, target Spec 5 with none Ready, desired 4, `maxSurge: 1`, and `maxUnavailable: 0`. A scheduled target can reduce to 4; an entirely unscheduled target can reduce to 1. The first case keeps 8 total groups above the latest ceiling of 5 until new readiness permits old groups to drain, potentially for a long time if startup stalls.

This protects the replica count, not particular Pods. It can keep some unscheduled groups alongside scheduled ones; removing excess above desired can still delete scheduled work, and placement may change before deletion.

Renamed-role rollouts can start a bounded next batch using Ready replacements without waiting for another old group to leave; if a target role later loses all Ready groups, recovery under either scale-down policy may reclaim extra groups, even Ready ones, while preserving the last Ready group per role and protected old capacity. With `scaleDownDuringRollout: Immediate`, completion requires old replicas to be gone and target Spec and Ready to equal the latest desired count, including zero.

See [KEP-1022](https://github.com/kubernetes-sigs/lws/tree/main/keps/1022-DisaggregatedSet-Scaling-During-Rollout) for the exact budgets, renamed-role availability, and recovery rules.

This project provides two complementary Kubernetes APIs for distributed AI/ML workloads: **LeaderWorkerSet (LWS)** (`leaderworkerset.x-k8s.io/v1`) and **DisaggregatedSet (DS)** (`disaggregatedset.x-k8s.io/v1`).

## Architecture: Two Complementary APIs

LeaderWorkerSet and DisaggregatedSet work together in a layered architecture:

- **LeaderWorkerSet (LWS)** (`leaderworkerset.x-k8s.io/v1`): A foundational API for deploying a group of pods as a single **unit of replication**. LWS addresses multi-node model-parallel inference where pods within a replica share fate, require tight co-location, and communicate via high-speed interconnects.
- **DisaggregatedSet (DS)** (`disaggregatedset.x-k8s.io/v1`): A higher-level orchestration API designed for **disaggregated inference** architectures (e.g., separating prefill and decode phases). DisaggregatedSet manages and coordinates multiple underlying LeaderWorkerSets as distinct roles within a unified logical workload. DisaggregatedSet uses LeaderWorkerSet as a core primitive, it composes multiple LeaderWorkerSets into a complete serving topology, handling cross-role coordination that individual pod groups cannot manage alone.

&#123;&#123;< ds-architecture >&#125;&#125;

## Comparison Matrix

| Feature / Dimension | LeaderWorkerSet (LWS) | DisaggregatedSet (DS) |
| :--- | :--- | :--- |
| **Primary Purpose** | Deploying a group of pods as a unit of replication | Orchestrating multi-role disaggregated serving topologies |
| **Unit of Replication** | Replica = 1 leader Pod + *N* worker Pods | Set = Multiple roles, each mapped to a child LWS |
| **Workload Type** | Homogeneous multi-node inference | Heterogeneous multi-role inference (prefill, decode, encode) |
| **CRD** | `leaderworkerset.x-k8s.io/v1` | `disaggregatedset.x-k8s.io/v1` |
| **Rollout Ownership** | LWS controller (`maxUnavailable`, `maxSurge`) | DisaggregatedSet controller (lockstep, ratio-preserving) |
| **Scaling** | Horizontal Pod Autoscaler (HPA) via scale subresource | Independent per-role scaling & full topology slice scaling |
| **Service Discovery** | Headless service per replica (`UniquePerReplica` subdomain policy) | Headless service per role with revision-aware routing |
| **Placement & Topology** | Exclusive topology placement & subgroups per replica | Slice-level placement policy and topology spread |
| **Failure Handling & Lifecycle** | Per-replica restart policies (`RecreateGroupOnPodRestart`, `None`, `RecreateGroupAfterStart`), isolating failure recovery to the affected pod group | Per-role LWS failure handling; coordinated rollout and drain across all roles |

## When to Use Which API

### Use LeaderWorkerSet when:
- All inference pods are **homogeneous** (same model sharding, same hardware requirements across all nodes).
- You do not need to separate prefill from decode (e.g., running standard tensor-parallel inference with vLLM, SGLang, or TensorRT-LLM).
- You need fine-grained control over pod subgroup placement or group restart policies within a single pod group.

### Use DisaggregatedSet when:
- You are deploying **disaggregated LLM inference** (e.g., vLLM with P/D disaggregation, SGLang, or llm-d) where distinct phases (such as prefill and decode) require different GPU types, different container images, or different pod group sizes.
- You want to scale prefill and decode replicas independently based on traffic patterns (e.g., prompt length vs. generation length).
- You require coordinated, lockstep rollouts across multiple roles without disrupting serving ratios or dropping requests.
- You want declarative management of a complex multi-role topology in a single Kubernetes manifest.
- You are evaluating or adopting disaggregated serving architectures with first-class Kubernetes support.

## Roles in DisaggregatedSet

A **Role** in DisaggregatedSet represents a distinct operational phase in a disaggregated serving architecture (e.g., `prefill`, `decode`, or `encode`). Each role defines its own pod specifications, scaling properties, and replica topology.

### Relationship to Child LeaderWorkerSets

Within each slice and revision, each role maps to its own child `LeaderWorkerSet`, managed by the DisaggregatedSet controller:

&#123;&#123;< ds-explorer kind="roles" >&#125;&#125;

Child LeaderWorkerSets follow the naming convention:
`<DisaggregatedSet-name>-<slice>-<revision-hash>-<role-name>`

:::note
The revision hash in the child resource name is dynamic across updates. Always select child resources using Kubernetes labels (`disaggregatedset.x-k8s.io/name`, `disaggregatedset.x-k8s.io/role`, `disaggregatedset.x-k8s.io/slice`) rather than hardcoding names.
:::


---

### Role Configuration Fields

A `DisaggregatedSet` spec defines a `roles` list where each entry represents a role (`DisaggregatedRoleSpec`):

| Field | Type | Description |
| :--- | :--- | :--- |
| `name` | `string` | Unique name for this role within the set (e.g., `prefill`, `decode`, `encode`). |
| `scaling` | `RoleScaling` | Optional scaling configuration. `scaling.mode: External` delegates replica management to an external autoscaler (e.g., HPA/KEDA via `DisaggregatedSetRoleScaler`). Default is `Static`. |
| `spec.replicas` | `*int32` | Number of LWS replicas (pod groups) for this role per slice. |
| `spec.leaderWorkerTemplate` | `LeaderWorkerTemplate` | Full pod template defining the leader and worker pod containers, resource requests/limits, restart policies, and subgroup configurations for this role. |
| `spec.rolloutStrategy` | `RolloutStrategy` | Optional rolling update configuration for this role. DisaggregatedSet coordinates updates across roles to maintain capacity ratios. |

---

### Example Multi-Role Configuration

Here is an example `DisaggregatedSet` defining independent `prefill` and `decode` roles with different pod group sizes and hardware accelerator configurations:

```yaml
apiVersion: disaggregatedset.x-k8s.io/v1
kind: DisaggregatedSet
metadata:
  name: disaggregatedset-sample
spec:
  roles:
  - name: prefill
    spec:
      replicas: 2
      leaderWorkerTemplate:
        size: 4
        workerTemplate:
          spec:
            containers:
            - name: vllm-prefill
              image: vllm/vllm-openai:latest
              resources:
                limits:
                  nvidia.com/gpu: "8"
  - name: decode
    spec:
      replicas: 4
      leaderWorkerTemplate:
        size: 2
        workerTemplate:
          spec:
            containers:
            - name: vllm-decode
              image: vllm/vllm-openai:latest
              resources:
                limits:
                  nvidia.com/gpu: "4"
```

---

### Independent Per-Role Capabilities

Because each role maps to an independent child LeaderWorkerSet, each role inherits all core LWS features tailored to its specific workload phase:

1. **Heterogeneous Hardware:**
   Prefill servers can run on high-bandwidth, high-compute accelerator nodes (e.g., 8-GPU tensor-parallel groups), while decode servers run on memory-optimized nodes (e.g., 2-GPU or 4-GPU groups).
2. **Independent Group Sizes:**
   Each role configures its own `leaderWorkerTemplate.size` and optional `subGroupPolicy`.
3. **Independent Autoscaling:**
   Prefill and decode roles can be scaled dynamically based on distinct metric signals (e.g., time-to-first-token vs. inter-token-latency) using `DisaggregatedSetRoleScaler`.
4. **Dedicated Storage:**
   Each role can configure its own `volumeClaimTemplates` for local model caching or intermediate tensor offloading.

### Virtual roles

`subRoles: [{name: interactive, replicas: 3}, {name: batch, replicas: 1}]` partitions
one parent's shared-template LWS into routing pools, totaling four groups per slice.
Parent `spec.replicas` is ignored and parent `scaling` must be omitted. Children may
use `scaling.mode: External` without `replicas`; their `<ds>-<parent>-<child>` RoleScalers
retain the single-slice restriction. Both Ordinal and Hash group identities are supported.

Route using the controller-owned `disaggregatedset.x-k8s.io/subrole` Pod label alongside
set/role/slice labels. Each child inherits independent rollout budgets; there is no parent cap.
Set `maxSurge` or `maxUnavailable` directly on a sub-role to override that setting:

```yaml
subRoles:
- name: interactive
  replicas: 3
  maxSurge: 1
  maxUnavailable: 0
- name: batch
  replicas: 1
  maxUnavailable: 1
```

Omitted settings still inherit the parent; explicit zero is not omission. Percentages
use the child's own replica target (surge rounds up, unavailability rounds down).
Changing these settings adjusts rollout pacing without creating a new revision.

`status.roleStatuses` lists parent aggregates, with current children nested in
`subRoleStatuses` using local names such as `interactive`. Use the parent total or the
child breakdown, not their sum. `SubRolesAssigned` reports coherent group assignment.
Labels can briefly duplicate during transfers. Ordinal requires a healthy retained prefix;
Hash prepares assignments using accepted per-child Ready floors. Pending operations block
further planning and desired changes until they complete.

Hash scale-down uses Kubernetes `controller.kubernetes.io/pod-deletion-cost` to prefer
removing unwanted groups. ReplicaSet first prefers unscheduled leaders, then compares
phase (Pending before Unknown before Running), then prefers not-Ready leaders, and only
then considers cost. This is intentional: keeping scheduled, healthy leaders takes
priority over our subrole preference. Selection remains best-effort: these checks concern
the leader, not the whole group, and ReplicaSet may not yet have observed a cost update.
For example, scaling `A=5,B=1` to `A=4,B=1` can temporarily remove B's only Ready group.
The controller observes the actual survivors and repairs their labels; it cannot guarantee
each child's availability budget during that interval. The planner still applies independent
budgets. The previous deletion cost is saved on the Pod and restored if it survives,
without overwriting newer external edits. There is no deletion webhook, and DisaggregatedSet
does not delete Pods directly. The normal default-enabled `PodDeletionCost` feature must be
enabled for the preference to apply.

See [KEP-960](https://github.com/kubernetes-sigs/lws/tree/main/keps/960-DisaggregatedSet-subroles)
for assignment ordering, recovery, rollout churn, and removing subroles.

## Slices in DisaggregatedSet

A **Slice** in DisaggregatedSet (introduced in [KEP-846](https://github.com/kubernetes-sigs/lws/tree/main/keps/846-disaggregatedset-slices)) represents a complete, self-contained replica of the entire multi-role serving topology (e.g., a full pair of `prefill` and `decode` roles).

Configured via the top-level `spec.slices` field, slices allow you to scale and duplicate an entire disaggregated inference architecture as a single declarative unit.

&#123;&#123;< ds-explorer kind="slices" >&#125;&#125;

---

### Why Use Slices?

#### 1. Scaling Identical Topologies Without YAML Duplication
Running multiple identical copies of a multi-role serving setup previously required duplicating manifests or creating multiple `DisaggregatedSet` resources. With `spec.slices`, scaling from 1 to *N* identical copies is a single-line configuration change:

```yaml
apiVersion: disaggregatedset.x-k8s.io/v1
kind: DisaggregatedSet
metadata:
  name: disaggregatedset-sample
spec:
  slices: 3
  roles:
  - name: prefill
    spec:
      replicas: 2
      leaderWorkerTemplate:
        size: 4
        workerTemplate:
          spec:
            containers:
            - name: vllm-prefill
              image: vllm/vllm-openai:latest
  - name: decode
    spec:
      replicas: 4
      leaderWorkerTemplate:
        size: 2
        workerTemplate:
          spec:
            containers:
            - name: vllm-decode
              image: vllm/vllm-openai:latest
```

#### 2. Accelerator Domain Confinement & Fault Isolation
Disaggregated inference architectures (such as vLLM or SGLang with KV-cache transfer) benefit when prefill and decode pods communicating with each other are confined to the same physical domain (e.g., an NVLink rack or high-bandwidth switch).
- Each slice provides a stable unit of identity that can be pinned or spread across physical topology domains.
- On NVIDIA Multi-Node NVLink (MNNVL) systems, LWS can also automatically provision and inject a shared per-slice DRA `ComputeDomain` across enrolled roles; see [Automatic ComputeDomain Management](../../accelerators/auto-compute-domain/).
- A failure or network disruption in one domain affects only that slice, while other slices continue serving traffic uninterrupted.

#### 3. Independent Rolling Updates per Slice
Each slice operates as an independent rolling update domain:
- When a pod template or image is updated, the controller rolls out updates across slices independently.
- Each slice maintains a version-synchronized serving topology (e.g., prefill and decode are updated in lockstep within the slice).
- Transient version differences between separate slices during a rollout do not break intra-slice KV cache transfer.
- To limit how many slices roll out at once, set `spec.rolloutStrategy.maxConcurrentSlices`.

#### 4. Zero-Downtime Scaling
Modifying `spec.slices` is treated strictly as a scale operation:
- **Scale-Up:** Adding a slice (e.g., increasing `slices` from 2 to 3) creates the new slice at the current active revision without restarting or modifying existing slices.
- **Scale-Down:** Reducing `slices` deletes the highest-indexed slice and gracefully terminates its child LeaderWorkerSets.

---

### Pacing Rollouts Across Slices

By default, a template update rolls all slices in parallel. Set `spec.rolloutStrategy.maxConcurrentSlices` to cap how many slices roll out at the same time:

```yaml
spec:
  slices: 4
  rolloutStrategy:
    maxConcurrentSlices: 2 # integer >= 1, or percentage "1%".."100%" of spec.slices
```

- **Values:** Accept an integer of at least `1`, or a percentage from `"1%"` to `"100%"`. Omit the field to roll all slices in parallel.
- **Percentage rounding:** The controller resolves percentages against `spec.slices` by rounding down with a minimum of `1`. For example, `"70%"` of 5 slices allows 3 concurrent slices, and `"10%"` of 5 allows 1.
- **Ordered admission:** The controller admits waiting slices in ascending slice index order while active rolling slices remain below the limit. Slices already in progress keep their slots.
- **Within-slice budgets:** Per-role `maxSurge`, `maxUnavailable`, and cross-role coordination operate unchanged inside each active slice.
- **Waiting slices:** Waiting slices stay on the old revision without target-revision LeaderWorkerSet or `ComputeDomain` objects until admission. Replica changes follow `spec.scalingPolicy`. `Immediate` scales the old revision in that direction, and `Deferred` holds the change until admission. When the new revision changes the `subRoles` layout of a role, the controller freezes that role on waiting slices until admission.
- **Dynamic changes:** Changing `maxConcurrentSlices` never starts a new rollout. Raising it admits more waiting slices immediately, and lowering it lets already-rolling slices finish without a pause. Adding new slices starts them directly on the target revision without consuming a rollout slot.
- **Composition with `canary`:** `spec.rolloutStrategy.canary` defines the target state for the current step, and `maxConcurrentSlices` caps how many slices move toward that state at once. In both `Groups` and `Slices` dimensions, a slice releases its slot once it settles at the canary hold, and set-wide `CanaryHeld` waits until all slices settle.

---

### Naming and Identification

Child resources belonging to a slice include the slice index in their name and labels:

#### Resource Naming Format
`<DisaggregatedSet-name>-<slice-index>-<revision-hash>-<role-name>`

Example for `slices: 2`:
- `my-inference-0-7f9b8c21-prefill`
- `my-inference-0-7f9b8c21-decode`
- `my-inference-1-7f9b8c21-prefill`
- `my-inference-1-7f9b8c21-decode`

#### Kubernetes Labels
Every child resource is labeled with:
- `disaggregatedset.x-k8s.io/name`: Name of the parent DisaggregatedSet
- `disaggregatedset.x-k8s.io/slice`: Slice index (`"0"`, `"1"`, ...)
- `disaggregatedset.x-k8s.io/role`: Role name (`"prefill"`, `"decode"`)
- `disaggregatedset.x-k8s.io/revision`: Revision hash of the resource

---

### Observing Slice Rollout Progress

`DisaggregatedSet.status` exposes three scalar fields for slice rollout progress:

- `status.targetRevision`: Revision hash computed from the desired templates.
- `status.updatedSlices`: Number of slices where every current role has a live target-revision `LeaderWorkerSet` and no active old revision remains.
- `status.updatingSlices`: Number of slices in mid-rollout.

Slices outside those two counts (`spec.slices - status.updatedSlices - status.updatingSlices`) wait on an earlier revision or await initial creation.
Replica readiness stays separate in `status.roleStatuses` and the `Available` condition.
During a settled `Slices` canary, selected slices retain `canary-stable` baseline workloads at zero replicas and count in `status.updatedSlices`.

Run `kubectl get disaggregatedset` (or `kubectl get dset`) to view slice progress:

```bash
kubectl get dset
# NAME           SLICES   UPDATED   UPDATING   AVAILABLE   AGE
# my-inference   4        2         1          False       10m

kubectl get dset -o wide
# NAME           SLICES   UPDATED   UPDATING   AVAILABLE   REVISION   AGE
# my-inference   4        2         1          False       7f9b8c21   10m
```

Combine `status.targetRevision` with the `disaggregatedset.x-k8s.io/slice` and `disaggregatedset.x-k8s.io/revision` labels on child `LeaderWorkerSet` objects to inspect one slice.

## Placement Policy in DisaggregatedSet

Disaggregated inference workloads have strict placement requirements:
- **Intra-Slice Locality:** Prefill and decode pods within the same slice exchange KV-cache data over high-speed networks and should be co-located within the same low-latency domain (such as an NVL72 rack or InfiniBand island).
- **Inter-Slice Isolation:** Slices of the same DisaggregatedSet should be spread across distinct physical domains so that hardware or power failures take down at most one slice.
- **Domain Exclusivity:** Highly sensitive production workloads may require exclusive access to an accelerator domain to prevent noisy-neighbor performance degradation.

DisaggregatedSet provides the `spec.placementPolicy` API (introduced in [KEP-848](https://github.com/kubernetes-sigs/lws/tree/main/keps/848-disaggregatedset-placement-policy)) to declaratively manage these constraints.

---

### Placement Policy Types

The `spec.placementPolicy` field defines the placement strategy and the target topology node-label key:

```yaml
spec:
  placementPolicy:
    type: ExclusiveSlice # or None, ExclusiveTopology
    topology: topology.kubernetes.io/rack
```

#### 1. `None` (Default)
The controller injects no placement constraints. Pods for all roles and slices are scheduled according to standard Kubernetes scheduling rules and any explicit node selectors or affinities defined directly on the pod templates.

#### 2. `ExclusiveSlice`
- **Co-location:** All roles (e.g. prefill and decode) belonging to the same slice are co-located in the same topology domain.
- **Spread:** Different slices of the same DisaggregatedSet are scheduled onto separate topology domains.
- **Sharing:** Slices from *other* DisaggregatedSets or other cluster workloads are permitted to share the domain if capacity allows.

**Use Case:** Cost-efficient production serving where you want low-latency KV-cache handoff within each slice and fault isolation across your slices, while allowing dense cluster bin-packing.

#### 3. `ExclusiveTopology`
- **Co-location & Spread:** Performs everything `ExclusiveSlice` does (co-locates roles within a slice and spreads slices across domains).
- **Exclusivity Among DisaggregatedSets:** Ensures that a topology domain holds at most one slice across all DisaggregatedSets (a 1:1 domain-to-slice mapping). Pods from other DisaggregatedSet slices are prevented from landing in the same domain.

:::note
Exclusivity is enforced via injected pod anti-affinity targeting DisaggregatedSet labels. Unrelated, non-DisaggregatedSet workloads do not match this anti-affinity and can still share the domain unless node taints or dedicated node pools are configured.
:::


**Use Case:** Production serving workloads that require dedicated accelerator domains without interference from other DisaggregatedSet slices.

---

### Comparison Matrix

| Policy Type | Intra-Slice Co-location | Inter-Slice Spread (Same Set) | Sharing with Other DisaggregatedSets |
| :--- | :---: | :---: | :---: |
| **`None`** | ❌ None | ❌ None | ✅ Allowed |
| **`ExclusiveSlice`** | ✅ Same domain | ✅ Different domains | ✅ Allowed |
| **`ExclusiveTopology`** | ✅ Same domain | ✅ Different domains | ❌ Disallowed (1:1 Domain Mapping) |

---

### Example Configuration

Below is an example DisaggregatedSet configured with `ExclusiveSlice` placement across physical racks:

```yaml
apiVersion: disaggregatedset.x-k8s.io/v1
kind: DisaggregatedSet
metadata:
  name: disaggregatedset-sample
spec:
  slices: 2
  placementPolicy:
    type: ExclusiveSlice
    topology: topology.kubernetes.io/rack
  roles:
  - name: prefill
    spec:
      replicas: 2
      leaderWorkerTemplate:
        size: 4
        workerTemplate:
          spec:
            containers:
            - name: vllm-prefill
              image: vllm/vllm-openai:latest
              resources:
                limits:
                  nvidia.com/gpu: "8"
  - name: decode
    spec:
      replicas: 4
      leaderWorkerTemplate:
        size: 2
        workerTemplate:
          spec:
            containers:
            - name: vllm-decode
              image: vllm/vllm-openai:latest
              resources:
                limits:
                  nvidia.com/gpu: "4"
```

In this example:
- **Slice 0** (prefill + decode pods) lands together on **Rack A**.
- **Slice 1** (prefill + decode pods) lands together on **Rack B**.

---

### How It Works Under the Hood

The DisaggregatedSet controller translates `placementPolicy` into Kubernetes `podAffinity` and `podAntiAffinity` rules and injects them into the generated child `LeaderWorkerSet` pod templates:

1. **Pod Affinity (Co-location):**
   Injected so that pods matching the parent DisaggregatedSet name and slice index (`disaggregatedset.x-k8s.io/slice`) must be scheduled in the same `topologyKey` domain.
2. **Pod Anti-Affinity (Spread & Exclusivity):**
   Injected so that pods matching the parent DisaggregatedSet with a *different* slice index (or any DisaggregatedSet for `ExclusiveTopology`) cannot land in the same domain.
3. **Hardware Agnostic:**
   The `topology` field uses standard Kubernetes node labels (e.g., `topology.kubernetes.io/rack`, `cloud.google.com/gke-placement-group`, `topology.kubernetes.io/zone`), making the placement policy fully portable across GPU, TPU, and CPU clusters.
4. **Rollout Semantics:**
   Affinity rules are injected when child LeaderWorkerSets are created. Changing `placementPolicy` on an active DisaggregatedSet takes effect on the next rollout.

## Role Scaling and Autoscaling

Roles scale independently: for example, prefill can grow in response to request queues
while decode responds to active batches and KV-cache usage. A replica is a **group**
of Pods, not necessarily one Pod. All Pods in a group must be Ready for that group to
count as Ready.

### How It Works

Each role has a desired replica count. The source of that count depends on its scaling mode:

| Mode | Target source | Write to |
| --- | --- | --- |
| `Static` (default) | Your manifest | `roles[].spec.replicas`, per slice |
| `External` | HPA, KEDA, or a custom scaler | The RoleScaler's `/scale` endpoint |

**DisaggregatedSetRoleScaler (DSRS)** gives an external autoscaler a stable target.
When you enable `scaling.mode: External`, the DisaggregatedSet controller creates
and maintains a DSRS named `<disaggregatedset-name>-<role-name>`. You do not create
this resource yourself.

&#123;&#123;< ds-role-scaler >&#125;&#125;

The autoscaler writes the desired count to the DSRS. The DisaggregatedSet controller
then manages the child LeaderWorkerSets needed to reach it, including rollout and
drain. The DSRS name stays the same while child names change with each revision, so
the autoscaler does not need to be retargeted after a pod-template update.

### Scaling during a rollout

A rolling update replaces revision A with B. Demand can change while both are running:
changing the replica target adjusts capacity without creating another revision.
The same scaling policies apply to **Static and External roles**, with either
Ordinal or Hash group identities.

#### Choose a scaling policy

Scale-up and scale-down have separate settings under `spec.scalingPolicy`. Both default to `Deferred`:

| Setting | `Deferred` (default) | `Immediate` |
| --- | --- | --- |
| `scaleUpDuringRollout` | Grow B in normal rollout batches, waiting for readiness when needed. | Request enough B groups to fill the desired count after subtracting groups still requested in A. |
| `scaleDownDuringRollout` | Keep requested B groups until old revisions drain. A can still retire. | Reduce safely now, preferring A before B. |

To enable both Immediate behaviors:

```yaml
spec:
  scalingPolicy:
    scaleUpDuringRollout: Immediate
    scaleDownDuringRollout: Immediate
```

You can enable either independently. Choosing Immediate scale-up does not enable Immediate scale-down.

The two illustrations below each use roughly 44 seconds of playback for readability.
Their recorded timestamps are unchanged, but they do not share a real-time playback scale.

#### When demand increases

Only B grows; A is never scaled back up. The scale-up policy determines whether new groups must wait behind a batch that is still starting.

For example, a role has **4 Ready groups in A** and **1 loading group in B**. Desired replicas increase from **4 to 10**, with `maxSurge: 1` and `maxUnavailable: 0`:

- **Deferred** keeps B at 1 for now: the existing group must become Ready before more groups are requested.
- **Immediate** grows B to **6 = 10 desired − 4 in A**, without waiting for the loading group. A keeps its four Ready groups.

Immediate counts requested groups, including those still loading, across **all** old revisions. A readiness drop alone does not request more groups. If old groups later retire safely, B can fill the newly available gap even without another replica-count change.

This extra growth reaches the desired count; it does not raise `maxSurge` or permit extra old-group deletions. Normal rollout growth may still use the allowed surge, and renamed-role safeguards still apply. Immediate can start more groups sooner, but cannot make them schedulable or Ready sooner.

&#123;&#123;< canvas-animation data="/animations/scaling-up.json" title="Deferred versus Immediate scale-up from 4 to 10 groups" >&#125;&#125;
Two recorded Kubernetes runs show how each policy grows B after demand rises from 4 to 10 groups per role. Model-loading readiness is controlled, and playback is compressed.
&#123;&#123;< /canvas-animation >&#125;&#125;

#### When demand decreases

The scale-down policy controls reductions independently of the scale-up policy. **Deferred** waits until old groups are gone before reducing B, which can temporarily keep more resources in use. **Immediate** tries to free resources sooner, removing old groups first; it can also remove excess B groups when safe.

The animation below reduces demand from **37 to 20 Prefill groups** and **19 to 10 Decode groups** while B is still loading. It compares the two **scale-down** policies using autoscaler requests, with both rollout budgets set to 10%. Scale-up remains Deferred in both examples.

&#123;&#123;< canvas-animation data="/animations/scaling-down.json" title="Deferred versus Immediate scale-down during a rollout" >&#125;&#125;
Two recorded Kubernetes runs with controlled model-loading readiness. Panels are aligned at the replica change; each shows its own observed state. Playback is compressed.
&#123;&#123;< /canvas-animation >&#125;&#125;

**Immediate does not mean instant removal.** Both scale-down policies follow your rollout budgets, so extra groups may need to stay while replacements become Ready. Freeing resources earlier does not necessarily make the whole rollout finish sooner.

During scale-down, the difference depends on how far the update has progressed; sometimes both policies can make the same changes. See [policy details and manual scaling](#scaling-during-a-rollout) for more.

### Configuration Example

#### 1. Enable External Scaling on the Role

In your `DisaggregatedSet` manifest, set `scaling.mode: External` on the role(s) you wish to autoscale:

```yaml
apiVersion: disaggregatedset.x-k8s.io/v1
kind: DisaggregatedSet
metadata:
  name: llm-serving
spec:
  roles:
  - name: prefill
    scaling:
      mode: External
    spec:
      leaderWorkerTemplate:
        size: 4
        workerTemplate:
          spec:
            containers:
            - name: vllm-prefill
              image: vllm/vllm-openai:latest
              resources:
                requests:
                  cpu: "16"
                limits:
                  nvidia.com/gpu: "8"
  - name: decode
    spec:
      replicas: 4
      leaderWorkerTemplate:
        size: 2
        workerTemplate:
          spec:
            containers:
            - name: vllm-decode
              image: vllm/vllm-openai:latest
              resources:
                limits:
                  nvidia.com/gpu: "4"
```

#### 2. Create an HPA Targeting the Role Scaler

Target the automatically created `DisaggregatedSetRoleScaler` by name (`<ds-name>-<role-name>`):

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: prefill-hpa
spec:
  scaleTargetRef:
    apiVersion: disaggregatedset.x-k8s.io/v1
    kind: DisaggregatedSetRoleScaler
    name: llm-serving-prefill
  minReplicas: 2
  maxReplicas: 10
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 80
```

#### 3. (Optional) KEDA ScaledObject Example

For event-driven autoscaling based on Prometheus metrics (such as vLLM queue depth or TTFT):

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: prefill-keda-scaler
spec:
  scaleTargetRef:
    apiVersion: disaggregatedset.x-k8s.io/v1
    kind: DisaggregatedSetRoleScaler
    name: llm-serving-prefill
  minReplicaCount: 2
  maxReplicaCount: 20
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus-k8s.monitoring.svc:9090
      metricName: vllm_num_requests_waiting
      query: sum(vllm_num_requests_waiting{model="meta-llama/Llama-3-70b"})
      threshold: "10"
```

### Observe capacity

The DisaggregatedSet reports each role's target in `status.roleStatuses[].desiredReplicas`,
alongside `replicas`, `readyReplicas`, and `updatedReplicas`. For an External role,
`desiredReplicas` is unset until its scaler exists.

`Available` is False until a scale-up completes. To tell whether the role still has
enough serving capacity while new groups start, read `MinimumReplicasAvailable`, or
compare `availableReplicas` with `minAvailableReplicas` in the role's status. See
[Watch availability during a rollout](#watch-availability-during-a-rollout).

### External scaling constraints

- **One slice:** External role scaling requires `spec.slices: 1`, or omission of
  `spec.slices` (which defaults to 1). Admission rejects `slices > 1` when any role
  uses `scaling.mode: External`.
- **Rollout budgets:** Percentages in the role's `rolloutStrategy.rollingUpdateConfiguration`
  resolve against the scaler's target. Because that target is unknown at admission,
  validation rejects `maxSurge` and `maxUnavailable` only when both are zero at every
  size, such as `0` and `0%`.
- **Generated names:** With the default `groupIdentity`, the DisaggregatedSet and
  External role names can be at most 31 characters combined. For example, a
  24-character DisaggregatedSet name leaves room for the role `prefill`.

The name limit reserves space for an 8-digit group index, the same space a
`groupIdentity: Hash` role reserves for its group key. An External role at that
limit can reach 100 million groups; beyond that, new groups' Pods cannot be created
because their `controller-revision-hash` label would be too long.

Existing External roles with the default `groupIdentity` that were admitted under
the earlier name limit retain that limit on updates. Admission warns when their
names cannot hold an 8-digit group index. Deleting and recreating the DisaggregatedSet
applies the 31-character limit, so shorten longer names before recreating it.

## Rollout Strategy

A serving application may need Encode, Prefill, and Decode to work together. Updating all the Encode groups while barely starting Prefill and Decode can leave new groups without the matching roles they need.

DisaggregatedSet coordinates their replacement **by proportion, not by equal numbers of groups**. The fractional coordination window limits how far one role's rollout can lead another. Separately, each role's `maxSurge` and `maxUnavailable` control extra replicas and availability.

The example below replaces **4 Encode, 13 Prefill, and 7 Decode groups** from revision A with revision B.

&#123;&#123;< canvas-animation data="/animations/fractional.json" title="Fractional rollout window: 4 Encode, 13 Prefill, and 7 Decode groups" >&#125;&#125;
Old A groups retire as new B groups become Ready. The moving 25-point window keeps the roles progressing together; both rollout budgets are 10%. Each square is a single-Pod group. Timing is illustrative.
&#123;&#123;< /canvas-animation >&#125;&#125;

### Set the rollout budgets

The unit is a **replica group**, which can contain a leader Pod and worker Pods. A group counts as Ready only when all its expected Pods are Ready. A running leader alone is not enough.

For example, set both budgets to `10%` in each role's `spec.rolloutStrategy.rollingUpdateConfiguration`:

```yaml
rolloutStrategy:
  rollingUpdateConfiguration:
    maxSurge: 10%
    maxUnavailable: 10%
```

- `maxSurge` allows extra groups above the desired count, including groups still starting. Percentages round **up**.
- `maxUnavailable` allows Ready capacity to fall below the desired count. Percentages round **down**. If both budgets resolve to `0` (for example, `20%` with `maxSurge: 0` below 5 groups), the controller uses `maxUnavailable: 1`.

The minimum Ready count is `desired - maxUnavailable`; the maximum requested count is `desired + maxSurge`. Both count across old and new revisions of the role. Terminating Pods can take time to disappear.

### One percentage for all roles

Use one set-wide percentage to hold a rollout for canary analysis:

```yaml
spec:
  rolloutStrategy:
    canary:
      percent: 25
      dimension: Groups
```

By default, this requests 25% of each role's replica groups on the new revision, independently in every slice. It works with both Ordinal and Hash groups, including virtual roles: each sub-role gets its own share. It does **not** set a traffic percentage or account for different GPU sizes.

To divide complete slices instead, set `dimension: Slices` inside the `canary` block. With eight slices of 1 Prefill + 1 Decode and `canary.percent: 25`, slices 0 and 1 roll to B while six stay on A. At 50%, slices 2 and 3 also roll to B; returning to 25% is rejected. A subsequent B → C update runs inside the selected slices, leaving the others on A.

Choose `Groups` (the default) or `Slices` explicitly; there is no automatic choice. Dimension changes are rejected during a partial canary, and `Slices` also requires an unchanged slice count. Finish at 100% or omit the percentage before changing them. Slice autoscaling is not part of this feature. See the [Argo CD slice example](#canary-complete-slices).

- Set `0` with the template change to start with all surviving groups old. Raise it to advance. **At `100` or with the percentage omitted, the rollout finishes and the old baseline can be cleaned up.** The completed version becomes the next canary's baseline. Without an old revision, initial creation still starts the full desired workload.
- Counts round up, keeping at least one old and one new group during a partial canary. At 25%, 4 groups become 3 old + 1 new; 8 groups become 6 old + 2 new. With just 2 groups, any partial percentage leaves 1 old + 1 new.
- A group canary starting at one group stays on the baseline. If both versions already have groups, an Immediate reduction to one instead retains their last pair, avoiding repeated restarts when demand moves between one and two. See [small-role behavior and capacity costs](#when-autoscaling-asks-for-one-group).
- Another template update replaces the canary while retaining its baseline. At 50%, an A/B hold becomes A/C: B rolls to C within the canary half, while A's groups remain unchanged at fixed demand and percentage. See the [animated example](#replace-the-canary-while-keeping-its-baseline).
- **Only Immediate applies demand changes during a partial canary**, independently for `scaleUpDuringRollout` and `scaleDownDuringRollout`. With Immediate in both directions, at 25%, scaling 3 old + 1 new up to 8 gives 6 old + 2 new; scaling back to 4 returns to 3 old + 1 new. Deferred keeps the previously accepted count in its direction, including for zero requests. Promotion and B → C replacement still proceed at that size. Saved counts survive restarts; switching to Immediate applies only the latest request. Readiness, `maxSurge`, and `maxUnavailable` still apply. At 100% or omission, ordinary policies resume, including normal Deferred readiness-paced scale-up.
- Percentage changes only move forward during a partial canary: `25 → 50` is allowed, but `50 → 25` and `25 → 0` are rejected. Start at `0` to hold the baseline before the first promotion. LWS records the oldest revision with surviving groups as the baseline and keeps that choice across controller restarts. This is not a judgment that the baseline is healthy at the application level.
- Starting another partial canary requires the [completion checks](#canary-status-and-completion) below. Writing `100` alone is not completion.
- Restoring the surviving baseline's templates makes it the desired target and converges fully to it, even if the percentage remains set. During a partial canary, baseline LWS templates survive even at zero replicas. Percentage changes alone cannot recreate a deleted revision after finalization at 100% or with the percentage omitted.
- The embedded LWS `partition` field remains unsupported. This control belongs to DisaggregatedSet, not the child LWS rollout.

:::danger
**Restore the stable templates in Git and remove `canary.percent` in the same change.** Removing the percentage alone would finish deploying the new templates. Wait for the rollback to finish, then explicitly set an initial percentage with the next canary release's templates.
:::


A settled, fully Ready hold reports `Progressing=True` with reason `CanaryHeld`, and its message includes the percentage and observed new/desired counts. For Git-driven promotion and health configuration with stock Argo CD, see [Canary Rollouts with Argo CD](#canary-rollouts-with-argo-cd). This is not native Argo Rollouts workload support.

Some requests cannot form a valid canary:

- A new positive partial group canary (`1`–`99`) cannot split a one-group role. The DisaggregatedSet controller keeps that whole slice on A and continues scaling it, so it remains a complete serving revision. `Progressing` explains the limitation rather than reporting a successful canary hold. Whole-slice canaries can avoid this limitation when at least two slices exist.
- If another role resumes from zero at one group, the controller keeps already-issued canary groups in its peers. For example, it retains Prefill A/B while Decode resumes on A only. B's Prefill does not count as serving until B also has Decode; further canary growth waits for Decode to split. This is not a settled hold.
- With Immediate in the corresponding direction, the controller can scale existing roles to and from zero. If every role reaches zero during a canary, it keeps A and the target's LWS templates at zero; scaling up restores the split rather than promoting the target. In slice mode, role resizing keeps the same selected slices.
- The recorded baseline must still contain the requested role/sub-role templates. Finish renames or role-layout changes before starting another canary. A missing template or ambiguous baseline identity cannot safely be guessed: `Progressing` explains why work is waiting. There is no separate canary-blocked condition.

#### When autoscaling asks for one group

Suppose A and B each run 1 Prefill + 4 Decode at 50%. If Immediate admits a Prefill reduction to one, LWS keeps **the existing A and B Prefill groups**, including groups still loading. Decode stays unchanged. Repeated Prefill requests of 1 → 2 → 1 therefore do not tear down and reload B.

This costs **one extra group per affected role/sub-role, per slice**, possibly for the entire partial canary. It uses the first surge slot; with `maxSurge: 0`, retaining the pair is an explicit one-group exception. During B → C, bounded bootstrap recovery can temporarily borrow a further slot, but retention keeps only one group across the canary side—not one per old revision.

Requested replicas remain one; observed counts show the extra group. `Progressing` explains the delayed reduction and `status.canary.settled` stays false, so the Argo CD health check remains Progressing. Demand returning to two removes the excess. An admitted zero request, promotion to 100%, or omission of the percentage releases retention. Deferred scale-down still queues reductions.

If Decode resumes from zero at one, it starts on A while the Prefill pair remains. B's Prefill does not count as serving without B Decode, and further canary growth waits for Decode to split. A fresh External role also starts with one group until its scaler is updated. Set an autoscaler minimum of two per required role/sub-role if the canary must start and settle without this boundary; an existing pair is protected from restarts even below that minimum.

With Ordinal virtual roles, shrinking their shared LWS can move sub-role labels onto already-running low-index groups before deleting higher ordinals. Because they share a Pod template, the survivors can serve Prefill without new Pods. A logical role's Pod names need not stay the same when a peer shrinks.

#### Canary status and completion

Tools can read the observed request and rollout identity without parsing condition messages:

```yaml
status:
  canary:
    percent: 25
    dimension: Groups
    baselineRevisions: [revision-a]
    targetRevision: revision-b
    settled: true
```

`settled` means the requested hold is Ready, not that application checks passed. The baseline list spans slices and can be empty while LWS identifies the baseline. Counts remain in `status.roleStatuses`, including sub-role counts. Match `status.observedGeneration` to `metadata.generation`; with External scaling, also compare reported `desiredReplicas` to the RoleScaler's `spec.replicas`, since those updates do not change the parent generation.

At `100` or omission, **`status.canary` remains with `settled: false` until all old LWS objects disappear**, including objects still being deleted. Admission allows a new partial canary only when:

- The controller has observed the current generation.
- `status.canary` is absent.
- Every role reports `updatedReplicas == replicas`.

These checks reject a quick `50 → 100 → 25` before finalization finishes. They do not require `Available=True`: unready Pods or a single-revision scale-up do not by themselves prevent the next canary. Initial creation without history proceeds normally. Once complete, the current version becomes the next baseline; commit the next starting percentage together with the next templates.

### What is the fractional window?

The window limits how far one role can get ahead of the others. Its width is **`1 / smallest non-zero role count`**, calculated automatically.

For the old revision, progress is the fraction of its original groups removed. The window moves with the least-advanced role; the others can advance within its width. **It is not a batch size.**

The new revision's growth is coordinated separately, using the fraction of each role's target already requested.

### The window is not an unavailability allowance

Fitting inside the window is not enough: a removal must also respect each role's **`maxUnavailable` budget**.

The new revision counts as replacement serving capacity only once it has a Ready group in **every required role**. Groups still starting do not count as Ready capacity.

### Watch availability during a rollout

The DisaggregatedSet reports two different signals:

- `Available` means every role has reached its desired count, with all of it Ready and updated. It can be False while existing groups still serve, and True before empty old LWS objects finish being deleted.
- `MinimumReplicasAvailable` compares serving capacity with the availability floor for the **latest requested demand**. A requested scale-up can make it False even when all existing groups remain Ready.

A successful partial canary hold reports `Progressing=True` with reason `CanaryHeld` and **`Available=False`**, even when all requested groups are Ready and serving. Do not use `Available=False` alone as an outage alert during a hold. Monitor serving counts and application health alongside `MinimumReplicasAvailable`, accounting for pending demand; the replica floor does not check errors, latency, or model output.

During a partial canary, the **planner's floor** and the **role requirements used to count `availableReplicas`** follow admitted demand, not a queued Deferred request. Requesting zero does not make a still-required role optional; a queued increase from an admitted zero does not reactivate it yet.

However, `minAvailableReplicas` and `MinimumReplicasAvailable` still use the latest **requested** demand. For example, a Deferred request from 4 to 8 groups with `maxUnavailable: 0` leaves 4 serving groups but raises the reported minimum to 8. The condition becomes False without any loss of serving capacity; do not treat this queued increase alone as an outage.

Each entry in `status.roleStatuses` (and its `subRoleStatuses`) shows the numbers behind it:

- `minAvailableReplicas` is the requested-demand floor, `desired - maxUnavailable` per slice, totalled across slices. It is unset while the role's target is unknown, and the condition is then `Unknown`, unless another role is already below its floor, which makes it `False`.
- `availableReplicas` counts Ready groups that can actually serve: those in a revision of a slice where **every required role** has a Ready group. A Ready Prefill group in the old revision does not count without a Ready old Decode, even when new Decode groups are Ready.

For example, with `maxUnavailable: 1`, a 4-group Decode role being replaced reports `minAvailableReplicas: 3`. While three old groups still serve, `MinimumReplicasAvailable` stays True; if one more is lost before its replacement is Ready, it becomes False and names the role, for example `decode (2/3)`.

A scale-up is judged against the new target. Raising Decode from 4 to 6 with `maxUnavailable: 1` sets the floor to 5, so the condition is False until one new group is Ready. Use a larger `maxUnavailable`, such as a percentage, if scale-ups should not count as a shortfall.

These checks govern ordinary rollout steps; they cannot prevent unrelated Pod or node failures or guarantee enough GPU capacity. For changing replica counts, see [Scaling during a rollout](#scaling-during-a-rollout). The [design proposal](https://github.com/kubernetes-sigs/lws/tree/main/keps/766-DisaggregatedSet#n-dimensional-rolling-update-algorithm) also covers interrupted rollouts and bounded recovery.

### Pace rollouts across slices

For a multi-slice `DisaggregatedSet`, per-role `maxSurge` and `maxUnavailable` govern updates inside each slice. By default, every slice rolls in parallel.

Set `spec.rolloutStrategy.maxConcurrentSlices` to limit how many slices roll out at once:

```yaml
spec:
  slices: 4
  rolloutStrategy:
    maxConcurrentSlices: 1
```

The field accepts an integer of at least `1` or a percentage from `"1%"` to `"100%"` of `spec.slices`. Percentages round down with a minimum of `1`.

The controller admits waiting slices in ascending slice index order as active slices finish. Waiting slices stay on the old revision, follow `spec.scalingPolicy`, and do not create target-revision LeaderWorkerSet or `ComputeDomain` objects until admission.

`maxConcurrentSlices` composes with `spec.rolloutStrategy.canary` in both `Groups` and `Slices` dimensions. `canary` sets the target split for the current step, and `maxConcurrentSlices` bounds how many slices move toward that split in parallel. See [Slices in DisaggregatedSet](#pacing-rollouts-across-slices) for details.

## Canary Rollouts with Argo CD

Argo CD applies your YAML from Git; **DisaggregatedSet performs the canary rollout**. Add a health check so Argo CD shows when each requested percentage is ready. No custom Argo CD image is needed. The percentage controls replica groups or slices, not request-traffic weights.

Before starting, install an LWS release and matching CRDs that support `spec.rolloutStrategy.canary.percent`.

#### Argo CD versions

This guide works with **Argo CD 3.0.0 and later**. Use a maintained release [compatible with your Kubernetes version](https://argo-cd.readthedocs.io/en/stable/operator-manual/tested-kubernetes-versions/).

### Configure Argo CD

#### Add the health check

Without this customization, Argo CD can sync a DisaggregatedSet without assessing its readiness. Save this merge patch as `argocd-canary-health.yaml`:

```yaml
data:
  resource.customizations.health.disaggregatedset.x-k8s.io_DisaggregatedSet: |
    local waiting = {status = "Progressing", message = "Waiting for the current DisaggregatedSet status"}
    local generation = obj.metadata and obj.metadata.generation
    if generation == nil or obj.status == nil or obj.status.observedGeneration ~= generation then
        return waiting
    end

    local available = nil
    local progressing = nil
    for _, condition in ipairs(obj.status.conditions or {}) do
        if condition.observedGeneration == generation and condition.status == "True" then
            if condition.type == "Progressing" then
                progressing = condition
            elseif condition.type == "Available" then
                available = condition
            end
        end
    end

    if progressing ~= nil then
        local status = "Progressing"
        if progressing.reason == "CanaryHeld" then
            status = "Healthy"
        end
        return {status = status, message = progressing.message or progressing.reason}
    end
    if available ~= nil then
        if obj.status.canary ~= nil then
            return {status = "Progressing", message = "Waiting for previous canary baseline cleanup"}
        end
        return {status = "Healthy", message = available.message or "All roles are ready"}
    end
    return waiting
```

Replace `YOUR_CONTEXT` and, if needed, the Argo CD namespace:

```sh
kubectl --context YOUR_CONTEXT -n argocd patch configmap argocd-cm \
  --type merge --patch-file argocd-canary-health.yaml
```

This replaces the health customization for this kind, not other ConfigMap entries. If Git or Helm manages `argocd-cm`, make the change there instead. Argo CD loads it automatically; refresh the Application to see the result.

The check reports **Healthy** for a Ready partial hold (`CanaryHeld`) or a completed rollout, and **Progressing** while work remains or status is stale. At 100% or omission, it waits for `status.canary` to clear after baseline cleanup, even if `Available=True`. Healthy is not approval to promote: check application errors, latency and model output yourself.

:::warning
`Available=True` requires every desired group to be Ready **on the new revision**. At 25%, 3 A + 1 B can all be Ready while `Available=False`. The Argo CD health check above reports this settled hold as **Healthy**. Monitor serving counts and application health alongside `MinimumReplicasAvailable`: a queued Deferred increase can make that condition False without losing serving capacity. See [availability during a rollout](#watch-availability-during-a-rollout).
:::


#### Connect your deployment repository

Keep your existing Application, or save this as `inference-application.yaml`. Replace the repository, branch, path and destination. The `inference` namespace must already exist.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: inference
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/YOUR_ORG/inference-config.git
    targetRevision: production
    path: inference/prod
  destination:
    server: https://kubernetes.default.svc
    namespace: inference
```

```sh
kubectl --context YOUR_CONTEXT apply -f inference-application.yaml
argocd app sync inference
```

You can also sync from the UI. **Synced** means the configuration matches Git; **Healthy** means the requested groups are Ready. An Application can be Synced while still Progressing.

### Promote through Git

Start with a healthy revision A. In **one Git commit**, change the intended role templates to B and add the initial hold to the existing manifest:

```yaml
spec:
  rolloutStrategy:
    canary:
      percent: 0
      dimension: Groups
```

Keep the rest of your configuration. Committing the templates before the hold can let B deploy immediately. Without an older revision, initial creation starts the full workload even at `0`.

Commit, push and sync. Once Healthy, check the application, then change the percentage to `25`, commit and sync again. Repeat for `50` and `100`. With four Prefill and eight Decode groups, settled counts are:

| Percentage | A Prefill / Decode | B Prefill / Decode |
| --- | --- | --- |
| `0` | 4 / 8 | 0 / 0 |
| `25` | 3 / 6 | 1 / 2 |
| `50` | 2 / 4 | 2 / 4 |
| `100` | 0 / 0 | 4 / 8 |

**Promotion is forward-only:** `50 → 25` and `25 → 0` are rejected. Leave the percentage unchanged to hold. Readiness and rollout budgets govern the transitions; the table omits temporary surge groups.

**100% finalizes the canary**, as does omitting the percentage. Wait for rollout and old-revision cleanup before starting another canary; writing `100` alone is not completion. DisaggregatedSet enforces the [completion checks](#canary-status-and-completion). For the next release, commit its starting percentage together with its new templates—leaving `100` configured would not pause it.

&#123;&#123;< canvas-animation data="/animations/canary-promotion.json" title="Promote a canary: 0 → 25 → 50 → 100%" >&#125;&#125;
New groups become Ready before old groups leave, using `maxSurge: 1` and `maxUnavailable: 0` per role. This and the examples below are illustrations, not cluster recordings.
&#123;&#123;< /canvas-animation >&#125;&#125;

### Roll back

:::danger
**Restore A's role templates and remove `canary.percent` in the same Git commit**, then sync. Removing the percentage without restoring A would finish deploying B.
:::


The DisaggregatedSet controller reuses A's surviving LeaderWorkerSets or recreates them from the restored templates, following readiness and availability budgets. Wait for completion before starting another canary.

### Change demand during a canary

**Only Immediate applies demand changes during a partial hold.** Deferred, the default, queues changes in its direction while promotion can still progress at the previously accepted size. Configure the two directions independently on the DisaggregatedSet:

```yaml
spec:
  scalingPolicy:
    scaleUpDuringRollout: Immediate
    scaleDownDuringRollout: Immediate
```

Immediate resizes both shares: at 25%, growing from 4 to 8 groups changes 3 A + 1 B into 6 A + 2 B. Queued Deferred demand keeps Argo CD Progressing. At 100% or omission, ordinary rollout scaling policies resume.

:::warning
A new Groups canary needs at least two groups per active role/sub-role to split. An already-running canary can retain its last A/B pair when demand drops to one—even with `maxSurge: 0`—and remains Progressing. See [small-role behavior and capacity costs](#when-autoscaling-asks-for-one-group).
:::


### More examples

<details>
<summary>Compare Deferred and Immediate scaling</summary>

&#123;&#123;< canvas-animation data="/animations/canary-deferred.json" title="Deferred queues demand, not promotion" >&#125;&#125;
Request more capacity, promote to 50%, then request less. Deferred keeps the admitted size in both directions.
&#123;&#123;< /canvas-animation >&#125;&#125;

&#123;&#123;< canvas-animation data="/animations/canary-scaling.json" title="Autoscale both revisions at 25%" >&#125;&#125;
Immediate doubles demand, then halves it. Both revisions resize; availability and surge budgets still apply.
&#123;&#123;< /canvas-animation >&#125;&#125;

</details>

<details id="canary-complete-slices">
<summary>Canary complete slices</summary>

For small roles, divide complete slices instead of each role's groups. Use Static scaling; slice autoscaling and External scaling with multiple slices are not supported.

This example requires eight slices already running. If needed, change `spec.slices` in a separate Git commit and wait for completion first. Then commit the new templates and this configuration **without changing the slice count**:

```yaml
spec:
  slices: 8
  rolloutStrategy:
    canary:
      percent: 25
      dimension: Slices
```

Two slices roll to B and six stay on A. The same health check works. During a partial hold, changes to the dimension or slice count are rejected.

&#123;&#123;< canvas-animation data="/animations/canary-slices.json" title="Canary complete slices" >&#125;&#125;
Promote selected Prefill/Decode pairs, replace B with C, then finish. These are settled states; each slice rolls progressively within its budgets.
&#123;&#123;< /canvas-animation >&#125;&#125;

</details>

<details id="replace-the-canary-while-keeping-its-baseline">
<summary>Replace B with C while keeping A</summary>

Keep `canary.percent: 50` and demand unchanged, but update the templates to C. A's half stays untouched while B rolls to C. Availability budgets use the full workload, including A.

&#123;&#123;< canvas-animation data="/animations/canary-replacement.json" title="Replace B with C; keep baseline A" >&#125;&#125;
A keeps two Prefill and four Decode groups while Ready C groups replace B in the other half.
&#123;&#123;< /canvas-animation >&#125;&#125;

</details>

## Revision Gating (with llm-d)

During a DisaggregatedSet rollout, old and new Pods run together. LWS creates and retires those Pods; the **llm-d rollout screener** decides which revision receives each request.

Prefill and Decode from different revisions may use incompatible KV-cache formats or transfer protocols. The screener keeps the two phases on the same revision.

&#123;&#123;< canvas-animation data="/animations/gating.json" title="Revision gating with llm-d during a DisaggregatedSet rollout" >&#125;&#125;
The same gating applies to either router deployment option. Each square is a Pod; percentages are expected shares of new requests, not exact quotas. Selected snapshots and timing are illustrative.
&#123;&#123;< /canvas-animation >&#125;&#125;

### How traffic moves

First, a revision needs at least one **Ready Pod in every required role**. B receives no traffic while its Prefill Pod is missing or still starting, even if its Decode Pods are Ready.

With `max-role`, the screener finds the role with the most Ready Pods **across all eligible revisions**. It uses that same role to calculate each revision's traffic share. Here, Decode is largest: six Ready Decode Pods in A and four in B give B a **40% probability** of receiving a new request. More B Pods becoming Ready changes that split as the rollout progresses.

The weights count Ready **Pods**, not replica groups, GPUs, or measured serving capacity. This approximation works best when the role ratio and per-Pod capacity remain similar across revisions. It does not replace LWS's rollout availability checks.

### One shared router or one per role

**One shared llm-d router** is the simpler starting point. One scheduling call can run both profiles. The screener chooses a revision before either profile runs, so Prefill and Decode use the same revision.

**One router per role** separates Prefill and Decode into two router deployments. The **llm-d coordinator** carries the revision choice between them:

- A Prefill llm-d router, which chooses the revision.
- The llm-d coordinator, which copies Prefill's `x-llm-d-disagg-revision` response header into the Decode request.
- A Decode llm-d router, which reuses that revision instead of making another weighted choice.

The split is per **role**, not per revision: each router can serve A and B during the rollout. Either layout can use multiple replicas of each router deployment.

The header must be forwarded between separate Prefill and Decode scheduling calls, even if those calls use the same router deployment.

### Configure llm-d

Add this entry to the top-level `plugins` list in your llm-d `EndpointPickerConfig`. With separate routers, configure it in both. Installing LWS alone does not configure the router.

```yaml
plugins:
- type: disaggregatedset-rollout-screener
  name: rollout-screener
  parameters:
    scope:
      labelSelector: "disaggregatedset.x-k8s.io/name=my-set"
    revisionGating:
      mode: max-role
      requiredRoles: [prefill, decode]
      # All fields below are optional; their default values are shown.
      revisionHeaderName: x-llm-d-disagg-revision
      revisionLabelKey: disaggregatedset.x-k8s.io/revision
      roleLabelKey: disaggregatedset.x-k8s.io/role
```

Replace `my-set` and the role names with yours. Each router must be able to see both roles and all revisions of the set.

See the [llm-d rollout screener documentation](https://github.com/llm-d/llm-d-router/blob/v1.1.0/pkg/epp/framework/plugins/requesthandling/screener/disaggregatedsetrollout/README.md) for the full setup, including coordinator configuration and advanced options.

## Labels, Annotations and Environment Variables

### Labels

| Key                                                  | Description                                                                       | Example                        | Applies to                     |
| ---------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------ | ------------------------------ |
| `leaderworkerset.sigs.k8s.io/name`                   | The name of the LeaderWorkerSet object to which these resources belong.           | leaderworkerset-multi-template | Pod, StatefulSet, Service, ComputeDomain |
| `leaderworkerset.sigs.k8s.io/template-revision-hash` | Hash used to track the controller revision that matches a LeaderWorkerSet object. | 5c5fcdfb44                     | Pod, StatefulSet, ComputeDomain |
| `leaderworkerset.sigs.k8s.io/group-index`            | The group to which it belongs.                                                    | 0                              | Pod, StatefulSet (only worker), ComputeDomain |
| `leaderworkerset.sigs.k8s.io/group-key`              | Unique key identifying the group.                                                 | 689ce1b5...b07                 | Pod, StatefulSet (only worker) |
| `leaderworkerset.sigs.k8s.io/worker-index`           | The index or identity of the pod within the group.                                | 0                              | Pod                            |
| `leaderworkerset.sigs.k8s.io/subgroup-index`         | Tracks which subgroup the pod is part of.                                         | 0                              | Pod (only if SubGroup is set)  |
| `leaderworkerset.sigs.k8s.io/subgroup-key`           | Pods that are part of the same subgroup will have the same unique hash value.     | 92904e74...801                 | Pod (only if SubGroup is set)  |
| `disaggregatedset.x-k8s.io/name`                     | The name of the DisaggregatedSet object to which these resources belong.          | disaggregatedset-sample        | LeaderWorkerSet, Service, Pod, ComputeDomain |
| `disaggregatedset.x-k8s.io/role`                     | The DisaggregatedSet role for the resource.                                       | prefill                        | LeaderWorkerSet, Service, Pod  |
| `disaggregatedset.x-k8s.io/slice`                    | Slice index for the resource within the DisaggregatedSet.                         | 0                              | LeaderWorkerSet, Service, Pod, ComputeDomain |
| `disaggregatedset.x-k8s.io/revision`                 | Revision hash used to track a DisaggregatedSet rollout.                           | a1b2c3d4                       | LeaderWorkerSet, Service, Pod, ComputeDomain |
| `leaderworkerset.sigs.k8s.io/compute-domain-owner-uid` | UID of the managing LeaderWorkerSet or DisaggregatedSet (`AutoComputeDomain`).  | 11111111-...-111111111111      | ComputeDomain                  |

### Annotations

| Key                                                       | Description                                                            | Example                          | Applies to                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `leaderworkerset.sigs.k8s.io/size`                        | The total number of pods in each group.                                | 4                                | Pod                                                                                    |
| `leaderworkerset.sigs.k8s.io/replicas`                    | Replicas Number of leader-workers groups.                              | 3                                | StatefulSet (only leader)                                                              |
| `leaderworkerset.sigs.k8s.io/leader-name`                 | The name of the leader pod.                                            | leaderworkerset-multi-template-0 | Pod (only worker)                                                                      |
| `leaderworkerset.sigs.k8s.io/exclusive-topology`          | Specifies the topology for exclusive 1:1 scheduling.                   | cloud.google.com/gke-nodepool    | LeaderWorkerSet, Pod (only if exclusive-topology is used)                              |
| `leaderworkerset.sigs.k8s.io/subdomainPolicy`             | Determines what type of domain will be injected.                       | UniquePerReplica                 | Pod (only if leader and subdomainPolicy set to UniquePerReplica)                       |
| `leaderworkerset.sigs.k8s.io/subgroup-size`               | The number of pods per subgroup.                                       | 2                                | Pod (only if SubGroup is set)                                                          |
| `leaderworkerset.sigs.k8s.io/subgroup-exclusive-topology` | Specifies the topology for exclusive 1:1 scheduling within a subgroup. | topologyKey                      | LeaderWorkerSet, Pod (only if SubGroup is set and subgroup-exclusive-topology is used) |
| `leaderworkerset.sigs.k8s.io/leader-requests-tpus`        | Indicates if the leader pod requests TPU.                              | true                             | Pod (only if leader pod requests TPU)                                                  |
| `leaderworkerset.sigs.k8s.io/group-restart-counts`        | Stores restart budget consumed by each revision and replica group.     | `{"abc123/0":3}`                 | LeaderWorkerSet (only if maxGroupRestarts is set)                                      |
| `leaderworkerset.sigs.k8s.io/group-restart-budget-exhausted` | Marks the retained leader after its group exhausts its restart budget. | true                             | Pod (only leader)                                                                      |
| `leaderworkerset.sigs.k8s.io/recover`                     | Set to `true` on a retained leader to explicitly recover its exhausted group. | true                       | Pod (only an exhausted leader)                                                         |
| `disaggregatedset.x-k8s.io/initial-replicas`              | Replica baseline used by the controller when the DisaggregatedSet revision becomes old. | 2                    | LeaderWorkerSet                                                                         |
| `leaderworkerset.sigs.k8s.io/auto-compute-domain`         | Enables or disables per-replica automatic NVIDIA DRA ComputeDomain management (`enabled` / `disabled`). | enabled  | LeaderWorkerSet, DisaggregatedSet role                                                 |
| `disaggregatedset.x-k8s.io/auto-compute-domain`           | Enables or disables per-slice automatic NVIDIA DRA ComputeDomain management (`enabled` / `disabled`).   | enabled  | DisaggregatedSet, DisaggregatedSet role                                                |
| `leaderworkerset.sigs.k8s.io/compute-domain-containers`   | Comma-separated container names to inject the ComputeDomain DRA claim into. | vllm                         | PodTemplateSpec (`leaderTemplate`, `workerTemplate`)                                   |
| `leaderworkerset.sigs.k8s.io/compute-domain-prefix`       | Controller-managed prefix (`<lwsName>-<uid5>`) used by the pod webhook to derive replica ComputeDomain names. | deepseek-r1-391a8 | PodTemplateSpec (leader)                                                        |
| `leaderworkerset.sigs.k8s.io/compute-domain-name`         | Controller-managed ComputeDomain name shared by a replica's leader and worker pods. | deepseek-r1-391a8-abc-0-x7k9p | Pod (leader), PodTemplateSpec (worker)                                          |
| `volcano.sh/network-topology-highest-tier-allowed` | Highest HyperNode tier allowed for each replica. Must be a non-negative integer. | `"1"` | LeaderWorkerSet |
| `volcano.sh/network-topology-mode` | Volcano topology mode: `hard` (default) or `soft`. Requires the tier annotation. | `hard` | LeaderWorkerSet |

See [Volcano Network Topology](leaderworkerset.md#volcano-network-topology)
for setup and examples.

### Environment Variables

| Key                          | Description                                                    | Example                                                                                         | Applies to                         |
| ---------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------- |
| `LWS_LEADER_ADDRESS`         | The address of the leader via the headless service.            | leaderworkerset-multi-template-0.leaderworkerset-multi-template.default                         | Pod                                |
| `LWS_GROUP_SIZE`             | Tracks the size of the LWS group.                              | 4                                                                                               | Pod                                |
| `LWS_WORKER_INDEX`           | The index or identity of the pod within the group.             | 2                                                                                               | Pod                                |
| `DISAGGREGATEDSET_NAME`      | The name of the parent DisaggregatedSet.                       | disaggregatedset-sample                                                                        | Pod (only if managed by a DisaggregatedSet) |
| `DISAGGREGATEDSET_ROLE`      | The role of the pod within the DisaggregatedSet.               | prefill                                                                                         | Pod (only if managed by a DisaggregatedSet) |
| `DISAGGREGATEDSET_SLICE`     | The slice index of the pod within the DisaggregatedSet.        | 0                                                                                               | Pod (only if managed by a DisaggregatedSet) |
| `DISAGGREGATEDSET_REVISION`  | The revision hash used to identify the DisaggregatedSet rollout. | a1b2c3d4                                                                                      | Pod (only if managed by a DisaggregatedSet) |
| `TPU_WORKER_HOSTNAMES`       | Comma-separated DNS hostnames of TPU workers in the group (or subgroup when `subGroupPolicy` is set). | test-sample-1-5.default,test-sample-1-6.default,test-sample-1-7.default,test-sample-1-8.default | Pod (only if TPU enabled)          |
| `TPU_PROCESS_ADDRESSES`      | Comma-separated `<hostname>:<port>` coordination endpoints matching `TPU_WORKER_HOSTNAMES`. | test-sample-1-5.default:8476,test-sample-1-6.default:8476,test-sample-1-7.default:8476,test-sample-1-8.default:8476 | Pod (only if TPU enabled)          |
| `TPU_PROCESS_PORT`           | Coordination port for the TPU container (defaults to `8476`).  | 8476                                                                                            | Pod (only if TPU enabled)          |
| `TPU_WORKER_ID`              | Zero-based ID of the TPU worker in the group (or subgroup).    | 0                                                                                               | Pod (only if TPU enabled)          |
| `TPU_NAME`                   | Leader hostname identifying the TPU group.                     | test-sample-1                                                                                   | Pod (only if TPU enabled)          |

Other labels and annotations can be exposed to a container with the
[Downward API](https://kubernetes.io/docs/concepts/workloads/pods/downward-api/).
