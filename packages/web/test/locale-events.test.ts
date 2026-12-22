/** @vitest-environment happy-dom */

import { bindAppearance } from '@agnes/web-foundation/appearance'
import { webLocaleCatalog } from '@agnes/web-foundation/locale-catalog'
import { LOCALE_STORAGE_KEY, writeLocalePreference } from '@agnes/web-foundation/locale-preference'
import { safeThemeStorage } from '@agnes/web-foundation/theme'
import { afterEach, expect, it, vi } from 'vitest'
import { mountRenderedIndex, resetWebDom } from './web-dom-fixture.js'

let runtime: Awaited<ReturnType<typeof mountRenderedIndex>> | undefined
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await runtime?.dispose()
  runtime = undefined
  localStorage.clear()
  resetWebDom()
})

it('uses the same-document selection when storing the locale fails', async () => {
  const persisted = localStorage
  persisted.setItem(LOCALE_STORAGE_KEY, 'en')
  runtime = await mountRenderedIndex()
  const { locale } = runtime
  const picker = document.querySelector<HTMLSelectElement>('#appearance-settings-pane #locale-select')
  if (!picker) throw new Error('missing locale picker')
  // The picker is named by its setting row's label.
  const label = document.getElementById(picker.getAttribute('aria-labelledby') ?? '')
  expect(label?.textContent).toBe(webLocaleCatalog.en?.['settings.appearance.language'])
  vi.stubGlobal('localStorage', {
    getItem: persisted.getItem.bind(persisted),
    setItem(key: string, value: string) {
      if (key === LOCALE_STORAGE_KEY) throw new Error('storage unavailable')
      persisted.setItem(key, value)
    },
  })
  const storage = safeThemeStorage()
  bindAppearance({
    scope: document,
    root: document.documentElement,
    storage,
    locale: {
      rendered: true,
      current: () => locale.locale,
      select: (value) => {
        writeLocalePreference(storage, value)
        window.dispatchEvent(new CustomEvent('agnes:locale-changed', { detail: value }))
      },
      text: (key) => locale.t(key),
    },
  })

  expect([...picker.options].map((option) => option.value)).toEqual(['en', 'zh-CN'])
  picker.value = 'zh-CN'
  picker.dispatchEvent(new Event('change', { bubbles: true }))

  expect(persisted.getItem(LOCALE_STORAGE_KEY)).toBe('en')
  expect(locale.locale).toBe('zh-CN')
  expect(document.documentElement.lang).toBe('zh-CN')
  await vi.waitFor(() =>
    expect(label?.textContent).toBe(webLocaleCatalog['zh-CN']?.['settings.appearance.language']),
  )
  expect(picker.value).toBe('zh-CN')

  vi.unstubAllGlobals()
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en')
  window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: 'en' }))
  expect(locale.locale).toBe('en')

  localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN')
  window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: 'zh-CN' }))
  expect(locale.locale).toBe('zh-CN')

  localStorage.removeItem(LOCALE_STORAGE_KEY)
  window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: null }))
  expect(locale.locale).toBe('en')
})
