/**
 * capability: tool:checkToolDef
 *
 * ── 能力名 ────────────────────────────────────────────────────────────────
 * tool:checkToolDef
 *
 * ── 它做什么 ──────────────────────────────────────────────────────────────
 * 在插件把工具定义交给 ctx.tools.register 之前，对一个工具定义做一次同步的静态
 * 校验，并把定义归一化成注册表能直接吃下的形状：
 *   · name —— 必须是非空字符串，去掉首尾空白后 1..64 个字符，以字母或数字开头，
 *     只允许字母、数字、'_'、'-'、'.'（模型要按这个名字调用它）；
 *   · description —— 存在时必须是字符串；缺失或全空白只记警告不拦，因为注册表
 *     允许没有描述的工具，只是模型选工具的准确率会掉；
 *   · inputSchema —— 兼容 inputSchema 与 parameters 两种写法，统一成
 *     inputSchema；必须是 plain object，type 缺省补 'object'，type 不是 'object'
 *     报错，properties 必须是「属性名 → schema 对象」的映射，required 必须是字符串
 *     数组且每一项都在 properties 里声明过；
 *   · handler —— 兼容 handler 与 execute 两种写法，统一成 handler，必须是函数。
 * 校验通过返回 { ok: true, definition: 归一化后的定义, warnings }；不通过返回
 * { ok: false, errors: [...] }，把所有问题一次性列全、不抛异常，方便调用方聚合上报。
 * registerToolChecked() 是它的注册侧包装：先校验，失败抛 ToolDefinitionError 并且
 * 绝不碰注册表；校验通过才把归一化后的定义交给 ctx.tools.register。
 *
 * ── 源码里的调用形态 ──────────────────────────────────────────────────────
 * 现有注册点（插件侧）：
 *     ctx.tools.register({ name, description, inputSchema, handler })
 * 新增能力（两步写法，调用方自己决定怎么处理错误）：
 *     const result = checkToolDef(def, { existingNames: registry.names() });
 *     if (!result.ok) throw new Error(result.errors.join('; '));
 *     ctx.tools.register(result.definition);
 * 或者一步写法（校验 + 注册，失败直接抛）：
 *     registerToolChecked(ctx, def, { existingNames: registry.names() });
 *
 * ── 为什么现有插件面替代不了 ──────────────────────────────────────────────
 * 已经对应到现有能力的是「注册」这个动作本身 —— ctx.tools.register 只负责把定义
 * 塞进注册表并返回句柄，它不读 inputSchema、不查 name 形态、也不判断 handler 是否
 * 可调用。插件侧拿不到注册表内部的校验逻辑，也没法「先试注册一次看看」：注册是有
 * 副作用的，坏定义会留在注册表里，还会占掉名字。所以「注册之前先把定义验一遍」在
 * 插件面没有任何可用入口，只能由 harness 侧补一个纯函数能力出来。
 */

/** 本文件实现的能力标识，供插件与自检代码按名字引用。 */
export const TOOL_DEF_CAPABILITY = 'tool:checkToolDef';

const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const MAX_TOOL_NAME_LENGTH = 64;

export type ToolDefRecord = Record<string, unknown>;

export interface CheckToolDefOptions {
  /** 注册表里已经存在的工具名；传进来就能顺手把重名挡在注册之前。 */
  existingNames?: Iterable<string>;
  /** registerToolChecked 透传警告用；checkToolDef 本身只收集、不打印。 */
  onWarning?: (warning: string) => void;
}

export interface CheckToolDefResult {
  /** 校验是否全部通过（errors 为空即为通过）。 */
  ok: boolean;
  /** 归一化后的定义；即使 ok 为 false 也返回已能解析的部分，便于调用方展示。 */
  definition: ToolDefRecord;
  /** 阻断性问题，任何一条都意味着不能注册。 */
  errors: string[];
  /** 不阻断注册、但会让工具对模型更难用的问题。 */
  warnings: string[];
}

/** 校验失败时由 registerToolChecked 抛出，errors 里是完整的错误列表。 */
export class ToolDefinitionError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(`invalid tool definition: ${errors.join('; ')}`);
    this.name = 'ToolDefinitionError';
    this.errors = errors;
  }
}

/** 注册表的最小形状，对齐 ctx.tools.register。 */
export interface ToolRegistryContext {
  tools: { register(definition: ToolDefRecord): unknown };
}

function isPlainObject(value: unknown): value is ToolDefRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultOnWarning(warning: string): void {
  console.warn(`[checkToolDef] ${warning}`);
}

/**
 * 校验并归一化一个工具定义。纯函数：不注册、不写注册表、不改入参对象。
 *
 * @param definition 插件准备交给 ctx.tools.register 的原始定义（未知形状）
 * @param options    existingNames 可选，用来提前发现重名
 */
export function checkToolDef(
  definition: unknown,
  options: CheckToolDefOptions = {},
): CheckToolDefResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isPlainObject(definition)) {
    return {
      ok: false,
      definition: {},
      errors: ['tool definition must be a plain object'],
      warnings,
    };
  }

  const normalized: ToolDefRecord = { ...definition };

  // —— name ——
  const rawName = definition.name;
  let name = '';
  if (typeof rawName !== 'string') {
    errors.push('name must be a string');
  } else {
    name = rawName.trim();
    if (name.length === 0) {
      errors.push('name must not be empty');
    } else if (name.length > MAX_TOOL_NAME_LENGTH) {
      errors.push(`name must be at most ${MAX_TOOL_NAME_LENGTH} characters (got ${name.length})`);
    } else if (!TOOL_NAME_PATTERN.test(name)) {
      errors.push(
        "name must start with a letter or a digit and may only contain letters, digits, '_', '-' and '.'",
      );
    }
    normalized.name = name;
  }

  if (name.length > 0 && options.existingNames) {
    for (const taken of options.existingNames) {
      if (taken === name) {
        errors.push(`name "${name}" is already registered`);
        break;
      }
    }
  }

  // —— description ——
  const rawDescription = definition.description;
  if (rawDescription === undefined) {
    warnings.push('description is missing; models pick tools by description');
  } else if (typeof rawDescription !== 'string') {
    errors.push('description must be a string when present');
  } else if (rawDescription.trim().length === 0) {
    warnings.push('description is empty; models pick tools by description');
  } else {
    normalized.description = rawDescription;
  }

  // —— inputSchema（兼容 parameters 别名） ——
  const rawSchema = definition.inputSchema ?? definition.parameters;
  let schema: ToolDefRecord;

  if (rawSchema === undefined) {
    schema = { type: 'object', properties: {}, required: [] };
  } else if (!isPlainObject(rawSchema)) {
    errors.push('inputSchema must be a plain object');
    schema = { type: 'object', properties: {}, required: [] };
  } else {
    schema = { ...rawSchema };
    if (schema.type === undefined) {
      schema.type = 'object';
    } else if (schema.type !== 'object') {
      errors.push('inputSchema.type must be "object"');
    }
    if (schema.type === 'object' && schema.properties === undefined) {
      schema.properties = {};
    }
  }

  const properties = schema.properties;
  if (properties !== undefined && !isPlainObject(properties)) {
    errors.push('inputSchema.properties must be an object mapping property names to schemas');
  } else if (isPlainObject(properties)) {
    for (const [key, value] of Object.entries(properties)) {
      if (!isPlainObject(value)) {
        errors.push(`inputSchema.properties.${key} must be a schema object`);
      }
    }
  }

  const required = schema.required;
  if (required !== undefined) {
    if (!Array.isArray(required)) {
      errors.push('inputSchema.required must be an array of property names');
    } else {
      const known = isPlainObject(properties) ? new Set(Object.keys(properties)) : new Set<string>();
      for (const key of required) {
        if (typeof key !== 'string') {
          errors.push('inputSchema.required entries must be strings');
          continue;
        }
        if (!known.has(key)) {
          errors.push(`inputSchema.required "${key}" is not declared in inputSchema.properties`);
        }
      }
    }
  } else {
    schema.required = [];
  }

  normalized.inputSchema = schema;
  delete normalized.parameters;

  // —— handler（兼容 execute 别名） ——
  const rawHandler = definition.handler ?? definition.execute;
  if (typeof rawHandler !== 'function') {
    errors.push('handler must be a callable function');
  } else {
    normalized.handler = rawHandler;
  }
  delete normalized.execute;

  return { ok: errors.length === 0, definition: normalized, errors, warnings };
}

/**
 * 校验通过才注册：失败时抛 ToolDefinitionError，且绝不调用 ctx.tools.register，
 * 所以坏定义不会在注册表里留下任何痕迹；成功时注册的是归一化后的定义。
 *
 * @returns ctx.tools.register 的返回值（注册句柄）
 */
export function registerToolChecked(
  ctx: ToolRegistryContext,
  definition: unknown,
  options: CheckToolDefOptions = {},
): unknown {
  const result = checkToolDef(definition, options);
  if (!result.ok) {
    throw new ToolDefinitionError(result.errors);
  }

  const onWarning = options.onWarning ?? defaultOnWarning;
  for (const warning of result.warnings) {
    onWarning(warning);
  }

  return ctx.tools.register(result.definition);
}
