import type { ProjectionReadResult, ToolContext, ToolDef, ToolResult } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import { needsEffortRestore } from './guardrails.js'
import { matchesTarget } from './projection.js'
import type { FusionPlugin, FusionSelection, FusionState, Tier } from './types.js'

const thinkingParameters = Type.Object(
  {
    level: Type.Union([
      Type.Literal('restore'),
      Type.Literal('default'),
      Type.Literal('off'),
      Type.Literal('minimal'),
      Type.Literal('low'),
      Type.Literal('medium'),
      Type.Literal('high'),
      Type.Literal('xhigh'),
      Type.Literal('max'),
    ]),
    reason: Type.Optional(Type.String({ maxLength: 256 })),
  },
  { additionalProperties: false },
)

const tierParameters = Type.Object(
  {
    tier: Type.Union([Type.Literal('planner'), Type.Literal('worker')]),
    handoff: Type.Optional(Type.String({ maxLength: 2000 })),
  },
  { additionalProperties: false },
)

const controlMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'idempotent' as const,
  requiresApproval: 'never' as const,
  deferLoading: false,
}

function failure(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

type StateRead = { ok: true; state: FusionState } | { ok: false; result: ToolResult }

async function readMainState(ctx: ToolContext): Promise<StateRead> {
  let read: ProjectionReadResult<FusionState>
  try {
    read = await ctx.projections.readOwn<FusionState>('fusion')
  } catch {
    ctx.signal.throwIfAborted()
    return { ok: false, result: failure('Fusion projection is unavailable') }
  }
  if (read.status !== 'available') return { ok: false, result: failure('Fusion projection is unavailable') }
  if (read.value.role !== 'main') {
    return { ok: false, result: failure('Fusion controls are available only in the main Fusion session') }
  }
  return { ok: true, state: read.value }
}

function activeTarget(
  selection: FusionSelection,
  current: { route: string; model: string },
): { tier: Tier; target: FusionSelection[Tier] } | undefined {
  if (matchesTarget(current, selection.planner)) return { tier: 'planner', target: selection.planner }
  if (matchesTarget(current, selection.worker)) return { tier: 'worker', target: selection.worker }
  return undefined
}

// A control affects future launches, not children that have already started.
function launchWarning(
  selection: FusionSelection,
  tier: Tier,
  level: FusionSelection[Tier]['defaultThinking'],
) {
  const other = tier === 'planner' ? 'worker' : 'planner'
  const target = selection[other]
  if (level === null || target.supportedThinking.includes(level)) return ''
  return ` New ${other} children cannot inherit "${level}". Before a later launch on ${target.selector}, check its supported levels or clear the override. Running children are unaffected.`
}

function thinkingTool(plugin: FusionPlugin): ToolDef<typeof thinkingParameters> {
  return {
    name: 'fusion_set_thinking',
    description:
      'Adjust main-loop effort without switching models. Confirm planned launches first; never batch with spawn. New children inherit explicit effort; running children are unaffected. Use "restore" for the current tier’s locked normal effort. "default" clears the override and lets the provider decide.',
    parameters: thinkingParameters,
    meta: controlMeta,
    async execute(args, ctx) {
      const read = await readMainState(ctx)
      if (!read.ok) return read.result
      const selection = read.state.selection
      if (!selection) return failure('Fusion model selection is unavailable')
      const control = ctx.sessionModel
      if (!control) return failure('Session model control is unavailable')
      const current = control.current()
      const active = activeTarget(selection, current)
      if (!active) {
        return failure(
          `The active primary model ${current.route}/${current.model} is neither the Fusion Planner nor Worker; refusing to change thinking`,
        )
      }
      const { tier, target } = active
      const normal = target.defaultThinking
      const to = args.level === 'restore' ? normal : args.level === 'default' ? null : args.level
      if (to !== null && !target.supportedThinking.includes(to)) {
        const supported = target.supportedThinking.join(', ') || 'none'
        return failure(
          `Thinking level "${to}" is not supported by ${target.selector} (supported: ${supported}; "default" always works)`,
        )
      }
      const from = current.thinking ?? null
      const unchanged = from === to
      if (!unchanged) {
        await control.setPrimary({ route: target.route, model: target.model, thinking: to })
        await plugin.eventLog.append('thinking', {
          from,
          to,
          tier,
          ...(args.reason === undefined ? {} : { reason: args.reason }),
        })
      }
      const level = to ?? 'provider default'
      const change = unchanged
        ? `is already ${level}; no change`
        : `changed from ${from ?? 'provider default'} to ${level}`
      const restore = needsEffortRestore(to, normal)
        ? ` To resume ${tier === 'planner' ? 'Planner review' : 'Worker execution'} at ${normal}, call fusion_set_thinking({level:"restore"}).`
        : ''
      return {
        content: [
          {
            type: 'text',
            text: `Thinking for ${tier} (${target.selector}) ${change}.${restore}${launchWarning(selection, tier, to)}`,
          },
        ],
        structured: { tier, from, to, unchanged },
      }
    },
  }
}

function tierTool(plugin: FusionPlugin): ToolDef<typeof tierParameters> {
  return {
    name: 'fusion_switch_tier',
    description:
      'After confirming planned launches, switch this main conversation to Worker for sustained, checkable execution. Never batch with spawn. Include ownership, dependencies and checks in handoff. Return to Planner for repeated failures, new decisions or review. Sets destination effort; running children are unaffected.',
    parameters: tierParameters,
    meta: controlMeta,
    async execute(args, ctx) {
      const read = await readMainState(ctx)
      if (!read.ok) return read.result
      const selection = read.state.selection
      if (!selection) return failure('Fusion model selection is unavailable')
      const control = ctx.sessionModel
      if (!control) return failure('Session model control is unavailable')
      const current = control.current()
      const active = activeTarget(selection, current)
      if (!active) {
        return failure(
          `The active primary model ${current.route}/${current.model} is neither the Fusion Planner nor Worker; refusing to switch tier`,
        )
      }
      const fromTier = active.tier
      if (fromTier === args.tier) {
        return {
          content: [{ type: 'text', text: `Fusion is already on the ${args.tier} tier; no change.` }],
          structured: { fromTier, toTier: args.tier, unchanged: true },
        }
      }
      const target = selection[args.tier]
      if (args.tier === 'worker' && read.state.sessionHasImages && !target.input.includes('image')) {
        return failure(
          `Cannot switch to worker ${target.selector}: this session contains images and the worker does not accept image input. Keep Planner and use fusion_set_thinking for execution if a lower level is supported and permitted. Delegation is separate.`,
        )
      }
      await control.setPrimary({ route: target.route, model: target.model, thinking: target.defaultThinking })
      const event = {
        fromTier,
        toTier: args.tier,
        cause: 'tool',
        ...(args.handoff === undefined ? {} : { handoffChars: args.handoff.length }),
      }
      await plugin.eventLog.append('tier-switch', event)
      return {
        content: [
          {
            type: 'text',
            text: `Fusion switched from ${fromTier} to ${args.tier} (${target.selector}) at ${target.defaultThinking ?? 'default'} effort.${launchWarning(selection, args.tier, target.defaultThinking)}`,
          },
        ],
        structured: { fromTier, toTier: args.tier, unchanged: false },
      }
    },
  }
}

/** Registers the two static main-session control tools declared by the package manifest. */
export function registerTools(plugin: FusionPlugin): void {
  plugin.tools.register(thinkingTool(plugin))
  plugin.tools.register(tierTool(plugin))
}
