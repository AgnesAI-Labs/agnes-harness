// capability: tool:agent_stats
//
// 1. 能力名：tool:agent_stats
// 2. 它做什么：汇总会话的运行时长、USD 花费、token 用量与所用后端的用量限额窗口，
//    单个会话或全部会话都能查，含仍打开的回合的进行中花费。
// 3. 源码里的调用形态：ctx.tools.register({ name: 'agent_stats', description, parameters }, handler)；
//    handler 收到 { session_id?, include? }，转发到 sessions 服务的 collectStats。
// 4. 为什么现有插件面替代不了：agent_sessions 只给状态字段，agent_output 只给文本输出，
//    两者都不做跨后端的花费换算、上下文填充比例和用量窗口聚合；这些数据来自各 harness 的原生计费与限额上报。

export const capability = 'tool:agent_stats';

export const toolName = 'agent_stats';

export const INCLUDE = ['cost', 'duration', 'tokens', 'usage_limits'];

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: {
      type: 'string',
      description: '只看这个会话；省略时汇总全部会话'
    },
    include: {
      type: 'array',
      description: '要包含的统计维度，默认全部',
      items: { type: 'string', enum: INCLUDE }
    }
  },
  required: []
};

export function createHandler(service) {
  return async function agentStats(args = {}) {
    if (!service) {
      throw new Error('agent_stats: 会话服务未装配');
    }

    const include = args.include ?? INCLUDE;
    if (!Array.isArray(include) || include.length === 0) {
      throw new Error('agent_stats: include 必须是非空数组');
    }
    for (const key of include) {
      if (!INCLUDE.includes(key)) {
        throw new Error(`agent_stats: 未知统计维度 ${key}`);
      }
    }

    if (args.session_id != null && typeof args.session_id !== 'string') {
      throw new Error('agent_stats: session_id 必须是字符串');
    }

    return service.collectStats({ sessionId: args.session_id ?? null, include });
  };
}

export function register(ctx, service) {
  ctx.tools.register(
    {
      name: toolName,
      description: '汇总会话时长、花费、token 用量与用量限额窗口。',
      parameters
    },
    createHandler(service)
  );
}
