/**
 * capability: tool:main
 *
 * 能力名：tool:main —— 主工具 `flowboard` 的输入定义与执行体。
 *
 * 它做什么：为 AGH Harness 提供 `flowboard` 工具的参数 schema 与动作分发逻辑，把
 *   info / status / rules 三个只读动作映射到 FlowBoard 仪表盘的 HTTP API。
 *
 * 源码里的调用形态：
 *   const definition = buildMainToolDefinition();
 *   const handler = createMainToolHandler({ client, defaultAgentId });
 *   await ctx.tools.register(definition, handler);
 *   handler({ action: "status", agentId: "claude" }) -> { ok: true, action, data }
 *
 * 为什么现有插件面替代不了：OpenClaw 扩展模块与 agent:bootstrap hook 只在宿主启动期
 *   运行一次并把上下文写进会话，没有「模型点名调用、立即返回 API 结果」的通道；
 *   ctx.skills.register 只能提供说明文本，无法携带参数执行查询。主工具必须由
 *   ctx.tools.register 注册后才能被模型按需触发。
 */

const ACTIONS = Object.freeze(["info", "status", "rules"]);

export function buildMainToolDefinition() {
  return {
    name: "flowboard",
    title: "FlowBoard",
    description:
      "Reads a local FlowBoard dashboard: workspace manifest (info), one agent's assignment state (status), and a project rule section (rules).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: [...ACTIONS],
          description: "Which FlowBoard read to run.",
        },
        agentId: {
          type: "string",
          description: "Agent id for action=status; falls back to the plugin configuration.",
        },
        project: {
          type: "string",
          description: "Project name for action=rules.",
        },
        section: {
          type: "string",
          description: "Rule section name for action=rules, for example kanban or specify.",
        },
      },
      required: ["action"],
    },
  };
}

export function createMainToolHandler({ client, defaultAgentId } = {}) {
  if (!client) {
    throw new TypeError("agh-flowboard: createMainToolHandler requires a FlowBoard client");
  }

  return async function handleFlowBoardTool(input = {}) {
    const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    if (!ACTIONS.includes(action)) {
      throw new Error(
        `flowboard: unknown action "${input.action ?? ""}"; expected one of ${ACTIONS.join(", ")}`
      );
    }

    if (action === "info") {
      return { ok: true, action, data: await client.info() };
    }

    if (action === "status") {
      const agentId = firstNonEmpty(input.agentId, defaultAgentId);
      if (!agentId) {
        throw new Error(
          "flowboard status needs an agent id: pass input.agentId or set config.agentId"
        );
      }
      return { ok: true, action, data: await client.status(agentId) };
    }

    const project = requireField(input.project, "project", action);
    const section = requireField(input.section, "section", action);
    return { ok: true, action, data: await client.rules(project, section) };
  };
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function requireField(value, field, action) {
  if (typeof value === "string" && value.trim()) return value.trim();
  throw new Error(`flowboard ${action} needs "${field}"`);
}
