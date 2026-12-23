import { createSessionJobsPoller, type Session } from '@agnes/sdk/browser'
import {
  subscribeWorkspaceReadScope,
  workspaceListBatch,
  workspaceReadScope,
} from '@agnes/sdk/workspace-read-scope'
import { pluginSession } from '@agnes/web-client'

// Undefined allows compatibility reads. Null retires an SDK binding until it is restored.
type ScopeSnapshot = symbol | null | undefined
export type FileReadScope = Readonly<{
  snapshot(): ScopeSnapshot
  subscribe(listener: () => void): () => void
  listBatch?(scope: symbol, items: BatchItems): ReturnType<typeof workspaceListBatch>
}>

type BatchItems = Parameters<typeof workspaceListBatch>[2]

type WorkbenchReads = {
  fileScope: FileReadScope
  createJobsPoller: () => ReturnType<typeof createSessionJobsPoller>
}

const panelReads = new WeakMap<Session, WorkbenchReads>()

function observeScope(session?: Session): FileReadScope {
  let wasBound = false
  return {
    snapshot() {
      const scope = session && workspaceReadScope(session)
      wasBound ||= scope !== undefined
      return scope ?? (wasBound ? null : undefined)
    },
    subscribe(listener) {
      return session ? subscribeWorkspaceReadScope(session, listener) : () => {}
    },
  }
}

/** Host entry point. The returned Session is the usual restricted panel view. */
export function workbenchSessionView(session: Session): Session {
  const view = pluginSession(session)
  let reads = panelReads.get(view)
  if (!reads) {
    reads = {
      fileScope: {
        ...observeScope(session),
        listBatch: (token, items) => workspaceListBatch(session, token, items),
      },
      createJobsPoller: () => createSessionJobsPoller(session),
    }
    panelReads.set(view, reads)
  }
  // The Dock can observe a live binding before it mounts a preview.
  reads.fileScope.snapshot()
  return view
}

/** Workbench readers observe the current scope and use the batch closure only on a Host-bound view. */
export function fileReadScope(session: Session | undefined): FileReadScope {
  return (session && panelReads.get(session)?.fileScope) ?? observeScope(session)
}

/** Each built-in terminal poller uses only the binding for its exact Dock view. */
export function workbenchJobsPoller(session: Session) {
  return (
    panelReads.get(session)?.createJobsPoller() ??
    createSessionJobsPoller({
      get id() {
        return session.id
      },
      jobsRead: (...args) => session.jobsRead(...args),
    })
  )
}
