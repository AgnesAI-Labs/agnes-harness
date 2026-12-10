/**
 * capability: client_api:commands（客户端命令注册面）
 *
 * 能力名：client_api:commands
 *
 * 做什么：把插件注册的斜杠命令收进一张命令表，统一维护主名、别名、用法、隐藏标记与处理函数，
 *        并向命令面板、输入框补全与执行链路提供查询、别名解析、描述符快照和本地执行。
 *
 * 源码里的调用形态（dsh 插件 lib/commands.js 里的 ctx.commands 用法）：
 *        ctx.commands.register({ name: 'помощь', aliases: ['help'], description, handler })
 *        ctx.commands.list()                        // 命令面板 / 补全快照
 *        ctx.commands.resolve('help')               // 别名归一
 *        await ctx.commands.execute('/помощь тема')  // 本地同步执行
 *
 * 为什么现有插件面替代不了：ctx.tools.register 注册的是模型可调用的工具，
 *        描述符必须是 JSON Schema，生命周期与可见性都落在模型上下文里，执行即产生 tool_call；
 *        客户端命令要的是纯文本补全项、别名词表、隐藏标记和本地同步执行，
 *        既不进模型上下文也不产生工具调用，两者契约不同，无法互相顶替。
 */

export interface CommandInput {
  /** 用户输入的原始行，例如 '/помощь тема'。 */
  raw: string;
  /** 归一化后的主命令名（小写、去掉前导斜杠）。 */
  name: string;
  /** 已切分的参数列表（支持单双引号包裹）。 */
  args: string[];
  /** 参数拼接后的可读文本。 */
  text: string;
  /** 触发来源，例如 'palette'、'composer'。 */
  source?: string;
}

export type CommandHandler = (input: CommandInput) => unknown | Promise<unknown>;

export interface CommandDefinition {
  name: string;
  description?: string;
  usage?: string;
  aliases?: string[];
  hidden?: boolean;
  handler: CommandHandler;
}

export interface CommandDescriptor {
  name: string;
  description: string;
  usage: string;
  aliases: string[];
  hidden: boolean;
}

export interface CommandResult {
  handled: boolean;
  name?: string;
  value?: unknown;
  error?: unknown;
}

export interface CommandsApi {
  register(definition: CommandDefinition): () => void;
  unregister(name: string): boolean;
  resolve(name: string): CommandDefinition | undefined;
  has(name: string): boolean;
  list(options?: { hidden?: boolean }): CommandDescriptor[];
  execute(raw: string, source?: string): Promise<CommandResult>;
  onChange(listener: (descriptors: CommandDescriptor[]) => void): () => void;
}

const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;

export function normalizeCommandName(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase();
}

export function tokenizeCommand(raw: string): { name: string; args: string[] } {
  const text = String(raw ?? '')
    .trim()
    .replace(/^\/+/, '');
  const tokens: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  const [name = '', ...args] = tokens;
  return { name: normalizeCommandName(name), args };
}

export class CommandsRegistry implements CommandsApi {
  readonly #definitions = new Map<string, CommandDefinition>();
  readonly #listeners = new Set<(descriptors: CommandDescriptor[]) => void>();

  register(definition: CommandDefinition): () => void {
    if (!definition || typeof definition !== 'object') {
      throw new Error('[agh] commands.register: definition is required');
    }
    const name = normalizeCommandName(definition.name);
    if (!name) throw new Error('[agh] commands.register: name is required');
    if (!NAME_PATTERN.test(name)) {
      throw new Error('[agh] commands.register: invalid command name ' + name);
    }
    if (typeof definition.handler !== 'function') {
      throw new Error('[agh] commands.register: handler of ' + name + ' is required');
    }
    if (this.#definitions.has(name)) {
      throw new Error('[agh] commands.register: ' + name + ' is already registered');
    }
    const aliases = (definition.aliases ?? [])
      .map(normalizeCommandName)
      .filter((alias) => alias && alias !== name);
    for (const alias of aliases) {
      if (!NAME_PATTERN.test(alias)) {
        throw new Error('[agh] commands.register: invalid alias ' + alias);
      }
      const owner = this.#definitions.get(alias);
      if (owner && owner.name !== name) {
        throw new Error('[agh] commands.register: alias ' + alias + ' is already used by ' + owner.name);
      }
    }
    const entry: CommandDefinition = {
      ...definition,
      name,
      aliases,
      usage: definition.usage ?? '/' + name,
    };
    this.#definitions.set(name, entry);
    for (const alias of aliases) this.#definitions.set(alias, entry);
    this.#emit();
    return () => {
      this.unregister(name);
    };
  }

  unregister(name: string): boolean {
    const key = normalizeCommandName(name);
    const entry = this.#definitions.get(key);
    if (!entry) return false;
    for (const candidate of [entry.name, ...(entry.aliases ?? [])]) {
      if (this.#definitions.get(candidate) === entry) this.#definitions.delete(candidate);
    }
    this.#emit();
    return true;
  }

  resolve(name: string): CommandDefinition | undefined {
    return this.#definitions.get(normalizeCommandName(name));
  }

  has(name: string): boolean {
    return this.#definitions.has(normalizeCommandName(name));
  }

  list(options: { hidden?: boolean } = {}): CommandDescriptor[] {
    const seen = new Set<CommandDefinition>();
    const descriptors: CommandDescriptor[] = [];
    for (const entry of this.#definitions.values()) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      if (!options.hidden && entry.hidden) continue;
      descriptors.push({
        name: entry.name,
        description: entry.description ?? '',
        usage: entry.usage ?? '/' + entry.name,
        aliases: [...(entry.aliases ?? [])],
        hidden: Boolean(entry.hidden),
      });
    }
    return descriptors.sort((left, right) => left.name.localeCompare(right.name));
  }

  async execute(raw: string, source?: string): Promise<CommandResult> {
    const { name, args } = tokenizeCommand(raw);
    const entry = this.#definitions.get(name);
    if (!entry) return { handled: false, name };
    const input: CommandInput = {
      raw: String(raw ?? ''),
      name: entry.name,
      args,
      text: args.join(' '),
      ...(source ? { source } : {}),
    };
    try {
      const value = await entry.handler(input);
      return { handled: true, name: entry.name, value };
    } catch (error) {
      return { handled: true, name: entry.name, error };
    }
  }

  onChange(listener: (descriptors: CommandDescriptor[]) => void): () => void {
    if (typeof listener !== 'function') return () => {};
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  dispose(): void {
    this.#definitions.clear();
    this.#listeners.clear();
  }

  #emit(): void {
    if (this.#listeners.size === 0) return;
    const descriptors = this.list({ hidden: true });
    for (const listener of [...this.#listeners]) {
      try {
        listener(descriptors);
      } catch (error) {
        // 订阅方异常不能打断命令表的注册与注销流程，错误交回调用方自己的日志通道。
        void error;
      }
    }
  }
}

export function createCommandsApi(): CommandsApi & { dispose(): void } {
  return new CommandsRegistry();
}

export interface CommandsHost {
  commands?: CommandsApi;
  effect?: (dispose: () => void) => void;
}

export const name = 'client-api-commands';

export function apply(ctx: CommandsHost): void {
  if (ctx.commands) return;
  const api = createCommandsApi();
  ctx.commands = api;
  ctx.effect?.(() => {
    api.dispose();
  });
}
