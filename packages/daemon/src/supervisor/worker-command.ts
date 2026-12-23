import type { SessionMethod, WorkerMethod } from './frames.js'
import {
  workspaceChangeSummaryUnavailable,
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
}

/** Dispatches an ordinary command, with optional local-only cancellation of its reply. */
export function dispatchWorkerCommand(
  requestId: string,
  sessionKey: string | undefined,
  method: WorkerMethod | SessionMethod,
  params: Record<string, unknown>,
  options: WorkerCommandOptions,
  port: {
    register: (pending: PendingWorkerRequest) => void
    reject: (error: unknown) => void
    send: (frame: unknown) => void
  },
): Promise<unknown> {
  if (method === 'workspaceReadIfChanged') return Promise.reject(workspaceReadIfChangedUnavailable())
  if (method === 'workspaceChangeSummary') return Promise.reject(workspaceChangeSummaryUnavailable())
  const { signal: requestSignal, historySignal, timeoutMs, onHistoryProgress } = options
  const cancel = () => {
    if (sessionKey) port.send({ kind: 'session.open.cancel', requestId, sessionKey })
  }
  const cancelCommand = () => port.reject(requestSignal?.reason)
  const result = new Promise<unknown>((resolve, reject) => {
    const pending: PendingWorkerRequest = {
      ...(sessionKey ? { sessionKey } : {}),
      resolve,
      reject,
      ...(onHistoryProgress ? { onHistoryProgress } : {}),
    }
    port.register(pending)
    if (timeoutMs) {
      pending.timer = setTimeout(
        () => port.reject(new Error(`worker command ${method} timed out`)),
        timeoutMs,
      )
      pending.timer.unref()
    }
    requestSignal?.addEventListener('abort', cancelCommand, { once: true })
    port.send({ kind: 'command', requestId, ...(sessionKey ? { sessionKey } : {}), method, params })
    historySignal?.addEventListener('abort', cancel, { once: true })
    if (historySignal?.aborted) cancel()
  })
  return result.finally(() => {
    historySignal?.removeEventListener('abort', cancel)
    requestSignal?.removeEventListener('abort', cancelCommand)
  })
}
