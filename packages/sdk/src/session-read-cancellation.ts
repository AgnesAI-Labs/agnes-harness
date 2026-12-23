import { type AppServerParams, type AppServerResult, META_KEY } from '@agnes/protocol'
import type { Client } from './client.js'
import type { CallOptions, InitializeInfo, InitializeResponseBody } from './client-types.js'
import { RequestTimeout, TransportClosed } from './errors.js'
import { transportOptions } from './initialize-wait.js'
import type { RequestOptions } from './rpc.js'

export const uiOpeningMethod = '_agnes/v1/session.projectUIOpening'
type WorkspaceReadMethod = `_agnes/v1/session.workspace.${'browse' | 'list' | 'read' | 'changes'}`

export type SessionReadBinding = {
  initializing: Promise<InitializeInfo>
  isCurrent: () => boolean
}

// Package-private opt-in. Session methods expose only the signal.
const sessionReadCancellation = Symbol('sessionReadCancellation')
type SessionReadCallOptions = CallOptions & {
  [sessionReadCancellation]?: {
    method: WorkspaceReadMethod | typeof uiOpeningMethod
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

export function callCancellableSessionRead<M extends WorkspaceReadMethod>(
  client: Client,
  method: M,
  params: AppServerParams<M>,
  signal?: AbortSignal,
  binding?: SessionReadBinding,
): Promise<AppServerResult<M>> {
  if (!signal && !binding) return client.call<AppServerResult<M>>(method, params)
  const options: SessionReadCallOptions = {
    ...(signal ? { signal } : {}),
    [sessionReadCancellation]: { method, sessionId: params.sessionId, binding },
  }
  return client.call<AppServerResult<M>>(method, params, options)
}

/** Opening can publish a baseline. Retain its reply even after the caller abandons the wait. */
export function dispatchUIOpening(
  client: Client,
  params: AppServerParams<typeof uiOpeningMethod>,
  binding: SessionReadBinding,
  signal?: AbortSignal,
  supported = false,
): Promise<AppServerResult<typeof uiOpeningMethod>> {
  const { sessionId } = params
  const requestId = signal && supported ? crypto.randomUUID() : undefined
  let cancellationSent = false
  const abort = () => {
    if (requestId === undefined || cancellationSent) return
    cancellationSent = true
    const options: SessionReadCallOptions = {
      [sessionReadCancellation]: {
        method: uiOpeningMethod,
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
      method: uiOpeningMethod,
      sessionId,
      binding,
      onDispatch() {
        signal?.throwIfAborted()
        if (requestId !== undefined) signal?.addEventListener('abort', abort, { once: true })
      },
    },
  }
  return client
    .request(uiOpeningMethod, params, options)
    .catch((error: unknown) => {
      if (!signal?.aborted && error instanceof RequestTimeout) abort()
      throw error
    })
    .finally(() => signal?.removeEventListener('abort', abort))
}

// Keep the handshake advertisement independent of InitializeInfo's public fields.
const cancellableReads = new WeakMap<InitializeInfo, readonly string[]>()

export function captureInitializeInfo(result: InitializeResponseBody): InitializeInfo {
  const { agnesVersion, features, platform } = result._meta?.agnes ?? {}
  const info: InitializeInfo = {
    agnesVersion: agnesVersion ?? 'unknown',
    ...(Array.isArray(features) && features.every((value) => typeof value === 'string') ? { features } : {}),
    ...(typeof platform === 'string' ? { platform } : {}),
    capabilities: result.agentCapabilities ?? {},
  }
  const meta = info.capabilities._meta as { [META_KEY]?: { sessionReadCancellation?: unknown } } | undefined
  const methods = meta?.[META_KEY]?.sessionReadCancellation
  if (Array.isArray(methods) && methods.every((method): method is string => typeof method === 'string'))
    cancellableReads.set(info, [...methods])
  return info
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

export function supportsSessionReadCancellation(info: InitializeInfo, method: string): boolean {
  return cancellableReads.get(info)?.includes(method.slice('_agnes/v1/'.length)) === true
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
  if (!supportsSessionReadCancellation(info, read.method)) {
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
