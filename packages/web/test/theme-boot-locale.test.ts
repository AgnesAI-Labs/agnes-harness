/** @vitest-environment happy-dom */

import { LOCALE_STORAGE_KEY, writeLocalePreference } from '@agnes/web-foundation/locale-preference'
import { indexShellLocaleCatalog } from '@agnes/web-foundation/locales/index-shell'
import { FONT_SCALE_STORAGE_KEY, safeThemeStorage, THEME_STORAGE_KEY } from '@agnes/web-foundation/theme'
import { afterEach, expect, it, vi } from 'vitest'
import {
  applyCloudFrameAppearance,
  applyWorkbenchAppearance,
  cloudFrameAppearance,
} from '../src/backends/cloud-frame-appearance.js'

let disposeShell: (() => void) | undefined
afterEach(() => {
  disposeShell?.()
  disposeShell = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
  window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }))
  document.documentElement.removeAttribute('data-agnes-shell')
  document.documentElement.removeAttribute('data-agh-desktop-chrome')
  document.documentElement.style.removeProperty('--agh-desktop-sidebar-width-saved')
  document.body.replaceChildren()
})

it('keeps the default width when reading the sidebar preference throws', async () => {
  const { restoreNavigationWidth } = await import('../src/navigation-resize.js')
  restoreNavigationWidth(document.documentElement, {
    getItem() {
      throw new Error('storage blocked')
    },
  })
  expect(document.documentElement.style.getPropertyValue('--agh-desktop-sidebar-width-saved')).toBe('')
})

it.each([
  [null, ''],
  ['invalid', ''],
  ['336', '336px'],
])('sets the first-frame sidebar preference from storage value %s', async (saved, expected) => {
  vi.stubGlobal('agnesMacDesktop', true)
  document.documentElement.dataset.agnesShell = 'workbench'
  if (saved !== null) localStorage.setItem('agnes.navigation.width.v1', saved)
  vi.resetModules()
  await import('../src/theme-boot.js')
  expect(document.documentElement.dataset.aghDesktopChrome).toBe('mac')
  expect(document.documentElement.style.getPropertyValue('--agh-desktop-sidebar-width-saved')).toBe(expected)
})

it('keeps the selected locale through theme repaint after a failed storage write', async () => {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en')
  localStorage.setItem('agnes.settings.advanced', '0')
  localStorage.setItem('agnes-palette', 'linen')
  document.documentElement.dataset.agnesShell = 'workbench'
  document.body.innerHTML = '<div id="app-root"></div>'
  vi.resetModules()
  await import('../src/theme-boot.js')
  expect(localStorage.getItem('agnes.settings.advanced')).toBeNull()
  expect(localStorage.getItem('agnes-palette')).toBeNull()
  expect(document.documentElement.dataset.agnesPalette).toBe('graphite')
  const { mountAppShell } = await import('../src/app-shell.js')
  disposeShell = mountAppShell().dispose

  const skipLink = document.querySelector<HTMLAnchorElement>('.skip-link')
  expect(skipLink?.textContent).toBe(indexShellLocaleCatalog.en?.['index-shell.skip'])

  const persisted = localStorage
  const keys = [LOCALE_STORAGE_KEY, THEME_STORAGE_KEY, FONT_SCALE_STORAGE_KEY]
  let blocked = [LOCALE_STORAGE_KEY]
  let refuseReads = false
  let silent = false
  const restricted = {
    getItem(key: string) {
      if (refuseReads && keys.includes(key)) throw new Error('read denied')
      return persisted.getItem(key)
    },
    setItem(key: string, value: string) {
      if (!blocked.includes(key)) return persisted.setItem(key, value)
      if (!silent) throw new Error('write denied')
    },
    removeItem: persisted.removeItem.bind(persisted),
  }
  vi.stubGlobal('localStorage', restricted)
  writeLocalePreference(safeThemeStorage(), 'zh-CN')
  expect(persisted.getItem(LOCALE_STORAGE_KEY)).toBe('en')
  window.dispatchEvent(new CustomEvent('agnes:locale-changed', { detail: 'zh-CN' }))

  expect(document.documentElement.lang).toBe('zh-CN')
  await vi.waitFor(() =>
    expect(skipLink?.textContent).toBe(indexShellLocaleCatalog['zh-CN']?.['index-shell.skip']),
  )

  window.dispatchEvent(new CustomEvent('agnes:theme-changed'))
  expect(document.documentElement.lang).toBe('zh-CN')
  await vi.waitFor(() =>
    expect(skipLink?.textContent).toBe(indexShellLocaleCatalog['zh-CN']?.['index-shell.skip']),
  )

  const root = document.documentElement
  const choice = { locale: 'zh-CN', theme: 'dark', fontScale: 'large' }
  const checkChoice = () => {
    expect([root.lang, root.classList.contains('dark'), root.style.fontSize]).toEqual([
      'zh-CN',
      true,
      '112.5%',
    ])
    expect(cloudFrameAppearance()).toMatchObject(choice)
  }
  const notify = (key: string | null, storageArea: Storage | null) =>
    window.dispatchEvent(new StorageEvent('storage', { key, storageArea }))
  const preferences = [
    [LOCALE_STORAGE_KEY, 'en', choice.locale],
    [THEME_STORAGE_KEY, 'light', choice.theme],
    [FONT_SCALE_STORAGE_KEY, 'small', choice.fontScale],
  ] as const
  const reset = () => {
    for (const [key, initial] of preferences) persisted.setItem(key, initial)
    notify(null, localStorage)
  }
  for (const denied of [keys, ...keys.map((key) => [key])]) {
    blocked = denied
    reset()
    applyCloudFrameAppearance(choice)
    checkChoice()
    for (const [key, initial, next] of preferences)
      expect(persisted.getItem(key), key).toBe(blocked.includes(key) ? initial : next)
    window.dispatchEvent(new CustomEvent('agnes:theme-changed'))
    applyWorkbenchAppearance()
    checkChoice()
  }
  blocked = keys
  reset()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('access denied')
    },
  })
  applyCloudFrameAppearance(choice)
  checkChoice()
  vi.stubGlobal('localStorage', restricted)
  for (const deny of [true, false]) {
    reset()
    refuseReads = deny
    silent = !deny
    applyCloudFrameAppearance(choice)
    checkChoice()
    refuseReads = false
    applyWorkbenchAppearance()
    checkChoice()
  }
  for (const invalid of [{ locale: 'xx' }, { theme: 'blue' }, { fontScale: 'huge' }]) {
    applyCloudFrameAppearance({ locale: 'en', theme: 'light', fontScale: 'small', ...invalid })
    checkChoice()
  }
  notify(THEME_STORAGE_KEY, sessionStorage)
  notify(null, sessionStorage)
  notify(null, null)
  checkChoice()

  const { startClientModules } = await import('../src/client-modules/boot.js')
  const start = () =>
    startClientModules({ agnes: { sessions: { get: () => undefined } } as never, voice: false })
  const first = await start()
  await first.dispose()
  const runtime = await start()
  try {
    expect([runtime.locale.locale, runtime.theme.getSnapshot()]).toEqual(['zh-CN', 'dark'])
    notify(FONT_SCALE_STORAGE_KEY, localStorage)
    expect(root.style.fontSize).toBe('87.5%')
    expect(cloudFrameAppearance()).toMatchObject({ ...choice, fontScale: 'small' })
    notify(THEME_STORAGE_KEY, localStorage)
    expect([runtime.locale.locale, runtime.theme.getSnapshot()]).toEqual(['zh-CN', 'light'])
    applyCloudFrameAppearance(choice)
    persisted.clear()
    notify(null, localStorage)
    expect([root.lang, root.classList.contains('dark'), root.style.fontSize]).toEqual(['en', false, '100%'])
    expect([runtime.locale.locale, runtime.theme.getSnapshot()]).toEqual(['en', 'light'])
    applyCloudFrameAppearance(choice)
    blocked = []
    applyCloudFrameAppearance(choice)
    checkChoice()
    for (const [key, , next] of preferences) expect(persisted.getItem(key), key).toBe(next)
    refuseReads = true
    window.dispatchEvent(new CustomEvent('agnes:theme-changed'))
    expect([root.lang, runtime.locale.locale]).toEqual(['zh-CN', 'zh-CN'])
    refuseReads = false
    persisted.setItem(FONT_SCALE_STORAGE_KEY, 'small')
    notify(FONT_SCALE_STORAGE_KEY, null)
    expect(root.style.fontSize).toBe('87.5%')
  } finally {
    await runtime.dispose()
  }
})
