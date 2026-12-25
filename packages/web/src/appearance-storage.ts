import { isUiLocale, LOCALE_STORAGE_KEY, type UiLocale } from '@agnes/web-foundation/locale-preference'
import {
  FONT_SCALE_STORAGE_KEY,
  isFontScale,
  isThemePreference,
  PALETTE_STORAGE_KEY,
  safeThemeStorage,
  THEME_STORAGE_KEY,
} from '@agnes/web-foundation/theme'

// The blocking theme script and application bundle have separate module instances.
const pending = Symbol.for('agnes.web.pendingAppearance')
type AppearanceDocument = Document & { [pending]?: Map<string, string> }

export function readPersisted(key: string): string | null {
  try {
    return safeThemeStorage().getItem(key)
  } catch {
    return null
  }
}

const validators = new Map<string, (value: unknown) => boolean>([
  [LOCALE_STORAGE_KEY, isUiLocale],
  [THEME_STORAGE_KEY, isThemePreference],
  [FONT_SCALE_STORAGE_KEY, isFontScale],
])

function rememberAppearance(key: string, value: string): void {
  const page = document as AppearanceDocument
  if (readPersisted(key) === value) {
    page[pending]?.delete(key)
    return
  }
  page[pending] ??= new Map()
  page[pending].set(key, value)
}

export function rememberLocale(value: UiLocale): void {
  rememberAppearance(LOCALE_STORAGE_KEY, value)
}

export const appearanceStorage = {
  getItem(key: string) {
    if (key === PALETTE_STORAGE_KEY) return readPersisted(key)
    if (!validators.has(key)) return null
    return (document as AppearanceDocument)[pending]?.get(key) ?? readPersisted(key)
  },
  setItem(key: string, value: string) {
    if (key === PALETTE_STORAGE_KEY) return safeThemeStorage().setItem(key, value)
    if (!validators.get(key)?.(value)) return
    try {
      safeThemeStorage().setItem(key, value)
    } catch {
      // A rejected write can leave a readable but outdated preference.
    }
    rememberAppearance(key, value)
  },
}

export function syncAppearanceStorage({ key, storageArea }: StorageEvent): boolean {
  if (key !== null && key !== PALETTE_STORAGE_KEY && !validators.has(key)) return false
  // Same-document notifications request a repaint, not a replacement of unsaved choices.
  if (!storageArea) return key !== null
  try {
    if (storageArea !== window.localStorage) return false
  } catch {
    return false
  }
  const choices = (document as AppearanceDocument)[pending]
  if (key === null) choices?.clear()
  else choices?.delete(key)
  return true
}
