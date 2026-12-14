/**
 * capability: pluginApi
 *
 * 能力名：pluginApi（新增插件 API 导出入口）
 * 它做什么：从插件 API 入口导出 webServer、connection.rpc、systemPrompt、workingDirectory、attachments
 *   和会话模式状态服务，并汇总为插件上下文注入类型，供宿主和插件项目统一引用。
 * 源码里的调用形态：
 *   import type { ExtractedPluginApi } from '@agh/plugin-api'
 *   const api: ExtractedPluginApi = { webServer, connection, systemPrompt, workingDirectory, attachments }
 * 为什么现有插件面替代不了：这是纯导出聚合，不实现任何缺口能力；单独成组是为了让新增服务
 *   从同一入口进入插件上下文类型，避免各插件重复声明。
 */
export * from './web-server.js'
export * from './rpc-connection.js'
export * from './system-prompt.js'
export * from './workspace.js'
export * from './attachments.js'
export * from './modes.js'

import type { WebServer } from './web-server.js'
import type { ConnectionRpc } from './rpc-connection.js'
import type { SystemPromptService } from './system-prompt.js'
import type { WorkingDirectoryService } from './workspace.js'
import type { AttachmentsService } from './attachments.js'
import type { OfficeModesService } from './modes.js'

export interface PluginConnectionApi {
  rpc: ConnectionRpc
}

export interface ExtractedPluginApi {
  webServer: WebServer
  connection: PluginConnectionApi
  systemPrompt: SystemPromptService
  workingDirectory: WorkingDirectoryService
  attachments: AttachmentsService
  officeModes?: OfficeModesService
}
