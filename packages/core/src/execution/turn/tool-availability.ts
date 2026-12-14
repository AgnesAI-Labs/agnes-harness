import type { ToolDef, ToolRequestAvailability } from '@agnes/extension-api'
import type { RequestBody } from '@agnes/protocol'
import type { ContextHistory } from '../../request/context-history.js'
import { modelAllowsTool } from '../../step/model-tools.js'
import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { argumentFallback, toolArgumentsDisabled } from '../../step/tool-argument-recovery.js'
import { callHeader, disclosureIdentity } from './request-offer.js'
import { loadedToolNames } from './tool-disclosure.js'

type SelectionFacts = Readonly<{
  imageInput: boolean
  defaultSelection: boolean
  helpers?: ReadonlySet<string>
  deferred?: ReadonlySet<string>
}>
const selections = new WeakMap<object, SelectionFacts>()

/** Facts captured where the request's model and schema selection are resolved, before hooks. */
export function prepareToolAvailability<T extends object>(request: T, facts: SelectionFacts): T {
  selections.set(request, Object.freeze({ ...facts }))
  return request
}

/** Budget reminting may replace the request object, but never its schema-selection facts. */
export function bindToolAvailability(prepared: object, wire: RequestBody): void {
  const facts = selections.get(prepared)
  if (facts) selections.set(wire, facts)
}

type Availability = ReadonlyMap<string, ToolRequestAvailability>
const requests = new WeakMap<TurnMemory, Availability>()
const requestViews = new WeakMap<TurnMemory, Map<number, Availability>>()
const unavailable = (
  reason: NonNullable<ToolRequestAvailability['reason']>,
  next: string,
): ToolRequestAvailability =>
  Object.freeze({
    status: 'unavailable',
    reason,
    message: `Not available in this request (${reason}); ${next}`,
  })

export const modelCapabilityUnavailable = unavailable(
  'model_capability',
  'ask the user to select a model that supports image input; use offered tools meanwhile.',
)

/** Shared with the default schema selector; these restrictions are disclosure, not authorization. */
export function disclosureRestriction(
  s: SessionImpl,
  tool: Pick<ToolDef, 'name'>,
  includeCodeHelpers = false,
): ToolRequestAvailability | undefined {
  if (toolArgumentsDisabled(s, tool.name)) return unavailable('policy', argumentFallback)
  if (
    (!includeCodeHelpers && s.preset.disclosure === 'code' && tool.name !== 'run_code') ||
    (s.preset.disclosure !== 'code' && s.preset.disclosure !== 'hybrid' && tool.name === 'run_code')
  )
    return unavailable(
      'mode',
      'use an offered tool, or ask the user to select a compatible disclosure mode/preset.',
    )
  if (
    tool.name === 'compact' &&
    !(s.preset.compaction.enabled && s.preset.compaction.agentCallable && s.compaction.runnable)
  )
    return unavailable(
      'policy',
      'use the current context; compaction must be enabled and runnable before this tool can be offered.',
    )
  return undefined
}

/** Snapshot only after admission, from the exact schemas sent to the provider. No tool selection here. */
export function recordToolAvailability(
  s: SessionImpl,
  wire: RequestBody,
  headerSeq: number | undefined,
): void {
  if (!s.turn || wire.kind !== 'inference') return
  const facts = selections.get(wire)
  if (!facts) {
    if (wire.slot === 'primary') requests.delete(s.turn)
    return
  }
  const offered = new Set(wire.tools.map((tool) => tool.name))
  const imageInput = facts.imageInput
  const loaded = loadedToolNames(s)
  const view = new Map<string, ToolRequestAvailability>()
  for (const def of s.turn.snapshot.defs) {
    let state: ToolRequestAvailability
    if (offered.has(def.name))
      state = Object.freeze({
        status: 'offered',
        message:
          'Offered in this request; call it directly. Normal validation and authorization still apply.',
      })
    else if (!modelAllowsTool(def, imageInput)) state = modelCapabilityUnavailable
    else if (def.meta.modelVisible === false)
      state = unavailable('policy', 'this tool is not model-visible; use offered tools.')
    else {
      const helper = offered.has('run_code') && facts.helpers?.has(def.name)
      const describe =
        offered.has('tool_describe') || (offered.has('run_code') && facts.helpers?.has('tool_describe'))
      const restriction = facts.defaultSelection
        ? disclosureRestriction(s, def, !!helper || !!(describe && facts.deferred?.has(def.name)))
        : undefined
      if (helper)
        state = Object.freeze({ status: 'offered', message: 'Available inside run_code in this request.' })
      else if (restriction) state = restriction
      else if (
        (facts.deferred?.has(def.name) ?? def.meta.deferLoading === true) &&
        !loaded.has(def.name) &&
        describe
      )
        state = Object.freeze({
          status: 'deferred',
          message:
            'Deferred in this request; call tool_describe with this exact name to load it for a subsequent model request. The Loop must include it in that request. Loading grants no permission.',
        })
      else
        state = unavailable(
          'request_selection',
          'use offered tools; the Loop must include this tool in a subsequent request before a direct model call. Do not retry it in this request.',
        )
    }
    view.set(def.name, state)
  }
  if (wire.slot === 'primary') requests.set(s.turn, view)
  if (headerSeq === undefined) return
  const headers = requestViews.get(s.turn) ?? new Map<number, Availability>()
  headers.set(headerSeq, view)
  requestViews.set(s.turn, headers)
}

/** Missing snapshots (including recovery) are unknown, never a guess based on catalog metadata. */
export function toolAvailability(
  s: SessionImpl,
  name: string,
  history?: ContextHistory,
  argsSeq?: number,
): ToolRequestAvailability {
  const call = argsSeq && history?.rows.get(argsSeq)?.event
  const seq = call && call.sourceEventSeqs?.[0]
  const view = s.turn && (seq ? requestViews.get(s.turn)?.get(seq) : requests.get(s.turn))
  if (!view && call && history) {
    const offer = callHeader(history, call)
    const identity = (tool: string) => disclosureIdentity(s.turn?.snapshot.byName.get(tool))
    const includes = (decision: string, tool: string) =>
      offer?.some((d) => d.decision === decision && d.reason === identity(tool))
    if (includes('offered-definition', name))
      return { status: 'offered', message: 'Offered in this request.' }
    if (includes('helper-definition', name))
      return { status: 'offered', message: 'Available inside run_code in this request.' }
    if (
      includes('deferred-definition', name) &&
      (includes('offered-definition', 'tool_describe') || includes('helper-definition', 'tool_describe'))
    )
      return {
        status: 'deferred',
        message: 'Deferred in this request; call tool_describe to load it for a subsequent request.',
      }
  }
  return (
    view?.get(name) ??
    (view
      ? unavailable(
          'catalog',
          s.turn?.snapshot.byName.has(name)
            ? 'added to this turn after selection. Check the next request for its schema or deferred listing.'
            : 'this name is outside the frozen turn catalog; use offered tools or refresh discovery in a new turn.',
        )
      : unavailable(
          'unknown',
          'request disclosure is unknown; use the schemas supplied in the current model request and refresh discovery after the next model request.',
        ))
  )
}
