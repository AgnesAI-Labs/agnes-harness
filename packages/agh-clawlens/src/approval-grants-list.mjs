/**
 * capability: tool:approvalGrants.list
 *
 * 1. 能力名：tool:approvalGrants.list
 * 2. 它做什么：列出 ClawLens 当前仍然有效的审批授权（approval grant）。每条授权来自一个
 *    require_approval 护栏被操作者批准之后写下的记录，包含作用范围（智能体、工具、匹配模式）、
 *    批准时间与失效时间；入参可按 agentId、toolName、status 过滤，结果按状态和失效时间排序。
 * 3. 源码里的调用形态：
 *    ctx.tools.register({ name: "approvalGrants.list", description, inputSchema }, handler)
 *    handler(input) 返回 { grants, total, returned, filters, storePath, generatedAt }。
 * 4. 为什么现有插件面替代不了：现有插件面只有三条路径——before_tool_call 拦截只在单次调用内
 *    给出放行或阻断结论；clawlens.approve / clawlens.deny 网关方法只处理一次待审批请求；
 *    仪表盘 REST/SSE 与审计日志面向人读和事后回溯，没有“当前还有哪些授权可用”的可查询接口。
 *    缺少这个工具，插件每次都要重新走一遍审批，已批准的护栏状态也无法被复用或对账。
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const CAPABILITY = "tool:approvalGrants.list";
export const TOOL_NAME = "approvalGrants.list";
export const DEFAULT_STORE_PATH = "~/.openclaw/clawlens/approval-grants.json";
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;

const STATUS_VALUES = ["all", "granted", "expired", "revoked", "unknown"];
const GRANTED_STATES = new Set(["granted", "approved", "active", "allow", "allowed"]);
const REVOKED_STATES = new Set(["revoked", "denied", "cancelled", "canceled", "rejected"]);
const STATUS_ORDER = { granted: 0, unknown: 1, expired: 2, revoked: 3 };

const TOOL_SPEC = {
  name: TOOL_NAME,
  description:
    "List ClawLens approval grants: which require_approval guardrails an operator already approved, what they cover and when they expire. Read-only.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      agentId: {
        type: "string",
        description: "Only return grants that apply to this agent.",
      },
      toolName: {
        type: "string",
        description: "Only return grants that match this tool name.",
      },
      status: {
        type: "string",
        enum: STATUS_VALUES,
        default: "all",
        description: "Filter by effective grant status.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
        description: "Maximum number of grants to return.",
      },
    },
  },
};

function asString(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function asIso(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const fromNumber = new Date(ms);
    return Number.isNaN(fromNumber.getTime()) ? null : fromNumber.toISOString();
  }
  const text = asString(value);
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function clampLimit(value) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(parsed), MAX_LIMIT);
}

/**
 * 把配置里的路径解析成本机绝对路径，支持 ~ 开头写法。
 *
 * @param {string} [storePath]
 * @returns {string}
 */
export function resolveStorePath(storePath) {
  const raw =
    typeof storePath === "string" && storePath.trim() !== "" ? storePath.trim() : DEFAULT_STORE_PATH;
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
}

function pickRecordList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    for (const key of ["grants", "approvalGrants", "guardrails", "records"]) {
      if (Array.isArray(parsed[key])) return parsed[key];
    }
  }
  return [];
}

async function readStore(storePath) {
  const file = resolveStorePath(storePath);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { file, records: [] };
    throw new Error(`Cannot read approval grant store ${file}: ${error?.message ?? error}`);
  }
  if (!raw.trim()) return { file, records: [] };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Approval grant store ${file} is not valid JSON: ${error?.message ?? error}`);
  }
  return { file, records: pickRecordList(parsed) };
}

function resolveStatus(record, expiresAt, grantedAt, now) {
  const raw = (asString(record.status) ?? asString(record.state) ?? "").toLowerCase();
  if (REVOKED_STATES.has(raw)) return "revoked";
  if (raw === "expired") return "expired";
  if (expiresAt && Date.parse(expiresAt) <= now) return "expired";
  if (GRANTED_STATES.has(raw)) return "granted";
  const approved = record.approved ?? record.granted;
  if (approved === true) return "granted";
  if (approved === false) return "revoked";
  if (grantedAt) return "granted";
  return "unknown";
}

function normalizeGrant(record, now) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;

  const toolName =
    asString(record.toolName) ?? asString(record.tool) ?? asString(record.tool_name) ?? null;
  const pattern = asString(record.pattern) ?? asString(record.matcher) ?? asString(record.match) ?? null;
  const agentId =
    asString(record.agentId) ?? asString(record.agent) ?? asString(record.agent_id) ?? null;
  const ruleId =
    asString(record.ruleId) ??
    asString(record.guardrailId) ??
    asString(record.rule) ??
    null;

  if (!toolName && !pattern && !ruleId && !agentId) return null;

  const grantedAt =
    asIso(record.grantedAt) ?? asIso(record.approvedAt) ?? asIso(record.createdAt) ?? null;
  const expiresAt = asIso(record.expiresAt) ?? asIso(record.expires_at) ?? null;
  const id =
    asString(record.id) ??
    asString(record.grantId) ??
    ruleId ??
    `${agentId ?? "fleet"}:${toolName ?? pattern ?? "*"}`;

  return {
    id,
    ruleId,
    agentId,
    toolName,
    pattern,
    status: resolveStatus(record, expiresAt, grantedAt, now),
    grantedAt,
    expiresAt,
    grantedBy: asString(record.grantedBy) ?? asString(record.approvedBy) ?? null,
  };
}

function compareGrants(a, b) {
  const rank = (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
  if (rank !== 0) return rank;
  const aExpires = a.expiresAt ? Date.parse(a.expiresAt) : Number.POSITIVE_INFINITY;
  const bExpires = b.expiresAt ? Date.parse(b.expiresAt) : Number.POSITIVE_INFINITY;
  if (aExpires !== bExpires) return aExpires - bExpires;
  const aGranted = a.grantedAt ? Date.parse(a.grantedAt) : 0;
  const bGranted = b.grantedAt ? Date.parse(b.grantedAt) : 0;
  return bGranted - aGranted;
}

/**
 * 查询审批授权清单。
 *
 * @param {{ agentId?: string, toolName?: string, status?: string, limit?: number }} [input]
 * @param {{ storePath?: string, now?: Date | number }} [options]
 * @returns {Promise<{ grants: object[], total: number, returned: number, filters: object, storePath: string, generatedAt: string }>}
 */
export async function listApprovalGrants(input = {}, options = {}) {
  const now =
    options.now instanceof Date
      ? options.now.getTime()
      : typeof options.now === "number"
        ? options.now
        : Date.now();

  const storePath = options.storePath ?? DEFAULT_STORE_PATH;
  const { file, records } = await readStore(storePath);

  const agentId = asString(input?.agentId);
  const toolName = asString(input?.toolName);
  const status = (asString(input?.status) ?? "all").toLowerCase();
  if (!STATUS_VALUES.includes(status)) {
    throw new Error(
      `Unsupported status filter "${status}"; use granted, expired, revoked, unknown or all.`,
    );
  }
  const limit = clampLimit(input?.limit);

  const normalized = records.map((record) => normalizeGrant(record, now)).filter(Boolean);
  const filtered = normalized.filter((grant) => {
    if (agentId && grant.agentId !== agentId) return false;
    if (toolName && (grant.toolName ?? "").toLowerCase() !== toolName.toLowerCase()) return false;
    if (status !== "all" && grant.status !== status) return false;
    return true;
  });
  filtered.sort(compareGrants);

  const page = filtered.slice(0, limit);
  return {
    grants: page,
    total: filtered.length,
    returned: page.length,
    filters: { agentId, toolName, status },
    storePath: file,
    generatedAt: new Date(now).toISOString(),
  };
}

/**
 * 把 tool:approvalGrants.list 注册到宿主上下文。
 *
 * @param {object} ctx 宿主上下文，需提供 ctx.tools.register(spec, handler)
 * @param {{ storePath?: string, now?: Date | number }} [options]
 * @returns {{ tool: string, storePath: string }}
 */
export function registerApprovalGrantsList(ctx, options = {}) {
  const tools = ctx?.tools;
  if (!tools || typeof tools.register !== "function") {
    throw new Error("tool:approvalGrants.list requires ctx.tools.register(spec, handler) from the host.");
  }

  const storePath =
    asString(options.storePath) ?? asString(ctx?.config?.approvalGrantsPath) ?? DEFAULT_STORE_PATH;

  const handler = (input = {}) => listApprovalGrants(input, { storePath, now: options.now });
  tools.register(TOOL_SPEC, handler);

  return { tool: TOOL_NAME, storePath };
}
