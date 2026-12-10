/**
 * capability: client_api:desktopShell
 *
 * 能力名：desktopShell
 * 它做什么：把客户端从网页 runtime 切到桌面壳 runtime —— 写入平台标记、暴露原生键盘桥与键位持久化适配器，
 *   桥或登录辅助未就绪时 fail-closed 保持网页行为。
 * 源码里的调用形态：browser-preload.js 在 preload 阶段用同步 IPC（dshl:desktop-shell:config）取闸门结果，
 *   开关、桥就绪、登录辅助已加载三项同时成立才写 document.documentElement.dataset.platform = 'win32'，
 *   并挂 window.dshDesktop = { keyboard: { subscribe, closeWindow }, shortcuts: { get, edit, subscribe, recording, dispose } }；
 *   主进程 desktop-shell.js 用 @deepseek-ai/dsh-client-shortcuts/lib/protocol.js 的 ShortcutPersistence
 *   读写 keybindings.json（schemaVersion: 2 / desktop:windows profile）。
 * 为什么现有插件面替代不了：ctx.tools 只注册服务端工具，cordis.patch 只改插件装配；两者都碰不到渲染进程的
 *   preload 注入点与主进程原生键盘转发，而 desktop/web runtime 的分支在页面脚本执行前就按 data-platform 判定完毕。
 *
 * 中文 summary：让桌面壳内的客户端声明桌面运行时并接管快捷键与登录回调，解决网页运行时快捷键白名单与登录退化的问题。
 */

export const name = 'client-api-desktop-shell'

export const inject = { optional: ['clientApi'] }

export type DesktopShellReason =
  | 'enabled'
  | 'disabled-by-user'
  | 'bridge-not-ready'
  | 'login-helper-not-loaded'
  | 'not-local-page'

export interface DesktopShellGate {
  enabled: boolean
  bridgeReady: boolean
  loginHelperLoaded: boolean
  localPage: boolean
}

export interface DesktopShellStatus {
  active: boolean
  reason: DesktopShellReason
  gate: DesktopShellGate
}

export interface KeyboardBridgeEvent {
  type: 'keydown' | 'keyup'
  code: string
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  repeat: boolean
  revision: number
}

export interface ShortcutPersistence {
  get(): unknown
  edit(patch: unknown): unknown
  subscribe(listener: (state: unknown) => void): () => void
  recording(active: boolean): void
  dispose(): void
}

export interface DesktopShellHost {
  readEnabled(): boolean
  writeEnabled(enabled: boolean): void
  probeBridge(): boolean
  probeLoginHelper(): boolean
  isLocalPage(): boolean
  writeReadyMarker(): void
  clearReadyMarker(): void
  closeWindow(): void
}

export interface DesktopShellApi {
  readonly name: 'desktopShell'
  status(): DesktopShellStatus
  evaluate(): DesktopShellStatus
  setEnabled(enabled: boolean): DesktopShellStatus
  keyboard: {
    subscribe(handler: (event: KeyboardBridgeEvent) => void): () => void
    dispatch(event: KeyboardBridgeEvent): void
    closeWindow(): void
  }
  attachShortcuts(adapter: ShortcutPersistence): void
  shortcuts(): ShortcutPersistence | null
  dispose(): void
}

export interface ClientApiRegistry {
  register(api: { name: string }): void
}

export interface ClientApiContext {
  clientApi?: ClientApiRegistry
  on?(event: 'dispose', handler: () => void): void
}

export function decideDesktopShell(gate: DesktopShellGate): DesktopShellStatus {
  if (!gate.enabled) {
    return { active: false, reason: 'disabled-by-user', gate }
  }
  if (!gate.bridgeReady) {
    return { active: false, reason: 'bridge-not-ready', gate }
  }
  if (!gate.loginHelperLoaded) {
    return { active: false, reason: 'login-helper-not-loaded', gate }
  }
  if (!gate.localPage) {
    return { active: false, reason: 'not-local-page', gate }
  }
  return { active: true, reason: 'enabled', gate }
}

export function createDesktopShellApi(host: DesktopShellHost): DesktopShellApi {
  const listeners = new Set<(event: KeyboardBridgeEvent) => void>()
  let shortcuts: ShortcutPersistence | null = null
  let disposed = false
  let status: DesktopShellStatus = decideDesktopShell({
    enabled: false,
    bridgeReady: false,
    loginHelperLoaded: false,
    localPage: false,
  })

  const sync = (): DesktopShellStatus => {
    if (disposed) return status
    status = decideDesktopShell({
      enabled: host.readEnabled(),
      bridgeReady: host.probeBridge(),
      loginHelperLoaded: host.probeLoginHelper(),
      localPage: host.isLocalPage(),
    })
    // 就绪标记只在这里写；web runtime 下登录辅助必须严格 no-op
    if (status.active) host.writeReadyMarker()
    else host.clearReadyMarker()
    return status
  }

  return {
    name: 'desktopShell',
    status: () => status,
    evaluate: () => sync(),
    setEnabled: (enabled: boolean) => {
      host.writeEnabled(enabled)
      return sync()
    },
    keyboard: {
      subscribe(handler) {
        listeners.add(handler)
        return () => {
          listeners.delete(handler)
        }
      },
      dispatch(event) {
        if (!status.active) return
        for (const handler of listeners) handler(event)
      },
      closeWindow: () => host.closeWindow(),
    },
    attachShortcuts(adapter) {
      if (shortcuts && shortcuts !== adapter) shortcuts.dispose()
      shortcuts = adapter
    },
    shortcuts: () => shortcuts,
    dispose() {
      disposed = true
      listeners.clear()
      if (shortcuts) shortcuts.dispose()
      shortcuts = null
      host.clearReadyMarker()
    },
  }
}

export function apply(ctx: ClientApiContext, host: DesktopShellHost): DesktopShellApi {
  const api = createDesktopShellApi(host)
  api.evaluate()
  if (ctx.clientApi) ctx.clientApi.register(api)
  if (ctx.on) ctx.on('dispose', () => api.dispose())
  return api
}
