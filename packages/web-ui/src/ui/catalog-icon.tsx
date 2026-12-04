import { Icon } from './icon.js'
import type { IconName } from './icon-set.js'

export type CatalogIconTone = 'brand' | 'info' | 'ok' | 'warn' | 'neutral'

const TONES: readonly CatalogIconTone[] = ['brand', 'info', 'ok', 'warn', 'neutral']

const CATEGORY_ICON: Readonly<Record<string, IconName>> = {
  development: 'code',
  productivity: 'calendar',
  content: 'pencil',
  creative: 'file-code',
  data: 'activity',
  business: 'globe',
  professional: 'shield',
  education: 'file-text',
  fun: 'bot',
  lifestyle: 'list',
  'agh-native': 'puzzle',
}

function hashSeed(value: string): number {
  let hash = 0
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0
  return hash
}

export type CatalogIconProps = Readonly<{
  id: string
  category?: 'plugin' | 'mcp' | 'skills'
  marketCategory?: string | undefined
  glyph?: IconName | undefined
  size?: 16 | 18 | 20 | 48
}>

/** Deterministic tinted icon tile shared by marketplace and installed catalog cards. */
export function CatalogIcon({ id, category = 'plugin', marketCategory, glyph, size = 18 }: CatalogIconProps) {
  const iconName: IconName =
    glyph ??
    (marketCategory && Object.hasOwn(CATEGORY_ICON, marketCategory)
      ? CATEGORY_ICON[marketCategory]
      : undefined) ??
    (category === 'mcp' ? 'plug' : category === 'skills' ? 'file-text' : 'puzzle')
  const tone = TONES[hashSeed(id) % TONES.length] ?? 'brand'
  return (
    <span className="agh-catalog-icon" data-tone={tone} aria-hidden="true">
      <Icon name={iconName} size={size} />
    </span>
  )
}
