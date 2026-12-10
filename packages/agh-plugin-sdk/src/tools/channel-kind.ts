/**
 * CAPABILITY: tool:channelKind
 *
 * 能力名: tool:channelKind
 *
 * 做什么: 提供只读的通道形态（channel kind）查询面。向插件注册上下文暴露
 *        ctx.tools.register 可注册的 channelKind 工具，并在同一模块内维护通道在
 *        注册期声明的 chatTypes / supportsThreads 描述表。agent 在生成回复前用它
 *        判断当前会话是公共房间（channel / group）还是一对一（direct），据此决定
 *        是否广播、是否保留 replyMessageId、以及长回复按哪种语义分片。
 *
 * 源码里的调用形态:
 *        registerChannelKindTool(ctx, { channelId: `now4real` });
 *        // 等价的底层写法:
 *        ctx.tools.register(createChannelKindTool({ channelId: `now4real` }));
 *        // 通道插件注册期声明自己的形态:
 *        registerChannelKindDescriptor({ channelId: `now4real`, kind: `channel`, chatTypes: [`group`] });
 *        // agent 侧工具调用（不传参时取当前会话）:
 *        await tools.channelKind({});
 *        // => { channelId: `now4real`, kind: `channel`, isGroup: true, chatType: `group`,
 *        //      chatTypes: [`group`], supportsThreads: false, source: `registry` }
 *
 * 为什么现有插件面替代不了:
 *        通道插件只能在自身注册时读到 capabilities.chatTypes，agent 在工具调用期
 *        拿不到稳定的 kind 字段；ctx.skills.register 面向技能清单，不返回会话形态。
 *        Now4real 这类「每页一个公共房间」的通道必须被识别为 group，否则回复会按
 *        私聊单发，丢掉 replyMessageId 语义，并把长回复分片错算成一对一长度。因此
 *        需要一个以只读方式返回通道 kind 的工具面，而不是让每个插件各自猜测。
 *
 * 导出建议: 由 packages/agh-plugin-sdk/src/tools/index.ts 追加
 *        `export * from './channel-kind.js';`
 */

/** 通道会话形态。channel = 群 / 房间类，direct = 一对一，unknown = 未声明。 */
export type ChannelKind = 'channel' | 'direct' | 'unknown';

/** 形态来源。registry = 通道插件注册期声明；invocation = 调用上下文推断；default = 兜底。 */
export type ChannelKindSource = 'registry' | 'invocation' | 'default';

/** 通道在注册期声明的形态描述。 */
export interface ChannelKindDescriptor {
  channelId: string;
  label?: string;
  kind: ChannelKind;
  chatTypes?: string[];
  supportsThreads?: boolean;
}

/** 解析输入：既可来自注册表，也可来自调用上下文。 */
export interface ChannelKindResolutionInput {
  channelId?: string;
  chatType?: string;
  chatTypes?: string[];
  supportsThreads?: boolean;
}

/** 解析结果。 */
export interface ChannelKindResolution {
  channelId: string;
  kind: ChannelKind;
  chatType: string;
  chatTypes: string[];
  supportsThreads: boolean;
  source: ChannelKindSource;
}

/** 工具入参。 */
export interface ChannelKindToolArgs {
  channelId?: string;
  chatType?: string;
}

/** 工具调用期由运行时注入的会话上下文。 */
export interface ChannelKindToolSessionContext {
  channelId?: string;
  chatType?: string;
  config?: unknown;
}

/** 工具返回值。 */
export interface ChannelKindToolResult {
  channelId: string;
  kind: ChannelKind;
  isGroup: boolean;
  chatType: string;
  chatTypes: string[];
  supportsThreads: boolean;
  source: ChannelKindSource;
}

/** ctx.tools.register 接受的工具定义。 */
export interface ChannelKindToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: (
    args?: ChannelKindToolArgs,
    ctx?: ChannelKindToolSessionContext,
  ) => Promise<ChannelKindToolResult>;
}

/** 插件注册上下文的最小结构，避免本模块依赖上层实现。 */
export interface ChannelKindToolHost {
  tools: {
    register: (tool: ChannelKindToolDefinition) => void;
  };
}

/** 工具创建选项。 */
export interface ChannelKindToolOptions {
  name?: string;
  channelId?: string;
  description?: string;
}

export const CHANNEL_KIND_TOOL_NAME = 'channelKind';

const CHANNEL_KIND_TOOL_DESCRIPTION =
  'Report the kind of the channel this conversation belongs to (channel/room ' +
  'vs direct), together with the chat types and threading support declared by ' +
  'the channel plugin. Call it before formatting a reply whose shape depends on ' +
  'group semantics.';

export const CHANNEL_KIND_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    channelId: {
      type: 'string',
      description: 'Channel id to inspect. Defaults to the channel of the current session.',
    },
    chatType: {
      type: 'string',
      description: 'Chat type of the current session when the runtime already knows it (group, direct).',
    },
  },
  required: [],
};

const descriptors = new Map<string, ChannelKindDescriptor>();

function normalizeKind(value: unknown): ChannelKind {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return 'unknown';
  if (raw === 'channel' || raw === 'group' || raw === 'room' || raw === 'guild') {
    return 'channel';
  }
  if (raw === 'direct' || raw === 'dm' || raw === 'private' || raw === 'im') {
    return 'direct';
  }
  return 'unknown';
}

function normalizeChatTypes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const raw = String(item ?? '').trim().toLowerCase();
    if (raw && !out.includes(raw)) out.push(raw);
  }
  return out;
}

function kindFromChatTypes(chatType: string, chatTypes: string[]): ChannelKind {
  if (chatType === 'group' || chatType === 'channel' || chatType === 'room') return 'channel';
  if (chatType === 'direct' || chatType === 'dm') return 'direct';
  if (chatTypes.includes('group') || chatTypes.includes('channel')) return 'channel';
  if (chatTypes.includes('direct') || chatTypes.includes('dm')) return 'direct';
  return 'unknown';
}

/** 通道插件在注册期声明自己的会话形态，重复注册以最后一次为准。 */
export function registerChannelKindDescriptor(
  descriptor: ChannelKindDescriptor,
): ChannelKindDescriptor {
  const channelId = String(descriptor?.channelId ?? '').trim();
  if (!channelId) {
    throw new Error('channelKind: descriptor.channelId is required');
  }
  const normalized: ChannelKindDescriptor = {
    channelId,
    ...(descriptor.label ? { label: descriptor.label } : {}),
    kind: normalizeKind(descriptor.kind),
    chatTypes: normalizeChatTypes(descriptor.chatTypes),
    supportsThreads: descriptor.supportsThreads === true,
  };
  descriptors.set(channelId, normalized);
  return normalized;
}

export function getChannelKindDescriptor(channelId: string): ChannelKindDescriptor | undefined {
  const key = String(channelId ?? '').trim();
  return key ? descriptors.get(key) : undefined;
}

export function listChannelKindDescriptors(): ChannelKindDescriptor[] {
  return [...descriptors.values()];
}

/** 仅用于测试与热重载：清空注册表。 */
export function clearChannelKindDescriptors(): void {
  descriptors.clear();
}

/** 合并注册表与调用上下文，得出当前会话的通道形态。 */
export function resolveChannelKind(
  input: ChannelKindResolutionInput = {},
): ChannelKindResolution {
  const requestedChannelId = String(input.channelId ?? '').trim();
  const descriptor = getChannelKindDescriptor(requestedChannelId);
  const invocationChatType = String(input.chatType ?? '').trim().toLowerCase();
  const invocationChatTypes = normalizeChatTypes(input.chatTypes);

  const chatTypes = descriptor?.chatTypes?.length ? descriptor.chatTypes : invocationChatTypes;

  let kind: ChannelKind = descriptor ? normalizeKind(descriptor.kind) : 'unknown';
  let source: ChannelKindSource = descriptor ? 'registry' : 'default';

  if (kind === 'unknown') {
    const derived = kindFromChatTypes(invocationChatType, chatTypes);
    if (derived !== 'unknown') {
      kind = derived;
      source = 'invocation';
    }
  }

  const chatType =
    invocationChatType ||
    (chatTypes.includes('group')
      ? 'group'
      : chatTypes.includes('direct')
        ? 'direct'
        : '');

  return {
    channelId: requestedChannelId || descriptor?.channelId || '',
    kind,
    chatType,
    chatTypes,
    supportsThreads: descriptor?.supportsThreads === true || input.supportsThreads === true,
    source,
  };
}

/** 工具的实现体：纯函数，便于单测与在无运行时环境下复用。 */
export function handleChannelKind(
  args: ChannelKindToolArgs = {},
  ctx: ChannelKindToolSessionContext = {},
): ChannelKindToolResult {
  const channelId = String(args?.channelId ?? ctx?.channelId ?? '').trim();
  const chatType = String(args?.chatType ?? ctx?.chatType ?? '').trim().toLowerCase();
  const resolution = resolveChannelKind({ channelId, chatType });
  return {
    channelId: resolution.channelId,
    kind: resolution.kind,
    isGroup: resolution.kind === 'channel',
    chatType: resolution.chatType,
    chatTypes: resolution.chatTypes,
    supportsThreads: resolution.supportsThreads,
    source: resolution.source,
  };
}

/** 构造 ctx.tools.register 可直接接收的工具定义。 */
export function createChannelKindTool(
  options: ChannelKindToolOptions = {},
): ChannelKindToolDefinition {
  const scopedChannelId = String(options.channelId ?? '').trim();
  const name = String(options.name ?? '').trim() || CHANNEL_KIND_TOOL_NAME;
  const description = String(options.description ?? '').trim() || CHANNEL_KIND_TOOL_DESCRIPTION;

  return {
    name,
    description,
    parameters: CHANNEL_KIND_TOOL_PARAMETERS,
    handler: async (args = {}, ctx = {}) => {
      const channelId = String(args?.channelId ?? ctx?.channelId ?? scopedChannelId).trim();
      return handleChannelKind(
        { channelId, chatType: args?.chatType ?? ctx?.chatType },
        ctx,
      );
    },
  };
}

/** 共享默认实例，未做通道限定时可直接注册。 */
export const channelKindTool: ChannelKindToolDefinition = createChannelKindTool();

/** 主入口：把 channelKind 工具挂到插件注册上下文上。 */
export function registerChannelKindTool(
  host: ChannelKindToolHost,
  options: ChannelKindToolOptions = {},
): ChannelKindToolDefinition {
  const register = host?.tools?.register;
  if (typeof register !== 'function') {
    throw new Error('channelKind: ctx.tools.register is required to mount the tool');
  }
  const tool = createChannelKindTool(options);
  register.call(host.tools, tool);
  return tool;
}

export default registerChannelKindTool;
