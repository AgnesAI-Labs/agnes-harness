// capability: tool:agent_worktree_status
//
// 1. 能力名：tool:agent_worktree_status
// 2. 它做什么：查询工作树沙箱的生命周期状态：active、needs decision、conflict resolving、pr open、
//    merged、released、dismissed、no change、cleanup failed，并给出对应的分支与基线提交证据。
// 3. 源码里的调用形态：ctx.tools.register({ name: 'agent_worktree_status', description, parameters }, handler)；
//    handler 收到 { session_id?, repository? }，转发到 worktrees 服务的 describeStatus。
// 4. 为什么现有插件面替代不了：agent_sessions 只表示会话自身状态，不能区分 merged 与 released
//    （不同 SHA 但内容已落在基线分支），也不描述冲突处理中和清理失败；这些判定需要比对分支祖先关系与基线内容。

export const capability = 'tool:agent_worktree_status';

export const toolName = 'agent_worktree_status';

export const STATES = [
  'active',
  'needs decision',
  'conflict resolving',
  'pr open',
  'merged',
  'released',
  'dismissed',
  'no change',
  'cleanup failed'
];

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: {
      type: 'string',
      description: '查询这个会话的工作树'
    },
    repository: {
      type: 'string',
      description: '仓库工作目录或仓库标识'
    }
  },
  required: []
};

export function createHandler(service) {
  return async function agentWorktreeStatus(args = {}) {
    if (!service) {
      throw new Error('agent_worktree_status: 工作树服务未装配');
    }
    if (args.session_id == null && args.repository == null) {
      throw new Error('agent_worktree_status: 需要 session_id 或 repository');
    }
    if (args.session_id != null && typeof args.session_id !== 'string') {
      throw new Error('agent_worktree_status: session_id 必须是字符串');
    }
    if (args.repository != null && typeof args.repository !== 'string') {
      throw new Error('agent_worktree_status: repository 必须是字符串');
    }

    const result = await service.describeStatus({
      sessionId: args.session_id ?? null,
      repository: args.repository ?? null
    });

    if (!result || !STATES.includes(result.state)) {
      throw new Error('agent_worktree_status: 工作树状态不可用');
    }

    return result;
  };
}

export function register(ctx, service) {
  ctx.tools.register(
    {
      name: toolName,
      description: '查询工作树沙箱的生命周期状态与分支证据。',
      parameters
    },
    createHandler(service)
  );
}
