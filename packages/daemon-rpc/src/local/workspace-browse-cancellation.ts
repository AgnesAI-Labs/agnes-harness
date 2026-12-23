import type { CallContext, ConnectionState, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { HostSession } from '@agnes/host'
import { META_KEY, rpcError, type SessionReadCancelParams, toRpcError, validateMethod } from '@agnes/protocol'

export const sessionReadCancelMethod = '_agnes/v1/session.read.cancel'
const browseMethod = 'session.workspace.browse'
const negotiated = new WeakMap<ConnectionState, symbol>()
const unavailable = () => rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })

/** The authenticated initialize handshake pins capability to the admitted worker for this connection. */
export function negotiateBrowseCancellation(conn: ConnectionState, binding: symbol | undefined) {
  if (binding === undefined) return {}
  negotiated.set(conn, binding)
  return { sessionReadCancellation: [browseMethod] }
}

export function currentBrowseCancellationBinding(conn: ConnectionState, current: symbol | undefined) {
  return negotiated.get(conn) === current ? current : undefined
}

export function browseReadRequestId(sessionId: string, call: CallContext): string | undefined {
  const pocket = call.metadata?.[META_KEY]
  if (!pocket || typeof pocket !== 'object' || !Object.hasOwn(pocket, 'readRequestId')) return undefined
  const { readRequestId: requestId } = pocket as { readRequestId: unknown }
  const validation = validateMethod(sessionReadCancelMethod, 'params', { sessionId, requestId })
  if (!validation.ok) throw toRpcError(validation.errors)
  return requestId as string
}

export type WorkspaceFileSession = HostSession & {
  readonly sessionReadCancellationBinding?: symbol
  workspaceFiles?: (
    operation: 'list' | 'read',
    path: string,
    browse?: boolean,
    cancellation?: { signal: AbortSignal; binding: symbol },
  ) => Promise<unknown>
}

type ActiveBrowse = { session: WorkspaceFileSession; binding: symbol; controller: AbortController }
type OwnerCheck = (method: string, sessionId: string, call: CallContext) => void
export type BrowseSessionSource = {
  registry: {
    get(sessionId: string): { session: HostSession } | undefined
    require(sessionId: string): { session: HostSession }
  }
  sessionReadCancellationBinding?: () => symbol | undefined
}

export function registerWorkspaceBrowseCancellation(
  ep: LocalEndpoint,
  cx: BrowseSessionSource,
  requireOwner: OwnerCheck,
) {
  const active = new WeakMap<ConnectionState, Map<string, Map<string, ActiveBrowse>>>()
  const requireBinding = (conn: ConnectionState): symbol => {
    const binding = currentBrowseCancellationBinding(conn, cx.sessionReadCancellationBinding?.())
    if (binding === undefined) throw unavailable()
    return binding
  }

  ep.register(sessionReadCancelMethod, async (params, call) => {
    const { sessionId, requestId } = params as SessionReadCancelParams
    requireOwner('session.read.cancel', sessionId, call)
    const binding = requireBinding(call.conn)
    const request = active.get(call.conn)?.get(sessionId)?.get(requestId)
    if (
      request?.binding === binding &&
      cx.registry.get(sessionId)?.session === request.session &&
      request.session.sessionReadCancellationBinding === binding
    )
      request.controller.abort(rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }))
    return {}
  })

  return async (
    session: WorkspaceFileSession,
    sessionId: string,
    path: string,
    requestId: string,
    call: CallContext,
  ) => {
    const binding = requireBinding(call.conn)
    if (session.sessionReadCancellationBinding !== binding || typeof session.workspaceFiles !== 'function')
      throw unavailable()
    call.signal.throwIfAborted()

    const sessions = active.get(call.conn) ?? new Map<string, Map<string, ActiveBrowse>>()
    const requests = sessions.get(sessionId) ?? new Map<string, ActiveBrowse>()
    if (requests.has(requestId))
      throw rpcError('INVALID_PARAMS', { reason: 'Duplicate active session read request ID.' })

    const controller = new AbortController()
    const signal = AbortSignal.any([call.signal, controller.signal])
    const verify = () => {
      signal.throwIfAborted()
      requireOwner(browseMethod, sessionId, call)
      if (cx.registry.require(sessionId).session !== session)
        throw rpcError('CAPABILITY_DENIED', { method: browseMethod, sessionId })
      if (requireBinding(call.conn) !== binding || session.sessionReadCancellationBinding !== binding)
        throw unavailable()
    }

    active.set(call.conn, sessions)
    sessions.set(sessionId, requests)
    requests.set(requestId, { session, binding, controller })
    try {
      const result = await session.workspaceFiles('list', path, true, { signal, binding })
      verify()
      call.beforeRespond?.(verify)
      return result
    } finally {
      requests.delete(requestId)
      if (requests.size === 0) sessions.delete(sessionId)
      if (sessions.size === 0) active.delete(call.conn)
    }
  }
}
