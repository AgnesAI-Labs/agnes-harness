import type { CallContext, ConnectionState, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { HostSession } from '@agnes/host'
import {
  META_KEY,
  rpcError,
  type SessionReadCancelParams,
  type SessionWorkspaceChangesParams,
  toRpcError,
  validateMethod,
} from '@agnes/protocol'

export const sessionReadCancelMethod = '_agnes/v1/session.read.cancel'
export const workspaceChangesMethod = 'session.workspace.changes'
export const workspaceReadMethod = 'session.workspace.read'
export const workspaceReadIfChangedMethod = 'session.workspace.readIfChanged'
export const uiOpeningReadMethod = 'session.projectUIOpening'
export const uiHistoryReadMethod = 'session.projectUIHistory'
export const uiPatchReadMethod = 'session.projectUIPatch'
const browseMethod = 'session.workspace.browse'
export const workspaceReadModes = {
  [browseMethod]: { operation: 'list', browse: true },
  'session.workspace.list': { operation: 'list', browse: false },
  [workspaceReadMethod]: { operation: 'read', browse: false },
} as const
type WorkspaceFileReadMethod = keyof typeof workspaceReadModes
export const workspaceFileReadMethods = Object.keys(workspaceReadModes) as readonly WorkspaceFileReadMethod[]
type ProjectionReadMethod = typeof uiOpeningReadMethod | typeof uiHistoryReadMethod | typeof uiPatchReadMethod
type WorkspaceReadMethod = WorkspaceFileReadMethod | typeof workspaceChangesMethod | ProjectionReadMethod
type BoundReadMethod = WorkspaceReadMethod | typeof workspaceReadIfChangedMethod
const cancellableMethods: WorkspaceReadMethod[] = [
  ...workspaceFileReadMethods,
  workspaceChangesMethod,
  uiOpeningReadMethod,
  uiHistoryReadMethod,
  uiPatchReadMethod,
]

type WorkspaceReadCapability = {
  readonly sessionReadCancellationBinding?: symbol | undefined
  readonly sessionReadCancellationMethods?: readonly WorkspaceReadMethod[] | undefined
}

export type WorkspaceReadCancellationSource = {
  /** The currently admitted business worker that supplies the binding and its method offer. */
  sessionReadCancellationWorker?: () => WorkspaceReadCapability | undefined
  /** Compatibility for symbol-only sources that support browse. */
  sessionReadCancellationBinding?: () => symbol | undefined
}

const negotiated = new WeakMap<
  ConnectionState,
  { binding: symbol; methods: readonly WorkspaceReadMethod[] }
>()
const conditionalReads = new WeakMap<ConnectionState, symbol>()
export const workspaceReadCancellationUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })
export const workspaceReadIfChangedUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE' })
const unavailableRead = (method?: BoundReadMethod) =>
  method === workspaceReadIfChangedMethod
    ? workspaceReadIfChangedUnavailable()
    : workspaceReadCancellationUnavailable()

function currentWorker(cx: WorkspaceReadCancellationSource): WorkspaceReadCapability | undefined {
  return cx.sessionReadCancellationWorker
    ? cx.sessionReadCancellationWorker()
    : { sessionReadCancellationBinding: cx.sessionReadCancellationBinding?.() }
}

function offersRead(worker: WorkspaceReadCapability, method: WorkspaceReadMethod): boolean {
  // Each projection is an explicit extension of an admitted browse worker.
  const methods = worker.sessionReadCancellationMethods
  if (
    (method === uiOpeningReadMethod || method === uiHistoryReadMethod || method === uiPatchReadMethod) &&
    !methods?.includes(browseMethod)
  )
    return false
  return methods?.includes(method) ?? method === browseMethod
}

/** The authenticated initialize handshake pins capability to the admitted worker for this connection. */
export function negotiateWorkspaceReadCancellation(
  conn: ConnectionState,
  cx: WorkspaceReadCancellationSource,
) {
  const worker = currentWorker(cx)
  const binding = worker?.sessionReadCancellationBinding
  if (!worker || binding === undefined) return {}
  const methods = cancellableMethods.filter((method) => offersRead(worker, method))
  if (methods.length === 0) return {}
  negotiated.set(conn, { binding, methods })
  return { sessionReadCancellation: [...methods] }
}

export function negotiatedReadBinding(
  conn: ConnectionState,
  cx: WorkspaceReadCancellationSource,
  method?: WorkspaceReadMethod,
) {
  const grant = negotiated.get(conn)
  if (!grant) return undefined
  const worker = currentWorker(cx)
  if (!worker || grant.binding !== worker.sessionReadCancellationBinding) return undefined
  if (
    grant.methods.some(
      (offered) => (method === undefined || method === offered) && offersRead(worker, offered),
    )
  )
    return grant.binding
  return undefined
}

function conditionalReadWorkerBinding(cx: WorkspaceReadCancellationSource): symbol | undefined {
  const worker = cx.sessionReadCancellationWorker?.()
  const binding = worker?.sessionReadCancellationBinding
  if (typeof binding === 'symbol' && worker?.sessionReadCancellationMethods?.includes(workspaceReadMethod))
    return binding
}

export function negotiateWorkspaceReadIfChanged(conn: ConnectionState, cx: WorkspaceReadCancellationSource) {
  const binding = conditionalReadWorkerBinding(cx)
  if (binding === undefined) return {}
  conditionalReads.set(conn, binding)
  return { workspaceReadIfChanged: true as const }
}

export function negotiatedConditionalReadBinding(conn: ConnectionState, cx: WorkspaceReadCancellationSource) {
  const binding = conditionalReads.get(conn)
  if (binding === undefined) return undefined
  if (binding === conditionalReadWorkerBinding(cx)) return binding
  conditionalReads.delete(conn)
  return undefined
}

export function workspaceReadRequestId(sessionId: string, call: CallContext): string | undefined {
  const pocket = call.metadata?.[META_KEY]
  if (!pocket || typeof pocket !== 'object' || !Object.hasOwn(pocket, 'readRequestId')) return undefined
  const { readRequestId: requestId } = pocket as { readRequestId: unknown }
  const validation = validateMethod(sessionReadCancelMethod, 'params', { sessionId, requestId })
  if (!validation.ok) throw toRpcError(validation.errors)
  return requestId as string
}

export type WorkspaceReadCancellation = { signal: AbortSignal; binding: symbol }
type WorkspaceReadDispatch = (cancellation: WorkspaceReadCancellation) => Promise<unknown>

export type WorkspaceReadSession = HostSession &
  WorkspaceReadCapability & {
    readonly uiPatchCancellationBinding?: symbol | undefined
    workspaceFiles?: (
      operation: 'list' | 'read',
      path: string,
      browse?: boolean,
      cancellation?: WorkspaceReadCancellation,
    ) => Promise<unknown>
    workspaceChanges?: (
      input: Omit<SessionWorkspaceChangesParams, 'sessionId'>,
      cancellation?: WorkspaceReadCancellation,
    ) => Promise<unknown>
  }

function sessionReadBinding(session: WorkspaceReadSession, binding: symbol, method: BoundReadMethod) {
  const workerMethod = method === workspaceReadIfChangedMethod ? workspaceReadMethod : method
  if (session.sessionReadCancellationBinding !== binding || !offersRead(session, workerMethod))
    return undefined
  return method === uiPatchReadMethod ? session.uiPatchCancellationBinding : binding
}

type ActiveRead = {
  session: WorkspaceReadSession
  binding: symbol
  accessBinding: symbol
  method: BoundReadMethod
  controller: AbortController
  authorize?: () => void
}
type OwnerCheck = (method: string, sessionId: string, call: CallContext) => void
export type WorkspaceSessionSource = WorkspaceReadCancellationSource & {
  registry: {
    get(sessionId: string): { session: HostSession } | undefined
    require(sessionId: string): { session: HostSession }
  }
}

export function registerWorkspaceReadCancellation(
  ep: LocalEndpoint,
  cx: WorkspaceSessionSource,
  requireOwner: OwnerCheck,
) {
  const active = new WeakMap<ConnectionState, Map<string, Map<string, ActiveRead>>>()
  const readBinding = (conn: ConnectionState, method?: BoundReadMethod) =>
    method === workspaceReadIfChangedMethod
      ? negotiatedConditionalReadBinding(conn, cx)
      : negotiatedReadBinding(conn, cx, method)
  const requireBinding = (conn: ConnectionState, method?: BoundReadMethod): symbol => {
    const binding = readBinding(conn, method)
    if (binding === undefined) throw unavailableRead(method)
    return binding
  }

  ep.register(sessionReadCancelMethod, async (params, call) => {
    const { sessionId, requestId } = params as SessionReadCancelParams
    const request = active.get(call.conn)?.get(sessionId)?.get(requestId)
    try {
      requireOwner('session.read.cancel', sessionId, call)
    } catch (error) {
      if (request?.method === uiHistoryReadMethod || request?.method === uiPatchReadMethod) {
        try {
          request.authorize?.()
        } catch {
          // The projection read records its own Owner refusal. The cancel call keeps its error.
        }
      }
      throw error
    }
    const binding = readBinding(call.conn, request?.method)
    if (binding === undefined) throw workspaceReadCancellationUnavailable()
    if (
      request?.binding === binding &&
      cx.registry.get(sessionId)?.session === request.session &&
      sessionReadBinding(request.session, binding, request.method) === request.accessBinding
    ) {
      if (request.authorize) request.authorize()
      else requireOwner(request.method, sessionId, call)
      request.controller.abort(rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }))
    }
    return {}
  })

  const beginRead = (
    method: BoundReadMethod,
    session: WorkspaceReadSession,
    sessionId: string,
    requestId: string | undefined,
    call: CallContext,
    binding: symbol,
    authorize?: () => void,
  ) => {
    const accessBinding = sessionReadBinding(session, binding, method)
    if (typeof accessBinding !== 'symbol') throw unavailableRead(method)
    call.signal.throwIfAborted()
    const verifyBinding = () => {
      if (
        requireBinding(call.conn, method) !== binding ||
        sessionReadBinding(session, binding, method) !== accessBinding
      )
        throw unavailableRead(method)
    }
    if (requestId === undefined) {
      return { access: { signal: call.signal, binding: accessBinding }, verifyBinding, release: () => {} }
    }

    const sessions = active.get(call.conn) ?? new Map<string, Map<string, ActiveRead>>()
    const requests = sessions.get(sessionId) ?? new Map<string, ActiveRead>()
    if (requests.has(requestId))
      throw rpcError('INVALID_PARAMS', { reason: 'Duplicate active session read request ID.' })

    const controller = new AbortController()
    const signal = AbortSignal.any([call.signal, controller.signal])
    const request: ActiveRead = {
      session,
      binding,
      accessBinding,
      method,
      controller,
      ...(authorize ? { authorize } : {}),
    }
    active.set(call.conn, sessions)
    sessions.set(sessionId, requests)
    requests.set(requestId, request)
    return {
      access: { signal, binding: accessBinding },
      verifyBinding: () => {
        verifyBinding()
        if (method === uiPatchReadMethod && requests.get(requestId) !== request) throw unavailableRead(method)
      },
      release: () => {
        if (requests.get(requestId) !== request) return
        requests.delete(requestId)
        if (requests.size === 0) sessions.delete(sessionId)
        if (sessions.size === 0) active.delete(call.conn)
      },
    }
  }

  return {
    read: async (
      method: Exclude<BoundReadMethod, ProjectionReadMethod>,
      session: WorkspaceReadSession,
      sessionId: string,
      requestId: string | undefined,
      call: CallContext,
      dispatch: WorkspaceReadDispatch | undefined,
    ) => {
      const binding = requireBinding(call.conn, method)
      if (!dispatch) throw unavailableRead(method)
      const read = beginRead(method, session, sessionId, requestId, call, binding)
      const verify = () => {
        read.access.signal.throwIfAborted()
        requireOwner(method, sessionId, call)
        if (cx.registry.require(sessionId).session !== session)
          throw rpcError('CAPABILITY_DENIED', { method, sessionId })
        read.verifyBinding()
      }
      try {
        const result = await dispatch(read.access)
        verify()
        call.beforeRespond?.(verify)
        return result
      } finally {
        read.release()
      }
    },
    beginProjection: (
      method: ProjectionReadMethod,
      session: WorkspaceReadSession,
      sessionId: string,
      requestId: string,
      call: CallContext,
      authorize: () => void,
    ) => beginRead(method, session, sessionId, requestId, call, requireBinding(call.conn, method), authorize),
  }
}
