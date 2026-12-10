/**
 * tool:session.archive —— AGH Harness 底座能力（capability）
 *
 * 1. 能力名：tool:session.archive
 * 2. 做什么：把会话归档或取消归档（对应 DSH 的 workspace/archiveSession 与取消归档），
 *    写的是 DSH 自己保存的归档标记；已经是目标状态时不写，直接回 changed: false。
 *    会话有任务在运行时拒绝归档，并且不提供「停止运行中的工作」选项：本能力永远不停止工作。
 *    写完回读一次，与期望不一致就报错。
 * 3. 源码里的调用形态：
 *      await ctx.tools.call('session.archive', { sessionId, archived: true })
 *      // → { sessionId, archived: true, changed: true }
 *      // 有任务在跑时抛 { code: 'session_busy' }，需要在电脑上确认后再归档
 *    本文件把它注册到工具面：ctx.tools.register(sessionArchiveTool)
 * 4. 为什么现有插件面替代不了：DSH 没有删除会话的接口，归档是把会话移出活跃列表的唯一状态变更，
 *    而它是 DSH 侧的持久化写入，现有插件面没有任何写会话状态的入口；插件在客户端做过滤只是本地把
 *    会话藏起来，刷新一次就回来，别的客户端也照样显示成活跃会话。运行中拒绝也是 DSH 的规则，
 *    插件无法在不停掉工作的前提下绕开它。
 */

export const capability = 'tool:session.archive'

export type SessionStatus = 'idle' | 'working' | 'blocked'

export interface SessionFlags {
  pinned: boolean
  archived: boolean
  status: SessionStatus
}

export interface SessionArchiveInput {
  sessionId: string
  archived: boolean
}

export interface SessionArchiveResult {
  sessionId: string
  archived: boolean
  changed: boolean
}

export interface SessionArchiveSource {
  /** 读归档、置顶标记与运行状态；只读，不打开会话。 */
  readSessionFlags(sessionId: string): Promise<SessionFlags | undefined>
  /** true 归档，false 取消归档；实现对应 DSH 的 workspace/archiveSession 与取消归档。 */
  setSessionArchived(sessionId: string, archived: boolean): Promise<void>
}

export interface SessionArchiveHost {
  sessions: SessionArchiveSource
}

export interface SessionArchiveTool {
  name: 'session.archive'
  description: string
  inputSchema: Record<string, unknown>
  handler(input: SessionArchiveInput, host: SessionArchiveHost): Promise<SessionArchiveResult>
}

function invalidInput(message: string): Error {
  return Object.assign(new Error(`session.archive: ${message}`), { code: 'invalid_input' })
}

function notFound(sessionId: string): Error {
  return Object.assign(new Error(`session.archive: 找不到会话 ${sessionId}`), { code: 'session_not_found' })
}

function busy(): Error {
  return Object.assign(
    new Error('session.archive: 该会话有任务在运行，DSH 会拒绝归档；本能力不提供停止运行中工作的选项，请先在电脑上确认'),
    { code: 'session_busy' },
  )
}

function unconfirmed(expected: boolean, actual: boolean): Error {
  return Object.assign(new Error(`session.archive: 归档状态未生效：期望 ${expected}，实际 ${actual}`), {
    code: 'session_archive_unconfirmed',
  })
}

function normalizeSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidInput('sessionId 必须是非空字符串')
  return value.trim()
}

export const sessionArchiveTool: SessionArchiveTool = {
  name: 'session.archive',
  description:
    'Archive or unarchive one session and confirm by reading the flag back. Refuses while work is running; it never stops running work.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: '会话 id' },
      archived: { type: 'boolean', description: 'true 归档，false 取消归档' },
    },
    required: ['sessionId', 'archived'],
    additionalProperties: false,
  },
  async handler(input, host) {
    const sessionId = normalizeSessionId(input?.sessionId)
    if (typeof input?.archived !== 'boolean') throw invalidInput('archived 必须是布尔值')
    const before = await host.sessions.readSessionFlags(sessionId)
    if (!before) throw notFound(sessionId)
    if (before.archived === input.archived) {
      return { sessionId, archived: before.archived, changed: false }
    }
    if (input.archived && before.status === 'working') throw busy()
    await host.sessions.setSessionArchived(sessionId, input.archived)
    const after = await host.sessions.readSessionFlags(sessionId)
    if (!after) throw notFound(sessionId)
    if (after.archived !== input.archived) throw unconfirmed(input.archived, after.archived)
    return { sessionId, archived: after.archived, changed: true }
  },
}

export function registerSessionArchive(
  ctx: SessionArchiveHost & { tools: { register(tool: SessionArchiveTool): void } },
): void {
  ctx.tools.register(sessionArchiveTool)
}

export default registerSessionArchive
