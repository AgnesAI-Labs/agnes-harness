import type { CallContext, ConnectionState, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import {
  fileReferenceBrowse,
  rpcError,
  type SessionReferenceCancelParams,
  type SessionReferenceSearchCancelableParams,
  type SessionReferenceSearchParams,
  type SessionWorkspaceChangeSummaryParams,
  type SessionWorkspaceChangesParams,
  type SessionWorkspaceReadIfChangedParams,
  type SessionWorkspaceReadIfChangedResult,
  type SessionWorkspaceReadResult,
  validateMethod,
} from '@agnes/protocol'
import {
  projectWorkspaceChangeSummary,
  validateWorkspaceChangeSummary,
} from '@agnes/protocol/workspace-change-summary'
import { normalizeWorkspacePath, sessionWorkspaceChanges, sessionWorkspaceFiles } from '@agnes/worker-runtime'
import { callReferences, requireReferenceFolders } from './references.js'
import { registerWorkspaceListBatch } from './workspace-list-batch.js'
import {
  negotiatedChangeSummaryBinding,
  negotiatedConditionalReadBinding,
  registerWorkspaceReadCancellation,
  type WorkspaceReadCancellation,
  type WorkspaceReadSession,
  type WorkspaceSessionSource,
  workspaceChangeSummaryMethod,
  workspaceChangeSummaryUnavailable,
  workspaceChangesMethod,
  workspaceFileReadMethods,
  workspaceReadIfChangedMethod,
  workspaceReadIfChangedUnavailable,
  workspaceReadMethod,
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
  readOwnerStamp?: () => symbol | undefined
}

function workspaceFileDispatch(
  session: WorkspaceReadSession,
  operation: 'list' | 'read',
  path: string,
  browse: boolean,
) {
  return typeof session.workspaceFiles === 'function'
    ? session.workspaceFiles.bind(session, operation, path, browse)
    : undefined
}

const ordinaryReadRpc = `_agnes/v1/${workspaceReadMethod}`
const conditionalReadRpc = `_agnes/v1/${workspaceReadIfChangedMethod}`
const workspaceChangesRpc = `_agnes/v1/${workspaceChangesMethod}`
const workspaceChangeSummaryRpc = `_agnes/v1/${workspaceChangeSummaryMethod}`
const requiredReadFields = ['path', 'revision', 'observedAt', 'size', 'binary', 'truncated']

function requireWorkspaceReadBody(file: SessionWorkspaceReadResult | undefined, method: string) {
  if (
    file?.binary === false &&
    file.truncated === false &&
    (!Object.hasOwn(file, 'text') || typeof file.text !== 'string')
  )
    throw rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID', method })
}

type WorkspaceProjectionReply = { compact: boolean; result: unknown }

const projectionDispatch = (
  send: ((access: WorkspaceReadCancellation) => Promise<unknown>) | undefined,
  compact: boolean,
) => send && (async (access: WorkspaceReadCancellation) => ({ compact, result: await send(access) }))

function projectConditionalRead(
  { compact, result }: WorkspaceProjectionReply,
  path: string,
  revision: string,
): SessionWorkspaceReadIfChangedResult {
  const validation = validateMethod(compact ? conditionalReadRpc : ordinaryReadRpc, 'result', result)
  const invalid = () => rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID', method: conditionalReadRpc })
  if (!validation.ok)
    throw rpcError('INTERNAL_ERROR', {
      code: 'RESULT_INVALID',
      method: conditionalReadRpc,
      errors: validation.errors,
    })
  const normalizedPath = normalizeWorkspacePath(path)
  if (!normalizedPath) throw invalid()
  const conditional = compact ? (result as SessionWorkspaceReadIfChangedResult) : undefined
  if (conditional && !Object.hasOwn(conditional, 'unchanged')) throw invalid()
  if (conditional?.unchanged) {
    if (
      !Object.hasOwn(conditional, 'path') ||
      !Object.hasOwn(conditional, 'revision') ||
      path !== normalizedPath ||
      conditional.path !== path ||
      conditional.revision !== revision
    )
      throw invalid()
    return conditional
  }
  if (conditional && !Object.hasOwn(conditional, 'file')) throw invalid()
  const file = conditional ? conditional.file : (result as SessionWorkspaceReadResult)
  if (file.path !== normalizedPath || !requiredReadFields.every((field) => Object.hasOwn(file, field)))
    throw invalid()
  requireWorkspaceReadBody(file, conditionalReadRpc)
  if (file.path === path && file.revision === revision && !file.binary && !file.truncated) {
    if (compact) throw invalid()
    return { unchanged: true, path, revision }
  }
  return { unchanged: false, file }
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
  const {
    read: cancellableRead,
    beginProjection,
    beginListBatch,
  } = registerWorkspaceReadCancellation(ep, cx, requireOwner)
  registerWorkspaceListBatch(ep, cx, requireOwner, beginListBatch)
  ep.register(workspaceChangesRpc, async (params, call) => {
    const { sessionId, ...input } = params as SessionWorkspaceChangesParams
    requireOwner(workspaceChangesMethod, sessionId, call)
    const requestId = workspaceReadRequestId(sessionId, call)
    const session: WorkspaceReadSession = cx.registry.require(sessionId).session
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
  ep.register(workspaceChangeSummaryRpc, async (params, call) => {
    const { sessionId, mode } = params as SessionWorkspaceChangeSummaryParams
    requireOwner(workspaceChangeSummaryMethod, sessionId, call)
    const requestId = workspaceReadRequestId(sessionId, call)
    if (!negotiatedChangeSummaryBinding(call.conn, cx, sessionId)) throw workspaceChangeSummaryUnavailable()
    const session: WorkspaceReadSession = cx.registry.require(sessionId).session
    const ordinary =
      typeof session.workspaceChanges === 'function'
        ? session.workspaceChanges.bind(session, { scope: 'session' })
        : undefined
    const compact =
      typeof session.workspaceChangeSummary === 'function'
        ? session.workspaceChangeSummary.bind(session, { mode })
        : undefined
    const reply = await cancellableRead(
      workspaceChangeSummaryMethod,
      session,
      sessionId,
      requestId,
      call,
      projectionDispatch(ordinary, false),
      projectionDispatch(compact, true),
    )
    const summary = reply.compact
      ? validateWorkspaceChangeSummary(reply.result, mode)
      : projectWorkspaceChangeSummary(reply.result, mode)
    if (!summary.ok)
      throw rpcError('INTERNAL_ERROR', {
        code: 'RESULT_INVALID',
        method: workspaceChangeSummaryRpc,
        ...(summary.errors === undefined ? {} : { errors: summary.errors }),
      })
    return summary.result
  })
  for (const method of workspaceFileReadMethods) {
    const { operation, browse } = workspaceReadModes[method]
    ep.register(`_agnes/v1/${method}`, async (params, call) => {
      const p = params as { sessionId: string; path?: string }
      requireOwner(method, p.sessionId, call)
      const requestId = workspaceReadRequestId(p.sessionId, call)
      const session: WorkspaceReadSession = cx.registry.require(p.sessionId).session
      const path = p.path ?? ''
      const pending =
        requestId === undefined
          ? session.workspaceFiles
            ? session.workspaceFiles(operation, path, browse)
            : sessionWorkspaceFiles(session, operation, path, browse)
          : cancellableRead(
              method,
              session,
              p.sessionId,
              requestId,
              call,
              workspaceFileDispatch(session, operation, path, browse),
            )
      if (method !== workspaceReadMethod) return pending
      const result = await pending
      requireWorkspaceReadBody(result as SessionWorkspaceReadResult | undefined, ordinaryReadRpc)
      return result
    })
  }
  ep.register(conditionalReadRpc, async (params, call): Promise<SessionWorkspaceReadIfChangedResult> => {
    const { sessionId, path, revision } = params as SessionWorkspaceReadIfChangedParams
    requireOwner(workspaceReadIfChangedMethod, sessionId, call)
    const requestId = workspaceReadRequestId(sessionId, call)
    if (revision.length !== 64 || !/^[0-9a-f]{64}$/.test(revision)) throw rpcError('INVALID_PARAMS')
    if (negotiatedConditionalReadBinding(call.conn, cx, sessionId) === undefined)
      throw workspaceReadIfChangedUnavailable()
    const session: WorkspaceReadSession = cx.registry.require(sessionId).session
    const ordinary = workspaceFileDispatch(session, 'read', path, false)
    const compact =
      typeof session.workspaceReadIfChanged === 'function'
        ? session.workspaceReadIfChanged.bind(session, { path, revision })
        : undefined
    const reply = await cancellableRead(
      workspaceReadIfChangedMethod,
      session,
      sessionId,
      requestId,
      call,
      projectionDispatch(ordinary, false),
      projectionDispatch(compact, true),
    )
    return projectConditionalRead(reply, path, revision)
  })
  return beginProjection
}
