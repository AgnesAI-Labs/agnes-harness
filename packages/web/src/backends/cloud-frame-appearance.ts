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
  THEME_STORAGE_KEY,
  writeFontScale,
  writeThemePalette,
  writeThemePreference,
} from '@agnes/web-foundation/theme'
import { appearanceStorage, syncAppearanceStorage } from '../appearance-storage.js'

/** Only presentation preferences cross the boundary; never copy either origin's storage. */
export function cloudFrameAppearance() {
  return {
    locale: readLocalePreference(appearanceStorage),
    theme: readThemePreference(appearanceStorage),
    palette: readThemePalette(appearanceStorage),
    fontScale: readFontScale(appearanceStorage),
  }
}

export function applyCloudFrameAppearance(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const p = value as Record<string, unknown>
  if (!isUiLocale(p.locale) || !isFontScale(p.fontScale) || !isThemePreference(p.theme)) return
  writeLocalePreference(appearanceStorage, p.locale)
  writeThemePreference(appearanceStorage, p.theme)
  writeFontScale(appearanceStorage, p.fontScale)
  applyDocumentLocale(document.documentElement, p.locale)
  applyTheme(
    document.documentElement,
    resolveTheme(p.theme, matchMedia('(prefers-color-scheme: dark)').matches),
  )
  if (isThemePalette(p.palette)) {
    writeThemePalette(appearanceStorage, p.palette)
    applyThemePalette(document.documentElement, p.palette)
  }
  applyFontScale(document.documentElement, p.fontScale)
  for (const key of [LOCALE_STORAGE_KEY, THEME_STORAGE_KEY, PALETTE_STORAGE_KEY, FONT_SCALE_STORAGE_KEY])
    window.dispatchEvent(new StorageEvent('storage', { key }))
}

export function applyWorkbenchAppearance(storage = appearanceStorage): void {
  applyDocumentLocale(document.documentElement, readLocalePreference(storage))
  applyTheme(
    document.documentElement,
    resolveTheme(readThemePreference(storage), matchMedia('(prefers-color-scheme: dark)').matches),
  )
  applyThemePalette(document.documentElement, readThemePalette(storage))
  applyFontScale(document.documentElement, readFontScale(storage))
}

export function syncWorkbenchAppearance(): () => void {
  const sync = (event: StorageEvent) => {
    if (syncAppearanceStorage(event)) applyWorkbenchAppearance()
  }
  window.addEventListener('storage', sync)
  return () => window.removeEventListener('storage', sync)
}
