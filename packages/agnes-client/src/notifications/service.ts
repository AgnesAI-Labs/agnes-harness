/**
 * capability: client_api:notifications
 *
 * 能力名：client_api:notifications（客户端通知 API 的服务实现）
 * 它做什么：选通道、发通知、记账本、撤回、徽标计数、权限申请，并把按钮回执收敛到 onAction。
 * 源码里的调用形态：lib/client.js 里的 raiseToast / withdrawToasts / updateBadge 直接对着浏览器全局写死：
 *   new Notification(title, opts)（构造即执行，Android Chrome 抛 Illegal constructor 才回落）、
 *   navigator.serviceWorker.ready.then(r => r.registration.showNotification(...))、
 *   navigator.setAppBadge(n)；通知与页面的对应关系全靠插件自己维护的数组。
 * 为什么现有插件面替代不了：插件面没有浏览器全局的抽象层，谁发通知谁就得自己维护「哪条还活着、什么时候
 *   该撤回、权限变了怎么办」；同一个页面里两个插件各自 new Notification 会互相盖掉 tag，也没法在回到页面时
 *   统一收回。
 */

import type {
  NotificationChannel,
  NotificationPermissionState,
  NotificationsClientApi,
  RaiseNotificationInput,
  RaisedNotification,
} from './types.js'

export interface NotificationsHostBridge {
  available(): boolean
  raise(input: RaiseNotificationInput): Promise<{ withdraw(): Promise<void> }>
  setBadge?(count: number): void
  clearBadge?(): void
}

export interface NotificationsServiceOptions {
  /** 桌面端宿主注入的原生通道，缺省走浏览器 */
  host?: NotificationsHostBridge
  now?: () => number
  /** 缺省自动关闭时间；null = 永不自动关闭 */
  autoDismissMs?: number | null
}

interface ServiceWorkerRegistrationLike {
  showNotification(title: string, options?: Record<string, unknown>): Promise<void>
  getNotifications?(filter?: { tag?: string }): Promise<Array<{ close(): void }>>
}

const DEFAULT_AUTO_DISMISS_MS = 6000
let sequence = 0

class LiveNotification implements RaisedNotification {
  readonly id: string
  channel: NotificationChannel
  readonly sessionId?: string
  readonly tag?: string
  readonly raisedAt: number
  withdrawn = false
  refusal?: string

  private closers: Array<() => Promise<void> | void> = []
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(id: string, channel: NotificationChannel, sessionId: string | undefined, tag: string | undefined, raisedAt: number) {
    this.id = id
    this.channel = channel
    this.sessionId = sessionId
    this.tag = tag
    this.raisedAt = raisedAt
  }

  bind(close: () => Promise<void> | void): void {
    this.closers.push(close)
  }

  scheduleAutoDismiss(ms: number | null): void {
    this.clearTimer()
    if (ms === null || ms <= 0) return
    this.timer = setTimeout(() => {
      void this.withdraw()
    }, ms)
    const handle = this.timer as unknown as { unref?: () => void }
    handle.unref?.()
  }

  async withdraw(): Promise<void> {
    if (this.withdrawn) return
    this.withdrawn = true
    this.clearTimer()
    for (const close of this.closers.splice(0)) {
      try {
        await close()
      } catch {
        // 单条撤回失败不能打断批量撤回
      }
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}

export class NotificationsService implements NotificationsClientApi {
  private readonly options: NotificationsServiceOptions
  private readonly tracked = new Map<string, LiveNotification>()
  private readonly actionListeners = new Map<string, (actionId: string, handle: RaisedNotification) => void>()
  private refusal?: string

  constructor(options: NotificationsServiceOptions = {}) {
    this.options = options
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }

  lastRefusal(): string | undefined {
    return this.refusal
  }

  permission(): NotificationPermissionState {
    const host = this.options.host
    if (host && host.available()) {
      return { state: 'granted', channel: 'host', canCarryActions: true }
    }

    const ctor = (globalThis as { Notification?: { permission?: string } }).Notification
    if (ctor) {
      const state = ctor.permission
      if (state === 'granted') {
        return { state: 'granted', channel: 'page', canCarryActions: this.serviceWorkerAvailable() }
      }
      if (state === 'denied') {
        return { state: 'denied', channel: null, canCarryActions: false, reason: 'permission:denied' }
      }
      return { state: 'default', channel: null, canCarryActions: false, reason: 'permission:default' }
    }

    if (this.serviceWorkerAvailable()) {
      return { state: 'granted', channel: 'service-worker', canCarryActions: true }
    }

    return {
      state: 'unsupported',
      channel: null,
      canCarryActions: false,
      reason: 'no Notification constructor and no service worker registration',
    }
  }

  async requestPermission(): Promise<NotificationPermissionState> {
    const ctor = (globalThis as { Notification?: { requestPermission?: () => Promise<string> } }).Notification
    if (ctor && typeof ctor.requestPermission === 'function') {
      try {
        await ctor.requestPermission()
      } catch {
        // 系统层拒绝时部分浏览器直接抛，按当前状态回报即可
      }
    }
    return this.permission()
  }

  async raise(input: RaiseNotificationInput): Promise<RaisedNotification> {
    if (input.sessionId) await this.withdrawSession(input.sessionId)
    if (input.tag) await this.withdrawTag(input.tag)

    const permission = this.permission()
    const handle = new LiveNotification(
      input.id ?? `agh-notification-${++sequence}`,
      permission.channel ?? 'page',
      input.sessionId,
      input.tag,
      this.now(),
    )

    if (permission.state !== 'granted') {
      handle.refusal = permission.reason ?? `permission:${permission.state}`
      this.refusal = handle.refusal
      return handle
    }

    try {
      await this.dispatch(input, handle)
    } catch (error) {
      // 页面通道可能要到真正调用时才抛（Android Chrome 的 Illegal constructor），当场降级走 SW
      if (handle.channel !== 'service-worker' && this.serviceWorkerAvailable()) {
        try {
          await this.dispatchViaServiceWorker(input, handle)
          this.finish(input, handle)
          return handle
        } catch {
          // 继续走失败路径
        }
      }
      handle.refusal = error instanceof Error ? error.message : String(error)
      this.refusal = handle.refusal
      return handle
    }

    this.finish(input, handle)
    return handle
  }

  async withdraw(id: string): Promise<void> {
    const handle = this.tracked.get(id)
    if (!handle) return
    await handle.withdraw()
  }

  async withdrawSession(sessionId: string): Promise<void> {
    const victims = [...this.tracked.values()].filter(handle => handle.sessionId === sessionId)
    await Promise.all(victims.map(handle => handle.withdraw()))
  }

  async withdrawTag(tag: string): Promise<void> {
    const victims = [...this.tracked.values()].filter(handle => handle.tag === tag)
    await Promise.all(victims.map(handle => handle.withdraw()))
  }

  async withdrawAll(): Promise<void> {
    await this.drain()
  }

  async drain(options: { keepWhileAway?: boolean } = {}): Promise<number> {
    if (options.keepWhileAway) return 0
    const victims = [...this.tracked.values()].filter(handle => !handle.withdrawn)
    await Promise.all(victims.map(handle => handle.withdraw()))
    this.tracked.clear()
    this.actionListeners.clear()
    return victims.length
  }

  live(): RaisedNotification[] {
    return [...this.tracked.values()].filter(handle => !handle.withdrawn)
  }

  setBadge(count: number): void {
    const value = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
    const host = this.options.host
    if (host?.setBadge) {
      host.setBadge(value)
      return
    }
    const navigatorLike = (globalThis as {
      navigator?: { setAppBadge?: (value?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
    }).navigator
    if (!navigatorLike) return
    try {
      if (value > 0) void navigatorLike.setAppBadge?.(value)
      else void navigatorLike.clearAppBadge?.()
    } catch {
      // 没有徽标 API 的平台静默跳过
    }
  }

  clearBadge(): void {
    this.setBadge(0)
  }

  async dispatchAction(notificationId: string, actionId: string): Promise<void> {
    const listener = this.actionListeners.get(notificationId)
    const handle = this.tracked.get(notificationId)
    if (!listener || !handle) return
    try {
      listener(actionId, handle)
    } catch {
      // 单个回执失败不影响其它通知
    }
    if (actionId === 'dismiss') await handle.withdraw()
  }

  private finish(input: RaiseNotificationInput, handle: LiveNotification): void {
    this.tracked.set(handle.id, handle)
    if (input.onAction) {
      this.actionListeners.set(handle.id, input.onAction)
    }
    const auto = input.autoDismissMs === undefined
      ? this.options.autoDismissMs ?? DEFAULT_AUTO_DISMISS_MS
      : input.autoDismissMs
    handle.scheduleAutoDismiss(auto)
  }

  private async dispatch(input: RaiseNotificationInput, handle: LiveNotification): Promise<void> {
    if (handle.channel === 'host' && this.options.host) {
      const raised = await this.options.host.raise(input)
      handle.bind(() => raised.withdraw())
      return
    }
    if (handle.channel === 'service-worker') {
      await this.dispatchViaServiceWorker(input, handle)
      return
    }
    this.dispatchViaPage(input, handle)
  }

  private dispatchViaPage(input: RaiseNotificationInput, handle: LiveNotification): void {
    const ctor = (globalThis as {
      Notification?: new (title: string, options?: Record<string, unknown>) => {
        close(): void
        onclick: (() => void) | null
        onclose: (() => void) | null
      }
    }).Notification
    if (typeof ctor !== 'function') throw new Error('Notification constructor is unavailable')
    const notification = new ctor(input.title, this.notificationOptions(input))
    handle.bind(() => notification.close())
    notification.onclick = () => {
      input.onClick?.(handle)
    }
    notification.onclose = () => {
      input.onClose?.(handle)
    }
  }

  private async dispatchViaServiceWorker(input: RaiseNotificationInput, handle: LiveNotification): Promise<void> {
    const registration = await this.serviceWorkerRegistration()
    if (!registration) throw new Error('no service worker registration')
    const options = this.notificationOptions(input)
    if (input.actions && input.actions.length > 0) {
      options.actions = input.actions.slice(0, 2).map(action => ({ action: action.id, title: action.title }))
    }
    options.data = { id: handle.id, sessionId: input.sessionId, actions: input.actions ?? [] }
    await registration.showNotification(input.title, options)
    handle.channel = 'service-worker'
    handle.bind(async () => {
      const list = await registration.getNotifications?.({ tag: input.tag })
      for (const notification of list ?? []) notification.close()
    })
  }

  private notificationOptions(input: RaiseNotificationInput): Record<string, unknown> {
    const options: Record<string, unknown> = {
      body: input.body,
      tag: input.tag,
      silent: input.silent === true,
    }
    if (input.icon) options.icon = input.icon
    if (input.lang) options.lang = input.lang
    if (input.requireInteraction) options.requireInteraction = true
    return options
  }

  private serviceWorkerAvailable(): boolean {
    const navigatorLike = (globalThis as { navigator?: { serviceWorker?: unknown } }).navigator
    return Boolean(navigatorLike?.serviceWorker)
  }

  private async serviceWorkerRegistration(): Promise<ServiceWorkerRegistrationLike | null> {
    const navigatorLike = (globalThis as {
      navigator?: { serviceWorker?: { ready?: Promise<ServiceWorkerRegistrationLike> } }
    }).navigator
    if (!navigatorLike?.serviceWorker?.ready) return null
    try {
      return await navigatorLike.serviceWorker.ready
    } catch {
      return null
    }
  }
}
