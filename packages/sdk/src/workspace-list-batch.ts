import {
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  validateMethod,
} from '@agnes/protocol'
import { ProtocolViolation, RequestTimeout, TransportClosed } from './errors.js'
import type { Session } from './session.js'
import {
  cancelWorkspaceListItem,
  dispatchWorkspaceListBatch,
  workspaceListBatchMethod as method,
  retireReadOffer,
  supportsWorkspaceListBatch,
} from './session-read-cancellation.js'
import {
  attachedWorkspaceReadBinding,
  subscribeWorkspaceReadScope,
  workspaceReadScope,
} from './workspace-read-scope-state.js'

type ListItem = Readonly<{ path: string; signal: AbortSignal }>
type WireItem = SessionWorkspaceListBatchParams['items'][number]
type BatchItem = { wire: WireItem; signal: AbortSignal; index: number }
type ItemOutcome = SessionWorkspaceListBatchResult['items'][number]
type BatchOutcome = { supported: false } | ({ supported: true } & SessionWorkspaceListBatchResult)

const maxBytes = 4 * 1024 * 1024

function snapshotItems(sessionId: string, input: readonly ListItem[]): BatchItem[] {
  const invalid = () =>
    new ProtocolViolation(`${method} requires one to four unique canonical paths and signals`)
  if (!Array.isArray(input) || input.length < 1 || input.length > 4) throw invalid()
  const nonce = crypto.randomUUID()
  const items = Array.from(input, (item, index) => {
    if (!(item?.signal instanceof AbortSignal)) throw invalid()
    return {
      wire: { path: item.path, requestId: `${nonce}-${index}` },
      signal: AbortSignal.any([item.signal]),
      index,
    }
  })
  const wire = items.map((item) => item.wire)
  if (
    new Set(wire.map(({ path }) => path)).size !== items.length ||
    !validateMethod(method, 'params', { sessionId, items: wire }).ok
  )
    throw invalid()
  return items
}

function checkedOutcomes(reply: SessionWorkspaceListBatchResult, dispatched: readonly BatchItem[]) {
  if (new TextEncoder().encode(JSON.stringify(reply)).byteLength > maxBytes)
    throw new ProtocolViolation(`${method} result exceeds 4 MiB`)
  if (reply.items.length !== dispatched.length)
    throw new ProtocolViolation(`${method} result has the wrong item count`)
  const outcomes = new Map<number, ItemOutcome>()
  for (const [index, item] of dispatched.entries()) {
    const outcome = reply.items[index]
    if (
      !outcome ||
      outcome.index !== index ||
      ('result' in outcome && outcome.result.path !== item.wire.path)
    )
      throw new ProtocolViolation(`${method} result does not match the requested item`)
    outcomes.set(item.index, { ...outcome, index: item.index })
  }
  return outcomes
}

/** Workbench-only directory batch for a confirmed attachment and its current scope token. */
export async function workspaceListBatch(
  session: Session,
  scope: symbol | undefined,
  input: readonly ListItem[],
): Promise<BatchOutcome> {
  if (scope === undefined || workspaceReadScope(session) !== scope)
    throw new TransportClosed({ reason: 'closed' })
  const { client, id: sessionId } = session
  const isCurrent = () =>
    session.client === client && session.id === sessionId && workspaceReadScope(session) === scope
  const stop = new AbortController()
  const checkCurrent = () => {
    if (!isCurrent()) throw new TransportClosed({ reason: 'closed' })
    stop.signal.throwIfAborted()
  }
  const items = snapshotItems(sessionId, input)
  checkCurrent()
  const initializing = client.initialize()
  const attachment = attachedWorkspaceReadBinding(session)
  const binding = { ...attachment, sessionId, initializing, isCurrent }
  const params: SessionWorkspaceListBatchParams = { sessionId, items: items.map((item) => item.wire) }
  let dispatched: BatchItem[] = []
  const sentCancellations = new Set<BatchItem>()
  const cancel = (item: BatchItem) => {
    if (sentCancellations.has(item) || !isCurrent()) return
    sentCancellations.add(item)
    cancelWorkspaceListItem(client, binding, sessionId, item.wire.requestId)
  }
  const listeners = items.map((item) => {
    const abort = () => {
      if (dispatched.includes(item)) cancel(item)
      if (items.every(({ signal }) => signal.aborted)) stop.abort(item.signal.reason)
    }
    item.signal.addEventListener('abort', abort, { once: true })
    if (item.signal.aborted) abort()
    return () => item.signal.removeEventListener('abort', abort)
  })
  const off = subscribeWorkspaceReadScope(session, () =>
    stop.abort(new TransportClosed({ reason: 'closed' })),
  )

  try {
    checkCurrent()
    const info = await initializing
    checkCurrent()
    if (!supportsWorkspaceListBatch(info, binding)) return { supported: false }

    const reply = await dispatchWorkspaceListBatch(client, params, binding, stop.signal, () => {
      checkCurrent()
      // The client may have yielded since validating params. A subset preserves their validity.
      dispatched = items.filter(({ signal }) => !signal.aborted)
      params.items = dispatched.map((item) => item.wire)
    }).catch((error: unknown) => {
      if (!retireReadOffer(info, binding, method, error, stop.signal)) throw error
      return undefined
    })
    // Client.request validates the closed success/error variants. Check cross-item invariants
    // against the exact wire request before discarding locally cancelled bodies.
    checkCurrent()
    if (!reply || !supportsWorkspaceListBatch(info, binding)) return { supported: false }
    const outcomes = checkedOutcomes(reply, dispatched)
    checkCurrent()
    return {
      supported: true,
      items: items.map(({ index, signal }) => {
        if (signal.aborted) return { index, error: 'SESSION_READ_CANCELLED' }
        const outcome = outcomes.get(index)
        if (!outcome) throw new ProtocolViolation(`${method} result omitted a live item`)
        return outcome
      }),
    }
  } catch (error) {
    if (!isCurrent()) throw new TransportClosed({ reason: 'closed' })
    if (error instanceof RequestTimeout) for (const item of dispatched) cancel(item)
    throw error
  } finally {
    off()
    for (const remove of listeners) remove()
  }
}
