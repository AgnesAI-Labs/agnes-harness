/**
 * capability: tool:mcp_status
 *
 * 能力名
 *   tool:mcp_status
 *
 * 它做什么
 *   以只读方式读取 Harness 内 MCP 客户端的运行状态快照，按服务输出：传输方式、
 *   脱敏后的目标地址、工具数量、连接状态、状态来源、最近错误（脱敏并截断）、
 *   重连次数与观测时间；可选 server 参数只返回单个服务。读不到的字段一律返回
 *   null / unknown，statusSource 标为 derived，不伪造连接状态，也不返回任何
 *   请求头、env 值或凭据。
 *
 * 源码里的调用形态
 *   export function apply(ctx, config) {
 *     ctx.tools.register({
 *       name: 'mcp_status',
 *       description: '……',
 *       inputSchema: mcpStatusInputSchema, // JSON Schema
 *       run: (input) => readMcpStatus(ctx.mcpStatus, input),
 *     })
 *   }
 *   模型侧调用形态：mcp_status() 或 mcp_status({ server: 'github' })
 *
 * 为什么现有插件面替代不了
 *   ctx.tools.register 只给注册机制，不提供 MCP 客户端的运行事实。mcp/status
 *   事件与 mcpStatus 查询服务属于 Harness 内部 seam，未导出给插件 API；社区
 *   插件既不能订阅其他包的事件，也拿不到客户端实例，因而没有受支持的途径获得
 *   逐服务的连接状态、重连次数、脱敏工具清单与最近错误。缺少 base 提供的
 *   mcp_status，插件只能显示 unknown，无法提供真实面板。
 *
 * summary（中文）
 *   为 Harness 增加只读、脱敏的 MCP 服务状态查询工具，解决社区插件无法
 *   读取宿主侧 mcp/status 事实、只能显示未知状态的问题。
 */

export const CAPABILITY = 'tool:mcp_status' as const
export const TOOL_NAME = 'mcp_status' as const

/** cordis 插件约定：本模块只依赖工具注册面与 MCP 状态源。 */
export const name = 'agh-tool-mcp-status'
export const inject = ['tools'] as const

export interface JsonSchemaObject {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
}

/** 注册端可原样交给 ctx.tools.register；若注册端要求 schemastery/zod，可在 apply 内转换。 */
export const mcpStatusInputSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    server: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: '只查询该 MCP 服务；缺省返回全部已配置服务',
    },
  },
  additionalProperties: false,
}

export interface McpStatusInput {
  server?: string
}

export function parseMcpStatusInput(raw: unknown): McpStatusInput {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object') {
    throw new TypeError('mcp_status 需要对象参数或省略参数')
  }
  const value = raw as Record<string, unknown>
  const input: McpStatusInput = {}
  if (value.server !== undefined) {
    if (typeof value.server !== 'string' || value.server.trim() === '') {
      throw new TypeError('server 必须是非空字符串')
    }
    input.server = value.server.trim()
  }
  return input
}

export type McpConnectionStatus = 'connected' | 'connecting' | 'disconnected' | 'error' | 'unknown'

/** 单服务的状态行；未观测字段用 null / unknown 表达，与面板口径一致。 */
export interface McpServerStatusRow {
  server: string
  transport: string
  target: string
  toolCount: number | null
  status: McpConnectionStatus
  statusSource: 'upstream' | 'derived'
  lastError: string | null
  reconnectCount: number | null
  observedAt: string | null
}

/** 由 Harness 的 mcp-client 状态 seam 提供，社区插件无法直接实现。 */
export interface McpStatusSource {
  snapshot(): Promise<ReadonlyArray<McpServerStatusRow>>
  get?(server: string): Promise<McpServerStatusRow | undefined>
}

export type McpStatusErrorKind = 'unknown-server' | 'status-seam-unavailable'

export interface McpStatusError {
  kind: McpStatusErrorKind
  message: string
}

export interface McpStatusResult {
  capability: typeof CAPABILITY
  available: boolean
  generatedAt: string
  servers: McpServerStatusRow[]
  error: McpStatusError | null
}

const STATUS_VALUES = new Set<McpConnectionStatus>([
  'connected',
  'connecting',
  'disconnected',
  'error',
  'unknown',
])

const MAX_ERROR_CHARS = 500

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

/** 对错误文本做统一脱敏，避免 header 值、bearer token 与查询串凭据外泄。 */
export function scrubText(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/([?&](?:token|key|secret|password|sig|signature|access_token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(authorization|proxy-authorization|x-api-key|api-key|cookie)\s*:\s*[^\r\n]+/gi, '$1: [redacted]')
    .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
}

/** 把上游原始行归一化为诚实、脱敏的输出行。 */
export function normalizeRow(row: McpServerStatusRow): McpServerStatusRow {
  const status = STATUS_VALUES.has(row.status) ? row.status : 'unknown'
  const toolCount =
    typeof row.toolCount === 'number' && Number.isFinite(row.toolCount) && row.toolCount >= 0 ? row.toolCount : null
  const reconnectCount =
    typeof row.reconnectCount === 'number' && Number.isFinite(row.reconnectCount) && row.reconnectCount >= 0
      ? row.reconnectCount
      : null
  return {
    server: row.server,
    transport: row.transport ? scrubText(String(row.transport)) : 'unknown',
    target: row.target ? stripUrlSecrets(String(row.target)) : '',
    toolCount,
    status,
    statusSource: row.statusSource === 'upstream' ? 'upstream' : 'derived',
    lastError: row.lastError ? scrubText(String(row.lastError)).slice(0, MAX_ERROR_CHARS) : null,
    reconnectCount,
    observedAt: typeof row.observedAt === 'string' ? row.observedAt : null,
  }
}

/** 读取状态快照；状态源缺失或读取失败时诚实降级，绝不伪造 connected。 */
export async function readMcpStatus(
  source: McpStatusSource | undefined,
  input: McpStatusInput = {},
): Promise<McpStatusResult> {
  const generatedAt = new Date().toISOString()
  if (!source) {
    return {
      capability: CAPABILITY,
      available: false,
      generatedAt,
      servers: [],
      error: { kind: 'status-seam-unavailable', message: 'Harness 未提供 MCP 状态源，无法读取连接状态' },
    }
  }
  try {
    if (input.server) {
      const row = source.get
        ? await source.get(input.server)
        : (await source.snapshot()).find((item) => item.server === input.server)
      if (!row) {
        return {
          capability: CAPABILITY,
          available: true,
          generatedAt,
          servers: [],
          error: { kind: 'unknown-server', message: `未找到名为 ${input.server} 的 MCP 服务` },
        }
      }
      return { capability: CAPABILITY, available: true, generatedAt, servers: [normalizeRow(row)], error: null }
    }
    const rows = await source.snapshot()
    return {
      capability: CAPABILITY,
      available: true,
      generatedAt,
      servers: rows.map(normalizeRow),
      error: null,
    }
  } catch (error) {
    return {
      capability: CAPABILITY,
      available: false,
      generatedAt,
      servers: [],
      error: {
        kind: 'status-seam-unavailable',
        message: scrubText(error instanceof Error ? error.message : String(error)),
      },
    }
  }
}

export interface McpStatusToolDefinition {
  name: typeof TOOL_NAME
  description: string
  inputSchema: JsonSchemaObject
  run(input: McpStatusInput): Promise<McpStatusResult>
}

export interface ToolRegistry {
  register(definition: McpStatusToolDefinition): unknown
}

export interface McpStatusPluginContext {
  tools: ToolRegistry
  mcpStatus?: McpStatusSource
}

export function createMcpStatusTool(deps: { source?: McpStatusSource }): McpStatusToolDefinition {
  const { source } = deps
  return {
    name: TOOL_NAME,
    description:
      '只读查询 MCP 客户端逐服务的运行状态：传输方式、脱敏目标、工具数量、连接状态、' +
      '最近错误与重连次数。未观测字段返回 null/unknown，statusSource 标记来源，不伪造连接状态。',
    inputSchema: mcpStatusInputSchema,
    async run(raw) {
      const input = parseMcpStatusInput(raw)
      return readMcpStatus(source, input)
    },
  }
}

/** cordis 入口：把 mcp_status 注册进 ctx.tools。 */
export function apply(
  ctx: McpStatusPluginContext,
  config: { source?: McpStatusSource } = {},
): unknown {
  const source = config.source ?? ctx.mcpStatus
  return ctx.tools.register(createMcpStatusTool({ source }))
}
