import type { Session } from '@agnes/sdk/browser'
import type { UiExtensionContext, WorkbenchPanelCount } from '@agnes/web-client'
import { panelContext } from './context.js'

export type SessionCount = WorkbenchPanelCount & {
  /** A panel that has just read the same fact shares it, so the tab never lags the open panel. */
  set(sessionId: string, count: number): void
}

/**
 * A tab count read through an existing session RPC. Reading it asks once per session and ledger
 * watermark, so the dock keeps it current without polling; a failed read keeps the last value.
 */
export function sessionCount(read: (session: Session) => Promise<number>): SessionCount {
  const listeners = new Set<() => void>()
  let value: { sessionId: string; count: number } | undefined
  let asked = ''
  let requestedSession: string | undefined
  let epoch = 0
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const set = (sessionId: string, count: number) => {
    // Even an unchanged panel snapshot supersedes an older read for the same session.
    if (requestedSession === sessionId) epoch++
    if (value?.sessionId === sessionId && value.count === count) return
    value = { sessionId, count }
    notify()
  }
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    read(context: UiExtensionContext) {
      const { session, timeline } = panelContext(context) ?? {}
      if (!session) return undefined
      const key = `${session.id}:${timeline?.upto ?? 0}`
      if (key !== asked) {
        asked = key
        requestedSession = session.id
        const requested = ++epoch
        void Promise.resolve()
          .then(() => read(session))
          .then((count) => {
            if (asked === key && requested === epoch) set(session.id, count)
          })
          .catch(() => undefined)
      }
      return value?.sessionId === session.id ? value.count : undefined
    },
    set,
  }
}

export function isVisibleTerminalJob(job: { owner: string; kind: string; status: string }): boolean {
  if (job.owner === 'human') return true
  if (job.status === 'running') return true
  return job.kind === 'pty' || job.kind === 'shell-session'
}

type ChangesCountKey = { session: Session; root: string | undefined; upto: number }

function workspaceChangesCount(): WorkbenchPanelCount & {
  set(key: ChangesCountKey, count: number): void
} {
  const listeners = new Set<() => void>()
  let current: ChangesCountKey | undefined
  let asked: ChangesCountKey | undefined
  let pending: AbortController | undefined
  let value: number | undefined
  let queued = false

  function cancel() {
    const previous = pending
    pending = undefined
    previous?.abort()
  }

  function publish(count: number) {
    if (value === count) return
    value = count
    for (const listener of listeners) listener()
  }

  async function load(key: ChangesCountKey, controller: AbortController) {
    try {
      const result = await key.session.workspaceChanges({ scope: 'session' }, { signal: controller.signal })
      if (current === key && pending === controller) publish(result.files.length)
    } catch {
      // A failed read keeps the last count for this workspace.
    } finally {
      if (pending === controller) pending = undefined
    }
  }

  function schedule() {
    if (queued || !listeners.size) return
    queued = true
    // The dock asks during render. Only start I/O for the latest request once it has a listener.
    queueMicrotask(() => {
      queued = false
      if (!listeners.size || document.visibilityState === 'hidden' || asked === current) return
      cancel()
      asked = current
      if (asked) {
        pending = new AbortController()
        void load(asked, pending)
      }
    })
  }

  function visibilityChanged() {
    if (document.visibilityState !== 'hidden') schedule()
    else {
      asked = undefined
      cancel()
    }
  }

  return {
    subscribe(listener) {
      const notify = () => listener()
      listeners.add(notify)
      if (listeners.size === 1) {
        document.addEventListener('visibilitychange', visibilityChanged)
        schedule()
      }
      return () => {
        if (!listeners.delete(notify) || listeners.size) return
        document.removeEventListener('visibilitychange', visibilityChanged)
        asked = undefined
        value = undefined
        cancel()
        const detached = current
        // A dock can re-subscribe in the same commit. Release its session after a real detach.
        queueMicrotask(() => {
          if (!listeners.size && current === detached) current = undefined
        })
      }
    },
    read(context) {
      const { session, workspace, timeline } = panelContext(context) ?? {}
      const root = workspace?.path
      const upto = timeline?.upto ?? 0
      const sameWorkspace = current?.session === session && current?.root === root
      if (!sameWorkspace) value = undefined
      if (!sameWorkspace || (session && current?.upto !== upto)) {
        current = session ? { session, root, upto } : undefined
        schedule()
      }
      return value
    },
    set({ session, root, upto }, count) {
      if (!listeners.size || document.visibilityState === 'hidden') return
      if (current?.session !== session || current.root !== root || current.upto !== upto) return
      asked = current
      cancel()
      publish(count)
    },
  }
}

export const changesCount = workspaceChangesCount()
export const terminalCount = sessionCount(
  async (session) => (await session.jobsRead()).jobs.filter(isVisibleTerminalJob).length,
)
