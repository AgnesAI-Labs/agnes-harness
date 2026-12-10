/**
 * capability: tool:approvalGrants.list
 *
 * AGH 插件入口，由 Harness 依据 package.json 里的 agnes.plugins 条目加载。
 * 本文件只负责把 tool:approvalGrants.list 这一项能力注册进宿主上下文，实现体在
 * src/approval-grants-list.mjs，能力说明与调用形态也写在那里的文件头注释中。
 */

import { CAPABILITY, registerApprovalGrantsList } from "./src/approval-grants-list.mjs";

/** 本包向 AGH Harness 暴露的能力清单。 */
export const capabilities = [CAPABILITY];

/**
 * 注册插件能力。
 *
 * @param {object} ctx 宿主上下文，需提供 ctx.tools.register(spec, handler)
 * @param {object} [options] 可选项，支持 storePath 覆盖授权文件路径
 * @returns {{ capabilities: string[] }} 本次注册的能力清单
 */
export function register(ctx, options = {}) {
  registerApprovalGrantsList(ctx, options);
  return { capabilities: capabilities.slice() };
}

export default register;
