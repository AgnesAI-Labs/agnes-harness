import { AGNES_ERRORS } from '@agnes/protocol'
import { JsonRpcError, type Session } from '@agnes/sdk/browser'
import type { UiExtensionContext, WorkbenchPanelCount } from '@agnes/web-client'
import { panelContext } from './context.js'
import { fileReadScope } from './file-read-scope.js'
import { projectionOpenings } from './projection-opening.js'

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

type ChangesReadPosition = {
  session: Session
  root: string | undefined
  upto: number
  opening: symbol | undefined
  scope: symbol | null | undefined
}
type ChangesCountKey = ChangesReadPosition & { source: ReturnType<typeof fileReadScope> }

function isReadRefusal(cause: unknown): boolean {
  return (
    cause instanceof JsonRpcError &&
    (cause.code === AGNES_ERRORS.CAPABILITY_DENIED || cause.code === AGNES_ERRORS.AUTH_INVALID)
  )
}

function workspaceChangesCount() {
  const listeners = new Set<() => void>()
  let current: ChangesCountKey | undefined
  let asked: ChangesCountKey | undefined
  let pending: AbortController | undefined
  let value: number | undefined
  let queued = false
  let observed: ChangesCountKey['source'] | undefined
  let stopScope: (() => void) | undefined
  let latestRead = 0

  function cancel() {
    const previous = pending
    pending = undefined
    previous?.abort()
  }

  function publish(count: number | undefined) {
    if (value === count) return
    value = count
    for (const listener of listeners) listener()
  }

  function observePanelRead(
    { session, root, upto, opening, scope }: ChangesReadPosition,
    signal: AbortSignal,
  ) {
    const key = current
    if (
      !key ||
      key.session !== session ||
      key.root !== root ||
      key.upto !== upto ||
      key.opening !== opening ||
      key.scope !== scope ||
      typeof scope !== 'symbol' ||
      (root ?? session.cwd) === undefined ||
      !listeners.size
    )
      return
    const lastSeq = session.lastSeq
    const request = ++latestRead
    const accept = (count: number | undefined) => {
      if (
        signal.aborted ||
        document.visibilityState === 'hidden' ||
        request !== latestRead ||
        current !== key ||
        key.source.snapshot() !== scope ||
        session.lastSeq !== lastSeq
      )
        return
      // Publish directly to the dock. SDK sharing still applies only to in-flight reads.
      cancel()
      publish(count)
    }
    return {
      accept,
      refuse(cause: unknown) {
        if (isReadRefusal(cause)) accept(undefined)
      },
    }
  }

  async function load(key: ChangesCountKey, controller: AbortController) {
    latestRead++
    const { session, source, scope } = key
    const { signal } = controller
    const isCurrent = () => current === key && pending === controller && source.snapshot() === scope
    try {
      // The SDK can project this count from an eligible in-flight marks or session list read.
      if (typeof session.workspaceChangeSummary === 'function') {
        const result = await session.workspaceChangeSummary('count', { signal })
        if (isCurrent() && result.mode === 'count') publish(result.count)
      } else {
        const result = await session.workspaceChanges({ scope: 'session' }, { signal })
        if (isCurrent()) publish(result.files.length)
      }
    } catch (cause) {
      if (isCurrent() && isReadRefusal(cause)) publish(undefined)
    } finally {
      if (pending === controller) pending = undefined
    }
  }

  function refreshScope(source: ChangesCountKey['source']) {
    if (!current || current.source !== source) return
    const scope = source.snapshot()
    if (current.scope === scope) return
    current = { ...current, scope }
    cancel()
    publish(undefined)
    schedule()
  }

  function observe(source?: ChangesCountKey['source']) {
    if (observed === source) return
    stopScope?.()
    observed = source
    stopScope = source?.subscribe(() => refreshScope(source))
    if (source) refreshScope(source)
  }

  function schedule() {
    if (queued || !listeners.size) return
    queued = true
    // The dock asks during render. Only start I/O for the latest request once it has a listener.
    queueMicrotask(() => {
      queued = false
      if (!listeners.size) return
      observe(current?.source)
      if (document.visibilityState === 'hidden' || asked === current) return
      cancel()
      asked = current
      if (asked && asked.scope !== null && !asked.session.closed) {
        pending = new AbortController()
        void load(asked, pending)
      }
    })
  }

  function visibilityChanged() {
    if (document.visibilityState !== 'hidden') schedule()
    else {
      latestRead++
      asked = undefined
      cancel()
    }
  }

  const count: WorkbenchPanelCount = {
    subscribe(listener) {
      const notify = () => listener()
      listeners.add(notify)
      if (listeners.size === 1) {
        document.addEventListener('visibilitychange', visibilityChanged)
        schedule()
      }
      return () => {
        if (!listeners.delete(notify) || listeners.size) return
        latestRead++
        document.removeEventListener('visibilitychange', visibilityChanged)
        observe()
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
      const opening = timeline && projectionOpenings.get(timeline)
      const source = session && (current?.session === session ? current.source : fileReadScope(session))
      const scope = source?.snapshot()
      const sameAuthority =
        current?.session === session &&
        current?.root === root &&
        current?.scope === scope &&
        current?.opening === opening
      if (!sameAuthority) value = undefined
      if (!sameAuthority || (session && current?.upto !== upto)) {
        current = session && source ? { session, root, upto, opening, source, scope } : undefined
        schedule()
      }
      return value
    },
  }
  return { count, observePanelRead }
}

export const { count: changesCount, observePanelRead: observeChangesCount } = workspaceChangesCount()
export const terminalCount = sessionCount(
  async (session) => (await session.jobsRead()).jobs.filter(isVisibleTerminalJob).length,
)
