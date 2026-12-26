/** @vitest-environment happy-dom */

import { PushStack } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { ComputerPage, ComputerRow } from '../src/pages/plugins/computer-control.js'

const view = {
  state: { inventoryAuthoritative: true },
  can: (key: string) => key !== 'packages.trust',
  canEffect: () => true,
} as unknown as PluginView

it('clears stale grants, refreshes visible settings and checks again after returning', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let connection = 'timeout'
  let desktopPeer = 'verified'
  let accessibility = true
  let inputIsolated = false
  let animation = true
  let systemInput = false
  const settings = vi.fn(async (operation: string, value?: boolean) => {
    if (operation === 'systemInput' && typeof value === 'boolean') systemInput = value
    if (operation === 'animation' && typeof value === 'boolean') animation = value
    return {
      animation,
      systemInput,
      enabled: true,
      requested: true,
      installed: true,
      helper: connection !== 'unverified',
      helperUnverified: connection === 'unverified',
      available: !inputIsolated,
      inputIsolated,
      connection,
      desktopPeer,
      ready: !inputIsolated && operation === 'status' && connection === 'verified' && accessibility,
      probeFailed: connection === 'version' || connection === 'unverified',
      permissions:
        connection === 'version'
          ? { accessibility: null, screenRecording: null }
          : { accessibility, screenRecording: true },
      mode: 'step',
      grants: [
        { id: 'session-one', term: 'session', name: 'Editor', bundle: 'org.fixture.editor' },
        { id: 'saved-two', term: 'persistent', name: 'Viewer', bundle: 'org.fixture.viewer' },
      ],
    }
  })
  Object.defineProperty(window, 'aghComputerUse', { configurable: true, value: { settings } })
  try {
    await act(async () =>
      root.render(
        createElement(
          PushStack,
          { rootTitle: 'Plugins' },
          createElement(ComputerRow, { view }),
          createElement(ComputerPage, { view }),
        ),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('.plugin-details-button')?.click())
    const panel = host.querySelector('[data-testid=computer-control-settings]')
    if (!panel) throw Error('Missing computer settings')
    expect(panel.textContent).toMatch(/仅限授权会话|Session only/)
    expect(panel.textContent).toMatch(/始终允许|Always allowed/)
    expect(panel.textContent).not.toMatch(/图证|history grants|ordinary actions run automatically/i)
    expect(panel.textContent).not.toMatch(/断开此 Desktop|disconnect all current sessions/i)
    expect(panel.textContent).toMatch(/连接超时|Connection timed out/)
    expect(panel.textContent).not.toMatch(/重启 Desktop|Restart Desktop/)
    expect(panel.textContent).not.toMatch(
      /本机组件连接|Helper connection|桌面客户端连接|Desktop connection|当前可执行能力|Current capabilities/,
    )
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(0)
    expect(settings.mock.calls.some(([op]) => op === 'summary')).toBe(true)
    expect(settings.mock.calls.some(([op]) => op === 'status')).toBe(true)
    expect(settings.mock.calls.every(([op]) => op === 'status' || op === 'summary')).toBe(true)
    const reconnect = Array.from(panel.querySelectorAll('button')).find((button) =>
      /重新连接|Reconnect/.test(button.textContent ?? ''),
    )
    if (!reconnect) throw Error('Missing reconnect')
    expect(reconnect.disabled).toBe(false)
    connection = 'verified'
    await act(async () => reconnect.click())
    expect(panel.textContent).not.toMatch(/连接超时|Connection timed out|检查失败|Check failed/)
    expect(panel.textContent).not.toMatch(/接管|继续控制|took control|resume control/i)
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(2)
    desktopPeer = 'mismatch'
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.textContent).toMatch(/与当前桌面客户端不匹配|does not match this Desktop/)
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(2)
    desktopPeer = 'verified'
    accessibility = false
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(1)
    accessibility = true
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.textContent).not.toMatch(/连接超时|Connection timed out|不匹配|does not match/)
    const settled = settings.mock.calls.length
    await act(async () => {
      vi.advanceTimersByTime(30000)
    })
    expect(panel.textContent).not.toMatch(/检查失败|Check failed|连接超时|Connection timed out/)
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(2)
    expect(settings.mock.calls).toHaveLength(settled)
    inputIsolated = true
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.textContent).toMatch(
      /松开按键和鼠标按钮.*重新检查|release keys and mouse buttons.*check again/i,
    )
    expect(panel.textContent).not.toMatch(/核对上次操作|verify the last result/i)
    expect(panel.textContent).not.toMatch(/请解锁 Mac|Unlock the Mac/)
    inputIsolated = false
    connection = 'version'
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.textContent).toMatch(/版本不匹配|Version mismatch/)
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(0)
    expect(panel.textContent).not.toMatch(/申请权限|Request access/)
    expect(settings.mock.calls.every(([op]) => op === 'status' || op === 'summary')).toBe(true)
    connection = 'unverified'
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.textContent).toMatch(/无法验证本机组件|Cannot verify the helper/)
    expect(panel.textContent).not.toMatch(/权限检测失败|Permission check failed|申请权限|Request access/)
    const toggle = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role=switch]')).find((button) =>
      /显示操作动画|Show action animations/.test(button.getAttribute('aria-label') ?? ''),
    )
    expect(toggle?.getAttribute('aria-checked')).toBe('true')
    await act(async () => toggle?.click())
    expect(settings).toHaveBeenCalledWith('animation', false)
    const input = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role=switch]')).find((button) =>
      /允许请求使用系统鼠标和键盘|Allow system mouse/.test(button.getAttribute('aria-label') ?? ''),
    )
    expect(input?.getAttribute('aria-checked')).toBe('false')
    await act(async () => input?.click())
    expect(settings).toHaveBeenCalledWith('systemInput', true)
    expect(input?.getAttribute('aria-checked')).toBe('true')
    expect(toggle?.getAttribute('aria-checked')).toBe('false')
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(0)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'aghComputerUse')
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('reads the cached package summary on list entry and runs full checks only on the details page', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const settings = vi.fn(async (operation: string) => {
    if (operation === 'summary') {
      return {
        enabled: true,
        update: false,
        installed: true,
        requested: true,
        helper: false,
        ready: false,
        desktopPeer: 'unavailable',
        connection: 'unavailable',
        available: false,
        permissions: { accessibility: null, screenRecording: null },
        probeFailed: false,
        helperUnverified: false,
        inputIsolated: false,
        animation: true,
        mode: 'app',
        grants: [],
      }
    }
    return {
      enabled: true,
      update: false,
      installed: true,
      requested: true,
      helper: true,
      ready: true,
      desktopPeer: 'verified',
      connection: 'verified',
      available: true,
      permissions: { accessibility: true, screenRecording: true },
      probeFailed: false,
      helperUnverified: false,
      inputIsolated: false,
      animation: true,
      mode: 'app',
      grants: [],
    }
  })
  Object.defineProperty(window, 'aghComputerUse', { configurable: true, value: { settings } })
  try {
    await act(async () =>
      root.render(createElement(PushStack, { rootTitle: 'Plugins' }, createElement(ComputerRow, { view }))),
    )
    expect(settings.mock.calls.map(([op]) => op)).toEqual(['summary'])
    const row = host.querySelector('[data-testid=computer-control-row]')
    expect(row?.textContent).toMatch(/已启用|Enabled/)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      vi.advanceTimersByTime(30000)
    })
    expect(settings.mock.calls.map(([op]) => op)).toEqual(['summary'])
    await act(async () => root.render(null))
    await act(async () =>
      root.render(createElement(PushStack, { rootTitle: 'Plugins' }, createElement(ComputerRow, { view }))),
    )
    expect(settings.mock.calls.map(([op]) => op)).toEqual(['summary'])
    await act(async () =>
      root.render(createElement(PushStack, { rootTitle: 'Plugins' }, createElement(ComputerPage, { view }))),
    )
    expect(settings.mock.calls.map(([op]) => op)).toEqual(['summary', 'status'])
    await act(async () => {
      vi.advanceTimersByTime(30000)
    })
    expect(settings.mock.calls.map(([op]) => op)).toEqual(['summary', 'status'])
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(settings.mock.calls.map(([op]) => op)).toEqual(['summary', 'status', 'status'])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'aghComputerUse')
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('keeps cached observations when a refresh fails and retries from the affected section', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let offline = false
  const settings = vi.fn(async (operation: string) => {
    if (operation === 'status' && offline) throw new Error('offline')
    return {
      enabled: true,
      update: false,
      installed: true,
      requested: true,
      helper: true,
      ready: true,
      desktopPeer: 'verified',
      connection: 'verified',
      available: true,
      permissions: { accessibility: true, screenRecording: true },
      probeFailed: false,
      helperUnverified: false,
      inputIsolated: false,
      animation: true,
      mode: 'app',
      grants: [{ id: 'saved', term: 'persistent', name: 'Editor', bundle: 'org.editor' }],
    }
  })
  Object.defineProperty(window, 'aghComputerUse', { configurable: true, value: { settings } })
  try {
    await act(async () =>
      root.render(
        createElement(
          PushStack,
          { rootTitle: 'Plugins' },
          createElement(ComputerRow, { view }),
          createElement(ComputerPage, { view }),
        ),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('.plugin-details-button')?.click())
    const panel = host.querySelector('[data-testid=computer-control-settings]')
    if (!panel) throw Error('Missing computer settings')
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(2)
    offline = true
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.textContent).toMatch(/检查失败|Check failed/)
    expect(panel.textContent).toMatch(/偏好设置检查失败|Could not check preferences/)
    expect(panel.textContent).toMatch(/应用权限检查失败|Could not check app permissions/)
    expect(panel.textContent).toContain('Editor')
    offline = false
    const retry = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
      /重新检查|Check again/.test(button.textContent ?? ''),
    )
    if (!retry) throw Error('Missing retry')
    await act(async () => retry.click())
    expect(panel.textContent).not.toMatch(/检查失败|Check failed/)
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(2)
    expect(panel.textContent).toContain('Editor')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'aghComputerUse')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('hides mac-only permission and connection rows on Windows', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const state = {
    platform: 'win32',
    enabled: true,
    update: false,
    installed: true,
    requested: true,
    helper: true,
    ready: true,
    desktopPeer: 'verified',
    connection: 'verified',
    available: true,
    permissions: { accessibility: true, screenRecording: true },
    probeFailed: false,
    helperUnverified: false,
    inputIsolated: false,
    animation: true,
    mode: 'app',
    grants: [{ id: 'saved', term: 'persistent', name: 'Editor', bundle: 'org.editor' }],
  }
  const settings = vi.fn(async () => state)
  Object.defineProperty(window, 'aghComputerUse', { configurable: true, value: { settings } })
  try {
    await act(async () =>
      root.render(
        createElement(
          PushStack,
          { rootTitle: 'Plugins' },
          createElement(ComputerRow, { view }),
          createElement(ComputerPage, { view }),
        ),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('.plugin-details-button')?.click())
    const panel = host.querySelector('[data-testid=computer-control-settings]')
    if (!panel) throw Error('Missing computer settings')
    expect(panel.textContent).not.toMatch(
      /系统权限|System permissions|辅助功能|Accessibility|屏幕录制|Screen Recording|AGH Computer Use\.app|申请权限|Request access/,
    )
    expect(panel.textContent).not.toMatch(
      /本机组件连接|Helper connection|桌面客户端连接|Desktop connection|当前可执行能力|Current capabilities/,
    )
    expect(panel.textContent).toMatch(/偏好设置|Preferences/)
    expect(panel.textContent).toMatch(/应用权限|App permissions/)
    expect(panel.textContent).toContain('Editor')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'aghComputerUse')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
