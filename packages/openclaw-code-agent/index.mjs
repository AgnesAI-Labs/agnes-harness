// openclaw-code-agent 的 AGH Harness 入口。
// 这里只做装配：把五项能力模块注册到 ctx.tools.register，不承载任何能力逻辑。
// 每项能力的说明、调用形态与不可替代性写在各能力文件顶部的注释里。
import { register as registerAgentRepoPolicy } from './src/capabilities/agent-repo-policy.mjs';
import { register as registerAgentReportOutcome } from './src/capabilities/agent-report-outcome.mjs';
import { register as registerAgentSessionAction } from './src/capabilities/agent-session-action.mjs';
import { register as registerAgentStats } from './src/capabilities/agent-stats.mjs';
import { register as registerAgentWorktreeStatus } from './src/capabilities/agent-worktree-status.mjs';

export const plugin = {
  id: 'openclaw-code-agent',
  version: '6.0.5'
};

export function register(ctx) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('openclaw-code-agent: 需要 ctx.tools.register 才能注册工具');
  }

  const services = ctx.services ?? {};

  registerAgentRepoPolicy(ctx, services.repoPolicy);
  registerAgentReportOutcome(ctx, services.outcomes);
  registerAgentSessionAction(ctx, services.sessions);
  registerAgentStats(ctx, services.sessions);
  registerAgentWorktreeStatus(ctx, services.worktrees);

  return ctx;
}

export default { plugin, register };
