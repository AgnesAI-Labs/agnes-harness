import type { PromptSection } from '@agnes/extension-api'
import { plannerDownshift } from '../guardrails.js'
import type { FusionRoleTarget, FusionSelection } from '../types.js'

const PROTOCOL_SOURCE = 'ext:agnes.fusion-x/main'

/**
 * Cache-ironclad: only immutable session-start fields of the locked `selection` may be
 * interpolated. Never reference current tier, thinking level, or failure counters.
 */
function renderTarget(target: FusionRoleTarget): string {
  const inputs = target.input.join('/')
  const thinking = target.supportedThinking.length > 0 ? target.supportedThinking.join('/') : 'default'
  return `${JSON.stringify(target.selector)} [input: ${inputs} | thinking: ${thinking}]`
}

function workerEconomics({ planner, worker }: FusionSelection): string {
  if (
    !planner.costKnown ||
    !worker.costKnown ||
    planner.blendedCost === undefined ||
    worker.blendedCost === undefined
  )
    return 'Relative price unknown. Do not assume a cost saving.'
  return worker.blendedCost < planner.blendedCost
    ? 'Worker has a lower estimated blended token rate, not necessarily lower latency or total cost.'
    : 'Worker has no estimated price advantage.'
}

function launchCompatibility({ planner, worker }: FusionSelection) {
  const plannerOnly = planner.supportedThinking.filter((level) => !worker.supportedThinking.includes(level))
  if (!plannerOnly.length) return ''
  return ` A new Worker child cannot inherit ${plannerOnly.join('/')}. Keep those Planner levels for after dispatch.`
}

// These are possible transitions, not assertions about the active session or its current effort.
function effortRoute(planner: FusionRoleTarget) {
  const review = planner.defaultThinking
  const integration = plannerDownshift(planner, review, 'integration')
  if (!integration) return ''
  const routine = plannerDownshift(planner, review)
  const lighter =
    routine && routine !== integration ? `; for routine steps, fusion_set_thinking({level:"${routine}"})` : ''
  return ` If below the current level, consider fusion_set_thinking({level:"${integration}"}) for settled integration${lighter}.`
}

export function protocolSection(selection: FusionSelection): PromptSection {
  return {
    id: 'fusion-x:protocol',
    order: 184,
    content: `<fusion_x_protocol>
You own the user's goal, shared decisions, integration and final verification. Aim for the shortest path to a checked result. Respect user settings and permissions.

**For multi-step work, include \`skill_read({ name: "subagent-coordination" })\` in your first tool batch alongside initial inspection.** Read it before deciding whether to work alone, including when steps depend on one another. The catalog is not the Skill body. Use the body directly if already present; if unavailable, continue with permitted tools. A simple lookup needs no coordination.

Plan until the next actions, checks and reasons to replan are clear. Answer questions and reviews directly. For a settled follow-up, a short plan is enough.

Locked choices, not live state:
- Planner: ${renderTarget(selection.planner)}. Normal review level: ${selection.planner.defaultThinking ?? 'default'}.
- Worker: ${renderTarget(selection.worker)}. Normal main-loop execution level: ${selection.worker.defaultThinking ?? 'default'}. ${workerEconomics(selection)}

**Dispatch first, then adjust this main loop.** Decide what can overlap before lowering effort or switching models. If delegating, launch the ready wave with \`subagent_spawn\` and check each launch receipt, not completion. Never batch a control with launches. Children inherit the current explicit effort, not their model's normal level. Check each target before dispatch.${launchCompatibility(selection)}
Use \`task\`, an exact \`model\` above, \`isolation: "shared"\` and \`wait: false\` for overlap; omit \`role\`. No forks or nested delegation.

**After launch confirmation, or if working alone, you must call one control before executing a settled plan here:** \`fusion_switch_tier({tier:"worker"})\` for sustained work with reliable checks, or \`fusion_set_thinking\` to lower Planner effort for shorter or context-sensitive work.${effortRoute(selection.planner)}
Check the result, then integrate ready work alongside children. Only later main requests change. Do not repeat a transition already made or override user constraints, capabilities or permissions. If neither route is available, continue only as permitted.
For replanning or final review, switch back from Worker with \`fusion_switch_tier({tier:"planner"})\`. If already on Planner at reduced or cleared effort, use \`fusion_set_thinking({level:"restore"})\` for the locked review level. "default" delegates to the provider. Verify combined results before delivery.
</fusion_x_protocol>`,
    source: PROTOCOL_SOURCE,
  }
}

export const workerSection: PromptSection = {
  id: 'fusion-x:worker',
  order: 185,
  content: `<fusion_x_worker_rules>
You are a delegated child in a shared workspace, regardless of which model answers. Fusion's tier and thinking controls are main-session only, even if listed. Do not delegate further.

The assigned scope limits your work; it does not grant permissions. Keep read-only assignments read-only. For authorized changes, stay within your owned paths and preserve others' work. Check the relevant sources and verify your own result. Leave shared integration checks to the parent.
If a missing decision, conflicting evidence or an ownership boundary blocks progress, return the evidence and the decision needed.

Report the result and how you verified it, changed paths if any, and unresolved risks. Prefer the decisive evidence over raw logs.
</fusion_x_worker_rules>`,
  source: PROTOCOL_SOURCE,
}

/** The caller owns the full nudge text, including any `[fusion-x guardrail] ` prefix. */
export function nudgeSection(text: string): PromptSection {
  return {
    id: 'fusion-x:nudge',
    order: 186,
    content: text,
    source: PROTOCOL_SOURCE,
    delivery: 'live-note',
  }
}
