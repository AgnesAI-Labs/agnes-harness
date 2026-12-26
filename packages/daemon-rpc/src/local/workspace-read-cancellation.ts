import type { CallContext, ConnectionState, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { checkPermissionTurn } from '@agnes/daemon-foundation/registry'
import type { HostSession } from '@agnes/host'
import {
  META_KEY,
  rpcError,
  type SessionAttachResult,
  type SessionReadCancelParams,
  type SessionWorkspaceChangeSummaryParams,
  type SessionWorkspaceChangesParams,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceReadIfChangedParams,
  toRpcError,
  validateMethod,
} from '@agnes/protocol'

export const sessionReadCancelMethod = '_agnes/v1/session.read.cancel'
export const workspaceChangesMethod = 'session.workspace.changes'
export const workspaceChangeSummaryMethod = 'session.workspace.changeSummary'
export const workspaceReadMethod = 'session.workspace.read'
export const workspaceReadIfChangedMethod = 'session.workspace.readIfChanged'
const workspaceListMethod = 'session.workspace.list'
const workspaceListBatchMethod = 'session.workspace.listBatch'
export const workspaceListBatchRpc = `_agnes/v1/${workspaceListBatchMethod}` as const
const workspaceChangeSummaryTimeoutMs = 30_000
export const uiOpeningReadMethod = 'session.projectUIOpening'
export const uiHistoryReadMethod = 'session.projectUIHistory'
export const uiPatchReadMethod = 'session.projectUIPatch'
const browseMethod = 'session.workspace.browse'
export const workspaceReadModes = {
  [browseMethod]: { operation: 'list', browse: true },
  [workspaceListMethod]: { operation: 'list', browse: false },
  [workspaceReadMethod]: { operation: 'read', browse: false },
} as const
type WorkspaceFileReadMethod = keyof typeof workspaceReadModes
export const workspaceFileReadMethods = Object.keys(workspaceReadModes) as readonly WorkspaceFileReadMethod[]
type ProjectionReadMethod = typeof uiOpeningReadMethod | typeof uiHistoryReadMethod | typeof uiPatchReadMethod
type WorkspaceReadMethod = WorkspaceFileReadMethod | typeof workspaceChangesMethod | ProjectionReadMethod
type BoundReadMethod =
  | WorkspaceReadMethod
  | typeof workspaceReadIfChangedMethod
  | typeof workspaceChangeSummaryMethod
  | typeof workspaceListBatchMethod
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
  readonly workspaceReadIfChangedBinding?: () => symbol | undefined
  readonly workspaceChangeSummaryBinding?: () => symbol | undefined
  readonly workspaceListBatchBinding?: () => symbol | undefined
  readonly commandCancellableWorkspaceRead?: unknown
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
type WorkerReadGrant = {
  readonly worker: WorkspaceReadCapability
  readonly binding: symbol
  readonly compactBinding: symbol | undefined
}
type ConditionalReadGrant = WorkerReadGrant & { readonly kind: 'conditional' }
type ChangeSummaryGrant = WorkerReadGrant & { readonly kind: 'summary' }
type ListBatchGrant = WorkerReadGrant & { readonly kind: 'listBatch'; readonly compactBinding: symbol }
type ReadBinding = symbol | ConditionalReadGrant | ChangeSummaryGrant | ListBatchGrant
const conditionalReads = new WeakMap<ConnectionState, ConditionalReadGrant>()
const changeSummaries = new WeakMap<ConnectionState, ChangeSummaryGrant>()
const listBatches = new WeakMap<ConnectionState, ListBatchGrant>()
export const workspaceReadCancellationUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })
export const workspaceReadIfChangedUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE' })
export const workspaceChangeSummaryUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_CHANGE_SUMMARY_UNAVAILABLE' })
export const workspaceListBatchUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE' })
function unavailableRead(method?: BoundReadMethod) {
  if (method === workspaceChangeSummaryMethod) return workspaceChangeSummaryUnavailable()
  if (method === workspaceReadIfChangedMethod) return workspaceReadIfChangedUnavailable()
  if (method === workspaceListBatchMethod) return workspaceListBatchUnavailable()
  return workspaceReadCancellationUnavailable()
}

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
  sessionId?: string,
) {
  const grant = negotiated.get(conn)
  if (!grant) {
    const attached = attachedWorkspaceReads(conn, sessionId)
    if (
      attached &&
      (method === undefined ||
        (method === workspaceListMethod && attached.listBatch) ||
        (method === workspaceReadMethod && attached.conditional) ||
        (method === workspaceChangesMethod && attached.summary))
    )
      return attached.binding
    return undefined
  }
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

function conditionalWorkerBinding(worker: WorkspaceReadCapability | undefined): symbol | undefined {
  const binding = worker?.sessionReadCancellationBinding
  const methods = worker?.sessionReadCancellationMethods
  if (typeof binding === 'symbol' && Array.isArray(methods) && methods.includes(workspaceReadMethod))
    return binding
}

function compactWorkerBinding(
  worker: WorkspaceReadCapability,
  offer: 'workspaceReadIfChangedBinding' | 'workspaceChangeSummaryBinding',
): symbol | undefined {
  if (!Object.hasOwn(worker, offer) || typeof worker[offer] !== 'function') return undefined
  const binding = worker[offer]()
  return typeof binding === 'symbol' ? binding : undefined
}

export function negotiateWorkspaceReadIfChanged(conn: ConnectionState, cx: WorkspaceReadCancellationSource) {
  const worker = cx.sessionReadCancellationWorker?.()
  const binding = conditionalWorkerBinding(worker)
  if (!worker || binding === undefined) return {}
  // The client projection grant also pins the worker transport selection for this connection.
  conditionalReads.set(conn, {
    kind: 'conditional',
    worker,
    binding,
    compactBinding: compactWorkerBinding(worker, 'workspaceReadIfChangedBinding'),
  })
  return { workspaceReadIfChanged: true as const }
}

export function negotiatedConditionalReadBinding(
  conn: ConnectionState,
  cx: WorkspaceReadCancellationSource,
  sessionId?: string,
) {
  const grant = conditionalReads.get(conn)
  if (!grant) return attachedWorkspaceReads(conn, sessionId)?.conditional
  const worker = cx.sessionReadCancellationWorker?.()
  if (
    worker === grant.worker &&
    grant.binding === conditionalWorkerBinding(worker) &&
    grant.compactBinding === compactWorkerBinding(worker, 'workspaceReadIfChangedBinding')
  )
    return grant
  conditionalReads.delete(conn)
  return undefined
}

function changeSummaryWorkerBinding(worker: WorkspaceReadCapability | undefined): symbol | undefined {
  // Both transports need the concrete WorkerLink's cancellable changes channel.
  if (
    typeof worker?.commandCancellableWorkspaceRead === 'function' &&
    typeof worker.sessionReadCancellationBinding === 'symbol' &&
    worker.sessionReadCancellationMethods?.includes(workspaceChangesMethod)
  )
    return worker.sessionReadCancellationBinding
}

export function negotiateWorkspaceChangeSummary(conn: ConnectionState, cx: WorkspaceReadCancellationSource) {
  const worker = cx.sessionReadCancellationWorker?.()
  const binding = changeSummaryWorkerBinding(worker)
  if (!worker || binding === undefined) return {}
  changeSummaries.set(conn, {
    kind: 'summary',
    worker,
    binding,
    compactBinding: compactWorkerBinding(worker, 'workspaceChangeSummaryBinding'),
  })
  return { workspaceChangeSummary: true as const }
}

export function negotiatedChangeSummaryBinding(
  conn: ConnectionState,
  cx: WorkspaceReadCancellationSource,
  sessionId?: string,
) {
  const grant = changeSummaries.get(conn)
  if (!grant) return attachedWorkspaceReads(conn, sessionId)?.summary
  const worker = cx.sessionReadCancellationWorker?.()
  if (
    worker === grant.worker &&
    grant.binding === changeSummaryWorkerBinding(worker) &&
    grant.compactBinding === compactWorkerBinding(worker, 'workspaceChangeSummaryBinding')
  )
    return grant
  changeSummaries.delete(conn)
  return undefined
}

export function negotiateWorkspaceListBatch(conn: ConnectionState, cx: WorkspaceReadCancellationSource) {
  const worker = cx.sessionReadCancellationWorker?.()
  const binding = negotiatedReadBinding(conn, cx, workspaceListMethod)
  if (!worker || typeof binding !== 'symbol' || worker.sessionReadCancellationBinding !== binding) return {}
  const compactBinding = worker.workspaceListBatchBinding?.()
  if (typeof compactBinding !== 'symbol') return {}
  listBatches.set(conn, { kind: 'listBatch', worker, binding, compactBinding })
  return { workspaceListBatch: true as const }
}

export function negotiatedListBatchBinding(
  conn: ConnectionState,
  cx: WorkspaceReadCancellationSource,
  sessionId?: string,
) {
  const grant = listBatches.get(conn)
  if (!grant) return attachedWorkspaceReads(conn, sessionId)?.listBatch
  const worker = cx.sessionReadCancellationWorker?.()
  if (
    worker === grant.worker &&
    grant.binding === negotiatedReadBinding(conn, cx, workspaceListMethod) &&
    grant.compactBinding === worker.workspaceListBatchBinding?.()
  )
    return grant
  listBatches.delete(conn)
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
export type WorkspaceListBatchAccess = WorkspaceReadCancellation & { itemSignals: readonly AbortSignal[] }
type WorkspaceReadDispatch<T> = (cancellation: WorkspaceReadCancellation) => Promise<T>
type WorkspaceReadCondition = Pick<SessionWorkspaceReadIfChangedParams, 'path' | 'revision'>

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
    readonly workspaceChangeSummaryAccess?: (workerBinding: symbol) => symbol | undefined
    workspaceChangeSummary?: (
      input: Pick<SessionWorkspaceChangeSummaryParams, 'mode'>,
      access: WorkspaceReadCancellation,
    ) => Promise<unknown>
    readonly workspaceListBatchAccess?: (workerBinding: symbol) => symbol | undefined
    workspaceListBatch?: (
      input: Pick<SessionWorkspaceListBatchParams, 'items'>,
      access: WorkspaceListBatchAccess,
    ) => Promise<unknown>
    readonly workspaceReadIfChangedAccess?: (workerBinding: symbol) => symbol | undefined
    workspaceReadIfChanged?: (
      condition: WorkspaceReadCondition,
      access: WorkspaceReadCancellation,
    ) => Promise<unknown>
  }

function sessionProjectionAccess(
  session: WorkspaceReadSession,
  grant: WorkerReadGrant,
  offer: 'workspaceReadIfChangedAccess' | 'workspaceChangeSummaryAccess',
) {
  if (grant.compactBinding === undefined) return grant.binding
  if (Object.hasOwn(session, offer) && typeof session[offer] === 'function')
    return session[offer](grant.compactBinding)
}

function sessionReadBinding(session: WorkspaceReadSession, binding: ReadBinding, method: BoundReadMethod) {
  if (method === workspaceListBatchMethod) {
    if (
      typeof binding !== 'symbol' &&
      binding.kind === 'listBatch' &&
      session.sessionReadCancellationBinding === binding.binding &&
      offersRead(session, workspaceListMethod)
    )
      return session.workspaceListBatchAccess?.(binding.compactBinding)
    return undefined
  }
  if (method === workspaceChangeSummaryMethod) {
    if (
      typeof binding !== 'symbol' &&
      binding.kind === 'summary' &&
      session.sessionReadCancellationBinding === binding.binding &&
      offersRead(session, workspaceChangesMethod)
    )
      return sessionProjectionAccess(session, binding, 'workspaceChangeSummaryAccess')
    return undefined
  }
  if (typeof binding !== 'symbol') {
    if (binding.kind !== 'conditional') return undefined
    if (conditionalWorkerBinding(session) !== binding.binding) return undefined
    return sessionProjectionAccess(session, binding, 'workspaceReadIfChangedAccess')
  }
  if (
    method === workspaceReadIfChangedMethod ||
    session.sessionReadCancellationBinding !== binding ||
    !offersRead(session, method)
  )
    return undefined
  return method === uiPatchReadMethod ? session.uiPatchCancellationBinding : binding
}

type AttachedWorkspaceReads = {
  sessionId: string
  binding: symbol
  listBatch: ListBatchGrant | undefined
  conditional: ConditionalReadGrant | undefined
  summary: ChangeSummaryGrant | undefined
  valid(): boolean
}
const attachedReads = new WeakMap<ConnectionState, AttachedWorkspaceReads>()

function attachedWorkspaceReads(conn: ConnectionState, sessionId: string | undefined) {
  if (sessionId === undefined) return undefined
  const grant = attachedReads.get(conn)
  if (grant?.sessionId !== sessionId) return undefined
  if (grant.valid()) return grant
  attachedReads.delete(conn)
  return undefined
}

/** Capture only the usable subset, without modifying any of the initialize negotiation maps. */
export function stageAttachedWorkspaceReads(
  cx: WorkspaceReadCancellationSource,
  conn: ConnectionState,
  sessionId: string,
  session: WorkspaceReadSession,
  liveAttach: () => boolean,
) {
  const worker = cx.sessionReadCancellationWorker?.()
  const binding = worker?.sessionReadCancellationBinding
  if (!worker || typeof binding !== 'symbol' || negotiated.has(conn) || attachedReads.has(conn))
    return undefined

  const batchBinding = worker.workspaceListBatchBinding?.()
  const batchCandidate: ListBatchGrant | undefined =
    typeof batchBinding === 'symbol' && offersRead(worker, workspaceListMethod)
      ? { worker, binding, compactBinding: batchBinding, kind: 'listBatch' }
      : undefined
  const listBatchAccess =
    batchCandidate && sessionReadBinding(session, batchCandidate, workspaceListBatchMethod)
  const listBatch =
    typeof listBatchAccess === 'symbol' && typeof session.workspaceListBatch === 'function'
      ? batchCandidate
      : undefined

  const conditionalCandidate: ConditionalReadGrant | undefined =
    conditionalWorkerBinding(worker) === binding
      ? {
          worker,
          binding,
          compactBinding: compactWorkerBinding(worker, 'workspaceReadIfChangedBinding'),
          kind: 'conditional',
        }
      : undefined
  const conditionalAccess =
    conditionalCandidate && sessionReadBinding(session, conditionalCandidate, workspaceReadIfChangedMethod)
  const conditional =
    typeof conditionalAccess === 'symbol' &&
    typeof (conditionalCandidate?.compactBinding
      ? session.workspaceReadIfChanged
      : session.workspaceFiles) === 'function'
      ? conditionalCandidate
      : undefined

  const summaryCandidate: ChangeSummaryGrant | undefined =
    changeSummaryWorkerBinding(worker) === binding
      ? {
          worker,
          binding,
          compactBinding: compactWorkerBinding(worker, 'workspaceChangeSummaryBinding'),
          kind: 'summary',
        }
      : undefined
  const summaryAccess =
    summaryCandidate && sessionReadBinding(session, summaryCandidate, workspaceChangeSummaryMethod)
  const summary =
    typeof summaryAccess === 'symbol' &&
    typeof (summaryCandidate?.compactBinding ? session.workspaceChangeSummary : session.workspaceChanges) ===
      'function'
      ? summaryCandidate
      : undefined

  const extras = {
    ...(conditional && { workspaceReadIfChanged: true as const }),
    ...(summary && { workspaceChangeSummary: true as const }),
  }
  const offer: SessionAttachResult['workspaceReadOnAttach'] = listBatch
    ? { ...extras, workspaceListBatch: true }
    : conditional
      ? { ...extras, workspaceReadIfChanged: true }
      : summary
        ? { workspaceChangeSummary: true }
        : undefined
  if (!offer) return undefined

  const valid = () => {
    try {
      return (
        liveAttach() &&
        cx.sessionReadCancellationWorker?.() === worker &&
        worker.sessionReadCancellationBinding === binding &&
        (!listBatch ||
          (offersRead(worker, workspaceListMethod) &&
            worker.workspaceListBatchBinding?.() === listBatch.compactBinding &&
            sessionReadBinding(session, listBatch, workspaceListBatchMethod) === listBatchAccess)) &&
        (!conditional ||
          (conditionalWorkerBinding(worker) === binding &&
            compactWorkerBinding(worker, 'workspaceReadIfChangedBinding') === conditional.compactBinding &&
            sessionReadBinding(session, conditional, workspaceReadIfChangedMethod) === conditionalAccess)) &&
        (!summary ||
          (changeSummaryWorkerBinding(worker) === binding &&
            compactWorkerBinding(worker, 'workspaceChangeSummaryBinding') === summary.compactBinding &&
            sessionReadBinding(session, summary, workspaceChangeSummaryMethod) === summaryAccess))
      )
    } catch {
      return false
    }
  }
  return {
    offer,
    valid,
    commit: () => attachedReads.set(conn, { sessionId, binding, listBatch, conditional, summary, valid }),
  }
}

type ActiveRead = {
  session: WorkspaceReadSession
  binding: ReadBinding
  accessBinding: symbol
  method: BoundReadMethod
  controller: AbortController
  authorize?: () => void
}
type OwnerCheck = (method: string, sessionId: string, call: CallContext) => void
type WorkspaceSessionEntry = {
  session: HostSession
  generation?: number
  ac?: AbortController
  fenced?: boolean
}
export type WorkspaceSessionSource = WorkspaceReadCancellationSource & {
  registry: {
    readonly permissionScope?: object
    get(sessionId: string): WorkspaceSessionEntry | undefined
    require(sessionId: string): WorkspaceSessionEntry
  }
}

export function registerWorkspaceReadCancellation(
  ep: LocalEndpoint,
  cx: WorkspaceSessionSource,
  requireOwner: OwnerCheck,
) {
  const active = new WeakMap<ConnectionState, Map<string, Map<string, ActiveRead>>>()
  const readBinding = (conn: ConnectionState, sessionId: string, method?: BoundReadMethod) => {
    if (method === workspaceChangeSummaryMethod) return negotiatedChangeSummaryBinding(conn, cx, sessionId)
    if (method === workspaceReadIfChangedMethod) return negotiatedConditionalReadBinding(conn, cx, sessionId)
    if (method === workspaceListBatchMethod) return negotiatedListBatchBinding(conn, cx, sessionId)
    return negotiatedReadBinding(conn, cx, method, sessionId)
  }
  const requireBinding = (conn: ConnectionState, sessionId: string, method: BoundReadMethod): ReadBinding => {
    const binding = readBinding(conn, sessionId, method)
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
    if (
      request?.method === workspaceChangeSummaryMethod &&
      negotiatedReadBinding(call.conn, cx, workspaceChangesMethod, sessionId) === undefined
    )
      throw workspaceReadCancellationUnavailable()
    const binding = readBinding(call.conn, sessionId, request?.method)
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

  const claimReads = (conn: ConnectionState, sessionId: string, claimed: ReadonlyMap<string, ActiveRead>) => {
    const sessions = active.get(conn) ?? new Map<string, Map<string, ActiveRead>>()
    const requests = sessions.get(sessionId) ?? new Map<string, ActiveRead>()
    for (const requestId of claimed.keys()) {
      if (requests.has(requestId))
        throw rpcError('INVALID_PARAMS', { reason: 'Duplicate active session read request ID.' })
    }

    active.set(conn, sessions)
    sessions.set(sessionId, requests)
    for (const [requestId, request] of claimed) requests.set(requestId, request)
    return {
      has: (requestId: string) => requests.get(requestId) === claimed.get(requestId),
      release: () => {
        for (const [requestId, request] of claimed) {
          if (requests.get(requestId) === request) requests.delete(requestId)
        }
        if (requests.size === 0 && sessions.get(sessionId) === requests) sessions.delete(sessionId)
        if (sessions.size === 0 && active.get(conn) === sessions) active.delete(conn)
      },
    }
  }

  const beginRead = (
    method: BoundReadMethod,
    session: WorkspaceReadSession,
    sessionId: string,
    requestId: string | undefined,
    call: CallContext,
    binding: ReadBinding,
    authorize?: () => void,
  ) => {
    const accessBinding = sessionReadBinding(session, binding, method)
    if (typeof accessBinding !== 'symbol') throw unavailableRead(method)
    call.signal.throwIfAborted()
    const verifyBinding = () => {
      if (
        requireBinding(call.conn, sessionId, method) !== binding ||
        sessionReadBinding(session, binding, method) !== accessBinding
      )
        throw unavailableRead(method)
    }
    if (requestId === undefined) {
      return { access: { signal: call.signal, binding: accessBinding }, verifyBinding, release: () => {} }
    }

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
    const claim = claimReads(call.conn, sessionId, new Map([[requestId, request]]))
    return {
      access: { signal, binding: accessBinding },
      verifyBinding: () => {
        verifyBinding()
        if (method === uiPatchReadMethod && !claim.has(requestId)) throw unavailableRead(method)
      },
      release: claim.release,
    }
  }

  return {
    read: async <T>(
      method: Exclude<BoundReadMethod, ProjectionReadMethod | typeof workspaceListBatchMethod>,
      session: WorkspaceReadSession,
      sessionId: string,
      requestId: string | undefined,
      call: CallContext,
      dispatch: WorkspaceReadDispatch<T> | undefined,
      compactDispatch?: WorkspaceReadDispatch<T>,
    ) => {
      const binding = requireBinding(call.conn, sessionId, method)
      const selected =
        typeof binding !== 'symbol' && binding.compactBinding !== undefined ? compactDispatch : dispatch
      if (!selected) throw unavailableRead(method)
      const summary = method === workspaceChangeSummaryMethod
      if (
        summary &&
        requestId !== undefined &&
        negotiatedReadBinding(call.conn, cx, workspaceChangesMethod, sessionId) === undefined
      )
        throw workspaceReadCancellationUnavailable()
      const entry = summary ? cx.registry.require(sessionId) : undefined
      const generation = entry?.generation
      const sessionLifetime = entry?.ac?.signal
      if (summary && (generation === undefined || sessionLifetime === undefined))
        throw unavailableRead(method)
      const authorize = () => {
        requireOwner(method, sessionId, call)
        if (summary) {
          checkPermissionTurn(sessionId, cx.registry.permissionScope ?? cx.registry)
          requireOwner(workspaceChangesMethod, sessionId, call)
        }
        const current = cx.registry.require(sessionId)
        if (
          current.session !== session ||
          (summary && (current.generation !== generation || current.ac?.signal !== sessionLifetime))
        )
          throw rpcError('CAPABILITY_DENIED', { method, sessionId })
      }
      const lifecycle = sessionLifetime
        ? {
            ...call,
            signal: AbortSignal.any([
              call.signal,
              sessionLifetime,
              AbortSignal.timeout(workspaceChangeSummaryTimeoutMs),
            ]),
          }
        : call
      const read = beginRead(
        method,
        session,
        sessionId,
        requestId,
        lifecycle,
        binding,
        summary ? authorize : undefined,
      )
      const verify = () => {
        read.access.signal.throwIfAborted()
        authorize()
        read.verifyBinding()
      }
      try {
        if (method === workspaceReadIfChangedMethod || summary) verify()
        const result = await selected(read.access)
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
    ) =>
      beginRead(
        method,
        session,
        sessionId,
        requestId,
        call,
        requireBinding(call.conn, sessionId, method),
        authorize,
      ),
    beginListBatch: (
      session: WorkspaceReadSession,
      sessionId: string,
      items: SessionWorkspaceListBatchParams['items'],
      call: CallContext,
      authorize: () => void,
    ) => {
      const method = workspaceListBatchMethod
      const binding = requireBinding(call.conn, sessionId, method)
      const accessBinding = sessionReadBinding(session, binding, method)
      if (typeof accessBinding !== 'symbol') throw unavailableRead(method)
      authorize()
      const requests = new Map<string, ActiveRead>(
        items.map(({ requestId }) => [
          requestId,
          { session, binding, accessBinding, method, controller: new AbortController(), authorize },
        ]),
      )
      if (requests.size !== items.length) throw rpcError('INVALID_PARAMS')
      const claim = claimReads(call.conn, sessionId, requests)
      return {
        access: {
          signal: call.signal,
          binding: accessBinding,
          itemSignals: Object.freeze(Array.from(requests.values(), ({ controller }) => controller.signal)),
        },
        verify: () => {
          authorize()
          if (
            readBinding(call.conn, sessionId, method) !== binding ||
            sessionReadBinding(session, binding, method) !== accessBinding ||
            items.some(({ requestId }) => !claim.has(requestId))
          )
            throw rpcError('CAPABILITY_DENIED', { method, sessionId })
        },
        release: claim.release,
      }
    },
  }
}
