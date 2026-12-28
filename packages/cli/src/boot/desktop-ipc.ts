export type DesktopReady = { url: string; cloudFrameOrigin?: string }

export type DesktopActiveTasksResult =
  | { ok: true; activeCount: number; runningCount: number; waitingCount: number }
  | { ok: false; reason: string }

export type DesktopActiveTasksChecker = () => Promise<DesktopActiveTasksResult>

type DesktopStatus =
  | ({ type: 'workbench-ready' } & DesktopReady)
  | { type: 'workbench-failed'; message: string; code?: string }
  | ({ type: 'active-tasks-result'; requestId: string } & DesktopActiveTasksResult)

type DesktopCheckActiveTasksRequest = {
  type: 'check-active-tasks'
  requestId: string
}

export type DesktopBridge = {
  shutdown: AbortSignal
  runtimeKey?: string
  reportReady: (info: DesktopReady) => void
  reportFailure: (message: string, code?: string) => void
  setActiveTasksChecker: (checker: DesktopActiveTasksChecker | undefined) => void
}

export type DesktopIpcSession = {
  desktop: DesktopBridge
  dispose: () => void
  flush: () => Promise<void>
}

export type DesktopIpcRuntime = {
  env: NodeJS.ProcessEnv
  readonly connected: boolean
  send?: ((message: unknown, callback: (error: Error | null) => void) => boolean) | undefined
  on: (event: 'message', listener: (message: unknown) => void) => unknown
  off: (event: 'message' | 'disconnect', listener: (...args: unknown[]) => void) => unknown
  once: (event: 'disconnect', listener: () => void) => unknown
}

function isCheckActiveTasksRequest(message: unknown): message is DesktopCheckActiveTasksRequest {
  if (!message || typeof message !== 'object') return false
  const candidate = message as { type?: unknown; requestId?: unknown }
  return (
    candidate.type === 'check-active-tasks' &&
    typeof candidate.requestId === 'string' &&
    candidate.requestId.length > 0
  )
}

export function openDesktopIpc(
  args: readonly string[],
  runtime: DesktopIpcRuntime = process,
): DesktopIpcSession | undefined {
  if (args[0] !== 'serve' || runtime.env.AGH_DESKTOP_CHILD !== '1' || typeof runtime.send !== 'function') {
    return undefined
  }
  const shutdown = new AbortController()
  const disconnect = () => shutdown.abort()
  runtime.once('disconnect', disconnect)
  if (!runtime.connected) disconnect()
  let pendingReport: Promise<void> | undefined
  let activeTasksChecker: DesktopActiveTasksChecker | undefined
  const runtimeKey = runtime.env.AGH_DESKTOP_RUNTIME_KEY
  const report = (message: DesktopStatus) => {
    const send = runtime.send?.bind(runtime)
    if (!runtime.connected || !send) {
      disconnect()
      return
    }
    const previous = pendingReport
    pendingReport = (async () => {
      await previous
      await new Promise<void>((resolve) => {
        send(message, (error: Error | null) => {
          if (error) disconnect()
          resolve()
        })
      })
    })()
  }
  const onMessage = (message: unknown) => {
    if (!isCheckActiveTasksRequest(message)) return
    const { requestId } = message
    const checker = activeTasksChecker
    if (!checker) {
      report({
        type: 'active-tasks-result',
        requestId,
        ok: false,
        reason: 'active-tasks-checker-unavailable',
      })
      return
    }
    void Promise.resolve()
      .then(() => checker())
      .then(
        (result) => {
          report({ type: 'active-tasks-result', requestId, ...result })
        },
        (error: unknown) => {
          report({
            type: 'active-tasks-result',
            requestId,
            ok: false,
            reason: error instanceof Error && error.message ? error.message : 'active-tasks-check-failed',
          })
        },
      )
  }
  runtime.on('message', onMessage)
  return {
    desktop: {
      shutdown: shutdown.signal,
      ...(runtimeKey ? { runtimeKey } : {}),
      reportReady: (info: DesktopReady) => report({ type: 'workbench-ready', ...info }),
      reportFailure: (message: string, code?: string) =>
        report(
          typeof code === 'string' && code.length > 0
            ? { type: 'workbench-failed', message, code }
            : { type: 'workbench-failed', message },
        ),
      setActiveTasksChecker: (checker) => {
        activeTasksChecker = checker
      },
    },
    dispose: () => {
      activeTasksChecker = undefined
      runtime.off('message', onMessage)
      runtime.off('disconnect', disconnect)
    },
    flush: async () => {
      await pendingReport
    },
  }
}
