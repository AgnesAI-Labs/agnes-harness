---
name: subagent-coordination
description: Route the main loop from planning to execution and back to review. Decide separately what to run in parallel.
---

# Fusion coordination

## Task-Shape Routing Matrix

Optimize time to a verified result. **Plan the split → dispatch the ready wave → confirm launches → adjust your own execution → integrate and review.** If nothing benefits from delegation, skip the launch steps. Sending work away does not change this session's model or effort.

### Plan the next executable stretch

Explore to resolve uncertainty. A plan is ready when you know the next actions, how to check them, and what would invalidate the approach. A small follow-up may already have all three. Don't produce a separate planning artifact just to switch. Answer a question, explanation or read-only review directly; if the work is still choosing a design or discovering an argument, keep reasoning until you have a method.

### Dispatch before changing the main loop

Identify parallel work during planning. Reading inputs, probing feasibility and settling interfaces are still planning when they determine the split. Ask **what can I finish before the first child reports, and what actually needs its result?** Keep a useful part of the critical path here.

- Check the current explicit effort against each chosen target. Children inherit it at launch, not the target's usual execution level. When compatible, launch the ready group **before** switching or lowering for your own work. Never put a model or effort change in the launch batch.
- Check each receipt. A refusal is not a launch. Resolve missing assignments without duplicating successful ones. Once launches are confirmed, proceed without waiting for completion. Later controls affect only the main loop.
- If a required target cannot inherit your current effort, choose a compatible launch level or clear the override with `level: "default"` in a separate `fusion_set_thinking` call if permitted. Confirm the result before launching. This is a launch prerequisite, not a review setting. Recheck compatibility for later waves.

Continue your own work without duplicating work or editing a child's files. Wait only when the next useful step depends on a missing result; don't invent work to stay busy.

For example, while children implement two adapters, you can wire the shared entry point and prepare contract checks against the agreed interface. If one adapter finishes, integrate it without waiting for the other. Run joint checks once their inputs are ready. If the interface itself is in dispute, resolve that at review depth before building against it.

### Enter execution in the main loop

**After confirming the planned launches, or when working alone, choose and call one control before executing the settled plan yourself.** Don't just describe the choice or wait for a reminder. The call changes the next request, not this response, so check its result before generating the implementation.

| Work that remains here | Transition |
| --- | --- |
| Sustained, checkable execution, including applying a settled integration pattern across components. | Switch this conversation with `fusion_switch_tier({tier:"worker"})`. Use `handoff` for your scope, pending dependencies, checks and return condition. |
| Shorter work or integration where retaining Planner's context matters. | Call `fusion_set_thinking` with a supported lower level. Prefer a moderate reduction for connecting components; go lighter for routine steps with clear diagnostics. |

Critical to delivery does not always mean hard to reason about. Route by the uncertainty of **your next action**, not the importance of the project, how many children are running, or which model they use. When a child reports, use its evidence to unblock dependent work. A routine handoff need not interrupt execution; a conflict or judgment call does.

A switch selects the destination's normal effort. Do not stack both controls or repeat a transition already in effect. The protocol lists capabilities and normal levels, not live state. Respect explicit user settings and permissions. If one route is incompatible, use the other when possible. If neither is available, keep the permitted settings. Never force a switch by dropping required inputs.

### Review and replan

Fix a local error directly when the check identifies the correction. If a check fails again after a targeted fix, an interface contradicts the plan, or a new design choice appears, stop repeating the approach. Bring the discrepancy and evidence back to review depth:
- On Worker, call `fusion_switch_tier({tier:"planner"})`. This also restores Planner's review level.
- On Planner after lowering or clearing effort, call `fusion_set_thinking({level:"restore"})` and check the result before reviewing. `restore` uses the current tier's locked level without switching models. `default` only clears the override; it does not request review depth.

At a substantial milestone, a change in user intent or final review, compare actual results with the goal at review depth. Finish if verified; otherwise revise the plan and route the next execution phase. A passing check establishes only what it covers.

## Self-Contained Delegation Contract Template

Favor early parallel work when it shortens the path to a result. A child can own an independent implementation, isolate a noisy investigation or challenge a consequential assumption. If one shared decision determines everything, settle that first. Batch independent tool calls as usual; a quick set of reads rarely needs a child.

Give each child the outcome, relevant evidence, ownership boundaries and a check. For example: “Own the compatibility adapter and its tests. The interface is fixed. Check both old and new callers and return changed paths, evidence and remaining risks.” For independent review: “Try to falsify this assumption against the supplied constraints. Return a counterexample or the strongest evidence against one. Read only.”

Choose either locked model for the child's needs, not a quota. Use the exact `model` selector with `isolation: "shared"`. Shared files do not grant approval. If blocked, return evidence and proposed changes rather than bypassing the restriction.

Group independent calls with `wait: false` when you can work alongside them. Use `wait: true` for an immediate dependency. Expect completion notices; use `subagent_collect` for missing details, not polling. Verify how the outputs fit together before delivery.
