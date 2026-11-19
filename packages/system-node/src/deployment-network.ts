import { AsyncLocalStorage } from 'node:async_hooks'
import { Client, Dispatcher, EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'
import {
  type DeploymentExecution,
  DeploymentExecutionTrace,
  type DeploymentFetch,
} from './deployment-execution.js'

export type { DeploymentExecution, DeploymentFetch } from './deployment-execution.js'

export type DeploymentTimeouts = {
  /**
   * The request deadline, 1 to 3600000 ms (default 300000). It bounds a response to its end, except
   * that a POST `text/event-stream` response is bounded only until its first body chunk and a GET
   * `text/event-stream` response not at all.
   */
  requestMs?: number
  connectMs?: number
  streamIdleMs?: number
  /**
   * How long a body may stay silent before its first chunk, 1 to 3600000 ms. Omitted, it is
   * `streamIdleMs`. A model stream passes its first-token deadline here: a gateway that answers once
   * the whole reply is ready sends headers at once and then nothing for minutes.
   */
  firstByteMs?: number
  /**
   * How long an idle pooled connection is kept, 1 to 600000 ms. Omitted leaves undici's default
   * (a few seconds). A `Keep-Alive: timeout=N` hint from the server still takes precedence.
   */
  keepAliveTimeoutMs?: number
}
type ProxyEnvironment = Readonly<Record<string, string | undefined>>
const proxyOptions = (env: ProxyEnvironment) => ({
  httpProxy: env.http_proxy ?? env.HTTP_PROXY ?? '',
  httpsProxy: env.https_proxy ?? env.HTTPS_PROXY ?? env.http_proxy ?? env.HTTP_PROXY ?? '',
  noProxy: env.no_proxy ?? env.NO_PROXY ?? '',
})

/** Never return userinfo, paths or query strings in operator diagnostics. */
export function deploymentProxyHosts(env: ProxyEnvironment = process.env) {
  const options = proxyOptions(env)
  const host = (value: string) => {
    if (!value) return 'direct'
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) ? url.host : 'invalid'
    } catch {
      return 'invalid'
    }
  }
  return {
    http: host(options.httpProxy),
    https: host(options.httpsProxy),
    exclusionsConfigured: !!options.noProxy,
  }
}

let installed = false
const requestDispatcher = new AsyncLocalStorage<Dispatcher>()
class ScopedDispatcher extends Dispatcher {
  constructor(private readonly fallback: Dispatcher) {
    super()
  }
  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    return (requestDispatcher.getStore() ?? this.fallback).dispatch(options, handler)
  }
}
/** Google SDK transports use global fetch. Explicit dispatchers (public-fetch) retain their policy. */
export function ensureDeploymentProxy(): void {
  if (installed) return
  const options = proxyOptions(process.env)
  setGlobalDispatcher(new ScopedDispatcher(new EnvHttpProxyAgent(options)))
  installed = true
}

export function createDeploymentFetch(
  timeouts: DeploymentTimeouts = {},
  env: ProxyEnvironment = process.env,
) {
  const requestMs = timeouts.requestMs ?? 300_000
  const idleMs = timeouts.streamIdleMs ?? 60_000
  const firstByteMs = timeouts.firstByteMs ?? idleMs
  for (const value of [requestMs, idleMs, firstByteMs, timeouts.connectMs ?? 10_000])
    if (!Number.isSafeInteger(value) || value < 1 || value > 3_600_000)
      throw new TypeError('Network timeouts must be integers from 1 to 3600000 milliseconds')
  const keepAliveMs = timeouts.keepAliveTimeoutMs
  if (
    keepAliveMs !== undefined &&
    (!Number.isSafeInteger(keepAliveMs) || keepAliveMs < 1 || keepAliveMs > 600_000)
  )
    throw new TypeError('Keep-alive timeout must be an integer from 1 to 600000 milliseconds')
  const headersTimeout = timeouts.connectMs ?? 10_000
  const dispatcher = new EnvHttpProxyAgent({
    ...proxyOptions(env),
    connect: { timeout: headersTimeout },
    proxyTls: { timeout: headersTimeout },
    requestTls: { timeout: headersTimeout },
    // Undici's default body gap is 300s. Direct and tunneled origin clients inherit
    // this option. The proxy hop is built by clientFactory and does not, so both
    // set it. Non-SSE bodies still stop at the idle timer in fetch below.
    bodyTimeout: 0,
    // Direct and tunneled origin pools inherit this. The proxy hop only carries CONNECT, whose
    // socket is handed to the tunnel, so clientFactory does not need it.
    ...(keepAliveMs === undefined ? {} : { keepAliveTimeout: keepAliveMs }),
    clientFactory: (origin, options) => new Client(origin, { ...options, headersTimeout, bodyTimeout: 0 }),
  })
  const requestWithExecution = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
    execution?: DeploymentExecutionTrace,
  ): Promise<Response> => {
    const controller = new AbortController()
    const inherited = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const abort = () => controller.abort(inherited?.reason)
    if (inherited?.aborted) abort()
    else inherited?.addEventListener('abort', abort, { once: true })
    const total = setTimeout(
      () => controller.abort(new DOMException('Request timeout', 'TimeoutError')),
      requestMs,
    )
    total.unref()
    let idle: ReturnType<typeof setTimeout> | undefined
    const clear = () => {
      clearTimeout(total)
      clearTimeout(idle)
      inherited?.removeEventListener('abort', abort)
    }
    try {
      const response = await globalThis.fetch(input, {
        ...init,
        signal: controller.signal,
        dispatcher: execution?.wrap(dispatcher) ?? dispatcher,
      } as RequestInit)
      // MCP's long-lived stream is a GET event-stream. Silence is normal, and a transport
      // error retires the server, so this response keeps neither the idle timer nor the
      // request deadline. A POST event-stream, such as model SSE, keeps the request deadline only
      // until its body starts: from then on the idle timer alone ends it, so a long answer that
      // keeps arriving is not cut. Every other response keeps both to its end.
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      const eventStream = (response.headers.get('content-type') ?? '')
        .toLowerCase()
        .startsWith('text/event-stream')
      const sseGet = method === 'GET' && eventStream
      const ssePost = method === 'POST' && eventStream
      if (sseGet) clearTimeout(total)
      if (!response.body) {
        execution?.bodyEnded()
        clear()
        return response
      }
      const reader = response.body.getReader()
      const resetIdle = (ms: number) => {
        if (sseGet) return
        clearTimeout(idle)
        idle = setTimeout(() => controller.abort(new DOMException('Stream idle timeout', 'TimeoutError')), ms)
        idle.unref()
      }
      resetIdle(firstByteMs)
      const stream = new ReadableStream<Uint8Array>({
        async pull(sink) {
          const complete = execution?.enter()
          try {
            const next = await reader.read()
            if (next.done) {
              clear()
              execution?.bodyEnded()
              sink.close()
            } else {
              if (ssePost) clearTimeout(total)
              resetIdle(idleMs)
              sink.enqueue(next.value)
            }
          } catch (error) {
            clear()
            execution?.fail()
            sink.error(error)
          } finally {
            complete?.()
          }
        },
        async cancel(reason) {
          execution?.fail()
          const complete = execution?.enter()
          controller.abort(reason)
          clear()
          // Aborting the socket may reject its reader; explicit body cancellation must still succeed.
          try {
            await reader.cancel(reason).catch(() => undefined)
          } finally {
            complete?.()
          }
        },
      })
      const wrapped = new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
      Object.defineProperties(wrapped, {
        url: { value: response.url },
        redirected: { value: response.redirected },
        type: { value: response.type },
      })
      return wrapped
    } catch (error) {
      clear()
      execution?.fail()
      throw error
    }
  }
  const execute = (...args: Parameters<typeof globalThis.fetch>): DeploymentExecution => {
    const execution = new DeploymentExecutionTrace(...args)
    const result = requestWithExecution(args[0], args[1], execution)
    execution.observeResult(result)
    return { result, drained: execution.drained }
  }
  const request: DeploymentFetch = Object.assign(
    (...args: Parameters<typeof globalThis.fetch>) => requestWithExecution(...args),
    { execute },
  )
  return {
    fetch: request,
    execute,
    run: <T>(fn: () => T): T => requestDispatcher.run(dispatcher, fn),
    close: () => dispatcher.close(),
  }
}

let shared: ReturnType<typeof createDeploymentFetch> | undefined
/** One process-owned pool for MCP, package downloads and telemetry. */
const sharedOwner = () => (shared ??= createDeploymentFetch())
export const deploymentFetch: DeploymentFetch = Object.assign(
  (...args: Parameters<typeof globalThis.fetch>) => sharedOwner().fetch(...args),
  { execute: (...args: Parameters<typeof globalThis.fetch>) => sharedOwner().execute(...args) },
)
