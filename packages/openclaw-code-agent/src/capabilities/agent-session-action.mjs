// capability: tool:agent_session_action
//
// 1. 能力名：tool:agent_session_action
// 2. 它做什么：对运行中的会话执行后端原生动作：压缩上下文（compact）、评审分支改动（review）、
//    发送引导消息（steer）、中断当前回合（interrupt）。
// 3. 源码里的调用形态：ctx.tools.register({ name: 'agent_session_action', description, parameters }, handler)；
//    handler 收到 { session_id, action, instructions?, target? }，转发到 sessions 服务的 runAction，
//    由 sessions 服务按会话所属 harness 选择后端原生调用。
// 4. 为什么现有插件面替代不了：agent_respond 只追加文本消息，没有 compact / review / steer / interrupt
//    这些后端原生语义；agent_output 是只读观察，无法作用于会话。会话必须是运行中状态这一前提，
//    也只能由本工具持有和校验。

export const capability = 'tool:agent_session_action';

export const toolName = 'agent_session_action';

export const ACTIONS = ['compact', 'review', 'steer', 'interrupt'];
export const REVIEW_TARGETS = ['worktree_diff', 'uncommitted', 'commit', 'custom'];

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: {
      type: 'string',
      description: '目标会话 ID，必须是运行中的会话'
    },
    action: {
      type: 'string',
      enum: ACTIONS,
      description: '要执行的后端原生动作'
    },
    instructions: {
      type: 'string',
      description: 'steer 的引导内容，或 review 的自定义评审要求'
    },
    target: {
      type: 'string',
      enum: REVIEW_TARGETS,
      description: 'review 的评审对象'
    }
  },
  required: ['session_id', 'action']
};

export function createHandler(service) {
  return async function agentSessionAction(args = {}) {
    if (!service) {
      throw new Error('agent_session_action: 会话服务未装配');
    }
    if (typeof args.session_id !== 'string' || args.session_id.length === 0) {
      throw new Error('agent_session_action: 需要 session_id');
    }
    if (!ACTIONS.includes(args.action)) {
      throw new Error(`agent_session_action: 未知 action ${args.action}`);
    }

    const session = await service.getSession(args.session_id);
    if (!session) {
      throw new Error(`agent_session_action: 找不到会话 ${args.session_id}`);
    }
    if (session.status !== 'running') {
      throw new Error('agent_session_action: 会话动作需要运行中的会话，已结束的会话请先用 agent_respond 恢复');
    }

    const request = { sessionId: args.session_id, action: args.action };

    if (args.action === 'steer') {
      if (typeof args.instructions !== 'string' || args.instructions.trim().length === 0) {
        throw new Error('agent_session_action: steer 需要 instructions');
      }
      request.instructions = args.instructions.trim();
    }

    if (args.action === 'review') {
      const target = args.target ?? 'worktree_diff';
      if (!REVIEW_TARGETS.includes(target)) {
        throw new Error(`agent_session_action: 未知 target ${target}`);
      }
      request.target = target;
      request.instructions = args.instructions?.trim() ?? null;
    }

    return service.runAction(request);
  };
}

export function register(ctx, service) {
  ctx.tools.register(
    {
      name: toolName,
      description: '对运行中的会话执行压缩、评审、引导或中断等后端原生动作。',
      parameters
    },
    createHandler(service)
  );
}
