import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { HostSession } from '@agnes/host'
import {
  fileReferenceBrowse,
  rpcError,
  type SessionReadCancelParams,
  type SessionReferenceSearchParams,
} from '@agnes/protocol'
import { sessionWorkspaceChanges, sessionWorkspaceFiles } from '@agnes/worker-runtime'
import { callReferences, requireReferenceFolders } from './references.js'

export {
  compileIgnore,
  ignoredBy,
  MAX_READ_BYTES,
  normalizeWorkspacePath,
  parseGitPorcelain,
} from '@agnes/worker-runtime'

type SessionSource = {
  registry: { require(sessionId: string): { session: HostSession } }
  referenceFoldersBinding?: () => symbol | undefined
}
export function registerWorkspaceFiles(
  ep: LocalEndpoint,
  cx: SessionSource,
  requireOwner: (method: string, sessionId: string, call: CallContext) => void,
): void {
  const active = new WeakMap<object, Map<string, AbortController>>()
  for (const cancellable of [false, true]) {
    const method = cancellable ? 'session.references.searchCancelable' : 'session.references.search'
    ep.register(`_agnes/v1/${method}`, async (params, call) => {
      const p = params as SessionReferenceSearchParams & { requestId?: string }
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
      const search = async (signal: AbortSignal) => {
        if (!folders) return callReferences(session, 'search', p.query, signal)
        signal.throwIfAborted()
        const result = await callReferences(
          session,
          'search',
          { query: p.query, includeFolders: true },
          signal,
        )
        const verify = () => {
          signal.throwIfAborted()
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
      if (!cancellable) return search(call.signal)
      let requests = active.get(call.conn)
      if (!requests) {
        requests = new Map()
        active.set(call.conn, requests)
      }
      const key = `${p.sessionId}\0${p.requestId}`
      if (requests.has(key)) throw new Error('Duplicate reference request id')
      const controller = new AbortController()
      requests.set(key, controller)
      try {
        return await search(AbortSignal.any([call.signal, controller.signal]))
      } finally {
        requests.delete(key)
      }
    })
  }
  ep.register('_agnes/v1/session.references.cancel', async (params, call) => {
    const p = params as { sessionId: string; requestId: string }
    requireOwner('session.references.cancel', p.sessionId, call)
    active.get(call.conn)?.get(`${p.sessionId}\0${p.requestId}`)?.abort()
    return {}
  })
  ep.register('_agnes/v1/session.read.cancel', async (params, call) => {
    const { sessionId } = params as SessionReadCancelParams
    requireOwner('session.read.cancel', sessionId, call)
    throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })
  })
  ep.register('_agnes/v1/session.workspace.changes', async (params, call) => {
    const p = params as {
      sessionId: string
      scope?: 'session' | 'turn'
      path?: string
      expectedRevision?: string
    }
    requireOwner('session.workspace.changes', p.sessionId, call)
    const session = cx.registry.require(p.sessionId).session
    const { sessionId, ...input } = p
    const remote = session as unknown as { workspaceChanges?: (request: typeof input) => Promise<unknown> }
    return remote.workspaceChanges ? remote.workspaceChanges(input) : sessionWorkspaceChanges(session, input)
  })
  for (const operation of ['list', 'browse', 'read'] as const) {
    ep.register(`_agnes/v1/session.workspace.${operation}`, async (params, call) => {
      const p = params as { sessionId: string; path?: string }
      requireOwner(`session.workspace.${operation}`, p.sessionId, call)
      const session = cx.registry.require(p.sessionId).session
      const filesOperation = operation === 'browse' ? 'list' : operation
      const remote = session as unknown as {
        workspaceFiles?: (operation: 'list' | 'read', path: string, browse?: boolean) => Promise<unknown>
      }
      return remote.workspaceFiles
        ? remote.workspaceFiles(filesOperation, p.path ?? '', operation === 'browse')
        : sessionWorkspaceFiles(session, filesOperation, p.path ?? '', operation === 'browse')
    })
  }
}
