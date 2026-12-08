import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Event, type EventInput } from '@agnes/core-common/types'
import type { RegisteredTool } from '../../registry/tools.js'
import type { ContextHistory } from '../../request/context-history.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { modelSchemaBytes } from '../../request/tool-schema.js'
import { modelVisibleTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolFilterRule } from '../../step/tool-filter.js'

const identities = new WeakMap<RegisteredTool, string>()
export function disclosureIdentity(tool?: RegisteredTool) {
  if (!tool) return
  const cached = identities.get(tool)
  if (cached) return cached
  const id = sha256Hex(
    canonicalJson([
      tool.name,
      tool.definitionFingerprint,
      tool.disclosureIssue,
      sha256Hex(modelSchemaBytes(tool)),
      tool.meta.outward ?? false,
      tool.source.trust,
      tool.source.action ?? null,
    ]),
  )
  identities.set(tool, id)
  return id
}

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
export function invocationHeader(s: SessionImpl, options: { parentEffectId?: string }) {
  return options.parentEffectId ? nestedHeaders.get(options) : s.turn?.lastHeaderSeq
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
  const bound =
    id &&
    row?.origin.incarnation === history?.incarnation &&
    row?.event.type === 'tool/call' &&
    row.event.origin === 'model' &&
    row.event.trust === 'trusted' &&
    offer?.some(
      (d) =>
        d.decision === 'auth-epoch' &&
        d.reason === history?.authEpoch &&
        d.turn === s.state.toolCalls.get((row.event.data as { toolUseId: string }).toolUseId)?.turn,
    ) &&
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
      (!offered && !fixedRenderer(s, history, row!.event, name)) ||
      !current ||
      (!modelVisibleTool(current, s.computerUseAllowed()) && offered) ||
      disclosureIdentity(current) !== id
    )
      throw new CoreError('E_ENVELOPE', 'Tool disclosure changed. Prepare a new request before dispatch.')
    history.check()
  }
}
