import {
  applyDocumentLocale,
  isUiLocale,
  LOCALE_STORAGE_KEY,
  readLocalePreference,
  writeLocalePreference,
} from '@agnes/web-foundation/locale-preference'
import {
  applyFontScale,
  applyTheme,
  applyThemePalette,
  FONT_SCALE_STORAGE_KEY,
  isFontScale,
  isThemePalette,
  isThemePreference,
  PALETTE_STORAGE_KEY,
  readFontScale,
  readThemePalette,
  readThemePreference,
  resolveTheme,
  safeThemeStorage,
  THEME_STORAGE_KEY,
  writeFontScale,
  writeThemePalette,
  writeThemePreference,
} from '@agnes/web-foundation/theme'

/** Only presentation preferences cross the boundary; never copy either origin's storage. */
export function cloudFrameAppearance() {
  const storage = safeThemeStorage()
  return {
    locale: readLocalePreference(storage),
    theme: readThemePreference(storage),
    palette: readThemePalette(storage),
    fontScale: readFontScale(storage),
  }
}

export function applyCloudFrameAppearance(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const p = value as Record<string, unknown>
  if (!isUiLocale(p.locale) || !isFontScale(p.fontScale) || !isThemePreference(p.theme)) return
  const storage = safeThemeStorage()
  writeLocalePreference(storage, p.locale)
  writeThemePreference(storage, p.theme)
  writeFontScale(storage, p.fontScale)
  applyDocumentLocale(document.documentElement, p.locale)
  applyTheme(
    document.documentElement,
    resolveTheme(p.theme, matchMedia('(prefers-color-scheme: dark)').matches),
  )
  if (isThemePalette(p.palette)) {
    writeThemePalette(storage, p.palette)
    applyThemePalette(document.documentElement, p.palette)
  }
  applyFontScale(document.documentElement, p.fontScale)
  for (const key of [LOCALE_STORAGE_KEY, THEME_STORAGE_KEY, PALETTE_STORAGE_KEY, FONT_SCALE_STORAGE_KEY])
    window.dispatchEvent(new StorageEvent('storage', { key }))
}

export function applyWorkbenchAppearance(storage = safeThemeStorage()): void {
  applyDocumentLocale(document.documentElement, readLocalePreference(storage))
  applyTheme(
    document.documentElement,
    resolveTheme(readThemePreference(storage), matchMedia('(prefers-color-scheme: dark)').matches),
  )
  applyThemePalette(document.documentElement, readThemePalette(storage))
  applyFontScale(document.documentElement, readFontScale(storage))
}

export function syncWorkbenchAppearance(): () => void {
  const storage = safeThemeStorage()
  const sync = () => applyWorkbenchAppearance(storage)
  window.addEventListener('storage', sync)
  return () => window.removeEventListener('storage', sync)
}
