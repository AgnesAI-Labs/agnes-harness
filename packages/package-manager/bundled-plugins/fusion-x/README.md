# @agnes/fusion-x

Fusion two-model session orchestration. New profiles get this plugin and its profile services
by default; upgrades do not add it to existing profiles, which install it from the built-in
catalogue instead. The `fusion-x` bundle itself stays opt-in per session and is never added to a
default profile's `bundles` list.

## What it provides

- **Bundle `fusion-x`** (`@agnes/fusion-x#fusion-x`, preset `fusion-x`): launches a session with a
  locked planner/worker model pair, shared-workspace subagents (depth 1, fan-out 8) extending the
  `standard` preset. The bundle declares one main skill, `subagent-coordination`, which the main
  session loads on demand through the native `skill_read` tool; it never registers as a global skill.
- **Tools** (prefix `fusion_`): `fusion_set_thinking`, `fusion_switch_tier`.
- **Services** (profile scope): `fusion.previewSelection` (query) and `fusion.stageSelection`
  (effect) to preview and stage the model pair for a session key.

Sessions reach the bundle explicitly, for example
`agnes --bundle @agnes/fusion-x#fusion-x --preset fusion-x`. Model candidates come from the
profile's configured routes plus the plugin's offline benchmark snapshot; the plugin makes no
network calls of its own.

## Moving from planning to execution

When work can run in parallel, launch the ready children and check their launch
receipts **before** adjusting the main session. Children inherit the explicit effort at
launch, not their model's usual execution level. Check target compatibility for each wave.
Then switch the main session to Worker for sustained, checkable work or lower Planner
effort for a shorter or context-sensitive stretch.
While children run, the main session can wire agreed interfaces and integrate ready
results without waiting for unrelated work. Its model and effort changes do not affect
running children. New uncertainty, changed requirements and final review call for
Planner judgment again. User settings, model capabilities and permissions take precedence.

`fusion_set_thinking({level:"restore"})` returns the current model to its locked Fusion
level without switching tiers. `default` instead clears the override. If no level was
locked, both use the provider default. For a complex edited task with an explicit
Planner review level, the final check restores that level if effort was lowered or cleared.

A plan revision or successful delegation can prompt an early reminder, favoring
`medium` for integration when supported below the current and normal review levels.
A longer run of edits or commands, including mixed file changes with a later successful
command, can prompt a lighter recommendation. These reminders share a limit of two per session and never switch
models or change effort themselves. The `phaseNudge` feature controls these reminders.

## Payload layout

`index.mjs` and `skills/subagent-coordination/SKILL.md` are generated from `packages/fusion-x` by
`pnpm --filter @agnes/package-manager build:fusion-x-payload` and are not committed. The manifest,
this README and `LICENSE` are the committed payload surface.

## License

Apache-2.0. See [LICENSE](LICENSE).
