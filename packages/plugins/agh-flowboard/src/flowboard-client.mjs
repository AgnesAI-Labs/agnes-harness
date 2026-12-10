/**
 * capability: tool:main
 *
 * 能力名：tool:main —— 主工具背后的 FlowBoard HTTP 客户端。
 *
 * 它做什么：封装对 FlowBoard 仪表盘的只读 GET 请求（/api/info、/api/status、
 *   /api/projects/:name/rules/:section），统一处理基础地址、超时、错误与 JSON 解析。
 *
 * 源码里的调用形态：
 *   const client = createFlowBoardClient({ baseUrl, agentId, timeoutMs });
 *   await client.info();
 *   await client.status("claude");
 *   await client.rules("flowboard", "kanban");
 *   这些方法由 ctx.tools.register 注册的 handler 调用。
 *
 * 为什么现有插件面替代不了：现有插件面没有 HTTP 调用层可供模型触发——扩展模块与
 *   agent:bootstrap hook 的返回值只进入启动上下文；技能注册只产出文本。要让主工具
 *   真正取回数据，必须有这一层把工具入参转换成仪表盘请求。
 */

export const DEFAULT_BASE_URL = "http://127.0.0.1:18700";
export const DEFAULT_TIMEOUT_MS = 10_000;

const AGENT_ID_HEADER = "x-openclaw-agent-id";
const MAX_ERROR_DETAIL = 400;
const MAX_TIMEOUT_MS = 120_000;

export function createFlowBoardClient(options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const defaultAgentId = normalizeOptionalString(options.agentId);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (typeof fetchImpl !== "function") {
    throw new Error("agh-flowboard: a global fetch implementation is required (Node.js 20+)");
  }

  async function request(path, { query, agentId } = {}) {
    const url = new URL(`${baseUrl}${path}`);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        const normalized = normalizeOptionalString(value);
        if (normalized) url.searchParams.set(key, normalized);
      }
    }

    const headers = { accept: "application/json" };
    const attributed = normalizeOptionalString(agentId);
    if (attributed) headers[AGENT_ID_HEADER] = attributed;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;

    try {
      response = await fetchImpl(url.toString(), {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(`FlowBoard request timed out after ${timeoutMs}ms: GET ${path}`);
      }
      throw new Error(
        `FlowBoard request failed: GET ${path}: ${error?.message ?? String(error)}`
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    const body = parseJson(text);

    if (!response.ok) {
      const detail = describeError(body) || truncate(text);
      const error = new Error(
        `FlowBoard responded ${response.status}${detail ? `: ${detail}` : ""} (GET ${path})`
      );
      error.status = response.status;
      error.body = body;
      throw error;
    }

    return body;
  }

  return {
    baseUrl,
    info: () => request("/api/info"),
    status: (agentId = defaultAgentId) => {
      const resolved = normalizeOptionalString(agentId);
      if (!resolved) {
        throw new Error(
          "flowboard status needs an agent id: pass input.agentId or set config.agentId"
        );
      }
      return request("/api/status", { query: { agentId: resolved }, agentId: resolved });
    },
    rules: (project, section) =>
      request(`/api/projects/${encodeURIComponent(project)}/rules/${encodeURIComponent(section)}`),
  };
}

function normalizeBaseUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return DEFAULT_BASE_URL;

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`agh-flowboard: invalid dashboardUrl "${raw}"`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`agh-flowboard: dashboardUrl must use http or https, got "${url.protocol}"`);
  }

  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

function normalizeTimeout(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.round(numeric), MAX_TIMEOUT_MS);
}

function normalizeOptionalString(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return "";
  return value.trim();
}

function parseJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: truncate(text) };
  }
}

function describeError(body) {
  if (!body) return "";
  if (typeof body === "string") return truncate(body);
  if (typeof body === "object") {
    for (const key of ["error", "message", "detail", "raw"]) {
      const value = body[key];
      if (typeof value === "string" && value.trim()) return truncate(value);
    }
  }
  return "";
}

function truncate(text) {
  const value = typeof text === "string" ? text.trim() : "";
  return value.length > MAX_ERROR_DETAIL ? `${value.slice(0, MAX_ERROR_DETAIL)}…` : value;
}
