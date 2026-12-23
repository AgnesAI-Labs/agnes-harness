import type { Session } from '@agnes/sdk/browser'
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

const panelScopes = new WeakMap<Session, FileReadScope>()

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
  let scope = panelScopes.get(view)
  if (!scope) {
    scope = {
      ...observeScope(session),
      listBatch: (token, items) => workspaceListBatch(session, token, items),
    }
    panelScopes.set(view, scope)
  }
  // The Dock can observe a live binding before it mounts a preview.
  scope.snapshot()
  return view
}

/** Workbench readers observe the current scope and use the batch closure only on a Host-bound view. */
export function fileReadScope(session: Session | undefined): FileReadScope {
  return (session && panelScopes.get(session)) ?? observeScope(session)
}
