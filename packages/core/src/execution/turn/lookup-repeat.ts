import type { ToolCallState } from '@agnes/core-common/step/op-state'
import type { RequestBody } from '@agnes/protocol'
import { modelVisibleTool } from '../../step/model-tools.js'
import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { toolArgumentsDisabled } from '../../step/tool-argument-recovery.js'
import { disclosureIdentity } from './request-offer.js'

export const offeredLookupReminder =
  'You are repeatedly looking up a tool whose schema is already offered. Use the supplied schema if the tool fits the task, or move on.'

export function isToolLookup(name: string) {
  return name === 'tool_search' || name === 'tool_describe'
}

type Run = {
  identity: string
  count: number
  kinds: number
}

type LookupStep = {
  parallel: boolean
  run?: Run
  candidate?: {
    current: () => boolean
    pending: Set<string>
    run: Run
  }
}

const steps = new WeakMap<TurnMemory, LookupStep>()

export function resetLookupRepeat(s: SessionImpl) {
  if (s.turn) steps.delete(s.turn)
}

export function lookupBoundary(s: SessionImpl) {
  return [s.admittedInputStamp, s.d.surface.replaceGeneration, s.permissionContext.epoch].join(':')
}

/** Match literal tool names only. A keyword search, alias or source-qualified lookup can
 * resolve against a wider or changing catalog, even if a single hit is returned. */
function literalTarget(s: SessionImpl, call: { name: string; args: unknown }) {
  if (!isToolLookup(call.name)) return
  const def = s.turn?.snapshot.byName.get(call.name)
  if (
    def?.source.source !== 'agnes/mcp-search' ||
    def.source.trust !== 'builtin' ||
    def.packageIdentity !== '@agnes/base'
  )
    return
  const args = call.args as { query?: unknown; source?: unknown; name?: unknown } | null
  if (call.name === 'tool_search' && args?.source !== undefined) return
  const target = call.name === 'tool_search' ? args?.query : args?.name
  return typeof target === 'string' && target ? target : undefined
}

const SEARCH = 1
const DESCRIBE = 2
const BOTH = SEARCH | DESCRIBE

/** Called after Core commits the assistant response and its batch. A provider retry has no
 * batch of its own. All members must name the same actually offered definition. */
export function beginLookupStep(
  s: SessionImpl,
  wire: RequestBody,
  calls: readonly { name: string; args: unknown }[],
  planned: readonly ToolCallState[],
  boundary: string,
) {
  const turn = s.turn
  if (!turn) return
  const previous = steps.get(turn)
  const step: LookupStep = { parallel: planned.length > 1 }
  steps.set(turn, step)
  const first = calls[0]
  if (!first || planned.length !== calls.length || planned.some((call) => call.status !== 'planned')) return
  const name = literalTarget(s, first)
  if (!name || !wire.tools.some((tool) => tool.name === name)) return
  let kinds = 0
  for (const call of calls) {
    if (literalTarget(s, call) !== name) return
    kinds |= call.name === 'tool_search' ? SEARCH : DESCRIBE
  }
  const identity = disclosureIdentity(turn.snapshot.byName.get(name))
  if (!identity) return
  const model = { route: wire.route, model: wire.model }
  const current = () => {
    const live = s.currentTools().resolve(name)
    return (
      s.turn === turn &&
      !s.ac.signal.aborted &&
      lookupBoundary(s) === boundary &&
      !!live &&
      modelVisibleTool(live, live.meta.requiresImageInput === true && s.computerUseAllowed(model)) &&
      !toolArgumentsDisabled(s, name) &&
      disclosureIdentity(live) === identity
    )
  }
  if (!current()) return
  const prior =
    previous?.run?.identity === identity && previous.candidate?.current() ? previous.run : undefined
  step.candidate = {
    current,
    pending: new Set(planned.map((call) => call.toolUseId)),
    run: {
      identity,
      count: (prior?.count ?? 0) + 1,
      kinds: (prior?.kinds ?? 0) | kinds,
    },
  }
}

/** Parallel lookups contribute one step. Only the last successful member can carry
 * the note, and a refused, failed or deferred member leaves that step incomplete. */
export function observeLookupResult(
  s: SessionImpl,
  call: { name: string; toolUseId: string },
  successful: boolean,
): 'ordinary' | 'skip' | 'remind' {
  if (!isToolLookup(call.name) || !s.turn) return 'ordinary'
  const step = steps.get(s.turn)
  if (!step) return 'ordinary'
  const candidate = step.candidate
  if (
    candidate?.current() &&
    successful &&
    candidate.pending.delete(call.toolUseId) &&
    !candidate.pending.size
  ) {
    const run = candidate.run
    step.run = run
    // The third completed step is the only chance to advise, even if the lookup kind changes later.
    if (run.count === 3 && run.kinds === BOTH) return 'remind'
  }
  // The mixed lookup run owns its reminders. Identical single lookups outside
  // that run still use the generic schedule with its fixed, argument-free text.
  return step.parallel || candidate?.run.kinds === BOTH ? 'skip' : 'ordinary'
}
