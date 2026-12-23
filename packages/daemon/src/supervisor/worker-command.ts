import type { SessionCommandFrame, SessionMethod, WorkerMethod, WorkerReplyFrame } from './frames.js'
import type { UIPatchReadCommand } from './worker-ui-patch-read.js'
import {
  type CancellableReadOptions,
  dispatchCancellableRead,
  workspaceChangeSummaryUnavailable,
  workspaceListBatchUnavailable,
  workspaceReadIfChangedUnavailable,
} from './workspace-read-cancellation.js'

export type WorkerCommandOptions = {
  historySignal?: AbortSignal
  signal?: AbortSignal
  timeoutMs?: number
  onHistoryProgress?: (progress: { verifiedSeq: number; lastSeq: number }) => void
}

export type PendingWorkerRequest = {
  sessionKey?: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  onHistoryProgress?: WorkerCommandOptions['onHistoryProgress']
  timer?: ReturnType<typeof setTimeout>
  cancellableRead?: true
  cancelAfterRetirement?: true
  cancelOnSessionEnd?: (error: unknown) => void
  cleanup?: () => void
  receiveReply?: (frame: WorkerReplyFrame) => void
}

export type WorkerCommandPort = {
  requestId: string
  register: (pending: PendingWorkerRequest) => void
  settle: (complete: (pending: PendingWorkerRequest) => void) => boolean
  reject: (error: unknown) => boolean
  write: (frame: Buffer) => void
  writable: () => boolean
}

/** All commands on a connection share one request ID sequence and reply table. */
export class WorkerCommandRequests {
  private readonly pending = new Map<string, PendingWorkerRequest>()
  private nextId = 1

  constructor(
    private readonly write: (frame: Buffer) => void,
    private readonly writable: () => boolean,
  ) {}

  port(): WorkerCommandPort {
    const requestId = `s${this.nextId++}`
    return {
      requestId,
      register: (pending) => this.pending.set(requestId, pending),
      settle: (complete) => this.settle(requestId, complete),
      reject: (error) => this.settle(requestId, (pending) => pending.reject(error)),
      write: this.write,
      writable: this.writable,
    }
  }

  get(requestId: string): PendingWorkerRequest | undefined {
    return this.pending.get(requestId)
  }

  settle(requestId: string, complete: (pending: PendingWorkerRequest) => void): boolean {
    const pending = this.pending.get(requestId)
    if (!pending) return false
    this.pending.delete(requestId)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.cleanup?.()
    complete(pending)
    return true
  }

  retireSession(sessionKey: string, error: unknown, onlyHistory: boolean): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.sessionKey !== sessionKey) continue
      if (pending.cancelOnSessionEnd) pending.cancelOnSessionEnd(error)
      else if (!onlyHistory && pending.cancellableRead && !pending.cancelAfterRetirement)
        this.settle(requestId, (request) => request.reject(error))
    }
  }

  close(): void {
    for (const requestId of [...this.pending.keys()])
      this.settle(requestId, (pending) => pending.reject(new Error('worker link closed')))
  }

  async read(
    sessionKey: string,
    command: Pick<SessionCommandFrame, 'method' | 'params' | 'historyCutReader'> | UIPatchReadCommand,
    options: CancellableReadOptions,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!options.isAdmitted()) throw options.unavailable()
    options.signal.throwIfAborted()
    const port = this.port()
    return dispatchCancellableRead(
      { kind: 'command', requestId: port.requestId, sessionKey, ...command, cancellableRead: true },
      options,
      port,
      timeoutMs,
    )
  }
}

/** Dispatches an ordinary command, with optional local-only cancellation of its reply. */
export function dispatchWorkerCommand(
  sessionKey: string | undefined,
  method: WorkerMethod | SessionMethod,
  params: Record<string, unknown>,
  options: WorkerCommandOptions,
  { requestId, register, reject: rejectPending }: WorkerCommandPort,
  send: (frame: unknown) => void,
): Promise<unknown> {
  if (method === 'workspaceReadIfChanged') return Promise.reject(workspaceReadIfChangedUnavailable())
  if (method === 'workspaceChangeSummary') return Promise.reject(workspaceChangeSummaryUnavailable())
  if (method === 'workspaceListBatch') return Promise.reject(workspaceListBatchUnavailable())
  const { signal: requestSignal, historySignal, timeoutMs, onHistoryProgress } = options
  const cancel = () => {
    if (sessionKey) send({ kind: 'session.open.cancel', requestId, sessionKey })
  }
  const cancelCommand = () => rejectPending(requestSignal?.reason)
  const result = new Promise<unknown>((resolve, reject) => {
    const pending: PendingWorkerRequest = {
      ...(sessionKey ? { sessionKey } : {}),
      resolve,
      reject,
      ...(onHistoryProgress ? { onHistoryProgress } : {}),
    }
    register(pending)
    if (timeoutMs) {
      pending.timer = setTimeout(
        () => rejectPending(new Error(`worker command ${method} timed out`)),
        timeoutMs,
      )
      pending.timer.unref()
    }
    requestSignal?.addEventListener('abort', cancelCommand, { once: true })
    send({ kind: 'command', requestId, ...(sessionKey ? { sessionKey } : {}), method, params })
    historySignal?.addEventListener('abort', cancel, { once: true })
    if (historySignal?.aborted) cancel()
  })
  return result.finally(() => {
    historySignal?.removeEventListener('abort', cancel)
    requestSignal?.removeEventListener('abort', cancelCommand)
  })
}
