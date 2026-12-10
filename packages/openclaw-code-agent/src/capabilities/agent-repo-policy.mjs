// capability: tool:agent_repo_policy
//
// 1. 能力名：tool:agent_repo_policy
// 2. 它做什么：读取、设置、重置单个仓库的合并 / PR 集成策略（pr-required、pr-allowed、never-pr、manual），
//    仓库工作目录被删除后仍按稳定仓库标识操作。
// 3. 源码里的调用形态：ctx.tools.register({ name: 'agent_repo_policy', description, parameters }, handler)；
//    handler 收到 { action?, repository?, policy? }，转发到 repoPolicy 服务的 showPolicy / setPolicy / resetPolicy。
// 4. 为什么现有插件面替代不了：现有 tools 注册面只有通用工具槽，没有仓库级策略的持久化，
//    也没有把工作目录解析成稳定仓库标识的能力；agent_sessions / agent_output 只描述会话与输出，
//    既不能表达也不能改写某个仓库的集成策略。

export const capability = 'tool:agent_repo_policy';

export const toolName = 'agent_repo_policy';

export const ACTIONS = ['show', 'set', 'reset'];
export const POLICIES = ['pr-required', 'pr-allowed', 'never-pr', 'manual'];

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: "动作，默认 show"
    },
    repository: {
      type: 'string',
      description: '仓库工作目录或仓库标识'
    },
    policy: {
      type: 'string',
      enum: POLICIES,
      description: 'action=set 时的目标策略'
    }
  },
  required: []
};

export function createHandler(service) {
  return async function agentRepoPolicy(args = {}) {
    if (!service) {
      throw new Error('agent_repo_policy: 仓库策略服务未装配');
    }

    const action = args.action ?? 'show';
    if (!ACTIONS.includes(action)) {
      throw new Error(`agent_repo_policy: 未知 action ${action}`);
    }

    const target = await service.resolveRepository(args.repository);

    if (action === 'show') {
      return service.showPolicy(target);
    }

    if (action === 'reset') {
      return service.resetPolicy(target);
    }

    if (!POLICIES.includes(args.policy)) {
      throw new Error(`agent_repo_policy: 未知 policy ${args.policy}`);
    }

    return service.setPolicy(target, args.policy);
  };
}

export function register(ctx, service) {
  ctx.tools.register(
    {
      name: toolName,
      description: '读取、设置、重置单个仓库的合并 / PR 集成策略。',
      parameters
    },
    createHandler(service)
  );
}
