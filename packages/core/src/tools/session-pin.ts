/**
 * tool:session.pin —— AGH Harness 底座能力（capability）
 *
 * 1. 能力名：tool:session.pin
 * 2. 做什么：把会话置顶或取消置顶（对应 DSH 的 workspace/pinSession、unpinSession），写的是
 *    DSH 自己保存的置顶标记；已经是目标状态时不写，直接回 changed: false。写完回读一次，
 *    与期望不一致就报错。不启动会话、不改会话内容、不动工作区里其他会话的顺序。
 * 3. 源码里的调用形态：
 *      await ctx.tools.call('session.pin', { sessionId, pinned: true })
 *      // → { sessionId, pinned: true, changed: true }
 *    本文件把它注册到工具面：ctx.tools.register(sessionPinTool)
 * 4. 为什么现有插件面替代不了：置顶是 DSH 持久化的会话元数据写入，现有插件面只有读会话的入口，
 *    没有任何写会话元数据的方法；插件直接改 DSH 的工作区存储既在受控 API 之外，
 *    又会和 DSH 自己的写入互相覆盖，下次刷新就被 DSH 的真实状态纠正回来。
 */

export const capability = 'tool:session.pin'

export type SessionStatus = 'idle' | 'working' | 'blocked'

export interface SessionFlags {
  pinned: boolean
  archived: boolean
  status: SessionStatus
}

export interface SessionPinInput {
  sessionId: string
  pinned: boolean
}

export interface SessionPinResult {
  sessionId: string
  pinned: boolean
  changed: boolean
}

export interface SessionPinSource {
  /** 读置顶、归档标记与运行状态；只读，不打开会话。 */
  readSessionFlags(sessionId: string): Promise<SessionFlags | undefined>
  /** true 对应 DSH 的 workspace/pinSession，false 对应 workspace/unpinSession。 */
  setSessionPinned(sessionId: string, pinned: boolean): Promise<void>
}

export interface SessionPinHost {
  sessions: SessionPinSource
}

export interface SessionPinTool {
  name: 'session.pin'
  description: string
  inputSchema: Record<string, unknown>
  handler(input: SessionPinInput, host: SessionPinHost): Promise<SessionPinResult>
}

function invalidInput(message: string): Error {
  return Object.assign(new Error(`session.pin: ${message}`), { code: 'invalid_input' })
}

function notFound(sessionId: string): Error {
  return Object.assign(new Error(`session.pin: 找不到会话 ${sessionId}`), { code: 'session_not_found' })
}

function unconfirmed(expected: boolean, actual: boolean): Error {
  return Object.assign(new Error(`session.pin: 置顶状态未生效：期望 ${expected}，实际 ${actual}`), {
    code: 'session_pin_unconfirmed',
  })
}

function normalizeSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidInput('sessionId 必须是非空字符串')
  return value.trim()
}

export const sessionPinTool: SessionPinTool = {
  name: 'session.pin',
  description: 'Pin or unpin one session and confirm by reading the flag back. Never starts the session.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: '会话 id' },
      pinned: { type: 'boolean', description: 'true 置顶，false 取消置顶' },
    },
    required: ['sessionId', 'pinned'],
    additionalProperties: false,
  },
  async handler(input, host) {
    const sessionId = normalizeSessionId(input?.sessionId)
    if (typeof input?.pinned !== 'boolean') throw invalidInput('pinned 必须是布尔值')
    const before = await host.sessions.readSessionFlags(sessionId)
    if (!before) throw notFound(sessionId)
    if (before.pinned === input.pinned) {
      return { sessionId, pinned: before.pinned, changed: false }
    }
    await host.sessions.setSessionPinned(sessionId, input.pinned)
    const after = await host.sessions.readSessionFlags(sessionId)
    if (!after) throw notFound(sessionId)
    if (after.pinned !== input.pinned) throw unconfirmed(input.pinned, after.pinned)
    return { sessionId, pinned: after.pinned, changed: true }
  },
}

export function registerSessionPin(
  ctx: SessionPinHost & { tools: { register(tool: SessionPinTool): void } },
): void {
  ctx.tools.register(sessionPinTool)
}

export default registerSessionPin
