export type DesktopReady = { url: string; cloudFrameOrigin?: string }

type DesktopStatus =
  | ({ type: 'workbench-ready' } & DesktopReady)
  | { type: 'workbench-failed'; message: string }

export type DesktopBridge = {
  shutdown: AbortSignal
  runtimeKey?: string
  reportReady: (info: DesktopReady) => void
  reportFailure: (message: string) => void
}

export type DesktopIpcSession = {
  desktop: DesktopBridge
  dispose: () => void
  flush: () => Promise<void>
}

export function openDesktopIpc(args: readonly string[]): DesktopIpcSession | undefined {
  if (args[0] !== 'serve' || process.env.AGH_DESKTOP_CHILD !== '1' || typeof process.send !== 'function') {
    return undefined
  }
  const shutdown = new AbortController()
  const disconnect = () => shutdown.abort()
  process.once('disconnect', disconnect)
  if (!process.connected) disconnect()
  let pendingReport: Promise<void> | undefined
  const runtimeKey = process.env.AGH_DESKTOP_RUNTIME_KEY
  const report = (message: DesktopStatus) => {
    const send = process.send?.bind(process)
    if (!process.connected || !send) {
      disconnect()
      return
    }
    pendingReport = new Promise((resolve) => {
      send(message, (error: Error | null) => {
        if (error) disconnect()
        resolve()
      })
    })
  }
  return {
    desktop: {
      shutdown: shutdown.signal,
      ...(runtimeKey ? { runtimeKey } : {}),
      reportReady: (info: DesktopReady) => report({ type: 'workbench-ready', ...info }),
      reportFailure: (message: string) => report({ type: 'workbench-failed', message }),
    },
    dispose: () => {
      process.off('disconnect', disconnect)
    },
    flush: async () => {
      await pendingReport
    },
  }
}
