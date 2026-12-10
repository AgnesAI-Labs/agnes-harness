/**
 * capability: tool:browser
 *
 * 能力名：tool:browser
 * 它做什么：把浏览器动作面（导航、观察快照、点击、输入、按键、截图、结构化抽取）
 * 注册成一组 browser.* 工具，交给 AGH Harness 的工具表统一调度。
 * 源码里的调用形态：ctx.tools.register({ name, description, parameters, handler })，
 * 每个动作注册一次，handler 内通过 driver.command(method, params, callCtx) 把请求下发到
 * 浏览器会话；apply 返回的 dispose 逐个反注册。
 * 为什么现有插件面替代不了：现有插件面只提供 ctx.tools.register 这一个注册原语，
 * 插件侧拿不到浏览器会话、标签页归属、连接握手与重连通道；cordis.patch.yml 只是声明式补丁，
 * 无法在运行时建立到浏览器扩展的连接。缺本能力时，注册出来的工具只是落不到浏览器的空壳。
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

/** 浏览器动作面的执行通道，由持有浏览器连接的一方注入。 */
export interface BrowserDriver {
  command(method: string, params: Record<string, unknown>, callCtx: ToolCallContext): Promise<unknown>;
}

interface BrowserToolSpec {
  name: string;
  method: string;
  description: string;
  parameters: Record<string, unknown>;
}

const sessionParam = { type: 'string', description: '目标会话 ID，省略时使用调用上下文里的会话。' };

const BROWSER_TOOL_SPECS: BrowserToolSpec[] = [
  {
    name: 'browser.navigate',
    method: 'tool.navigate',
    description: '在会话拥有的标签页中打开 URL，并等待目标可交互。',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' }, session_id: sessionParam },
      required: ['url'],
    },
  },
  {
    name: 'browser.snapshot',
    method: 'tool.snapshot',
    description: '读取当前页面的可操作元素快照，返回供后续动作引用的 ref。',
    parameters: { type: 'object', properties: { session_id: sessionParam }, required: [] },
  },
  {
    name: 'browser.click',
    method: 'tool.click',
    description: '按 ref 或选择器点击页面元素。',
    parameters: {
      type: 'object',
      properties: { ref: { type: 'string' }, selector: { type: 'string' }, session_id: sessionParam },
      required: [],
    },
  },
  {
    name: 'browser.type',
    method: 'tool.type',
    description: '向输入元素写入文本，并派发真实输入事件。',
    parameters: {
      type: 'object',
      properties: { ref: { type: 'string' }, text: { type: 'string' }, session_id: sessionParam },
      required: ['text'],
    },
  },
  {
    name: 'browser.key',
    method: 'tool.key',
    description: '向当前焦点发送按键。',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' }, session_id: sessionParam },
      required: ['key'],
    },
  },
  {
    name: 'browser.screenshot',
    method: 'tool.screenshot',
    description: '截取视口或指定元素的 PNG。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        full_page: { type: 'boolean' },
        out: { type: 'string' },
        session_id: sessionParam,
      },
      required: [],
    },
  },
  {
    name: 'browser.extract',
    method: 'tool.extract',
    description: '从页面结构化抽取表格或字段列表。',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        target: { type: 'string' },
        format: { type: 'string' },
        session_id: sessionParam,
      },
      required: [],
    },
  },
];

export const browserCapability = {
  name: 'tool:browser',
  summary:
    '为 AGH Harness 补上浏览器动作面：把导航、观察、点击、输入、按键、截图与抽取注册为 browser.* 工具，解决插件拿不到浏览器会话、注册出的工具无法真正作用到浏览器的问题。',
  apply(ctx: CapabilityContext, driver: BrowserDriver): () => void {
    const disposers = BROWSER_TOOL_SPECS.map((spec) =>
      ctx.tools.register({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        handler: (args, callCtx) => driver.command(spec.method, args, callCtx),
      }),
    );
    return () => {
      for (const dispose of disposers.reverse()) {
        dispose();
      }
    };
  },
};
