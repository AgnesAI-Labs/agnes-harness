/**
 * tool:session.view —— AGH Harness 底座能力（capability）
 *
 * 1. 能力名：tool:session.view
 * 2. 做什么：只读地取一个会话的详情：标题、工作区、创建与更新时间、运行状态、置顶与归档标记，
 *    以及 DSH 自己的任务清单（todos，只保留内容和状态）。不读消息正文，不打开会话、
 *    不订阅事件、不触发任何模型或工具运行。
 * 3. 源码里的调用形态：
 *      const detail = await ctx.tools.call('session.view', { sessionId, includeTodos: true })
 *      // detail.todos: [{ id, content, status: 'pending' | 'in_progress' | 'completed' }]
 *    本文件把它注册到工具面：ctx.tools.register(sessionViewTool)
 * 4. 为什么现有插件面替代不了：会话详情里的 todos 存在 DSH 自己的任务存储里，按会话 id 索引，
 *    不出现在对话事件流中；现有对话读取能力要求先打开或订阅会话（会激活适配器并开始工作），
 *    而详情页只需要一次静态读。插件既不能从消息里重建 todos，也无法在读详情时避免激活会话。
 */

export const capability = 'tool:session.view'

export type SessionStatus = 'idle' | 'working' | 'blocked'
export type SessionTodoStatus = 'pending' | 'in_progress' | 'completed'

export interface SessionTodo {
  id?: string
  content: string
  status: SessionTodoStatus
}

export interface SessionDetail {
  id: string
  title: string
  workspaceId: string
  createdAt: string
  updatedAt: string
  status: SessionStatus
  pinned: boolean
  archived: boolean
  todos: SessionTodo[]
}

export interface SessionViewInput {
  sessionId: string
  includeTodos?: boolean
}

export interface SessionViewSource {
  /** 静态读取会话详情：不得打开会话、订阅事件或触发运行。 */
  readSessionDetail(sessionId: string, options: { includeTodos: boolean }): Promise<SessionDetail | undefined>
}

export interface SessionViewHost {
  sessions: SessionViewSource
}

export interface SessionViewTool {
  name: 'session.view'
  description: string
  inputSchema: Record<string, unknown>
  handler(input: SessionViewInput, host: SessionViewHost): Promise<SessionDetail>
}

const TODO_STATUSES: readonly SessionTodoStatus[] = ['pending', 'in_progress', 'completed']

function invalidInput(message: string): Error {
  return Object.assign(new Error(`session.view: ${message}`), { code: 'invalid_input' })
}

function notFound(sessionId: string): Error {
  return Object.assign(new Error(`session.view: 找不到会话 ${sessionId}`), { code: 'session_not_found' })
}

function invalidTodos(message: string): Error {
  return Object.assign(new Error(`session.view: ${message}`), { code: 'session_todos_invalid' })
}

function normalizeSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidInput('sessionId 必须是非空字符串')
  return value.trim()
}

function normalizeTodo(todo: SessionTodo, index: number): SessionTodo {
  if (typeof todo?.content !== 'string' || todo.content.trim() === '') {
    throw invalidTodos(`todos[${index}].content 必须是非空字符串`)
  }
  const status = TODO_STATUSES.includes(todo.status) ? todo.status : 'pending'
  const id = typeof todo.id === 'string' && todo.id.trim() !== '' ? todo.id.trim() : undefined
  return id ? { id, content: todo.content, status } : { content: todo.content, status }
}

export const sessionViewTool: SessionViewTool = {
  name: 'session.view',
  description: 'Read one session detail with its DSH todo list. Read-only, never opens or activates the session.',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: '会话 id' },
      includeTodos: { type: 'boolean', default: true, description: '是否带上 DSH 的任务清单（只读）' },
    },
    required: ['sessionId'],
    additionalProperties: false,
  },
  async handler(input, host) {
    const sessionId = normalizeSessionId(input?.sessionId)
    const detail = await host.sessions.readSessionDetail(sessionId, {
      includeTodos: input?.includeTodos !== false,
    })
    if (!detail) throw notFound(sessionId)
    return { ...detail, todos: detail.todos.map(normalizeTodo) }
  },
}

export function registerSessionView(
  ctx: SessionViewHost & { tools: { register(tool: SessionViewTool): void } },
): void {
  ctx.tools.register(sessionViewTool)
}

export default registerSessionView
