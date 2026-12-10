/**
 * capability: tool:mcp_probe
 *
 * 能力名
 *   tool:mcp_probe
 *
 * 它做什么
 *   对 profile 中已配置的某个 MCP 服务执行一次 Streamable HTTP 连通性探测：
 *   发送 JSON-RPC initialize，记录 HTTP 状态、耗时、协商出的协议版本、服务端
 *   自报信息以及是否返回 Mcp-Session-Id；成功后再尽力发送
 *   notifications/initialized。网络与协议错误一律归一化为结构化结果返回，
 *   不向上抛异常。返回前对 URL 的 userinfo 与查询串、Authorization/Bearer/Cookie
 *   等文本做脱敏，不返回任何请求头的值。
 *
 * 源码里的调用形态
 *   export function apply(ctx, config) {
 *     ctx.tools.register({
 *       name: 'mcp_probe',
 *       description: '……',
 *       inputSchema: mcpProbeInputSchema, // JSON Schema
 *       run: (input) => probeStreamableHttp(endpoint, options),
 *     })
 *   }
 *   模型侧调用形态：mcp_probe({ server: 'github', timeoutMs: 5000 })
 *
 * 为什么现有插件面替代不了
 *   ctx.tools.register 只解决「怎么注册一个工具」，不提供被探测服务的端点
 *   与凭据。MCP server 行由 profile 的 mcp-client 配置持有，headers/env 的值按
 *   安全边界只留在宿主侧；社区插件既读不到其他插件的配置行，也不应持有这些
 *   密钥。缺少 base 提供的 mcp_probe，插件只能凭自身配置拼 URL，无法对
 *   profile 中真正生效的服务做带凭据的探测。
 *
 * summary（中文）
 *   为 Harness 增加按服务名探测已配置 MCP 端点（Streamable HTTP）连通性的
 *   基础工具，解决社区插件拿不到宿主侧端点与凭据、无法做真实探测的问题。
 */

export const CAPABILITY = 'tool:mcp_probe' as const
export const TOOL_NAME = 'mcp_probe' as const

/** cordis 插件约定：本模块只依赖工具注册面。 */
export const name = 'agh-tool-mcp-probe'
export const inject = ['tools'] as const

export interface JsonSchemaObject {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
}

/** 注册端可原样交给 ctx.tools.register；若注册端要求 schemastery/zod，可在 apply 内转换。 */
export const mcpProbeInputSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    server: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: '已配置的 MCP 服务名（mcp-client 行的 serverName）',
    },
    timeoutMs: {
      type: 'integer',
      minimum: 100,
      maximum: 120000,
      description: '本次探测的超时时间（毫秒），缺省取宿主配置',
    },
  },
  required: ['server'],
  additionalProperties: false,
}

export interface McpProbeInput {
  server: string
  timeoutMs?: number
}

export function parseMcpProbeInput(raw: unknown): McpProbeInput {
  if (raw === null || typeof raw !== 'object') {
    throw new TypeError('mcp_probe 需要一个对象参数')
  }
  const value = raw as Record<string, unknown>
  if (typeof value.server !== 'string' || value.server.trim() === '') {
    throw new TypeError('mcp_probe 需要非空的 server 字符串')
  }
  const input: McpProbeInput = { server: value.server.trim() }
  if (value.timeoutMs !== undefined) {
    if (
      typeof value.timeoutMs !== 'number' ||
      !Number.isInteger(value.timeoutMs) ||
      value.timeoutMs < 100 ||
      value.timeoutMs > 120000
    ) {
      throw new TypeError('timeoutMs 必须是 100 到 120000 之间的整数')
    }
    input.timeoutMs = value.timeoutMs
  }
  return input
}

export type McpTransport = 'stdio' | 'streamable-http' | 'sse' | (string & {})

/** 宿主侧的 MCP 服务端点描述；headers 含密钥，只允许在探测请求内部使用。 */
export interface McpServerEndpoint {
  server: string
  transport: McpTransport
  url?: string
  headers?: Record<string, string>
}

/** 由 Harness 的 mcp-client 配置行提供，社区插件无法直接构造。 */
export interface McpEndpointSource {
  get(server: string): McpServerEndpoint | undefined
  list(): string[]
}

export interface McpProbeOptions {
  /** 单次探测的默认超时（毫秒） */
  defaultTimeoutMs?: number
  /** 允许的最大超时（毫秒），同时是模型传参的上限 */
  maxTimeoutMs?: number
  /** 本次调用的显式超时（优先于 defaultTimeoutMs） */
  timeoutMs?: number
  /** 探测请求的 User-Agent，便于服务端识别来源 */
  userAgent?: string
  /** 端点来源覆盖；缺省使用 ctx.mcpEndpoints */
  endpoints?: McpEndpointSource
}

export type McpProbeErrorKind =
  | 'unknown-server'
  | 'unsupported-transport'
  | 'invalid-endpoint'
  | 'timeout'
  | 'dns'
  | 'refused'
  | 'tls'
  | 'network'
  | 'http-error'
  | 'invalid-response'
  | 'unknown'

export interface McpProbeError {
  kind: McpProbeErrorKind
  message: string
}

export interface McpProbeResult {
  capability: typeof CAPABILITY
  server: string
  /** 脱敏后的端点地址 */
  target: string
  reachable: boolean
  ok: boolean
  status: number | null
  latencyMs: number
  protocolVersion: string | null
  serverInfo: { name: string; version: string | null } | null
  session: boolean
  authRequired: boolean
  error: McpProbeError | null
  checkedAt: string
}

const HTTP_TRANSPORTS = new Set([
  'streamable-http',
  'streamable_http',
  'http',
  'https',
  'sse',
  'jsonrpc-http',
])

/** 去掉 URL 中的 userinfo、查询串与 fragment，避免凭据进入结果。 */
export function stripUrlSecrets(raw: string): string {
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return raw.replace(/\/\/[^/@\s]*@/g, '//').replace(/[?#].*$/, '')
  }
}

/** 对错误文本与头值形态的片段做统一脱敏。 */
export function scrubText(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/([?&](?:token|key|secret|password|sig|signature|access_token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(authorization|proxy-authorization|x-api-key|api-key|cookie)\s*:\s*[^\r\n]+/gi, '$1: [redacted]')
    .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
}

function resolveTimeout(options: McpProbeOptions): number {
  const max = Math.max(options.maxTimeoutMs ?? 60_000, 100)
  const wanted = options.timeoutMs ?? options.defaultTimeoutMs ?? 10_000
  return Math.min(Math.max(Math.trunc(wanted), 100), max)
}

function emptyResult(server: string): McpProbeResult {
  return {
    capability: CAPABILITY,
    server,
    target: '',
    reachable: false,
    ok: false,
    status: null,
    latencyMs: 0,
    protocolVersion: null,
    serverInfo: null,
    session: false,
    authRequired: false,
    error: null,
    checkedAt: new Date().toISOString(),
  }
}

function classifyError(error: unknown): McpProbeError {
  const message = error instanceof Error ? error.message : String(error)
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  const causeCode = String((error as { cause?: { code?: unknown } } | null)?.cause?.code ?? '')
  const codeText = code || causeCode
  if (
    (error instanceof Error && (error.name === 'AbortError' || error.message === 'probe-timeout')) ||
    /aborted|timeout/i.test(message)
  ) {
    return { kind: 'timeout', message: '探测在超时时间内未完成' }
  }
  if (codeText === 'ENOTFOUND' || codeText === 'EAI_AGAIN') {
    return { kind: 'dns', message: 'MCP 端点域名解析失败' }
  }
  if (codeText === 'ECONNREFUSED') {
    return { kind: 'refused', message: 'MCP 端点拒绝连接' }
  }
  if (
    codeText === 'CERT_HAS_EXPIRED' ||
    codeText === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    codeText.startsWith('ERR_TLS') ||
    codeText.startsWith('ERR_SSL')
  ) {
    return { kind: 'tls', message: 'TLS 握手失败' }
  }
  if (codeText) {
    return { kind: 'network', message: scrubText(message || codeText) }
  }
  return { kind: 'unknown', message: scrubText(message) }
}

interface JsonRpcEnvelope {
  result?: unknown
  error?: { code?: unknown; message?: unknown }
}

async function readJsonRpcBody(response: Response): Promise<JsonRpcEnvelope> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const text = await response.text()
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
    for (const line of dataLines) {
      try {
        return JSON.parse(line) as JsonRpcEnvelope
      } catch {
        // 跳过无法解析的 SSE 事件，继续找下一条
      }
    }
    throw new Error('event-stream 中没有可解析的 JSON-RPC 数据')
  }
  const trimmed = text.trim()
  if (!trimmed) throw new Error('响应体为空')
  return JSON.parse(trimmed) as JsonRpcEnvelope
}

async function sendInitialized(
  url: URL,
  sessionId: string | null,
  headers: Record<string, string> | undefined,
  userAgent: string | undefined,
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  try {
    const response = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        ...(userAgent ? { 'user-agent': userAgent } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    await response.body?.cancel().catch(() => {})
  } catch {
    // 通知是尽力而为，失败不影响探测结论
  } finally {
    clearTimeout(timer)
  }
}

/** 对单个服务执行一次 Streamable HTTP 探测；所有失败都以结果对象返回。 */
export async function probeStreamableHttp(
  endpoint: McpServerEndpoint,
  options: McpProbeOptions = {},
): Promise<McpProbeResult> {
  const base = emptyResult(endpoint.server)
  base.target = endpoint.url ? stripUrlSecrets(endpoint.url) : ''

  if (!endpoint.url) {
    return { ...base, error: { kind: 'invalid-endpoint', message: '该服务没有 HTTP 端点，无法进行 Streamable HTTP 探测' } }
  }
  if (!HTTP_TRANSPORTS.has(String(endpoint.transport).toLowerCase())) {
    return {
      ...base,
      error: { kind: 'unsupported-transport', message: `transport=${String(endpoint.transport)} 不是 HTTP 类传输` },
    }
  }
  let url: URL
  try {
    url = new URL(endpoint.url)
  } catch {
    return { ...base, error: { kind: 'invalid-endpoint', message: '端点地址不是合法的 URL' } }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ...base, error: { kind: 'invalid-endpoint', message: `不支持的协议：${url.protocol}` } }
  }

  const timeoutMs = resolveTimeout(options)
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('probe-timeout')), timeoutMs)

  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(options.userAgent ? { 'user-agent': options.userAgent } : {}),
        ...endpoint.headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'agh-mcp-probe', version: '1.0.0' },
        },
      }),
    })
    const latencyMs = Date.now() - started
    const sessionId = response.headers.get('mcp-session-id')

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {})
      return {
        ...base,
        reachable: true,
        status: response.status,
        latencyMs,
        session: Boolean(sessionId),
        authRequired: true,
        error: { kind: 'http-error', message: '端点要求鉴权，未返回可用会话' },
      }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return {
        ...base,
        reachable: true,
        status: response.status,
        latencyMs,
        session: Boolean(sessionId),
        error: { kind: 'http-error', message: `端点返回 HTTP ${response.status}` },
      }
    }

    let payload: JsonRpcEnvelope
    try {
      payload = await readJsonRpcBody(response)
    } catch (error) {
      return {
        ...base,
        reachable: true,
        status: response.status,
        latencyMs,
        session: Boolean(sessionId),
        error: { kind: 'invalid-response', message: scrubText(error instanceof Error ? error.message : String(error)) },
      }
    }
    if (payload.error) {
      const errMessage = typeof payload.error.message === 'string' ? payload.error.message : '未提供错误信息'
      const errCode = payload.error.code !== undefined ? String(payload.error.code) : '未知'
      return {
        ...base,
        reachable: true,
        status: response.status,
        latencyMs,
        session: Boolean(sessionId),
        error: { kind: 'invalid-response', message: scrubText(`JSON-RPC 错误 ${errCode}: ${errMessage}`) },
      }
    }

    const result = (payload.result ?? {}) as Record<string, unknown>
    const protocolVersion = typeof result.protocolVersion === 'string' ? result.protocolVersion : null
    const rawInfo = result.serverInfo as { name?: unknown; version?: unknown } | undefined
    const serverInfo =
      rawInfo && typeof rawInfo.name === 'string'
        ? {
            name: scrubText(rawInfo.name),
            version: typeof rawInfo.version === 'string' ? scrubText(rawInfo.version) : null,
          }
        : null

    void sendInitialized(url, sessionId, endpoint.headers, options.userAgent)

    return {
      ...base,
      reachable: true,
      ok: true,
      status: response.status,
      latencyMs,
      protocolVersion,
      serverInfo,
      session: Boolean(sessionId),
    }
  } catch (error) {
    return { ...base, latencyMs: Date.now() - started, error: classifyError(error) }
  } finally {
    clearTimeout(timer)
  }
}

export interface McpProbeToolDefinition {
  name: typeof TOOL_NAME
  description: string
  inputSchema: JsonSchemaObject
  run(input: McpProbeInput): Promise<McpProbeResult>
}

export interface ToolRegistry {
  register(definition: McpProbeToolDefinition): unknown
}

export interface McpProbePluginContext {
  tools: ToolRegistry
  mcpEndpoints?: McpEndpointSource
}

export function createMcpProbeTool(deps: { endpoints: McpEndpointSource; options?: McpProbeOptions }): McpProbeToolDefinition {
  const { endpoints, options = {} } = deps
  return {
    name: TOOL_NAME,
    description:
      '对已在 profile 中配置的 MCP 服务发起一次 Streamable HTTP 连通性探测（JSON-RPC initialize）。' +
      '只返回脱敏后的状态、耗时、协议版本与会话是否存在，不返回请求头或凭据。',
    inputSchema: mcpProbeInputSchema,
    async run(raw) {
      const input = parseMcpProbeInput(raw)
      const endpoint = endpoints.get(input.server)
      if (!endpoint) {
        const known = endpoints.list()
        return {
          ...emptyResult(input.server),
          error: {
            kind: 'unknown-server',
            message: `未找到名为 ${input.server} 的 MCP 服务（已配置: ${known.length > 0 ? known.join(', ') : '无'}）`,
          },
        }
      }
      return probeStreamableHttp(endpoint, { ...options, timeoutMs: input.timeoutMs }
      )
    },
  }
}

/** cordis 入口：把 mcp_probe 注册进 ctx.tools。 */
export function apply(
  ctx: McpProbePluginContext,
  config: McpProbeOptions = {},
): unknown {
  const endpoints: McpEndpointSource =
    config.endpoints ??
    ctx.mcpEndpoints ?? {
      get: () => undefined,
      list: () => [],
    }
  return ctx.tools.register(createMcpProbeTool({ endpoints, options: config }))
}
