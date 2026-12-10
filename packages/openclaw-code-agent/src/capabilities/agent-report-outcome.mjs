// capability: tool:agent_report_outcome
//
// 1. 能力名：tool:agent_report_outcome
// 2. 它做什么：为某个已结束的会话记录结构化任务结论（completed / blocked / incomplete），
//    附带必跑检查的验证凭据与剩余事项，决定该会话能否进入自动合并 / PR 决策与提醒。
// 3. 源码里的调用形态：ctx.tools.register({ name: 'agent_report_outcome', description, parameters }, handler)；
//    handler 收到 { session_id, outcome, summary, verification?, remaining? }，
//    转发到 outcomes 服务的 recordOutcome，并返回可直接回给聊天的摘要。
// 4. 为什么现有插件面替代不了：agent_output 只回放输出，agent_sessions 只列会话状态，
//    两者都不携带检查凭据，也没有「执行结束但任务完成未验证」这一独立状态；
//    没有该能力，后续 worktree 决策与提醒就只能凭输出猜测。

export const capability = 'tool:agent_report_outcome';

export const toolName = 'agent_report_outcome';

export const OUTCOMES = ['completed', 'blocked', 'incomplete'];
export const VERIFICATION_STATUS = ['passed', 'failed', 'skipped'];

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: {
      type: 'string',
      description: '要上报结果的会话 ID'
    },
    outcome: {
      type: 'string',
      enum: OUTCOMES,
      description: '任务结论'
    },
    summary: {
      type: 'string',
      description: '面向用户的一句话结果或剩余阻塞'
    },
    verification: {
      type: 'array',
      description: '必跑检查的回执',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: { type: 'string' },
          status: { type: 'string', enum: VERIFICATION_STATUS },
          detail: { type: 'string' }
        },
        required: ['command', 'status']
      }
    },
    remaining: {
      type: 'string',
      description: 'outcome 非 completed 时仍需完成的工作'
    }
  },
  required: ['session_id', 'outcome', 'summary']
};

function normalizeVerification(verification) {
  if (verification == null) {
    return [];
  }
  if (!Array.isArray(verification)) {
    throw new Error('agent_report_outcome: verification 必须是数组');
  }
  return verification.map((entry) => {
    if (!entry || typeof entry.command !== 'string' || entry.command.length === 0) {
      throw new Error('agent_report_outcome: verification 每项都需要 command');
    }
    if (!VERIFICATION_STATUS.includes(entry.status)) {
      throw new Error(`agent_report_outcome: 未知 verification.status ${entry.status}`);
    }
    return { command: entry.command, status: entry.status, detail: entry.detail ?? null };
  });
}

export function createHandler(service) {
  return async function agentReportOutcome(args = {}) {
    if (!service) {
      throw new Error('agent_report_outcome: 结果服务未装配');
    }
    if (typeof args.session_id !== 'string' || args.session_id.length === 0) {
      throw new Error('agent_report_outcome: 需要 session_id');
    }
    if (!OUTCOMES.includes(args.outcome)) {
      throw new Error(`agent_report_outcome: 未知 outcome ${args.outcome}`);
    }
    if (typeof args.summary !== 'string' || args.summary.trim().length === 0) {
      throw new Error('agent_report_outcome: 需要 summary');
    }
    if (args.outcome !== 'completed' && (!args.remaining || args.remaining.trim().length === 0)) {
      throw new Error('agent_report_outcome: 非 completed 结论需要 remaining');
    }

    const verification = normalizeVerification(args.verification);

    return service.recordOutcome({
      sessionId: args.session_id,
      outcome: args.outcome,
      summary: args.summary.trim(),
      verification,
      remaining: args.remaining ?? null
    });
  };
}

export function register(ctx, service) {
  ctx.tools.register(
    {
      name: toolName,
      description: '为已结束的会话记录带验证凭据的结构化任务结论。',
      parameters
    },
    createHandler(service)
  );
}
