// @vitest-environment happy-dom
import type { DesktopUpdaterBridge } from '@agnes/web-admin/settings/desktop-updater-types'
import { expect, it, vi } from 'vitest'
import { bindSettingsNavigation } from '../src/app/settings-navigation.js'
import { registerWorkbenchController } from '../src/backends/local-workbench-bus.js'

it('routes settings surface events and desktop diagnostics navigation, then cleans up listeners', () => {
  const openSection = vi.fn()
  const select = vi.fn()
  let navigateDiagnostics: (() => void) | undefined
  const unsubscribeBridge = vi.fn(() => {
    navigateDiagnostics = undefined
  })
  const bridge: DesktopUpdaterBridge = {
    getState: vi.fn(),
    checkForUpdates: vi.fn(),
    cancelDownload: vi.fn(),
    installAndRestart: vi.fn(),
    openManualInstaller: vi.fn(),
    openReleasePage: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    onNavigateDiagnostics: vi.fn((listener) => {
      navigateDiagnostics = listener
      return unsubscribeBridge
    }),
  }
  const desktopWindow = window as Window & { aghDesktopUpdater?: DesktopUpdaterBridge }
  const previousBridge = desktopWindow.aghDesktopUpdater
  desktopWindow.aghDesktopUpdater = bridge
  const stopController = registerWorkbenchController({
    select,
    command: vi.fn(),
    cloudAction: vi.fn(),
    routeDiagnostics: vi.fn(() => false),
    localSnapshot: vi.fn(),
  })
  const stop = bindSettingsNavigation(openSection)
  try {
    for (const detail of [null, {}, { section: 1 }, { section: '' }]) {
      const invalid = new CustomEvent('agnes:open-settings', { cancelable: true, detail })
      document.dispatchEvent(invalid)
      expect(invalid.defaultPrevented).toBe(false)
    }
    document.dispatchEvent(new Event('agnes:open-settings', { cancelable: true }))
    expect(openSection).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()

    const normal = new CustomEvent('agnes:open-settings', {
      cancelable: true,
      detail: { section: 'model' },
    })
    document.dispatchEvent(normal)
    expect(normal.defaultPrevented).toBe(true)
    expect(select).not.toHaveBeenCalled()
    expect(openSection).toHaveBeenLastCalledWith('model')

    const localOnly = new CustomEvent('agnes:open-settings', {
      cancelable: true,
      detail: { section: 'diagnostics', localOnly: true },
    })
    document.dispatchEvent(localOnly)
    expect(localOnly.defaultPrevented).toBe(true)
    expect(select).toHaveBeenCalledWith('local', undefined)
    expect(openSection).toHaveBeenLastCalledWith('diagnostics', true)

    select.mockClear()
    openSection.mockClear()
    navigateDiagnostics?.()
    expect(select).toHaveBeenCalledWith('local', undefined)
    expect(openSection).toHaveBeenLastCalledWith('diagnostics', true)

    stop()
    expect(unsubscribeBridge).toHaveBeenCalledTimes(1)
    select.mockClear()
    openSection.mockClear()
    document.dispatchEvent(
      new CustomEvent('agnes:open-settings', {
        cancelable: true,
        detail: { section: 'diagnostics', localOnly: true },
      }),
    )
    expect(select).not.toHaveBeenCalled()
    expect(openSection).not.toHaveBeenCalled()
  } finally {
    stop()
    stopController()
    if (previousBridge === undefined) delete desktopWindow.aghDesktopUpdater
    else desktopWindow.aghDesktopUpdater = previousBridge
  }
})
