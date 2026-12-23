import { addAbortListener } from 'node:events'
import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { checkPermissionTurn } from '@agnes/daemon-foundation/registry'
import {
  META_KEY,
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  validateMethod,
} from '@agnes/protocol'
import { normalizeWorkspacePath } from '@agnes/worker-runtime'
import {
  negotiatedListBatchBinding,
  type registerWorkspaceReadCancellation,
  type WorkspaceReadSession,
  type WorkspaceSessionSource,
  workspaceListBatchRpc,
  workspaceListBatchUnavailable,
} from './workspace-read-cancellation.js'

const maxBytes = 4 * 1024 * 1024
const timeoutMs = 30_000
const listMethod = 'session.workspace.list'
const cancelled = 'SESSION_READ_CANCELLED'
type Items = SessionWorkspaceListBatchParams['items']
type Outcome = SessionWorkspaceListBatchResult['items'][number]
type ReadSource = WorkspaceSessionSource & { readOwnerStamp?: () => symbol | undefined }
type BeginListBatch = ReturnType<typeof registerWorkspaceReadCancellation>['beginListBatch']

function snapshotItems(items: Items, call: CallContext): Items {
  const metadata = call.metadata?.[META_KEY]
  if (metadata && typeof metadata === 'object' && Object.hasOwn(metadata, 'readRequestId'))
    throw rpcError('INVALID_PARAMS', { reason: 'Batch workspace lists require per-item request IDs.' })
  if (
    new Set(items.map(({ path }) => path)).size !== items.length ||
    new Set(items.map(({ requestId }) => requestId)).size !== items.length
  )
    throw rpcError('INVALID_PARAMS', { reason: 'Batch workspace list paths and request IDs must be unique.' })
  for (const { path } of items) {
    try {
      if (normalizeWorkspacePath(path) === path) continue
    } catch {
      // Batch requests must use the canonical spelling before any directory is dispatched.
    }
    throw rpcError('INVALID_PARAMS', { reason: 'Batch workspace list paths must be canonical.' })
  }
  const snapshot = items.map(({ path, requestId }) => Object.freeze({ path, requestId }))
  Object.freeze(snapshot)
  return snapshot
}

function checkedReply(value: unknown, items: Items): SessionWorkspaceListBatchResult {
  const invalid = () => rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID', method: workspaceListBatchRpc })
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    throw invalid()
  }
  if (json === undefined) throw invalid()
  if (Buffer.byteLength(json, 'utf8') > maxBytes)
    throw rpcError('INTERNAL_ERROR', { code: 'RESULT_TOO_LARGE', method: workspaceListBatchRpc })
  const reply: unknown = JSON.parse(json)
  if (!validateMethod(workspaceListBatchRpc, 'result', reply).ok) throw invalid()
  const checked = reply as SessionWorkspaceListBatchResult
  if (
    checked.items.length !== items.length ||
    checked.items.some(
      (item, index) => item.index !== index || ('result' in item && item.result.path !== items[index]?.path),
    )
  )
    throw invalid()
  return checked
}

const cancelItem = (index: number): Outcome => ({ index, error: cancelled })

function discardCancelled(reply: SessionWorkspaceListBatchResult, signals: readonly AbortSignal[]) {
  if (
    !reply.items.some(
      (item, index) => signals[index]?.aborted && !('error' in item && item.error === cancelled),
    )
  )
    return reply
  return { items: reply.items.map((item, index) => (signals[index]?.aborted ? cancelItem(index) : item)) }
}

async function boundedReply(signal: AbortSignal, dispatch: () => Promise<unknown>) {
  signal.throwIfAborted()
  let stop: Disposable | undefined
  const interrupted = new Promise<never>((_, reject) => {
    stop = addAbortListener(signal, () => reject(signal.reason))
  })
  try {
    return await Promise.race([interrupted, dispatch()])
  } finally {
    stop?.[Symbol.dispose]()
  }
}

export function registerWorkspaceListBatch(
  ep: LocalEndpoint,
  cx: ReadSource,
  requireOwner: (method: string, sessionId: string, call: CallContext) => void,
  beginListBatch: BeginListBatch,
) {
  ep.register(workspaceListBatchRpc, async (params, call) => {
    const { sessionId, items } = params as SessionWorkspaceListBatchParams
    requireOwner(listMethod, sessionId, call)
    const snapshot = snapshotItems(items, call)
    const opening = call.openingResponse
    if (!opening || !negotiatedListBatchBinding(call.conn, cx, sessionId))
      throw workspaceListBatchUnavailable()
    const entry = cx.registry.require(sessionId)
    const { generation, ac } = entry
    const session: WorkspaceReadSession = entry.session
    const dispatch = session.workspaceListBatch
    if (typeof dispatch !== 'function' || generation === undefined || ac === undefined)
      throw workspaceListBatchUnavailable()

    const deadline = new AbortController()
    const expiresAt = performance.now() + timeoutMs
    const expire = () => deadline.abort(rpcError('SEMANTIC_REJECTED', { code: cancelled }))
    const stopped = new AbortController()
    const signal = AbortSignal.any([call.signal, ac.signal, deadline.signal, stopped.signal])
    const denied = () => rpcError('CAPABILITY_DENIED', { method: listMethod, sessionId })
    const ownerStamp = cx.readOwnerStamp?.()
    const principalId = call.conn.principalId
    const authorize = () => {
      if (performance.now() >= expiresAt) expire()
      deadline.signal.throwIfAborted()
      if (
        signal.aborted ||
        call.conn !== ep.conn ||
        !call.conn.initialized ||
        call.conn.principalId !== principalId
      )
        throw denied()
      checkPermissionTurn(sessionId, cx.registry.permissionScope ?? cx.registry)
      requireOwner(listMethod, sessionId, call)
      const current = cx.registry.get(sessionId)
      if (
        current?.session !== session ||
        current.fenced ||
        current.generation !== generation ||
        current.ac !== ac ||
        cx.readOwnerStamp?.() !== ownerStamp ||
        session.workspaceListBatch !== dispatch
      )
        throw denied()
    }
    const batch = beginListBatch(session, sessionId, snapshot, { ...call, signal }, authorize)
    const { itemSignals } = batch.access
    const timer = setTimeout(() => {
      expire()
      batch.release()
    }, timeoutMs)
    timer.unref()
    const release = () => {
      clearTimeout(timer)
      batch.release()
      stopped.abort(denied())
    }
    try {
      opening({
        verify: batch.verify,
        refreshWorkspaceListBatch: (result) =>
          discardCancelled(result as SessionWorkspaceListBatchResult, itemSignals),
        commit: () => {},
        release,
      })
    } catch (error) {
      release()
      throw error
    }

    // Register the whole batch before yielding so cancellation can reach any item before IPC starts.
    await Promise.resolve()
    batch.verify()
    if (itemSignals.every((item) => item.aborted))
      return { items: snapshot.map((_, index) => cancelItem(index)) }
    let reply: unknown
    try {
      reply = await boundedReply(signal, async () =>
        dispatch.call(session, { items: snapshot }, batch.access),
      )
    } catch (error) {
      // An overall authority loss takes precedence over a Worker error from the old binding.
      batch.verify()
      throw error
    }
    batch.verify()
    return discardCancelled(checkedReply(reply, snapshot), itemSignals)
  })
}
