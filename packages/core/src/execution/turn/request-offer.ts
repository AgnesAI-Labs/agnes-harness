import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import { CoreError, type Event, type EventInput } from '@agnes/core-common/types'
import { disclosureIdentity } from '../../registry/tool-membership.js'
import type { RegisteredTool } from '../../registry/tools.js'
import type { ContextHistory } from '../../request/context-history.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { modelVisibleTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolFilterRule } from '../../step/tool-filter.js'

export { disclosureIdentity } from '../../registry/tool-membership.js'

export function headerEvidence(history: ContextHistory, seq: number | undefined) {
  if (!seq) return
  const header = history.rows.get(seq)
  const note = history.rows.get(seq - 1)
  if (
    header?.origin.incarnation !== history.incarnation ||
    header.event.type !== 'request/header' ||
    header.event.origin !== 'system' ||
    header.event.trust !== 'trusted' ||
    note?.origin.incarnation !== history.incarnation ||
    note.event.type !== 'x/core/context-breakdown' ||
    note.event.origin !== 'system' ||
    note.event.trust !== 'trusted'
  )
    return
  const hash = (header.event.data as { derived_hash: string }).derived_hash
  return (note.event.data as ContextBreakdownDiag).diagnostics?.filter((d) => d.requestHash === hash)
}

export function headerImageInput(s: SessionImpl, history: ContextHistory | undefined, seq?: number) {
  if (!usesLayeredAssembly(s)) return s.computerUseAllowed()
  const notes = history && headerEvidence(history, seq)
  const route = notes?.find((d) => d.decision === 'route')?.reason
  const model = seq && (history?.rows.get(seq)?.event.data as { model?: string } | undefined)?.model
  return !!route && !!model && s.computerUseAllowed({ route, model })
}
export function callImageInput(s: SessionImpl, history: ContextHistory | undefined, argsSeq: number) {
  return headerImageInput(s, history, history?.rows.get(argsSeq)?.event.sourceEventSeqs?.[0])
}

export function bindCallRows(rows: EventInput[], headerSeq: number) {
  for (const row of rows) if (row.type === 'tool/call') row.sourceEventSeqs = [headerSeq]
}

export function callHeader(history: ContextHistory, call?: Event) {
  return call?.sourceEventSeqs?.length === 1 ? headerEvidence(history, call.sourceEventSeqs[0]) : undefined
}

// Only Core holding the active parent attempt can attach the physical header to a nested invocation.
const nestedHeaders = new WeakMap<object, number>()
export function inheritOffer<T extends object>(
  options: T,
  history: ContextHistory | undefined,
  parentSeq: number,
) {
  const seq = history?.rows.get(parentSeq)?.event.sourceEventSeqs?.[0]
  if (seq) nestedHeaders.set(options, seq)
  return options
}
export type LoopCallSource = {
  headerSeq?: number
  authEpoch?: string
  deps: readonly import('@agnes/core-common/context-pipeline').AuthDep[]
}
export function invocationHeader(
  s: SessionImpl,
  options: { parentEffectId?: string; source?: LoopCallSource | undefined },
) {
  return options.parentEffectId
    ? nestedHeaders.get(options)
    : (options.source?.headerSeq ?? (usesLayeredAssembly(s) ? undefined : s.turn?.lastHeaderSeq))
}
export function codeDelegate(tool: RegisteredTool | undefined) {
  return (
    tool?.name === 'run_code' &&
    tool.source.trust === 'builtin' &&
    tool.source.source === 'agnes/code-mode' &&
    tool.delegation === 'code-helpers' &&
    tool.meta.requiresApproval === 'always' &&
    !tool.meta.outward &&
    !tool.source.action
  )
}
function delegatedHelper(s: SessionImpl, history: ContextHistory, call: Event, id: string) {
  const { parentEffectId } = call.data as { parentEffectId?: string }
  const parent = parentEffectId && s.state.pendingEffects.get(parentEffectId)
  return (
    !!parent &&
    parent.kind === 'tool' &&
    !!parent.argsSeq &&
    !!parent.tool &&
    codeDelegate(s.turn?.snapshot.byName.get(parent.tool.name)) &&
    history.rows.get(parent.argsSeq)?.event.sourceEventSeqs?.[0] === call.sourceEventSeqs?.[0] &&
    callHeader(history, call)?.some((d) => d.decision === 'helper-definition' && d.reason === id)
  )
}
export function fixedRenderer(s: SessionImpl, history: ContextHistory, call: Event, name: string) {
  const { parentEffectId } = call.data as { parentEffectId?: string }
  const parent = parentEffectId && s.state.pendingEffects.get(parentEffectId)
  if (!parent || parent.kind !== 'tool' || !parent.tool || !parent.argsSeq || name !== 'ui_render')
    return false
  const source = s.turn?.snapshot.byName.get(parent.tool.name)
  const target = s.turn?.snapshot.byName.get(name)
  return (
    source?.source.trust === 'builtin' &&
    target?.source.trust === 'builtin' &&
    target.meta.isPresentational === true &&
    !target.meta.outward &&
    ['ask_user_question', 'image_gen', 'video_gen', 'schedule'].includes(source.name) &&
    history.rows.get(parent.argsSeq)?.event.sourceEventSeqs?.[0] === call.sourceEventSeqs?.[0]
  )
}

// Approval may resume in a new turn. A nested call still belongs to the
// selecting request of its live parent chain, including the original turn.
function selectingTurn(s: SessionImpl, history: ContextHistory, call: Event) {
  const header = call.sourceEventSeqs?.[0]
  let row = call
  while (
    row.type === 'tool/call' &&
    row.origin === 'model' &&
    row.trust === 'trusted' &&
    row.sourceEventSeqs?.[0] === header
  ) {
    const data = row.data as { toolUseId: string; parentEffectId?: string }
    if (!data.parentEffectId) return s.state.toolCalls.get(data.toolUseId)?.turn
    const parent = s.state.pendingEffects.get(data.parentEffectId)
    if (parent?.kind !== 'tool' || !parent.argsSeq || parent.argsSeq >= row.seq) return
    const previous = history.rows.get(parent.argsSeq)
    if (previous?.origin.incarnation !== history.incarnation) return
    row = previous.event
  }
}

export function boundOfferGuard(
  s: SessionImpl,
  history: ContextHistory | undefined,
  argsSeq: number,
  name: string,
) {
  if (!usesLayeredAssembly(s)) return
  const row = history?.rows.get(argsSeq)
  const offer = history && callHeader(history, row?.event)
  const id = disclosureIdentity(s.turn?.snapshot.byName.get(name))
  const offered = offer?.some((d) => d.decision === 'offered-definition' && d.reason === id)
  const turn = row && history && selectingTurn(s, history, row.event)
  const bound =
    id &&
    turn &&
    row?.origin.incarnation === history?.incarnation &&
    row?.event.type === 'tool/call' &&
    row.event.origin === 'model' &&
    row.event.trust === 'trusted' &&
    offer?.some((d) => d.decision === 'auth-epoch' && d.reason === history?.authEpoch && d.turn === turn) &&
    [...history!.rows.values()].some(
      ({ event }) =>
        event.type === 'request/sent' &&
        event.origin === 'system' &&
        event.trust === 'trusted' &&
        event.seq < argsSeq &&
        event.sourceEventSeqs?.[0] === row.event.sourceEventSeqs?.[0],
    )
  return () => {
    const current = s.currentTools().resolve(name)
    if (
      !bound ||
      !history ||
      toolFilterRule(s.toolFilter, name) ||
      (!offered &&
        !delegatedHelper(s, history, row!.event, id!) &&
        !fixedRenderer(s, history, row!.event, name)) ||
      !current ||
      (!modelVisibleTool(current, callImageInput(s, history, argsSeq)) &&
        (offered || current.meta.requiresImageInput)) ||
      disclosureIdentity(current) !== id
    )
      throw new CoreError('E_ENVELOPE', 'Tool disclosure changed. Prepare a new request before dispatch.')
    history.check()
  }
}
