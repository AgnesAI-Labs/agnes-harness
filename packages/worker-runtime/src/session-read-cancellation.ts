import type { LocalGate } from '@agnes/plugin-runtime/host'
import { rpcError } from '@agnes/protocol'
import { admitWorkerCommand } from './commands.js'
import type { SessionCommandFrame, SessionReadCancelItemFrame, SupervisorToWorker } from './frames.js'
import { bindHistoryRead, parseHistoryCutReader } from './history-read-access.js'
import { bindUIOpeningRead } from './ui-opening-read-access.js'
import { bindUIPatchRead, isUIPatchRead } from './ui-patch-read-access.js'
import { WorkspaceBatchDirectorySlots } from './workspace-batch-directory-slots.js'
import {
  bindWorkspaceChangeSummary,
  parseWorkspaceChangeSummaryMode,
} from './workspace-change-summary-access.js'
import { waitForWorkspaceGit } from './workspace-git.js'
import { bindWorkspaceListBatch, parseWorkspaceListBatch } from './workspace-list-batch.js'
import { bindWorkspaceReadCondition, parseWorkspaceReadCondition } from './workspace-read-condition.js'

export const sessionReadCapabilities = {
  historyCutReader: true,
  sessionReadCancellation: ['session.workspace.browse'],
  sessionReadCancellationAdditional: ['session.workspace.list', 'session.workspace.read'],
  workspaceListBatch: true,
  workspaceReadIfChanged: true,
  sessionWorkspaceChangesCancellation: true,
  workspaceChangeSummary: true,
  sessionUIOpeningCancellation: true,
  sessionUIHistoryCancellation: true,
  sessionUIPatchCancellation: true,
} as const

const cancelled = () => rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })

type ReadRegistration = { signal: AbortSignal; finish?: () => unknown; release(): void }
type ActiveRead = { sessionKey: string; controller: AbortController; items?: readonly AbortController[] }
type ReadControl =
  | SessionReadCancelItemFrame
  | { kind: 'session.read.cancel'; requestId: string; sessionKey: string }
const batchFrameKeys = ['kind', 'requestId', 'sessionKey', 'method', 'params', 'cancellableRead']

export function consumeSessionReadControl(
  frame: SupervisorToWorker,
  registry?: SessionReadCancellation,
): frame is ReadControl {
  if ('kind' in frame && (frame.kind === 'session.read.cancel' || frame.kind === 'session.read.cancelItem')) {
    registry?.cancelFrame(frame)
    return true
  }
  return false
}

export function registerSessionRead(frame: SupervisorToWorker, registry?: SessionReadCancellation) {
  if (!('kind' in frame) || frame.kind !== 'command') return
  if (frame.method === 'workspaceListBatch' && (!registry || !('sessionKey' in frame)))
    throw rpcError('INVALID_PARAMS')
  if ('sessionKey' in frame) return registry?.register(frame)
}

function readSequence(requestId: string): number | undefined {
  if (!/^s[1-9][0-9]{0,15}$/.test(requestId)) return
  const number = Number(requestId.slice(1))
  if (Number.isSafeInteger(number)) return number
}

/** One registry per session worker link. Only live, explicitly opted-in reads have entries. */
export class SessionReadCancellation {
  private readonly active = new Map<string, ActiveRead>()
  private readonly batchItemIds = new Map<string, Set<string>>()
  private readonly directorySlots = new WorkspaceBatchDirectorySlots()
  private lastReadSequence = 0
  private lastBatchSequence = 0
  private readonly gateWaiters = new Set<(error?: unknown) => void>()
  private waitingForGate = false
  private stopping?: Promise<void>

  register(frame: SessionCommandFrame): ReadRegistration | undefined {
    if (frame.method === 'workspaceListBatch') return this.registerBatch(frame)
    const condition =
      frame.method === 'workspaceReadIfChanged' ? parseWorkspaceReadCondition(frame) : undefined
    const summary =
      frame.method === 'workspaceChangeSummary' ? parseWorkspaceChangeSummaryMode(frame) : undefined
    const history = frame.method === 'projectUIHistory'
    const reader = history ? parseHistoryCutReader(frame) : undefined
    const patch = isUIPatchRead(frame)
    if (frame.cancellableRead !== true) return
    const explicit = Object.hasOwn(frame, 'cancellableRead')
    const opening = frame.method === 'projectUIOpening' && explicit
    const historyRead = history && explicit
    if (frame.method === 'workspaceFiles') {
      const { operation, browse } = frame.params ?? {}
      const supported =
        operation === 'list' ? typeof browse === 'boolean' : operation === 'read' && browse === false
      if (!supported) return
    } else if (
      frame.method !== 'workspaceChanges' &&
      !historyRead &&
      !opening &&
      !patch &&
      !condition &&
      !summary
    )
      return
    const { requestId, sessionKey } = frame
    if (
      typeof requestId !== 'string' ||
      !requestId ||
      typeof sessionKey !== 'string' ||
      !sessionKey ||
      this.active.has(requestId)
    ) {
      if (summary) throw rpcError('INVALID_PARAMS')
      throw new Error('invalid cancellable session read identity')
    }
    const entry = { sessionKey, controller: new AbortController() }
    const sequence = readSequence(requestId)
    if (sequence !== undefined) {
      if (sequence <= this.lastBatchSequence) throw rpcError('INVALID_PARAMS')
      this.lastReadSequence = Math.max(this.lastReadSequence, sequence)
    }
    if (this.stopping) entry.controller.abort(cancelled())
    else this.active.set(requestId, entry)
    const signal = entry.controller.signal
    let releaseAccess: (() => void) | undefined
    if (historyRead) releaseAccess = bindHistoryRead(frame, signal, reader)
    else if (opening) releaseAccess = bindUIOpeningRead(frame, signal)
    else if (patch) releaseAccess = bindUIPatchRead(frame, signal)
    else if (condition) releaseAccess = bindWorkspaceReadCondition(frame, signal, condition)
    else if (summary) releaseAccess = bindWorkspaceChangeSummary(frame, signal, summary)
    return {
      signal,
      release: () => {
        releaseAccess?.()
        if (this.active.get(requestId) === entry) this.active.delete(requestId)
      },
    }
  }

  private registerBatch(frame: SessionCommandFrame): ReadRegistration {
    const { requestId, sessionKey } = frame
    if (
      frame.cancellableRead !== true ||
      Reflect.ownKeys(frame).length !== batchFrameKeys.length ||
      batchFrameKeys.some((key) => !Object.hasOwn(frame, key)) ||
      typeof requestId !== 'string' ||
      typeof sessionKey !== 'string' ||
      !sessionKey ||
      this.active.has(requestId)
    )
      throw rpcError('INVALID_PARAMS')
    // The daemon assigns monotonically increasing sN IDs on this link. Fence completed command
    // replays without accumulating tombstones or reusing a cancelled command's identity.
    const sequence = readSequence(requestId)
    if (sequence === undefined || sequence <= this.lastReadSequence) throw rpcError('INVALID_PARAMS')
    const parsed = parseWorkspaceListBatch(sessionKey, frame.params)
    const ids = this.batchItemIds.get(sessionKey) ?? new Set<string>()
    if (parsed.some((item) => ids.has(item.requestId))) throw rpcError('INVALID_PARAMS')

    const entry = {
      sessionKey,
      controller: new AbortController(),
      items: parsed.map(() => new AbortController()),
    }
    const { signal } = entry.controller
    const access = bindWorkspaceListBatch(
      frame,
      parsed,
      signal,
      entry.items.map((item) => item.signal),
      this.directorySlots,
    )
    if (this.stopping) entry.controller.abort(cancelled())
    else {
      this.lastBatchSequence = this.lastReadSequence = sequence
      this.active.set(requestId, entry)
      for (const item of parsed) ids.add(item.requestId)
      this.batchItemIds.set(sessionKey, ids)
    }
    return {
      signal,
      finish: access.finish,
      release: () => {
        access.release()
        if (this.active.get(requestId) !== entry) return
        this.active.delete(requestId)
        for (const item of parsed) ids.delete(item.requestId)
        if (ids.size === 0) this.batchItemIds.delete(sessionKey)
      },
    }
  }

  cancelFrame(frame: ReadControl): void {
    const { kind, requestId, sessionKey } = frame
    if (typeof requestId !== 'string' || !requestId || typeof sessionKey !== 'string' || !sessionKey) return
    if (kind === 'session.read.cancel') {
      if (Object.keys(frame).length === 3) this.cancel(requestId, sessionKey)
      return
    }
    if (
      Object.keys(frame).length !== 4 ||
      !Number.isInteger(frame.index) ||
      frame.index < 0 ||
      frame.index > 3
    )
      return
    const entry = this.active.get(requestId)
    if (entry?.sessionKey !== sessionKey || entry.controller.signal.aborted) return
    const item = entry.items?.[frame.index]
    if (!item || item.signal.aborted) return
    item.abort(cancelled())
    if (entry.items?.every((item) => item.signal.aborted)) this.cancel(requestId, sessionKey)
  }

  cancel(requestId: string, sessionKey: string): void {
    const entry = this.active.get(requestId)
    if (!entry || entry.sessionKey !== sessionKey || entry.controller.signal.aborted) return
    entry.controller.abort(cancelled())
  }

  cancelSession(sessionKey: string): void {
    for (const [requestId, entry] of this.active)
      if (entry.sessionKey === sessionKey) this.cancel(requestId, sessionKey)
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    const closing: Promise<void>[] = []
    for (const [requestId, entry] of this.active) {
      this.cancel(requestId, entry.sessionKey)
      const git = waitForWorkspaceGit(entry.controller.signal)
      if (git) closing.push(git)
    }
    this.active.clear()
    this.batchItemIds.clear()
    this.stopping = Promise.all(closing).then(() => undefined)
    return this.stopping
  }

  async admit<T>(gate: LocalGate, signal: AbortSignal, execute: () => T | Promise<T>): Promise<T> {
    signal.throwIfAborted()
    while (!gate.isOpen) await this.waitForGate(gate, signal)
    return admitWorkerCommand(gate, () => {
      signal.throwIfAborted()
      return execute()
    })
  }

  private waitForGate(gate: LocalGate, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const ready = new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        signal.removeEventListener('abort', onAbort)
        this.gateWaiters.delete(finish)
        if (error === undefined) resolve()
        else reject(error)
      }
      const onAbort = () => finish(signal.reason)
      this.gateWaiters.add(finish)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    this.observeGate(gate)
    return ready
  }

  private observeGate(gate: LocalGate): void {
    // LocalGate's underlying wait cannot be withdrawn. Keep one shared, request-free wait.
    if (this.waitingForGate) return
    this.waitingForGate = true
    const notify = (error?: unknown) => {
      this.waitingForGate = false
      for (const waiter of this.gateWaiters) waiter(error)
    }
    void gate.enterRead().then((release) => {
      release()
      notify()
    }, notify)
  }
}
