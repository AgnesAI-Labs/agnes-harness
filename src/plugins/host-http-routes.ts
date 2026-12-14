/**
 * capability: hostHttpRoutes
 *
 * 能力名：hostHttpRoutes（对应源插件 dshmarket@1.88.1 使用的 ctx.webServer）
 *
 * 它做什么：让插件把处理函数注册到宿主自带的 HTTP 服务器上。宿主按 method + path 把请求转交进来，
 *   先执行宿主的准入检查（登录会话、trustedHosts、同源 POST 防护），通过后才进入插件处理函数，
 *   处理函数返回的状态码、头与内容由宿主写回。路由天然与宿主页面同源，插件不需要也不能自己监听端口。
 *
 * 源码里的调用形态：源插件在 apply() 中注册五条同源路由——
 *   ctx.webServer.register('/dsh-market/install', handler)
 *   ctx.webServer.register('/dsh-market/installed', handler)
 *   ctx.webServer.register('/dsh-market/update', handler)
 *   ctx.webServer.register('/dsh-market/uninstall', handler)
 *   ctx.webServer.register('/dsh-market/registry', handler)
 *   每个处理函数都假定准入已经完成，只处理业务（安装、列表、更新、卸载、目录）。
 *
 * 为什么现有插件面替代不了：AGH 的插件面只有客户端插槽与服务注册，没有把处理函数挂到宿主 HTTP
 *   服务器上的接口：插件拿不到宿主的监听端口，也无法复用宿主的登录与同源准入；插件自己监听端口
 *   会变成跨源访问，要求用户额外开放端口，并绕过宿主的准入边界。
 *
 * 摘要（中文）：解决插件无法在宿主 HTTP 服务器上提供同源接口的问题；新增按方法与路径注册路由、
 *   复用宿主准入检查并统一写回响应的能力。
 */

export const CAPABILITY = 'hostHttpRoutes' as const

export const CAPABILITY_SUMMARY_ZH =
  '解决插件无法在宿主 HTTP 服务器上提供同源接口的问题；新增按方法与路径注册路由、复用宿主准入检查并统一写回响应的能力。'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

export type HostHttpHeaders = Readonly<Record<string, string | string[] | undefined>>

export interface HostHttpAdmission {
  readonly admitted: boolean
  readonly reason?: string | undefined
  readonly sameOrigin?: boolean | undefined
  readonly loopback?: boolean | undefined
  readonly principal?: string | null | undefined
}

export interface HostHttpRequest {
  readonly method: HttpMethod
  readonly path: string
  readonly query: URLSearchParams
  readonly headers: HostHttpHeaders
  readonly admission: HostHttpAdmission
  readonly raw: unknown
  readonly signal?: AbortSignal | undefined
  text(): Promise<string>
  json(): Promise<unknown>
}

export interface HostHttpReply {
  readonly status?: number | undefined
  readonly headers?: Record<string, string> | undefined
  readonly json?: unknown
  readonly text?: string | undefined
  readonly body?: Uint8Array | string | null | undefined
}

export type HostHttpHandler = (
  request: HostHttpRequest,
) => HostHttpReply | void | Promise<HostHttpReply | void>

export interface HostHttpRouteOptions {
  readonly methods?: readonly HttpMethod[] | undefined
  /** 'host'（默认）要求宿主准入通过；'none' 只用于宿主自身已保护的诊断路由。 */
  readonly admission?: 'host' | 'none' | undefined
  readonly description?: string | undefined
}

export interface HostHttpAdmissionInput {
  readonly method: string
  readonly path: string
  readonly headers: HostHttpHeaders
  readonly raw?: unknown
}

export type HostHttpAdmissionCheck = (
  input: HostHttpAdmissionInput,
) => HostHttpAdmission | Promise<HostHttpAdmission>

export interface HostHttpDispatchInput {
  readonly method: string
  readonly path: string
  readonly query?: URLSearchParams | undefined
  readonly headers?: HostHttpHeaders | undefined
  readonly raw?: unknown
  readonly readBody?: (() => Promise<Uint8Array>) | undefined
  readonly signal?: AbortSignal | undefined
}

export type HostHttpDispatch = (input: HostHttpDispatchInput) => Promise<HostHttpReply>

export interface HostHttpRouteInfo {
  readonly pattern: string
  readonly prefix: boolean
  readonly methods: readonly HttpMethod[]
  readonly admission: 'host' | 'none'
  readonly description?: string | undefined
}

export interface HostHttpRoutesOptions {
  /** 宿主自己的准入检查：登录会话、trustedHosts、同源 POST 防护。 */
  readonly admit?: HostHttpAdmissionCheck | undefined
  /** 宿主把 dispatcher 挂到自己的 HTTP 服务器上，返回卸载函数。 */
  readonly mount?: ((dispatch: HostHttpDispatch) => () => void) | undefined
}

export type HostHttpRoutesErrorCode = 'duplicate-route' | 'invalid-path' | 'invalid-handler' | 'disposed'

export class HostHttpRoutesError extends Error {
  readonly code: HostHttpRoutesErrorCode

  constructor(code: HostHttpRoutesErrorCode, message: string) {
    super(message)
    this.name = 'HostHttpRoutesError'
    this.code = code
  }
}

const EMPTY_HEADERS: HostHttpHeaders = Object.freeze({})
const EMPTY_BODY = new Uint8Array(0)
const METHOD_ORDER: readonly HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

interface RouteEntry {
  readonly pattern: string
  readonly prefix: boolean
  readonly methods: ReadonlySet<HttpMethod>
  readonly admission: 'host' | 'none'
  readonly handler: HostHttpHandler
  readonly description?: string | undefined
}

function normalizeMethod(value: string): HttpMethod | null {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : ''
  for (const method of METHOD_ORDER) if (method === upper) return method
  return null
}

function normalizeMethods(methods?: readonly HttpMethod[]): ReadonlySet<HttpMethod> {
  const set = new Set<HttpMethod>()
  if (methods === undefined || methods.length === 0) {
    for (const method of METHOD_ORDER) set.add(method)
    return set
  }
  for (const method of methods) {
    if (METHOD_ORDER.indexOf(method) === -1) {
      throw new HostHttpRoutesError('invalid-path', 'unknown HTTP method: ' + String(method))
    }
    set.add(method)
  }
  return set
}

/** 去掉 query 与 hash，补上前导斜杠；不改写其余路径片段。 */
export function normalizePath(input: string): string {
  let value = typeof input === 'string' ? input.trim() : ''
  const query = value.indexOf('?')
  if (query !== -1) value = value.slice(0, query)
  const hash = value.indexOf('#')
  if (hash !== -1) value = value.slice(0, hash)
  if (!value.startsWith('/')) value = '/' + value
  return value
}

function parseQuery(rawPath: string): URLSearchParams {
  const at = typeof rawPath === 'string' ? rawPath.indexOf('?') : -1
  if (at === -1) return new URLSearchParams('')
  const hash = rawPath.indexOf('#')
  const tail = hash === -1 ? rawPath.slice(at + 1) : rawPath.slice(at + 1, hash)
  return new URLSearchParams(tail)
}

interface ParsedPattern {
  readonly pattern: string
  readonly prefix: boolean
}

function parsePattern(raw: string): ParsedPattern | null {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (value === '' || !value.startsWith('/')) return null
  if (value.includes('?') || value.includes('#')) return null
  for (const segment of value.split('/')) if (segment === '.' || segment === '..') return null
  let prefix = false
  if (value.endsWith('/*')) {
    prefix = true
    value = value.slice(0, -2)
  }
  if (prefix && value.endsWith('/')) value = value.slice(0, -1)
  if (value === '') value = '/'
  return { pattern: value, prefix }
}

function patternMatches(entry: RouteEntry, path: string): boolean {
  if (!entry.prefix) return path === entry.pattern
  if (entry.pattern === '/') return path.startsWith('/')
  return path === entry.pattern || path.startsWith(entry.pattern + '/')
}

function decodeBody(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ''
  return new TextDecoder().decode(bytes)
}

function normalizeReply(reply: HostHttpReply | void): HostHttpReply {
  if (reply === undefined || reply === null) return { status: 204 }
  const status =
    typeof reply.status === 'number' && reply.status >= 100 && reply.status <= 599 ? reply.status : 200
  return {
    status,
    headers: reply.headers,
    json: reply.json,
    text: reply.text,
    body: reply.body,
  }
}

/** 便捷构造：JSON 响应。 */
export function jsonReply(status: number, value: unknown, headers?: Record<string, string>): HostHttpReply {
  return headers === undefined ? { status, json: value } : { status, headers, json: value }
}

/** 同源路由注册表：插件 register，宿主 dispatch。 */
export class HostHttpRoutes {
  private readonly entries: RouteEntry[] = []
  private readonly admit: HostHttpAdmissionCheck | undefined
  private unmount: (() => void) | null = null
  private disposed = false

  constructor(options: HostHttpRoutesOptions = {}) {
    this.admit = options.admit
    if (options.mount !== undefined) {
      this.unmount = options.mount((input) => this.dispatch(input))
    }
  }

  /** 注册一条（或一簇）路由；返回注销函数。同一路径同一方法重复注册会抛错。 */
  register(
    path: string | readonly string[],
    handler: HostHttpHandler,
    options: HostHttpRouteOptions = {},
  ): () => void {
    if (this.disposed) throw new HostHttpRoutesError('disposed', 'the host HTTP route table is disposed')
    if (typeof handler !== 'function') {
      throw new HostHttpRoutesError('invalid-handler', 'a route handler must be a function')
    }
    const patterns = typeof path === 'string' ? [path] : [...path]
    if (patterns.length === 0) {
      throw new HostHttpRoutesError('invalid-path', 'at least one route path is required')
    }
    const methods = normalizeMethods(options.methods)
    const admission = options.admission ?? 'host'
    const created: RouteEntry[] = []
    for (const raw of patterns) {
      const parsed = parsePattern(raw)
      if (parsed === null) throw new HostHttpRoutesError('invalid-path', 'not a route path: ' + String(raw))
      if (this.findConflict(parsed, methods) !== null) {
        throw new HostHttpRoutesError('duplicate-route', 'route already registered: ' + String(raw))
      }
      created.push({
        pattern: parsed.pattern,
        prefix: parsed.prefix,
        methods,
        admission,
        handler,
        description: options.description,
      })
    }
    this.entries.push(...created)
    let active = true
    return () => {
      if (!active) return
      active = false
      for (const entry of created) {
        const at = this.entries.indexOf(entry)
        if (at !== -1) this.entries.splice(at, 1)
      }
    }
  }

  /** 宿主的 HTTP 服务器把每个请求交给这里；返回的回复由宿主写回。 */
  async dispatch(input: HostHttpDispatchInput): Promise<HostHttpReply> {
    const method = normalizeMethod(input.method)
    if (method === null) {
      return { status: 405, json: { error: 'unsupported method', method: String(input.method) } }
    }
    const path = normalizePath(input.path)
    const entry = this.match(method, path)
    if (entry === null) return { status: 404, json: { error: 'not found', path } }
    const headers = input.headers ?? EMPTY_HEADERS
    const admission =
      entry.admission === 'host'
        ? await this.checkAdmission(method, path, headers, input.raw)
        : ({ admitted: true } as HostHttpAdmission)
    if (!admission.admitted) {
      const status = admission.reason === 'unauthenticated' ? 401 : 403
      return { status, json: { error: admission.reason ?? 'forbidden' } }
    }
    const read = input.readBody ?? (async (): Promise<Uint8Array> => EMPTY_BODY)
    let cached: Promise<string> | null = null
    const text = (): Promise<string> => {
      if (cached === null) cached = read().then(decodeBody)
      return cached
    }
    const request: HostHttpRequest = {
      method,
      path,
      query: input.query ?? parseQuery(input.path),
      headers,
      admission,
      raw: input.raw,
      signal: input.signal,
      text,
      json: async (): Promise<unknown> => {
        const raw = await text()
        return raw.trim() === '' ? undefined : JSON.parse(raw)
      },
    }
    try {
      const reply = normalizeReply(await entry.handler(request))
      if (method !== 'HEAD') return reply
      return { status: reply.status, headers: reply.headers }
    } catch (error) {
      return {
        status: 500,
        json: { error: error instanceof Error ? error.message : String(error) },
      }
    }
  }

  /** 当前注册的路由，供宿主的诊断页展示。 */
  routes(): readonly HostHttpRouteInfo[] {
    return this.entries.map((entry) => ({
      pattern: entry.pattern,
      prefix: entry.prefix,
      methods: [...entry.methods],
      admission: entry.admission,
      description: entry.description,
    }))
  }

  /** 卸载宿主挂载并清空路由表。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.entries.length = 0
    if (this.unmount !== null) {
      const unmount = this.unmount
      this.unmount = null
      unmount()
    }
  }

  private findConflict(parsed: ParsedPattern, methods: ReadonlySet<HttpMethod>): RouteEntry | null {
    for (const entry of this.entries) {
      if (entry.pattern !== parsed.pattern || entry.prefix !== parsed.prefix) continue
      for (const method of methods) if (entry.methods.has(method)) return entry
    }
    return null
  }

  private match(method: HttpMethod, path: string): RouteEntry | null {
    for (const entry of this.entries) {
      const accepts = entry.methods.has(method) || (method === 'HEAD' && entry.methods.has('GET'))
      if (!accepts) continue
      if (patternMatches(entry, path)) return entry
    }
    return null
  }

  private async checkAdmission(
    method: HttpMethod,
    path: string,
    headers: HostHttpHeaders,
    raw: unknown,
  ): Promise<HostHttpAdmission> {
    if (this.admit === undefined) {
      // 宿主未提供准入检查时不做假保护：调用方必须自己传入 admit。
      return { admitted: true }
    }
    try {
      return await this.admit({ method, path, headers, raw })
    } catch (error) {
      return {
        admitted: false,
        reason: 'admission-failed: ' + (error instanceof Error ? error.message : String(error)),
      }
    }
  }
}

export function createHostHttpRoutes(options: HostHttpRoutesOptions = {}): HostHttpRoutes {
  return new HostHttpRoutes(options)
}
