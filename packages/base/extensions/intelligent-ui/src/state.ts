import type { ProjectionDef } from '@agnes/extension-api'
import { UI_EVENTS, UI_OWNER, UI_PREFIX } from '@agnes/intelligent-ui-contract'
import type { DeferredToolInvocation } from '@agnes/plugin-runtime/deferred-contract'
import type { EventEnvelope, JsonValue, UiActionParams, UiSurfaceRecord } from '@agnes/protocol'
import { jcs, type UiRefusal, validateAgainst } from '@agnes/protocol'
import { UiActionReceipt } from '@agnes/protocol/gen/intelligent-ui'

export { UI_EVENTS, UI_OWNER, UI_PREFIX }
export interface ActionRecord {
  request: UiActionParams
  actor: import('@agnes/protocol').Actor
  receivedSeq: number
  receivedAt: number
  taskId?: string
  surfaceSeq?: number
  invocation?: DeferredToolInvocation
  receipt: UiActionReceipt
  deliveredSeq?: number
  deferredSeq?: number
  refusalPending?: UiRefusal
}
export interface UiState {
  surfaces: Record<string, UiSurfaceRecord>
  actions: Record<string, ActionRecord>
}
export const initialUiState = (): UiState => ({
  surfaces: Object.create(null),
  actions: Object.create(null),
})

function checkReceipt(receipt: UiActionReceipt): void {
  if (
    !validateAgainst(UiActionReceipt, receipt).ok ||
    (receipt.status === 'succeeded' && !receipt.resultSeq) ||
    (receipt.status === 'failed' &&
      (!receipt.failure || (receipt.failure.outcomeUnknown && receipt.failure.retryable))) ||
    (receipt.status === 'rejected' && !receipt.refusal) ||
    (receipt.status === 'pending-approval' && (!receipt.invocationId || !receipt.approvalId))
  )
    throw new Error('UI action receipt is corrupt')
}

/** Namespace provenance, lane filtering by Host, sequence stamps from the ledger, not the payload. */
export function applyUiEvent(
  state: UiState,
  event: Pick<EventEnvelope, 'origin' | 'type' | 'seq' | 'data'>,
): void {
  if (event.origin !== `ext:${UI_OWNER}` || !event.type.startsWith(UI_PREFIX)) return
  const name = event.type.slice(UI_PREFIX.length)
  if (!UI_EVENTS.includes(name)) return
  const data = event.data as unknown as Record<string, unknown>
  if (name.startsWith('surface.')) {
    const record = data.record as UiSurfaceRecord
    const old = state.surfaces[record.surface.id]
    if (
      name === 'surface.opened'
        ? !!old || record.surface.revision !== 1 || record.status !== 'open'
        : old?.status !== 'open' ||
          record.owner !== old.owner ||
          record.lane !== old.lane ||
          record.taskId !== old.taskId ||
          (name === 'surface.updated'
            ? record.surface.revision !== old.surface.revision + 1 || record.status !== 'open'
            : record.status !== 'closed' || jcs(record.surface) !== jcs(old.surface))
    )
      throw new Error('UI surface ledger chain is corrupt')
    state.surfaces[record.surface.id] = {
      ...record,
      createdSeq: old?.createdSeq ?? event.seq,
      updatedSeq: event.seq,
    }
  } else if (name === 'action.received' || name === 'action.rejected') {
    const record = data.record as ActionRecord
    const old = state.actions[record.request.commandId]
    if (
      name === 'action.received'
        ? !!old
        : !old || ['rejected', 'succeeded', 'failed'].includes(old.receipt.status)
    )
      throw new Error('UI action ledger chain is corrupt')
    if (old && jcs(old.request) !== jcs(record.request)) throw new Error('UI action binding changed')
    const receipt = { ...record.receipt, seq: event.seq, duplicate: false }
    checkReceipt(receipt)
    state.actions[record.request.commandId] = {
      ...record,
      receivedSeq: old?.receivedSeq ?? event.seq,
      receipt,
    }
  } else {
    const id = data.commandId as string,
      old = state.actions[id]
    if (!old) throw new Error('UI action predecessor is missing')
    if (name === 'action.retried') return
    if (name === 'action.delivered') {
      state.actions[id] = { ...old, deliveredSeq: event.seq }
      return
    }
    const receipt = { ...(data.receipt as UiActionReceipt), seq: event.seq, duplicate: false }
    checkReceipt(receipt)
    state.actions[id] = {
      ...old,
      ...(typeof data.deferredSeq === 'number' ? { deferredSeq: data.deferredSeq } : {}),
      receipt,
    }
  }
}

/** Only the changed index is copied when extending a state already in use by a reader. */
export function advanceUiState(state: UiState, name: string, seq: number, data: JsonValue): UiState {
  if (!UI_EVENTS.includes(name)) return state
  const index = name.startsWith('surface.') ? 'surfaces' : 'actions'
  const next = { ...state, [index]: Object.assign(Object.create(null), state[index]) }
  applyUiEvent(next, { seq, origin: `ext:${UI_OWNER}`, type: UI_PREFIX + name, data })
  return next
}
/** Projection holds current surfaces and the latest bounded receipt page; history stays in facts. */
export const uiProjection: ProjectionDef = {
  name: 'surfaces',
  stateVersion: 1,
  stateSchema: {
    type: 'object',
    required: ['lastSeq', 'surfaces', 'actions'],
    additionalProperties: false,
    properties: { lastSeq: { type: 'integer' }, surfaces: { type: 'object' }, actions: { type: 'object' } },
  },
  init: () => ({ lastSeq: 0, surfaces: {}, actions: {} }),
  apply(state, event) {
    if (event.origin !== `ext:${UI_OWNER}` || !event.type.startsWith(UI_PREFIX)) return state as JsonValue
    const current = state as {
      lastSeq: number
      surfaces: Record<string, UiSurfaceRecord>
      actions: Record<string, { receipt: UiActionReceipt }>
    }
    const next = {
      ...current,
      lastSeq: event.seq,
      surfaces: { ...current.surfaces },
      actions: { ...current.actions },
    }
    const name = event.type.slice(UI_PREFIX.length)
    if (!UI_EVENTS.includes(name)) return state as JsonValue
    const data = event.data as unknown as {
      record?: UiSurfaceRecord | ActionRecord
      receipt?: UiActionReceipt
      commandId?: string
    }
    if (name.startsWith('surface.')) {
      const record = data.record as UiSurfaceRecord,
        old = next.surfaces[record.surface.id]
      if (record.status === 'closed') delete next.surfaces[record.surface.id]
      else
        next.surfaces[record.surface.id] = {
          ...record,
          createdSeq: old?.createdSeq ?? event.seq,
          updatedSeq: event.seq,
        }
    } else {
      const receipt = data.receipt ?? (data.record as ActionRecord | undefined)?.receipt
      if (receipt)
        next.actions[receipt.commandId] = { receipt: { ...receipt, seq: event.seq, duplicate: false } }
    }
    const ordered = Object.entries(next.actions).sort((a, b) => b[1].receipt.seq - a[1].receipt.seq)
    const pending = ordered.filter(([, entry]) =>
      ['received', 'executing', 'pending-approval'].includes(entry.receipt.status),
    )
    const terminal = ordered
      .filter(([, entry]) => !['received', 'executing', 'pending-approval'].includes(entry.receipt.status))
      .slice(0, 64)
    next.actions = Object.fromEntries([...pending, ...terminal])
    while (new TextEncoder().encode(JSON.stringify(next)).byteLength > 262144 && terminal.length) {
      const [id] = terminal.pop()!
      delete next.actions[id]
    }
    if (new TextEncoder().encode(JSON.stringify(next)).byteLength > 262144)
      throw new Error('UI projection capacity exceeded')
    return next as unknown as JsonValue
  },
  view: (state) => state as JsonValue,
}
