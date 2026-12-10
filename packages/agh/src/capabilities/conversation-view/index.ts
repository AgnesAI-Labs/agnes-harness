/**
 * capability: tool:conversation.view 的统一出口。
 * 能力名：tool:conversation.view
 * 它做什么：从现有模块旁边导出会话视图贡献点的登记表、错误类型与上下文安装函数。
 * 源码里的调用形态：import { installConversationView } from 本目录，在 apply(ctx) 中安装后 register。
 * 为什么现有插件面替代不了：工具面只承载模型可调用条目，无法承载渲染槽位与视图生命周期。
 */

export * from './conversation-view.js'
export * from './plugin.js'
