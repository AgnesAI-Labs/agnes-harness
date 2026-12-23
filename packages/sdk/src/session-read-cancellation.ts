import { type AppServerParams, type AppServerResult, META_KEY } from '@agnes/protocol'
import type { Client } from './client.js'
import type { CallOptions, InitializeInfo, InitializeResponseBody } from './client-types.js'
import { TransportClosed } from './errors.js'
import { transportOptions } from './initialize-wait.js'
import type { RequestOptions } from './rpc.js'

type CancellableReadMethod = `_agnes/v1/session.workspace.${'browse' | 'list' | 'read'}`

// Package-private opt-in. Session methods expose only the signal.
const sessionReadCancellation = Symbol('sessionReadCancellation')
type SessionReadCallOptions = CallOptions & {
  [sessionReadCancellation]?: { capability: string; sessionId: string }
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
): Promise<AppServerResult<M>> {
  if (!signal) return client.call<AppServerResult<M>>(method, params)
  const options: SessionReadCallOptions = {
    signal,
    [sessionReadCancellation]: { capability: method.slice('_agnes/v1/'.length), sessionId: params.sessionId },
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

export function readRpcOptions(
  info: InitializeInfo | undefined,
  options: CallOptions,
  isCurrent: () => boolean,
): SessionReadRpcOptions {
  const rpcOptions: SessionReadRpcOptions = transportOptions(options)
  const read = (options as SessionReadCallOptions)[sessionReadCancellation]
  if (!read || !options.signal || !info) return rpcOptions
  if (!isCurrent()) throw new TransportClosed({ reason: 'closed' })
  options.signal.throwIfAborted()
  if (!cancellableReads.get(info)?.includes(read.capability)) {
    // Legacy list/read callers hold the in-flight slot until the RPC really settles.
    if (read.capability !== 'session.workspace.browse') delete rpcOptions.signal
    return rpcOptions
  }
  const requestId = crypto.randomUUID()
  rpcOptions.metadata = { [META_KEY]: { readRequestId: requestId } }
  rpcOptions[abortSessionRead] = {
    params: { sessionId: read.sessionId, requestId },
    isValid: isCurrent,
  }
  return rpcOptions
}
