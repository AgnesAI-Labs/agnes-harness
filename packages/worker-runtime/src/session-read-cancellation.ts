import type { LocalGate } from '@agnes/plugin-runtime/host'
import { rpcError } from '@agnes/protocol'
import { admitWorkerCommand } from './commands.js'
import type { SessionCommandFrame } from './frames.js'
import { bindHistoryRead, parseHistoryCutReader } from './history-read-access.js'
import { bindUIOpeningRead } from './ui-opening-read-access.js'
import { bindUIPatchRead, isUIPatchRead } from './ui-patch-read-access.js'
import {
  bindWorkspaceChangeSummary,
  parseWorkspaceChangeSummaryMode,
} from './workspace-change-summary-access.js'
import { waitForWorkspaceGit } from './workspace-git.js'
import { bindWorkspaceReadCondition, parseWorkspaceReadCondition } from './workspace-read-condition.js'

export const sessionReadCapabilities = {
  historyCutReader: true,
  sessionReadCancellation: ['session.workspace.browse'],
  sessionReadCancellationAdditional: ['session.workspace.list', 'session.workspace.read'],
  workspaceReadIfChanged: true,
  sessionWorkspaceChangesCancellation: true,
  workspaceChangeSummary: true,
  sessionUIOpeningCancellation: true,
  sessionUIHistoryCancellation: true,
  sessionUIPatchCancellation: true,
} as const

const cancelled = () => rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })

type ReadRegistration = { signal: AbortSignal; release(): void }

/** One registry per session worker link. Only live, explicitly opted-in reads have entries. */
export class SessionReadCancellation {
  private readonly active = new Map<string, { sessionKey: string; controller: AbortController }>()
  private readonly gateWaiters = new Set<(error?: unknown) => void>()
  private waitingForGate = false
  private stopping?: Promise<void>

  register(frame: SessionCommandFrame): ReadRegistration | undefined {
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
