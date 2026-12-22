import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Disposer } from './common.js'

/**
 * Capability: `webServer` (plugin HTTP routes).
 *
 * What it does: a plugin may serve HTTP routes from the harness process and learn the origin other
 * parties should dial. Third-party connectors (remote access tunnels, webhook receivers, OAuth
 * callbacks) need exactly this: an inbound request arrives on the host machine and must be answered
 * by plugin code, not by a tool call.
 *
 * Source call shape (what the plugin writes):
 *
 * ```ts
 * const dispose = ctx.webServer.register({
 *   kind: 'prefix',
 *   path: '/uumit-remote',
 *   auth: 'anonymous',
 *   handler: (req, res) => { res.writeHead(200); res.end('ok') },
 * })
 * const origin = ctx.webServer.getOrigin() // 'http://127.0.0.1:41234'
 * ```
 *
 * Why the existing plugin surfaces cannot replace it: `tools` answer model turns, `skills` supply
 * instructions, `hooks` observe session events, `projections`/`slots` render UI state. None of them
 * accept an inbound HTTP request from another machine, so a tunnel that forwards a browser session
 * to plugin code has no surface to land on. The harness already runs an HTTP server
 * (`packages/web-server`); this module exposes route registration to plugins as a first-class facet
 * so such connectors do not have to fake reachability.
 *
 * Routes are mounted on the host server when one is supplied (`mount`), otherwise the port owns a
 * loopback `node:http` server, so the capability works the same in a daemon, a CLI run, or a test.
 */

export const WEB_SERVER_ROUTE_KINDS = Object.freeze(['exact', 'prefix'] as const)
export type WebServerRouteKind = (typeof WEB_SERVER_ROUTE_KINDS)[number]

export const WEB_SERVER_ROUTE_AUTH = Object.freeze(['anonymous', 'authenticated'] as const)
export type WebServerRouteAuth = (typeof WEB_SERVER_ROUTE_AUTH)[number]

export const WEB_SERVER_ROUTE_PATH_MAX = 512

export interface WebServerRequestLike {
  readonly method?: string
  readonly url?: string
}

export interface WebServerResponseLike {
  readonly headersSent: boolean
  writeHead(status: number, headers?: Record<string, string>): unknown
  end(body?: string): unknown
}

export type WebServerHandler = (
  req: WebServerRequestLike,
  res: WebServerResponseLike,
) => void | Promise<void>

export interface WebServerRoute {
  /** `exact` matches one path, `prefix` matches a path and everything below it. */
  readonly kind?: WebServerRouteKind
  /** Absolute path beginning with `/`; no query, hash, whitespace, or trailing slash (except `/`). */
  readonly path: string
  /** `anonymous` skips the host session check; `authenticated` (the default) requires one. */
  readonly auth?: WebServerRouteAuth
  readonly handler: WebServerHandler
}

export interface WebServerPort {
  /** Mounts `route` for as long as the returned disposer has not run. */
  register(route: WebServerRoute): Disposer
  /** `http://host:port` other parties should dial, or `null` before the server listens. */
  getOrigin(): string | null
}

export type WebServerRouteErrorCode = 'E_WEB_SERVER_ROUTE' | 'E_REGISTRY_DUPLICATE'

export class WebServerRouteError extends Error {
  readonly code: WebServerRouteErrorCode

  constructor(code: WebServerRouteErrorCode, message: string) {
    super(message)
    this.name = 'WebServerRouteError'
    this.code = code
  }
}

function fail(code: WebServerRouteErrorCode, message: string): never {
  throw new WebServerRouteError(code, message)
}

/** Validates and freezes one route; the mounted form is what handlers read. */
export function normalizeWebServerRoute(route: WebServerRoute): WebServerRoute {
  if (!route || typeof route !== 'object') fail('E_WEB_SERVER_ROUTE', 'route must be an object')
  const kind = route.kind ?? 'exact'
  if (!(WEB_SERVER_ROUTE_KINDS as readonly string[]).includes(kind))
    fail('E_WEB_SERVER_ROUTE', `unknown route kind: ${String(kind)}`)
  const auth = route.auth ?? 'authenticated'
  if (!(WEB_SERVER_ROUTE_AUTH as readonly string[]).includes(auth))
    fail('E_WEB_SERVER_ROUTE', `unknown route auth: ${String(auth)}`)
  if (typeof route.handler !== 'function') fail('E_WEB_SERVER_ROUTE', 'route.handler must be a function')
  if (typeof route.path !== 'string' || route.path.length === 0)
    fail('E_WEB_SERVER_ROUTE', 'route.path must be a non-empty string')
  if (!route.path.startsWith('/')) fail('E_WEB_SERVER_ROUTE', `route.path must start with "/": ${route.path}`)
  if (route.path.length > WEB_SERVER_ROUTE_PATH_MAX)
    fail('E_WEB_SERVER_ROUTE', `route.path longer than ${WEB_SERVER_ROUTE_PATH_MAX} characters`)
  if (/[\s?#]/.test(route.path)) fail('E_WEB_SERVER_ROUTE', `route.path must not contain whitespace, "?" or "#": ${route.path}`)
  const path = route.path.length > 1 ? route.path.replace(/\/+$/, '') : route.path
  return Object.freeze({ kind, path, auth, handler: route.handler })
}

/** Path match used for dispatch; `prefix` respects segment boundaries (`/a` never matches `/ab`). */
export function routeMatchesPath(route: Pick<WebServerRoute, 'kind' | 'path'>, pathname: string): boolean {
  const path = route.path
  if (path === '/') return pathname === '/'
  if (route.kind === 'prefix') return pathname === path || pathname.startsWith(`${path}/`)
  return pathname === path
}

export interface CreateWebServerPortOptions {
  /** Mounts one normalized route on the host server; resolves to its disposer. */
  readonly mount?: (route: WebServerRoute) => Disposer
  /** Origin other parties dial; when omitted the port reports its own loopback address. */
  readonly origin?: () => string | null
  /** Host a loopback server for this port. Defaults to `true` unless `mount` is given. */
  readonly serve?: boolean
  readonly log?: { warn?: (message: string) => void }
}

export interface WebServerPortHandle extends WebServerPort {
  /** Mounted routes in registration order (diagnostics and tests). */
  readonly routes: readonly WebServerRoute[]
  /** Stops the loopback server, if this port owns one. */
  close(): Promise<void>
}

function pathnameOf(url: string | undefined): string {
  const raw = url && url.length > 0 ? url : '/'
  const cut = raw.split(/[?#]/, 1)[0] ?? '/'
  return cut.length > 0 ? cut : '/'
}

async function dispatch(
  route: WebServerRoute,
  req: WebServerRequestLike,
  res: WebServerResponseLike,
  log: { warn?: (message: string) => void },
): Promise<void> {
  try {
    await route.handler(req, res)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.warn?.(`web server route ${route.path} failed: ${message}`)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('internal error')
      return
    }
    try {
      res.end()
    } catch {
      // 连接已经断开
    }
  }
}

/**
 * Creates a `webServer` facet. Without `mount` the port listens on 127.0.0.1 (ephemeral port) and
 * serves the registered routes itself; with `mount` it hands each route to the host server and only
 * reports `origin`.
 */
export function createWebServerPort(options: CreateWebServerPortOptions = {}): WebServerPortHandle {
  const log = options.log ?? {}
  const routes: WebServerRoute[] = []
  const disposers = new Set<Disposer>()
  const serve = options.serve ?? options.mount === undefined
  let server: http.Server | null = null
  let listening: Promise<void> | null = null
  let closed = false

  const listen = (): Promise<void> => {
    if (!serve || listening) return listening ?? Promise.resolve()
    server = http.createServer((req, res) => {
      void handle(req, res)
    })
    listening = new Promise<void>((resolve, reject) => {
      server?.once('error', reject)
      server?.listen(0, '127.0.0.1', () => {
        server?.removeListener('error', reject)
        resolve()
      })
    }).catch((error: unknown) => {
      log.warn?.(`web server listen failed: ${error instanceof Error ? error.message : String(error)}`)
      server = null
      listening = null
      throw error
    })
    return listening
  }

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const pathname = pathnameOf(req.url)
    const route = routes.find((candidate) => routeMatchesPath(candidate, pathname))
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('not found')
      return
    }
    await dispatch(route, req, res, log)
  }

  return {
    get routes() {
      return Object.freeze([...routes])
    },
    register(route: WebServerRoute): Disposer {
      if (closed) fail('E_WEB_SERVER_ROUTE', 'web server port is closed')
      const normalized = normalizeWebServerRoute(route)
      if (routes.some((existing) => existing.kind === normalized.kind && existing.path === normalized.path))
        fail('E_REGISTRY_DUPLICATE', `web server route already registered: ${normalized.path}`)
      routes.push(normalized)
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        const index = routes.indexOf(normalized)
        if (index >= 0) routes.splice(index, 1)
        disposers.delete(release)
        if (routes.length === 0 && server) {
          const stopping = server
          server = null
          listening = null
          stopping.close()
        }
      }
      disposers.add(release)
      if (options.mount) {
        try {
          const dispose = options.mount(normalized)
          if (typeof dispose === 'function') {
            const mounted = dispose
            disposers.add(() => {
              try {
                mounted()
              } catch {
                // 宿主已释放
              }
            })
          }
        } catch (error) {
          release()
          throw error
        }
      } else {
        void listen().catch(() => {
          // 监听失败时 register 仍然成功，getOrigin 返回 null，状态里可读
        })
      }
      return release
    },
    getOrigin(): string | null {
      if (options.origin) return options.origin()
      const address = server?.address()
      if (!address || typeof address === 'string') return null
      const port = (address as AddressInfo).port
      return `http://127.0.0.1:${port}`
    },
    async close(): Promise<void> {
      closed = true
      for (const dispose of [...disposers]) dispose()
      const stopping = server
      server = null
      listening = null
      if (!stopping) return
      await new Promise<void>((resolve) => stopping.close(() => resolve()))
    },
  }
}
