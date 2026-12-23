import type { CallContext, ConnectionState, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import {
  fileReferenceBrowse,
  rpcError,
  type SessionReferenceCancelParams,
  type SessionReferenceSearchCancelableParams,
  type SessionReferenceSearchParams,
  type SessionWorkspaceChangesParams,
  type SessionWorkspaceReadIfChangedParams,
} from '@agnes/protocol'
import { sessionWorkspaceChanges, sessionWorkspaceFiles } from '@agnes/worker-runtime'
import { callReferences, requireReferenceFolders } from './references.js'
import {
  registerWorkspaceReadCancellation,
  type WorkspaceReadSession,
  type WorkspaceSessionSource,
  workspaceChangesMethod,
  workspaceFileReadMethods,
  workspaceReadModes,
  workspaceReadRequestId,
} from './workspace-read-cancellation.js'

export {
  compileIgnore,
  ignoredBy,
  MAX_READ_BYTES,
  normalizeWorkspacePath,
  parseGitPorcelain,
} from '@agnes/worker-runtime'

type SessionSource = WorkspaceSessionSource & {
  referenceFoldersBinding?: () => symbol | undefined
}
export function registerWorkspaceFiles(
  ep: LocalEndpoint,
  cx: SessionSource,
  requireOwner: (method: string, sessionId: string, call: CallContext) => void,
) {
  const active = new WeakMap<ConnectionState, Map<string, Map<string, AbortController>>>()
  for (const cancellable of [false, true]) {
    const method = cancellable ? 'session.references.searchCancelable' : 'session.references.search'
    ep.register(`_agnes/v1/${method}`, async (params, call) => {
      const p = params as SessionReferenceSearchParams
      requireOwner(method, p.sessionId, call)
      const folders = p.includeFolders === true
      if (folders) {
        requireOwner('session.workspace.browse', p.sessionId, call)
        if (!fileReferenceBrowse(p.query))
          throw rpcError('INVALID_PARAMS', { reason: 'Folder results require a file browse query.' })
      }
      const session = cx.registry.require(p.sessionId).session
      const binding = folders ? cx.referenceFoldersBinding?.() : undefined
      if (folders) requireReferenceFolders(call.conn, session, binding)
      const search = async (explicitCancel?: AbortSignal) => {
        if (!folders) return callReferences(session, 'search', p.query, call.signal, explicitCancel)
        call.signal.throwIfAborted()
        const result = await callReferences(
          session,
          'search',
          { query: p.query, includeFolders: true },
          call.signal,
          explicitCancel,
        )
        const verify = () => {
          call.signal.throwIfAborted()
          requireOwner(method, p.sessionId, call)
          requireOwner('session.workspace.browse', p.sessionId, call)
          if (
            cx.registry.require(p.sessionId).session !== session ||
            cx.referenceFoldersBinding?.() !== binding
          )
            throw rpcError('CAPABILITY_DENIED', { method, sessionId: p.sessionId })
          requireReferenceFolders(call.conn, session, binding)
        }
        verify()
        if ((result as { folders?: unknown } | undefined)?.folders === undefined)
          throw rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID', method: `_agnes/v1/${method}` })
        call.beforeRespond?.(verify)
        return result
      }
      if (!cancellable) return search()
      const { sessionId, requestId } = params as SessionReferenceSearchCancelableParams
      const sessions = active.get(call.conn) ?? new Map<string, Map<string, AbortController>>()
      const requests = sessions.get(sessionId) ?? new Map<string, AbortController>()
      if (requests.has(requestId)) throw new Error('Duplicate reference request id')
      const controller = new AbortController()
      active.set(call.conn, sessions)
      sessions.set(sessionId, requests)
      requests.set(requestId, controller)
      try {
        return await search(controller.signal)
      } finally {
        requests.delete(requestId)
        if (requests.size === 0) sessions.delete(sessionId)
        if (sessions.size === 0) active.delete(call.conn)
      }
    })
  }
  ep.register('_agnes/v1/session.references.cancel', async (params, call) => {
    const { sessionId, requestId } = params as SessionReferenceCancelParams
    requireOwner('session.references.cancel', sessionId, call)
    const request = active.get(call.conn)?.get(sessionId)?.get(requestId)
    request?.abort(rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }))
    return {}
  })
  const { read: cancellableRead, beginProjection } = registerWorkspaceReadCancellation(ep, cx, requireOwner)
  ep.register(`_agnes/v1/${workspaceChangesMethod}`, async (params, call) => {
    const { sessionId, ...input } = params as SessionWorkspaceChangesParams
    requireOwner(workspaceChangesMethod, sessionId, call)
    const requestId = workspaceReadRequestId(sessionId, call)
    const session = cx.registry.require(sessionId).session as WorkspaceReadSession
    if (requestId !== undefined) {
      const dispatch =
        typeof session.workspaceChanges === 'function'
          ? session.workspaceChanges.bind(session, input)
          : undefined
      return cancellableRead(workspaceChangesMethod, session, sessionId, requestId, call, dispatch)
    }
    return session.workspaceChanges
      ? session.workspaceChanges(input)
      : sessionWorkspaceChanges(session, input)
  })
  for (const method of workspaceFileReadMethods) {
    const { operation, browse } = workspaceReadModes[method]
    ep.register(`_agnes/v1/${method}`, async (params, call) => {
      const p = params as { sessionId: string; path?: string }
      requireOwner(method, p.sessionId, call)
      const requestId = workspaceReadRequestId(p.sessionId, call)
      const session = cx.registry.require(p.sessionId).session as WorkspaceReadSession
      const path = p.path ?? ''
      if (requestId !== undefined) {
        const dispatch =
          typeof session.workspaceFiles === 'function'
            ? session.workspaceFiles.bind(session, operation, path, browse)
            : undefined
        return cancellableRead(method, session, p.sessionId, requestId, call, dispatch)
      }
      return session.workspaceFiles
        ? session.workspaceFiles(operation, path, browse)
        : sessionWorkspaceFiles(session, operation, path, browse)
    })
  }
  ep.register('_agnes/v1/session.workspace.readIfChanged', async (params, call) => {
    const { sessionId } = params as SessionWorkspaceReadIfChangedParams
    requireOwner('session.workspace.readIfChanged', sessionId, call)
    throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE' })
  })
  return beginProjection
}
