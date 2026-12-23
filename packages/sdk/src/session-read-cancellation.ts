import { type AppServerParams, type AppServerResult, META_KEY } from '@agnes/protocol'
import type { Client } from './client.js'
import type { CallOptions, InitializeInfo, InitializeResponseBody } from './client-types.js'
import { TransportClosed } from './errors.js'
import { transportOptions } from './initialize-wait.js'
import type { RequestOptions } from './rpc.js'

type CancellableReadMethod = `_agnes/v1/session.workspace.${'browse' | 'list' | 'read' | 'changes'}`

export type SessionReadBinding = {
  initializing: Promise<InitializeInfo>
  isCurrent: () => boolean
}

// Package-private opt-in. Session methods expose only the signal.
const sessionReadCancellation = Symbol('sessionReadCancellation')
type SessionReadCallOptions = CallOptions & {
  [sessionReadCancellation]?: {
    method: CancellableReadMethod
    sessionId: string
    binding: SessionReadBinding | undefined
  }
}

export const abortSessionRead = Symbol('abortSessionRead')
export type SessionReadRpcOptions = RequestOptions & {
  [abortSessionRead]?: {
    params: AppServerParams<'_agnes/v1/session.read.cancel'>
    isValid: () => boolean
  }
}

export function callCancellableSessionRead<M extends CancellableReadMethod>(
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
