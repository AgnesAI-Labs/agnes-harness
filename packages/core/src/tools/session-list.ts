/**
 * tool:session.list —— AGH Harness 底座能力（capability）
 *
 * 1. 能力名：tool:session.list
 * 2. 做什么：按工作区分页读取会话列表，返回标题、工作区、更新时间、运行状态，
 *    并带上 DSH 侧的三列事实：归档标记、置顶标记、会话在该工作区里的排序位次。
 *    只读元数据：不启动会话、不运行模型、不生成进度、不改动事项和会话内容。
 * 3. 源码里的调用形态：
 *      const page = await ctx.tools.call('session.list', {
 *        workspaceId: 'ws_1',
 *        includeArchived: true,
 *        limit: 50,
 *        cursor: previous?.nextCursor,
 *      })
 *      // page.sessions: [{ id, title, workspaceId, updatedAt, status, pinned, archived, order }]
 *      // page.nextCursor: 下一页游标；没有更多时为 undefined
 *    本文件把它注册到工具面：ctx.tools.register(sessionListTool)
 * 4. 为什么现有插件面替代不了：现有工具面只有按会话 id 打开单个会话的入口，
 *    既没有「列出」这一读法，也读不到归档、置顶和工作区内顺序；插件自己拼列表只能逐个 id 探测，
 *    排不出 DSH 的顺序，也分不清哪些会话已被归档，刷新后会把归档会话重新显示成活跃会话。
 *    置顶与归档的写入在 tool:session.pin、tool:session.archive，本文件只读。
 */

export const capability = 'tool:session.list'

export type SessionStatus = 'idle' | 'working' | 'blocked'

export interface SessionListItem {
  id: string
  title: string
  workspaceId: string
  updatedAt: string
  status: SessionStatus
  pinned: boolean
  archived: boolean
  order: number
}

export interface SessionListInput {
  workspaceId?: string
  includeArchived?: boolean
  limit?: number
  cursor?: string
}

export interface SessionListPage {
  sessions: SessionListItem[]
  nextCursor?: string
}

export interface SessionListQuery {
  workspaceId?: string
  includeArchived: boolean
  limit: number
  cursor?: string
}

export interface SessionListSource {
  /** 只读分页：按 includeArchived 过滤，按会话在工作区里的顺序返回；不得启动会话。 */
  listSessions(query: SessionListQuery): Promise<{ items: SessionListItem[]; nextCursor?: string }>
}

export interface SessionListHost {
  sessions: SessionListSource
}

export interface SessionListTool {
  name: 'session.list'
  description: string
  inputSchema: Record<string, unknown>
  handler(input: SessionListInput, host: SessionListHost): Promise<SessionListPage>
}

export const DEFAULT_SESSION_LIST_LIMIT = 50
export const MAX_SESSION_LIST_LIMIT = 200

function invalidInput(message: string): Error {
  return Object.assign(new Error(`session.list: ${message}`), { code: 'invalid_input' })
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function normalizeLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_SESSION_LIST_LIMIT
  const limit = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(limit)) throw invalidInput('limit 必须是数字')
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_SESSION_LIST_LIMIT)
}

export const sessionListTool: SessionListTool = {
  name: 'session.list',
  description: 'List sessions with archive flag, pin flag and per-workspace order. Read-only and cursor paged.',
  inputSchema: {
    type: 'object',
    properties: {
      workspaceId: { type: 'string', description: '只列出这个工作区里的会话；省略表示全部工作区' },
      includeArchived: { type: 'boolean', default: false, description: '是否连已归档会话一起返回' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SESSION_LIST_LIMIT,
        default: DEFAULT_SESSION_LIST_LIMIT,
      },
      cursor: { type: 'string', description: '上一页返回的 nextCursor' },
    },
    additionalProperties: false,
  },
  async handler(input, host) {
    const page = await host.sessions.listSessions({
      workspaceId: normalizeOptionalString(input?.workspaceId),
      includeArchived: input?.includeArchived === true,
      limit: normalizeLimit(input?.limit),
      cursor: normalizeOptionalString(input?.cursor),
    })
    return page.nextCursor ? { sessions: page.items, nextCursor: page.nextCursor } : { sessions: page.items }
  },
}

export function registerSessionList(
  ctx: SessionListHost & { tools: { register(tool: SessionListTool): void } },
): void {
  ctx.tools.register(sessionListTool)
}

export default registerSessionList
