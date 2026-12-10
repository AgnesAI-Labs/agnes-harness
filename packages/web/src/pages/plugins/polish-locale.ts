import type { LocaleCatalog } from '@agnes/web-ui'

export const PLUGIN_ACTIONS_NAMESPACE = '@agnes/web/plugin-actions'
export const pluginActionsCatalog: LocaleCatalog = {
  en: {
    install: 'Install or create',
    fromSource: 'Install a plugin from a file or link',
    withAgent: 'Ask an agent to create a plugin',
    tools: 'Add external tool',
    addTool: 'Connect a service',
    preset: 'Choose a preset',
    channel: 'Add connection',
    sessionChannel: 'Connect to a session',
    dedicatedChannel: 'Create a dedicated connection',
    retry: 'Try again',
  },
  'zh-CN': {
    install: '安装或创建',
    fromSource: '从本地或链接安装插件',
    withAgent: '让智能体创建插件',
    tools: '添加外部工具',
    addTool: '连接外部服务',
    preset: '从预设添加',
    channel: '添加连接',
    sessionChannel: '连接到会话',
    dedicatedChannel: '新建专用连接',
    retry: '重试',
  },
}
