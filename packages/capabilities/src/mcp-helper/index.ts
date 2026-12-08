/**
 * capability: tool:mcp-helper
 *
 * 能力名：tool:mcp-helper
 * 它做什么：按配置连接一个或多个 MCP 服务器，发现其工具清单，并把每个 MCP 工具
 * 注册成 mcp.<server>.<tool>，让外部工具面能进入 AGH Harness 的工具表。
 * 源码里的调用形态：apply(ctx, { servers, factory }) 内先 factory.connect(server) 取到
 * client，再 client.listTools() 逐条 ctx.tools.register({ name, description, parameters,
 * handler: (args, callCtx) => client.callTool(toolName, args, callCtx) })；返回的 dispose
 * 逐个反注册并关闭连接。
 * 为什么现有插件面替代不了：ctx.tools.register 只接受函数式 handler，插件侧没有 MCP 客户端的
 * 进程/HTTP 传输、初始化握手、工具清单发现和生命周期回收；cordis.patch.yml 只能写静态配置，
 * 运行时无法持有长连接。缺本能力时，插件只能把整个 MCP 客户端手写进插件里。
 */

export interface ToolCallContext {
  signal?: AbortSignal;
  sessionId?: string;
}

export interface ToolRegistration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: (args: Record<string, unknown>, callCtx: ToolCallContext) => Promise<unknown>;
}

export interface ToolsRegistry {
  register(tool: ToolRegistration): () => void;
}

export interface CapabilityContext {
  tools: ToolsRegistry;
}

export type McpTransportConfig =
  | { kind: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { kind: 'http'; url: string; headers?: Record<string, string> };

export interface McpServerConfig {
  name: string;
  transport: McpTransportConfig;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** 单个 MCP 服务器的连接，由实现方提供传输与协议细节。 */
export interface McpClient {
  listTools(): Promise<McpToolDescriptor[]>;
  callTool(name: string, args: Record<string, unknown>, callCtx: ToolCallContext): Promise<unknown>;
  close(): Promise<void>;
}

export interface McpClientFactory {
  connect(config: McpServerConfig): Promise<McpClient>;
}

export interface McpHelperOptions {
  servers: McpServerConfig[];
  factory: McpClientFactory;
}

export const mcpHelperCapability = {
  name: 'tool:mcp-helper',
  summary:
    '为 AGH Harness 补上 MCP 助手能力：连接 MCP 服务器、发现工具并注册为 mcp.<server>.<tool>，解决插件侧没有 MCP 客户端、外部工具面进不了工具表的问题。',
  async apply(ctx: CapabilityContext, options: McpHelperOptions): Promise<() => Promise<void>> {
    const disposers: Array<() => void> = [];
    const clients: McpClient[] = [];

    for (const server of options.servers) {
      const client = await options.factory.connect(server);
      clients.push(client);
      const tools = await client.listTools();
      for (const tool of tools) {
        disposers.push(
          ctx.tools.register({
            name: 'mcp.' + server.name + '.' + tool.name,
            description: tool.description ?? 'MCP 工具 ' + server.name + '/' + tool.name,
            parameters: tool.inputSchema,
            handler: (args, callCtx) => client.callTool(tool.name, args, callCtx),
          }),
        );
      }
    }

    return async () => {
      for (const dispose of disposers.reverse()) {
        dispose();
      }
      for (const client of clients.reverse()) {
        await client.close();
      }
    };
  },
};
