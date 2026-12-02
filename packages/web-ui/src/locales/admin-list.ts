import type { LocaleCatalog } from '../ui-locale.js'

export const ADMIN_LIST_LOCALE_NAMESPACE = '@agnes/web-ui/admin-list'

export const adminListLocaleCatalog: LocaleCatalog = {
  en: {
    'row.actions': 'Plugin actions',
    'row.technicalDetails': 'Technical details',
    'row.versions': 'Versions · {version}',
    'row.version': 'Version',

    'list.failure': 'The plugin could not load. Review its details and retry.',
    'surface.open-aria': 'Open the {surfaceId} page for {packageId} at {mount}',
    'surface.open-page': 'Open page · {mount}',
    'orphan.title': 'Leftover usage',
    'orphan.release-all': 'Release all',
    'orphan.snapshot': 'snapshot',
    'orphan.release': 'Release',
    'compatibility.label': 'Compatibility',
    'compatibility.supported': 'Compatible',
    'compatibility.supportedHelp': 'This plugin is compatible with the current installation.',
    'compatibility.unsupportedHelp': 'This plugin requires a different runtime or API version.',
    'compatibility.unsupported': 'Unsupported',
    'switch.disable': 'Request to disable {id}',
    'switch.enable': 'Request to enable {id}',
    'empty.loading': 'Loading plugin status…',
    'empty.installed': 'No packages are installed',
    'empty.installed-unknown': 'Installed status is not yet confirmed',
    'empty.query': 'No plugins match',
    'empty.catalog': 'No plugins are available in the catalog right now',
    'empty.installed-help': 'Plugins give Agnes new capabilities. Start with an official example.',
    'empty.installed-recovery':
      'The backend has not confirmed the installed state; it will refresh after recovery.',
    'empty.catalog-help': 'Adjust the search term or confirm the catalog connection and try again.',
    'inventory.stale': 'Showing the last-read state; the backend has not confirmed it yet.',
    'held-history.one':
      'Existing conversations keep the previous version for 1 enabled plugin; new chats use the current version.',
    'held-history.many':
      'Existing conversations keep the previous version for {count} enabled plugins; new chats use the current version.',
    'row.details': 'View details for {id}',
    'load-more': 'Load more catalog entries',
  },
  'zh-CN': {
    'row.actions': '插件操作',
    'row.technicalDetails': '技术详情',
    'row.versions': '版本 · {version}',
    'row.version': '版本',

    'list.failure': '未能加载插件。请检查详情后重试。',
    'surface.open-aria': '打开 {packageId} 的 {surfaceId} 页面 {mount}',
    'surface.open-page': '打开页面 · {mount}',
    'orphan.title': '遗留占用',
    'orphan.release-all': '全部释放',
    'orphan.snapshot': '快照',
    'orphan.release': '释放',
    'compatibility.label': '兼容',
    'compatibility.supported': '兼容',
    'compatibility.supportedHelp': '此插件兼容当前安装。',
    'compatibility.unsupportedHelp': '此插件需要不同的运行环境或 API 版本。',
    'compatibility.unsupported': '不支持',
    'switch.disable': '请求停用 {id}',
    'switch.enable': '请求启用 {id}',
    'empty.loading': '正在读取插件状态…',
    'empty.installed': '尚未安装插件',
    'empty.installed-unknown': '已安装状态暂不可确认',
    'empty.query': '没有匹配的插件',
    'empty.catalog': '目录暂时没有可显示的插件',
    'empty.installed-help': '插件让 Agnes 获得新能力，可以从官方示例开始。',
    'empty.installed-recovery': '后台尚未确认当前已安装状态；恢复后会自动刷新。',
    'empty.catalog-help': '请调整搜索词，或确认目录连接后重试。',
    'inventory.stale': '以下为上次读取的状态，当前后台尚未确认。',
    'held-history.one':
      '已有对话继续使用原来的插件版本（涉及 1 个插件）；新对话将使用当前版本，点击任意插件可查看详情。',
    'held-history.many':
      '已有对话继续使用原来的插件版本（涉及 {count} 个插件）；新对话将使用当前版本，点击任意插件可查看详情。',
    'row.details': '查看 {id} 的详情',
    'load-more': '加载更多目录条目',
  },
}
