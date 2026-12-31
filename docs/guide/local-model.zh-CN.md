# 使用本地模型

[English](local-model.md) | 简体中文

[文档](../README.zh-CN.md) · [无界面运行与回放](headless.zh-CN.md) · [配置](../reference/configuration.zh-CN.md)

可选包 `@agnes/model-adapters` 导出 modelAdaptersPlugin，注册 local-openai。在源码 runtime 中安装、信任该包，或将其注册入口纳入自己的插件。在配置档的 `providers.model-adapter.provider` 选择 local-openai，默认不会选中。推理复用现有 pi-ai OpenAI-compatible wire adapter，包含流式输出、工具和多模态转换。

提前下载模型，启动本地服务，再使用其 OpenAI-compatible endpoint：

| Server | 常见 base URL |
| --- | --- |
| Ollama | `http://127.0.0.1:11434/v1` |
| LM Studio | `http://127.0.0.1:1234/v1` |
| vLLM | `http://127.0.0.1:8000/v1` |

地址仅为示例，以服务实际配置为准。adapter 在缺少 /v1 时补上，不下载模型、不联系外部推理服务。runtime、服务和模型文件安装完成后，该配置可离线运行。服务安装与模型质量取决于具体环境；adapter 不根据模型名称推断能力。

## 通过 Web 配置

本地服务若支持 OpenAI `/chat/completions`，也可直接通过 **设置 → 模型与账号 → 添加账号 → 兼容 OpenAI 的接口**配置，无需安装上面的可选适配器。填服务地址，读取或手填模型 ID，测试并保存，再在新对话中选择模型。只有服务允许无密钥请求时才留空 API key：推理发送占位 bearer `no-key`，列举模型不发送凭据。这类账户模型使用原生工具调用，文本／图片输入类型可以逐模型配置。按实际加载的模型设置上下文窗口和最大输出 Token，单凭模型 ID 无法确认容量。需要显式能力元数据或本地适配器的发现／录制控制时，使用下面的 profile 路由。

编辑兼容账号时，如果重新输入了原 API Key，请点击「获取模型」恢复原有选择。手动添加的模型即使未出现在最新列表中，也会保留勾选。要移除模型，请取消勾选并确认移除。

若**获取模型**时，端点为某个对话模型同时返回 `reasoning: true` 和 `reasoning_levels` 列表，账户只提供列表中 AGH 识别的推理档位。选定档位后，请求通过 `reasoning_effort` 发送。手填模型 ID 不会声明推理能力。保存时会再次核对列表；被移除的档位不再可用，也不能设为新的默认值。如果暂时无法读取模型列表，仍可保存手填模型；已验证的档位仅在保留同一已保存连接时继续有效。

## Profile route

在现有 profile 的 provider 配置中添加路由，按需保留 provider package 和其他路由。插件包也必须在 profile 的 package tree 中。

```yaml
packages:
  - id: "@agnes/model-adapters"
    source: "file:./model-adapters"
providers:
  model-adapter: { provider: local-openai }
provider:
  package: "@agnes/ai"
  catalog: { include: [] }
  routes:
    - route: local
      api: local-openai
      baseUrl: http://127.0.0.1:11434/v1
      compat:
        keyless: true
        discover: true
        modelDefaults:
          contextWindow: 32768
          maxTokens: 4096
          reasoning: false
          input: [text]
          thinkingReplay: drop
          contract_id: null
      models: []
```

对发现的模型使用硬预算时，必须在 `modelDefaults.cost` 中声明 input、output、cacheRead 和 cacheWrite 四项费率。已确认端点免费时，四项均填零。

discover: true 在创建 adapter 时读取 /v1/models。容量和能力声明应适用于实际加载的模型；发现接口仅返回 ID，不提供这些保证。自动发现要求显式 keyless: true，且不能同时指定 credentialRef。不选择 keyless 时，pi-ai 会拒绝未绑定凭证的推理。需鉴权的发现操作可使用下面的 helper，再把已审核的完整 model record 保存到路由，通过现有 secret store 绑定凭证。不要将 key 写入 baseUrl 或 compat。

若不希望启动时发现模型，省略 discover，并在 models 中提供完整记录（id/name/api/route/baseUrl/reasoning/input/cost/contextWindow/maxTokens/toolCallFormats/thinkingReplay/contract_id）。model record 使用 api: openai-completions；route 使用 api: local-openai 选择 registry entry。这样可使用已审核的静态目录离线启动。

通过现有会话模型选择器选返回的 ID，例如 `--model primary=local/qwen2.5:7b`。只有模型和服务确实支持图片时才选 input: [text, image]。工具支持同时取决于模型和服务的 OpenAI-compatible 实现。compat.wireCompat 可传入 pi-ai wire compatibility 选项，与 AGH 配置键分开。

`toolCallFormats` 说明模型的工具调用以什么形式返回。`native` 表示通过服务的原生 tool-call 字段返回；此时 AGH 不会把回答中形似调用的文本当作调用执行，且在任何路由上都不从推理中读取调用。若模型以文本形式写出调用，就在 `native` 之外或代替它列出这些格式，例如 `toolCallFormats: [hermes_tool_call]`（`<tool_call>{...}</tool_call>`）、`qwen3_coder`（`<function=...>`）、`anthropic_invoke` 或 `inline_json`；AGH 只按这些格式从回答文本中读取调用。没有列出任何文本格式的记录不做文本恢复，`[]` 也一样。自动发现的模型中 ID 含 `qwen` 的默认取 `[native, qwen3_coder]`，与内置目录一致，因为 Qwen 模型已知会把这种语法写进回答；`modelDefaults` 或模型记录中写明的 `toolCallFormats` 会替换这个默认值。在设置中保存的 OpenAI-compatible 端点，其模型只声明 `native`。

识别行内 JSON 调用时，开头的顶层 `name` 必须与本次提供的工具名完全相同。普通 JSON 总结可以包含 `ready` 状态值，也可以在嵌套记录里写出 `read`。

## 显式发现与录制

```ts
import { discoverLocalModels } from '@agnes/model-adapters'
const ids = await discoverLocalModels({
  baseUrl: 'http://127.0.0.1:11434/v1',
  signal: controller.signal,
  // credential: valueFromYourSecretStore, // 仅用于需要鉴权的服务
})
```

发现会拒绝 redirect、URL 中的 userinfo/query/fragment、无效/重复 ID、超过 4096 个模型或 1 MiB 的响应。超时为五秒；keyless 服务不发送 Authorization header。失败不回退到厂商目录。

添加 `compat.recordFile: /absolute/responses.jsonl` 可录制模型回复，供[回放](headless.zh-CN.md)使用。文件必须不存在。一份 adapter 实例写一个文件；用于回放时使用单一路由。model record 的零 cost 代表本地计费配置，不表示缺少 token usage；runtime usage 事件仍会填入指标。

已知的 Agnes 图片和视频生成模型、agnes-sys1 与 jev 系列辅助模型，以及语音/TTS/STT、OpenAI 图像、向量嵌入与内容审核模型 ID 都不会出现在对话模型列表中（包括中转账户），也不能保存为默认或辅助对话模型。如果旧账户已选择此类模型，请先改选支持对话的模型，再启动会话或定时任务。支持图片输入的对话模型仍然可用。

### 支持图片的模型

在模型账户中选择模型，若接口支持图片，可勾选 **输入类型 → 图片**。接口报告的输入类型和容量会自动带出。内置目录的输入类型只适用于匹配的协议和端点；其他端点默认只支持文本。若端点未报告容量，已知模型 ID 沿用目录容量，未知 ID 默认使用 128K 窗口和 8,192 输出 Token。未知模型仍是这组默认值时，重新获取列表会换成接口最新报告的容量；报告的窗口达到 1,000,000 时，输出为 128,000 Token。手动改过的上限会保留，留空的那一项仍由系统自动决定。重新获取列表时，若接口报告的值更低，已保存的上限会随之降低；改了还没保存的上限不受影响。手动调整输入类型后，点击「使用目录输入类型」并保存，即可恢复自动识别。每个模型分别保存选择，重新获取模型列表也会保留选择。至少保留一种输入类型，保存后按现有规则对新会话生效。

Agnes AI 和 DeepSeek 的 API key 账号可以从本端点发现新的对话模型。没有已知价格的新模型只能用于未设置硬预算上限的轮次。刷新成功后，下架模型和移除的图片能力会从目录消失；显式设置的输入类型仍然生效。当前模型下架后需要重新选择。
