/**
 * capability: tool:main
 *
 * 能力名：tool:main —— 插件主工具注册。
 *
 * 它做什么：把本机 FlowBoard 仪表盘暴露的只读查询（info / status / rules）注册成
 *   AGH Harness 中模型可直接调用的工具 `flowboard`，调用结果以 JSON 返回。
 *
 * 源码里的调用形态：
 *   ctx.tools.register({ name, title, description, inputSchema }, handler)
 *   - name 固定为 "flowboard"，是插件的主工具；
 *   - handler(input, context) 接收 action / agentId / project / section，内部用 fetch
 *     访问 http://127.0.0.1:18700 的 HTTP API 并返回 { ok, action, data }。
 *
 * 为什么现有插件面替代不了：插件的现有面只有 OpenClaw 扩展模块
 *   （openclaw/flowboard-plugin.js）与 agent:bootstrap hook（hooks/project-context），
 *   它们只在宿主启动阶段注入项目上下文，既不向模型暴露可调用工具，也没有 AGH Harness
 *   内的执行入口；ctx.skills.register 只能注入提示文本，无法发起 HTTP 请求并把响应
 *   回传给模型。因此必须新增 tool:main 这一能力面。
 */

import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS, createFlowBoardClient } from "./src/flowboard-client.mjs";
import { buildMainToolDefinition, createMainToolHandler } from "./src/tools/main.mjs";

export const PLUGIN_ID = "rasimme-flowboard";
export const CAPABILITY = "tool:main";
export const TOOL_NAME = "flowboard";

/**
 * Harness 入口：读取插件配置，构造客户端，注册主工具。
 *
 * @param {{ config?: object, tools?: { register: Function } }} ctx
 * @returns {Promise<{ id: string, capability: string, tool: string, dispose: () => void }>}
 */
export default async function activate(ctx) {
  const toolRegistry = ctx?.tools;
  if (!toolRegistry || typeof toolRegistry.register !== "function") {
    throw new TypeError(
      "agh-flowboard: ctx.tools.register is required to register the main tool (capability tool:main)"
    );
  }

  const config = readConfig(ctx);
  const client = createFlowBoardClient(config);
  const definition = buildMainToolDefinition();
  const handler = createMainToolHandler({ client, defaultAgentId: config.agentId });

  const registration = await toolRegistry.register(definition, handler);

  return {
    id: PLUGIN_ID,
    capability: CAPABILITY,
    tool: definition.name,
    dispose: () => {
      if (registration && typeof registration.dispose === "function") {
        registration.dispose();
      }
    },
  };
}

function readConfig(ctx) {
  const raw = ctx?.config;
  const config = raw && typeof raw === "object" ? raw : {};

  return {
    baseUrl:
      typeof config.dashboardUrl === "string" && config.dashboardUrl.trim()
        ? config.dashboardUrl.trim()
        : DEFAULT_BASE_URL,
    agentId:
      typeof config.agentId === "string" && config.agentId.trim()
        ? config.agentId.trim()
        : undefined,
    timeoutMs:
      Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_TIMEOUT_MS,
  };
}
