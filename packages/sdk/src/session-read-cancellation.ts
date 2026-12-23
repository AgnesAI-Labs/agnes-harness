import {
  type AppServerParams,
  type AppServerResult,
  META_KEY,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  type SessionWorkspaceReadIfChangedResult,
  type SessionWorkspaceReadResult,
} from '@agnes/protocol'
import type { Client } from './client.js'
import type { CallOptions, InitializeInfo, InitializeResponseBody } from './client-types.js'
import { ProtocolViolation, RequestTimeout, TransportClosed } from './errors.js'
import { transportOptions } from './initialize-wait.js'
import type { RequestOptions } from './rpc.js'
import { recordWorkspaceAttachOffer, type WorkspaceAttachGrant } from './workspace-read-attach.js'

export const uiOpeningMethod = '_agnes/v1/session.projectUIOpening'
export const uiHistoryMethod = '_agnes/v1/session.projectUIHistory'
export const uiPatchMethod = '_agnes/v1/session.projectUIPatch'
const workspaceListMethod = '_agnes/v1/session.workspace.list'
export const workspaceListBatchMethod = '_agnes/v1/session.workspace.listBatch'
export const workspaceReadMethod = '_agnes/v1/session.workspace.read'
export const conditionalWorkspaceReadMethod = '_agnes/v1/session.workspace.readIfChanged'
export const workspaceChangesMethod = '_agnes/v1/session.workspace.changes'
export const workspaceChangeSummaryMethod = '_agnes/v1/session.workspace.changeSummary'
export type ProjectionReadMethod = typeof uiOpeningMethod | typeof uiHistoryMethod | typeof uiPatchMethod
type WorkspaceReadMethod = `_agnes/v1/session.workspace.${'browse' | 'list' | 'read' | 'changes'}`
type WorkspaceReadRequest =
  | WorkspaceReadMethod
  | typeof conditionalWorkspaceReadMethod
  | typeof workspaceChangeSummaryMethod

function workspaceCancellationMethod(method: WorkspaceReadRequest): WorkspaceReadMethod {
  if (method === conditionalWorkspaceReadMethod) return workspaceReadMethod
  if (method === workspaceChangeSummaryMethod) return workspaceChangesMethod
  return method
}

function checkWorkspaceFileText(method: string, file: SessionWorkspaceReadResult): void {
  if (!file.binary && !file.truncated && typeof file.text !== 'string')
    throw new ProtocolViolation(`${method} result omits complete file text`)
}

/** Check complete text after the RPC result schema has been validated. */
export function checkWorkspaceReadResult(method: string, result: unknown): void {
  if (method === workspaceReadMethod) {
    checkWorkspaceFileText(method, result as SessionWorkspaceReadResult)
  } else if (method === conditionalWorkspaceReadMethod) {
    const read = result as SessionWorkspaceReadIfChangedResult
    if (!read.unchanged) checkWorkspaceFileText(method, read.file)
  }
}

export type SessionReadBinding = {
  initializing: Promise<InitializeInfo>
  workspaceAttachment?: WorkspaceAttachGrant
  isCurrent: () => boolean
}

// Package-private opt-in. Session methods expose only the signal.
const sessionReadCancellation = Symbol('sessionReadCancellation')
type SessionReadCallOptions = CallOptions & {
  [sessionReadCancellation]?: {
    method: WorkspaceReadMethod | ProjectionReadMethod | undefined
    sessionId: string
    binding: SessionReadBinding | undefined
    onDispatch?: () => void
  }
}

export const abortSessionRead = Symbol('abortSessionRead')
export type SessionReadRpcOptions = RequestOptions & {
  [abortSessionRead]?: {
    params: AppServerParams<'_agnes/v1/session.read.cancel'>
    isValid: () => boolean
  }
}

export function callCancellableSessionRead<M extends WorkspaceReadRequest>(
  client: Client,
  method: M,
  params: AppServerParams<M>,
  signal?: AbortSignal,
  binding?: SessionReadBinding,
): Promise<AppServerResult<M>> {
  if (!signal && !binding) return client.call<AppServerResult<M>>(method, params)
  const options: SessionReadCallOptions = {
    ...(signal ? { signal } : {}),
    [sessionReadCancellation]: {
      method: workspaceCancellationMethod(method),
      sessionId: params.sessionId,
      binding,
    },
  }
  const pending = client.call<AppServerResult<M>>(method, params, options)
  if (!binding?.workspaceAttachment) return pending
  return pending.then((result) => {
    if (!binding.isCurrent()) throw new TransportClosed({ reason: 'closed' })
    return result
  })
}

/** Keep the original projection RPC deadline while the caller can independently stop waiting. */
export function dispatchProjectionRead<M extends ProjectionReadMethod>(
  client: Client,
  method: M,
  params: AppServerParams<M>,
  binding: SessionReadBinding,
  signal: AbortSignal | undefined,
  supported: boolean,
): Promise<AppServerResult<M>> {
  const { sessionId } = params
  const requestId = signal && supported ? crypto.randomUUID() : undefined
  let cancellationSent = false
  const abort = () => {
    if (requestId === undefined || cancellationSent) return
    cancellationSent = true
    const options: SessionReadCallOptions = {
      [sessionReadCancellation]: {
        method,
        sessionId,
        // Release this exact request even if its session handle has detached in the meantime.
        binding: { initializing: binding.initializing, isCurrent: () => true },
      },
    }
    void client
      .call('_agnes/v1/session.read.cancel', { sessionId, requestId }, options)
      .catch(() => undefined)
  }
  const options: SessionReadCallOptions = {
    ...(requestId === undefined ? {} : { metadata: { [META_KEY]: { readRequestId: requestId } } }),
    [sessionReadCancellation]: {
      method,
      sessionId,
      binding,
      onDispatch() {
        signal?.throwIfAborted()
        if (requestId !== undefined) signal?.addEventListener('abort', abort, { once: true })
      },
    },
  }
  return client
    .request(method, params, options)
    .catch((error: unknown) => {
      if (!signal?.aborted && error instanceof RequestTimeout) abort()
      throw error
    })
    .finally(() => signal?.removeEventListener('abort', abort))
}

export function dispatchWorkspaceListBatch(
  client: Client,
  params: SessionWorkspaceListBatchParams,
  binding: SessionReadBinding,
  signal: AbortSignal,
  onDispatch: () => void,
): Promise<SessionWorkspaceListBatchResult> {
  const options: SessionReadCallOptions = {
    signal,
    // The wire request carries each item's ID in params.
    [sessionReadCancellation]: { method: undefined, sessionId: params.sessionId, binding, onDispatch },
  }
  return client.request(workspaceListBatchMethod, params, options)
}

export function cancelWorkspaceListItem(
  client: Client,
  binding: SessionReadBinding,
  sessionId: string,
  requestId: string,
): void {
  const options: SessionReadCallOptions = {
    [sessionReadCancellation]: { method: workspaceListMethod, sessionId, binding },
  }
  void client
    .request('_agnes/v1/session.read.cancel', { sessionId, requestId }, options)
    .catch(() => undefined)
}

// Keep the handshake advertisement independent of InitializeInfo's public fields.
const cancellableReads = new WeakMap<InitializeInfo, readonly string[]>()
const conditionalWorkspaceReads = new WeakSet<InitializeInfo>()
const workspaceChangeSummaries = new WeakSet<InitializeInfo>()
const workspaceListBatches = new WeakSet<InitializeInfo>()

export function captureInitializeInfo(result: InitializeResponseBody, local: boolean): InitializeInfo {
  const { agnesVersion, features, platform } = result._meta?.agnes ?? {}
  const info: InitializeInfo = {
    agnesVersion: agnesVersion ?? 'unknown',
    ...(Array.isArray(features) && features.every((value) => typeof value === 'string') ? { features } : {}),
    ...(typeof platform === 'string' ? { platform } : {}),
    capabilities: result.agentCapabilities ?? {},
  }
  const metadata = info.capabilities._meta as
    | {
        [META_KEY]?: {
          sessionReadCancellation?: unknown
          workspaceReadIfChanged?: unknown
          workspaceChangeSummary?: unknown
          workspaceListBatch?: unknown
          workspaceReadOnAttach?: unknown
        }
      }
    | undefined
  const meta = metadata?.[META_KEY]
  const methods = meta?.sessionReadCancellation
  if (Array.isArray(methods) && methods.every((method): method is string => typeof method === 'string'))
    cancellableReads.set(info, [...methods])
  if (meta?.workspaceReadIfChanged === true) conditionalWorkspaceReads.add(info)
  if (meta?.workspaceChangeSummary === true) workspaceChangeSummaries.add(info)
  if (meta?.workspaceListBatch === true) workspaceListBatches.add(info)
  if (
    local &&
    meta?.workspaceReadOnAttach === true &&
    !conditionalWorkspaceReads.has(info) &&
    !workspaceChangeSummaries.has(info) &&
    !workspaceListBatches.has(info) &&
    !cancellableReads.get(info)?.length
  )
    recordWorkspaceAttachOffer(info)
  return info
}

export function supportsConditionalWorkspaceRead(
  info: InitializeInfo,
  attachment?: WorkspaceAttachGrant,
): boolean {
  return conditionalWorkspaceReads.has(info) || attachment?.offer.workspaceReadIfChanged === true
}

export function supportsWorkspaceChangeSummary(
  info: InitializeInfo,
  attachment?: WorkspaceAttachGrant,
): boolean {
  return workspaceChangeSummaries.has(info) || attachment?.offer.workspaceChangeSummary === true
}

export function supportsWorkspaceListBatch(info: InitializeInfo, attachment?: WorkspaceAttachGrant): boolean {
  return (
    (workspaceListBatches.has(info) && supportsSessionReadCancellation(info, workspaceListMethod)) ||
    attachment?.offer.workspaceListBatch === true
  )
}

export function readSignalFor(options: CallOptions): AbortSignal | undefined {
  return (options as SessionReadCallOptions)[sessionReadCancellation] ? options.signal : undefined
}

export function initializeForReadCall(
  options: CallOptions,
  current: Promise<InitializeInfo> | null,
  initialize: () => Promise<InitializeInfo>,
): Promise<InitializeInfo> {
  const binding = (options as SessionReadCallOptions)[sessionReadCancellation]?.binding
  if (!binding) return initialize()
  if (binding.initializing !== current || !binding.isCurrent())
    throw new TransportClosed({ reason: 'closed' })
  return binding.initializing
}

export function supportsSessionReadCancellation(
  info: InitializeInfo,
  method: string,
  attachment?: WorkspaceAttachGrant,
): boolean {
  if (cancellableReads.get(info)?.includes(method.slice('_agnes/v1/'.length))) return true
  const offer = attachment?.offer
  return (
    (method === workspaceListMethod && offer?.workspaceListBatch === true) ||
    (method === workspaceReadMethod && offer?.workspaceReadIfChanged === true) ||
    (method === workspaceChangesMethod && offer?.workspaceChangeSummary === true)
  )
}

export function readRpcOptions(
  info: InitializeInfo | undefined,
  options: CallOptions,
  isCurrent: () => boolean,
): SessionReadRpcOptions {
  const rpcOptions: SessionReadRpcOptions = transportOptions(options)
  const read = (options as SessionReadCallOptions)[sessionReadCancellation]
  if (!read || !info) return rpcOptions
  const stillCurrent = () => isCurrent() && (read.binding?.isCurrent() ?? true)
  if (!stillCurrent()) throw new TransportClosed({ reason: 'closed' })
  read.onDispatch?.()
  if (!options.signal) return rpcOptions
  options.signal.throwIfAborted()
  if (!read.method) return rpcOptions
  if (!supportsSessionReadCancellation(info, read.method, read.binding?.workspaceAttachment)) {
    // Legacy list, read and changes RPCs hold the in-flight slot until the RPC really settles.
    if (read.method !== '_agnes/v1/session.workspace.browse') delete rpcOptions.signal
    return rpcOptions
  }
  const requestId = crypto.randomUUID()
  rpcOptions.metadata = { [META_KEY]: { readRequestId: requestId } }
  rpcOptions[abortSessionRead] = {
    params: { sessionId: read.sessionId, requestId },
    isValid: stillCurrent,
  }
  return rpcOptions
}
