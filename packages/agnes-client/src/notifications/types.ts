/**
 * capability: client_api:notifications
 *
 * 能力名：client_api:notifications（客户端通知 API）
 * 它做什么：给 Web 侧插件一次性提供「发系统通知 / 撤回 / 计数徽标 / 权限申请 / 按钮回执」的稳定客户端
 *   API（ctx.client.notifications），页面 Notification、Service Worker showNotification、桌面宿主原生通道
 *   三种投递方式由 API 自己选，插件不再写环境嗅探。
 * 源码里的调用形态：lib/client.js 直接调浏览器全局 —— new Notification(title, { body, icon, tag,
 *   silent, requireInteraction })、navigator.serviceWorker.ready.then(r => r.registration.showNotification(
 *   title, opts))、navigator.setAppBadge(n) / navigator.clearAppBadge()、Notification.requestPermission()，
 *   并在 Android Chrome 上捕获 Illegal constructor 之后自己改走 Service Worker。
 * 为什么现有插件面替代不了：AGH 现在只有 ctx.tools / ctx.events / 服务注入，没有浏览器通知门面；插件各自
 *   new Notification 拿不到宿主统一的通知账本（离开时保留、回到页面撤回、自动关闭策略）、权限状态与按钮
 *   回执路由，只能各写一份嗅探，行为互不一致。
 */

export type NotificationChannel = 'page' | 'service-worker' | 'host'

export interface NotificationAction {
  id: string
  title: string
  intent?: 'primary' | 'destructive'
}

export interface NotificationSound {
  kind: 'builtin' | 'custom' | 'system'
  url?: string
  volume?: number
}

export interface RaiseNotificationInput {
  /** 不传由 API 生成，撤回时也用这个 id */
  id?: string
  /** 归属会话：同一会话的新通知替换旧通知，回到页面时按会话撤回 */
  sessionId?: string
  title: string
  body?: string
  icon?: string
  /** 同 tag 的通知互相替换，避免通知中心堆叠 */
  tag?: string
  lang?: string
  silent?: boolean
  sound?: NotificationSound
  /** 最多取前两项，平台不支持按钮时由 API 忽略 */
  actions?: NotificationAction[]
  /** true = 用户不点就不自动消失（审批类提醒） */
  requireInteraction?: boolean
  /** 缺省走服务级策略；null = 永不自动关闭 */
  autoDismissMs?: number | null
  onClick?: (handle: RaisedNotification) => void
  onAction?: (actionId: string, handle: RaisedNotification) => void
  onClose?: (handle: RaisedNotification) => void
}

export interface RaisedNotification {
  readonly id: string
  readonly channel: NotificationChannel
  readonly sessionId?: string
  readonly raisedAt: number
  readonly withdrawn: boolean
  /** 没发出去时的原因（权限被拒、平台不支持），写进插件诊断用 */
  readonly refusal?: string
  withdraw(): Promise<void>
}

export interface NotificationPermissionState {
  state: 'granted' | 'denied' | 'default' | 'unsupported'
  channel: NotificationChannel | null
  /** 当前通道能否在通知上带按钮 */
  canCarryActions: boolean
  reason?: string
}

export interface NotificationsClientApi {
  permission(): NotificationPermissionState
  requestPermission(): Promise<NotificationPermissionState>
  raise(input: RaiseNotificationInput): Promise<RaisedNotification>
  withdraw(id: string): Promise<void>
  withdrawSession(sessionId: string): Promise<void>
  withdrawTag(tag: string): Promise<void>
  withdrawAll(): Promise<void>
  live(): RaisedNotification[]
  setBadge(count: number): void
  clearBadge(): void
  /** 页面重新可见时调用：按策略撤回离开期间堆积的通知，返回撤回条数 */
  drain(options?: { keepWhileAway?: boolean }): Promise<number>
  /** Service Worker 的 notificationclick 消息桥调用，插件只实现 onAction 即可 */
  dispatchAction(notificationId: string, actionId: string): Promise<void>
  lastRefusal(): string | undefined
}
