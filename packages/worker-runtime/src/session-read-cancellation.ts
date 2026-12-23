import type { LocalGate } from '@agnes/plugin-runtime/host'
import { rpcError } from '@agnes/protocol'
import { admitWorkerCommand } from './commands.js'
import type { SessionCommandFrame } from './frames.js'

export const sessionReadCancellation = ['session.workspace.browse'] as const

const cancelled = () => rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })

type ReadRegistration = { signal: AbortSignal; release(): void }

/** One registry per session worker link. Only live, explicitly opted-in browse commands have entries. */
export class SessionReadCancellation {
  private readonly active = new Map<string, { sessionKey: string; controller: AbortController }>()
  private readonly gateWaiters = new Set<(error?: unknown) => void>()
  private waitingForGate = false
  private stopping = false

  register(frame: SessionCommandFrame): ReadRegistration | undefined {
    if (
      frame.cancellableRead !== true ||
      frame.method !== 'workspaceFiles' ||
      frame.params?.operation !== 'list' ||
      frame.params.browse !== true
    )
      return
    const { requestId, sessionKey } = frame
    if (
      typeof requestId !== 'string' ||
      !requestId ||
      typeof sessionKey !== 'string' ||
      !sessionKey ||
      this.active.has(requestId)
    )
      throw new Error('invalid cancellable session read identity')
    const entry = { sessionKey, controller: new AbortController() }
    if (this.stopping) entry.controller.abort(cancelled())
    else this.active.set(requestId, entry)
    return {
      signal: entry.controller.signal,
      release: () => {
        if (this.active.get(requestId) === entry) this.active.delete(requestId)
      },
    }
  }

  cancel(requestId: string, sessionKey: string): void {
    const entry = this.active.get(requestId)
    if (!entry || entry.sessionKey !== sessionKey) return
    this.active.delete(requestId)
    entry.controller.abort(cancelled())
  }

  cancelSession(sessionKey: string): void {
    for (const [requestId, entry] of this.active)
      if (entry.sessionKey === sessionKey) this.cancel(requestId, sessionKey)
  }

  stop(): void {
    this.stopping = true
    for (const [requestId, entry] of this.active) this.cancel(requestId, entry.sessionKey)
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
