import { addAbortListener } from 'node:events'
import {
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  validateMethod,
} from '@agnes/protocol'
import { normalizeWorkspacePath } from '@agnes/worker-runtime'
import type {
  SessionReadCancelItemFrame,
  WorkerReplyFrame,
  WorkspaceListBatchCommandFrame,
  WorkspaceListBatchIndex,
} from './frames.js'
import { encodeFrame } from './framing.js'
import type { PendingWorkerRequest, WorkerCommandPort } from './worker-command.js'
import type { WorkerSessionChannel } from './worker-link.js'
import {
  type SessionReadCancellationOptions,
  workspaceListBatchMethod,
  workspaceListBatchUnavailable,
} from './workspace-read-cancellation.js'

export type WorkspaceListBatchInput = Pick<SessionWorkspaceListBatchParams, 'items'>
export type WorkspaceListBatchAccess = SessionReadCancellationOptions & {
  itemSignals: readonly AbortSignal[]
}

type Item = SessionWorkspaceListBatchParams['items'][number] & { index: number; signal: AbortSignal }
type ItemResult = SessionWorkspaceListBatchResult['items'][number]

const rpcMethod = '_agnes/v1/session.workspace.listBatch'
const timeoutMs = 30_000
const maxBytes = 4 * 1024 * 1024
const indices: readonly WorkspaceListBatchIndex[] = [0, 1, 2, 3]
const cancelled = 'SESSION_READ_CANCELLED'
const cancelItem = (index: number): ItemResult => ({ index, error: cancelled })
const invalidReply = () => rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID', method: rpcMethod })

function snapshotItems(sessionId: string, input: WorkspaceListBatchInput, access: WorkspaceListBatchAccess) {
  const invalid = () => rpcError('INVALID_PARAMS')
  if (
    !input ||
    typeof input !== 'object' ||
    Reflect.ownKeys(input).length !== 1 ||
    !Object.hasOwn(input, 'items')
  )
    throw invalid()
  const { items } = input
  const { itemSignals } = access
  if (
    !Array.isArray(items) ||
    items.length < 1 ||
    items.length > indices.length ||
    !Array.isArray(itemSignals) ||
    itemSignals.length !== items.length
  )
    throw invalid()
  const snapshot = Array.from(items, (item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Reflect.ownKeys(item).length !== 2 ||
      !Object.hasOwn(item, 'path') ||
      !Object.hasOwn(item, 'requestId')
    )
      throw invalid()
    const { path, requestId } = item
    return { path, requestId }
  })
  if (
    !validateMethod(rpcMethod, 'params', { sessionId, items: snapshot }).ok ||
    new Set(snapshot.map(({ path }) => path)).size !== snapshot.length ||
    new Set(snapshot.map(({ requestId }) => requestId)).size !== snapshot.length
  )
    throw invalid()

  const seen = new Set([access.signal])
  return snapshot.map(({ path, requestId }, index): Item => {
    const signal = itemSignals[index]
    if (!(signal instanceof AbortSignal) || seen.has(signal)) throw invalid()
    seen.add(signal)
    try {
      if (normalizeWorkspacePath(path) === path) return { path, requestId, index, signal }
    } catch {
      // Normalize with the same rules as ordinary workspace lists.
    }
    throw invalid()
  })
}

function checkSize(value: unknown): void {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw invalidReply()
  }
  if (serialized === undefined) throw invalidReply()
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes)
    throw rpcError('INTERNAL_ERROR', { code: 'RESULT_TOO_LARGE', method: rpcMethod })
}

function checkedResults(value: unknown, active: readonly Item[]) {
  checkSize(value)
  if (!validateMethod(rpcMethod, 'result', value).ok) throw invalidReply()
  const { items } = value as SessionWorkspaceListBatchResult
  if (
    items.length !== active.length ||
    items.some(
      (item, index) => item.index !== index || ('result' in item && item.result.path !== active[index]?.path),
    )
  )
    throw invalidReply()
  return new Map(active.map(({ index }, offset) => [index, items[offset]]))
}

function receiveReply(
  frame: WorkerReplyFrame,
  resolve: (value: unknown) => void,
  reject: (error: unknown) => void,
) {
  const hasResult = Object.hasOwn(frame, 'result')
  if (hasResult === Object.hasOwn(frame, 'error') || Object.keys(frame).length !== 4) {
    reject(invalidReply())
  } else if (hasResult) {
    resolve(frame.result)
  } else {
    const { error } = frame
    if (
      error &&
      typeof error.message === 'string' &&
      ((typeof error.code === 'string' && error.code.length > 0) || Number.isSafeInteger(error.code))
    )
      reject(error)
    else reject(invalidReply())
  }
}

function sendBatch(
  command: WorkspaceListBatchCommandFrame,
  active: readonly Item[],
  signal: AbortSignal,
  assertAdmitted: () => void,
  expire: () => void,
  port: WorkerCommandPort,
): Promise<unknown> {
  const frame = encodeFrame(command)
  const { requestId, sessionKey } = command
  return new Promise((resolve, reject) => {
    let phase: 'ready' | 'writing' | 'sent' = 'ready'
    let cancelAfterWrite = false
    let settled = false
    const cancelledIndices = new Set<WorkspaceListBatchIndex>()
    const sendControl = (
      control:
        | SessionReadCancelItemFrame
        | { kind: 'session.read.cancel'; requestId: string; sessionKey: string },
    ) => {
      if (!port.writable()) return
      try {
        port.write(encodeFrame(control))
      } catch {
        // The local request is independent of delivery on a failing connection.
      }
    }
    const sendCancel = () => sendControl({ kind: 'session.read.cancel', requestId, sessionKey })
    const stop = (complete: (pending: PendingWorkerRequest) => void) => {
      if (!port.settle(complete)) return
      if (phase === 'sent') sendCancel()
      if (phase === 'writing') cancelAfterWrite = true
    }
    const flushItemCancels = () => {
      if (settled || phase !== 'sent') return
      if (active.every(({ signal }) => signal.aborted)) {
        stop((pending) => pending.resolve(undefined))
        return
      }
      for (const index of indices) {
        if (settled || !active[index]?.signal.aborted || cancelledIndices.has(index)) continue
        cancelledIndices.add(index)
        sendControl({ kind: 'session.read.cancelItem', requestId, sessionKey, index })
      }
    }
    const listeners = [
      addAbortListener(signal, () => stop((pending) => pending.reject(signal.reason))),
      ...active.map(({ signal }) => addAbortListener(signal, flushItemCancels)),
    ]
    const timer = setTimeout(expire, timeoutMs)
    timer.unref()
    port.register({
      sessionKey,
      resolve,
      reject,
      timer,
      cancellableRead: true,
      cancelAfterRetirement: true,
      receiveReply: (reply) => receiveReply(reply, resolve, reject),
      cleanup: () => {
        settled = true
        for (const listener of listeners) listener[Symbol.dispose]()
      },
    })
    try {
      assertAdmitted()
      phase = 'writing'
      port.write(frame)
      phase = 'sent'
      if (cancelAfterWrite) sendCancel()
      else flushItemCancels()
    } catch (error) {
      stop((pending) => pending.reject(error))
      if (cancelAfterWrite) sendCancel()
    }
  })
}

export async function dispatchWorkspaceListBatch(
  channel: WorkerSessionChannel,
  lifetime: AbortSignal | undefined,
  workerOffer: () => symbol | undefined,
  input: WorkspaceListBatchInput,
  access: WorkspaceListBatchAccess,
  port: WorkerCommandPort,
): Promise<SessionWorkspaceListBatchResult> {
  const binding = access?.binding
  const isAdmitted = () => {
    const offer = workerOffer()
    return (
      typeof binding === 'symbol' &&
      offer !== undefined &&
      channel.workspaceProjectionAccess(offer, workspaceListBatchMethod) === binding
    )
  }
  if (!lifetime || !isAdmitted() || !(access?.signal instanceof AbortSignal))
    throw workspaceListBatchUnavailable()

  const deadline = new AbortController()
  const expiresAt = performance.now() + timeoutMs
  const expire = () => deadline.abort(rpcError('SEMANTIC_REJECTED', { code: cancelled }))
  const signal = AbortSignal.any([access.signal, lifetime, deadline.signal])
  const assertAdmitted = () => {
    if (performance.now() >= expiresAt) expire()
    signal.throwIfAborted()
    if (!isAdmitted()) throw workspaceListBatchUnavailable()
  }
  assertAdmitted()
  const sessionKey = channel.sessionKey
  const items = snapshotItems(sessionKey, input, access)
  assertAdmitted()
  const active = items.filter(({ signal }) => !signal.aborted)
  if (active.length === 0) return { items: items.map(({ index }) => cancelItem(index)) }

  // The wire indices are compacted once, immediately before writing. Cancellation uses those
  // indices until the command settles, including when it is waiting on a slow directory.
  const value = await sendBatch(
    {
      kind: 'command',
      requestId: port.requestId,
      sessionKey,
      method: 'workspaceListBatch',
      cancellableRead: true,
      params: { sessionId: sessionKey, items: active.map(({ path, requestId }) => ({ path, requestId })) },
    },
    active,
    signal,
    assertAdmitted,
    expire,
    port,
  )
  assertAdmitted()
  // Check the complete reply before removing contents from cancelled items.
  const checked = value === undefined ? new Map<number, ItemResult>() : checkedResults(value, active)
  const result = {
    items: items.map(({ index, signal }) => {
      if (signal.aborted) return cancelItem(index)
      const item = checked.get(index)
      if (!item) throw invalidReply()
      return { ...item, index }
    }),
  }
  if (items.some(({ signal }) => signal.aborted)) checkSize(result)
  assertAdmitted()
  return result
}
