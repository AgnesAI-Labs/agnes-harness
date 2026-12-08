/**
 * capability: tool:superagent
 *
 * 能力名：tool:superagent
 * 做什么：把会话级 superagent 的仓库监视、状态查询、暂停/恢复、按需唤醒与“为什么没叫醒”
 *        解释注册成 AGH 工具，让插件能长期守仓库并在需要时唤醒会话。
 * 源码调用形态：cordis 插件在 apply(ctx) 中用 ctx.tools.register 注册名称为 superagent 的工具；
 *        工具接收 action（status/watch/unwatch/wake/explain），模型或插件均可调用。
 * 为什么现有插件面替代不了：ctx.tools.register 提供的是单次函数调用，没有跨轮次的仓库
 *        监视状态、去重与唤醒回执；社区包也无法自带轮询与限额策略，所以 dsh 的 watch、
 *        scheduler、executor-host 等房间在 AGH 上缺少承接面。
 */

export const inject = ['tools']

const ACTIONS = ['status', 'watch', 'unwatch', 'wake', 'explain']

const state = new Map() // sessionId -> Map(repo -> watcher)

function sessionState(sessionId) {
  if (!state.has(sessionId)) state.set(sessionId, new Map())
  return state.get(sessionId)
}

export function apply(ctx) {
  const emit = (channel, payload) => {
    if (typeof ctx.emit !== 'function') {
      throw new Error('superagent: host did not provide an event bus (ctx.emit)')
    }
    ctx.emit(channel, payload)
  }

  ctx.tools.register({
    name: 'superagent',
    description: 'Session-level superagent: watch a repository, report watcher status, pause/resume, wake the session on demand, and explain why something did or did not wake the session.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ACTIONS },
        sessionId: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string' },
        reason: { type: 'string' },
        item: { type: 'string' }
      }
    },
    async execute(args, execCtx) {
      const action = args?.action
      if (!ACTIONS.includes(action)) throw new Error(`superagent: unknown action "${action}"`)
      const sessionId = args?.sessionId ?? execCtx?.sessionId ?? 'default'
      const store = sessionState(sessionId)

      if (action === 'status') {
        return { ok: true, action, sessionId, watchers: [...store.values()] }
      }

      if (action === 'watch') {
        const repo = args?.repo
        if (!repo) throw new Error('superagent: watch requires repo')
        if (store.has(repo)) return { ok: true, action, sessionId, repo, created: false }
        const watcher = { repo, branch: args?.branch ?? null, paused: false, since: new Date().toISOString() }
        store.set(repo, watcher)
        emit('superagent:watch', { sessionId, watcher })
        return { ok: true, action, sessionId, repo, created: true, watcher }
      }

      if (action === 'unwatch') {
        const repo = args?.repo
        if (!repo || !store.has(repo)) throw new Error(`superagent: no watcher for repo "${repo}"`)
        store.delete(repo)
        emit('superagent:unwatch', { sessionId, repo })
        return { ok: true, action, sessionId, repo, removed: true }
      }

      if (action === 'wake') {
        const reason = args?.reason
        if (!reason) throw new Error('superagent: wake requires reason')
        const receipt = { id: `sa_${Date.now().toString(36)}`, sessionId, reason, item: args?.item ?? null }
        emit('superagent:wake', receipt)
        return { ok: true, action, sessionId, receipt }
      }

      const repo = args?.repo ?? null
      const watcher = repo ? store.get(repo) : null
      return {
        ok: true,
        action,
        sessionId,
        repo,
        watching: Boolean(watcher),
        paused: watcher?.paused ?? false,
        since: watcher?.since ?? null
      }
    }
  })
}
