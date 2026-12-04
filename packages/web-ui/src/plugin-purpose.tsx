import { resolvePluginMetadata } from '@agnes/protocol'
import type { ReactNode } from 'react'
import { PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog } from './locales/plugin-presentation.js'
import { type PluginPresentation, type PluginPurposeItem, pluginOrigin } from './plugin-presentation.js'
import { SettingsTechnicalDetails } from './settings-layout.js'
import { Badge } from './ui/badge.js'
import type { IconName } from './ui/icon-set.js'
import type { IconTileTone } from './ui/icon-tile.js'
import { MetaText } from './ui/tag.js'
import { useUiText } from './ui-locale.js'

type PluginGlyph = Readonly<{ icon: IconName; tone: IconTileTone }>

const PLUGIN_GLYPHS = new Map<string, PluginGlyph>([
  ['@agnes/browser', { icon: 'globe', tone: 'azure' }],
  ['@agnes/conversation-ui', { icon: 'message-square', tone: 'azure' }],
  ['@agnes/deliverables-ui', { icon: 'folder-open', tone: 'amber' }],
  ['@agnes/document-reader', { icon: 'file-text', tone: 'emerald' }],
  ['@agnes/goal-ui', { icon: 'activity', tone: 'emerald' }],
  ['@agnes/interaction-ui', { icon: 'sliders-horizontal', tone: 'violet' }],
  ['@agnes/jev-loop', { icon: 'route', tone: 'indigo' }],
  ['@agnes/judgment', { icon: 'shield-check', tone: 'violet' }],
  ['@agnes/mcp-helper', { icon: 'plug', tone: 'emerald' }],
  ['@agnes/navigation-ui', { icon: 'panel-left', tone: 'slate' }],
  ['@agnes/plugin-helper', { icon: 'puzzle', tone: 'violet' }],
  ['@agnes/skill-helper', { icon: 'sparkles', tone: 'amber' }],
  ['@agnes/superagent', { icon: 'bot', tone: 'indigo' }],
])

const KEYWORD_TONES: readonly (readonly [RegExp, IconTileTone])[] = [
  [/browser|web|search|http|fetch|crawl|url|ui|panel|view|card|nav/i, 'azure'],
  [/agent|bot|assistant|chat|loop|dag|plan|route|workflow|batch/i, 'indigo'],
  [/mcp|bridge|connect|plug|doc|read|pdf|markdown|note|wiki|goal/i, 'emerald'],
  [/skill|prompt|spark|magic|file|folder|deliver|storage|drive/i, 'amber'],
  [/policy|guard|shield|auth|security|judgment|audit|review/i, 'violet'],
  [/code|dev|sandbox|docker|terminal|git|shell|cli/i, 'slate'],
]

const TONE_CYCLE: readonly IconTileTone[] = ['azure', 'indigo', 'emerald', 'amber', 'violet', 'slate']

function hashTone(seed: string): IconTileTone {
  let hash = 0
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0
  }
  return TONE_CYCLE[hash % TONE_CYCLE.length] ?? 'slate'
}

const UI_EXAMPLE_GLYPHS: readonly (readonly [RegExp, PluginGlyph])[] = [
  [/workbench|panel/i, { icon: 'panel-right', tone: 'indigo' }],
  [/service|bridge/i, { icon: 'plug', tone: 'emerald' }],
  [/composer|input|control/i, { icon: 'sliders-horizontal', tone: 'violet' }],
  [/model|primary|fallback|slot/i, { icon: 'sparkles', tone: 'amber' }],
  [/tool|terminal|result/i, { icon: 'terminal', tone: 'slate' }],
  [/theme|skin|appearance|dark/i, { icon: 'moon', tone: 'indigo' }],
  [/multi|layout|nav/i, { icon: 'panel-left', tone: 'azure' }],
]

function glyphForProvides(id: string, provides?: readonly string[]): PluginGlyph | undefined {
  if (!provides?.length) return undefined
  if (provides.includes('bundle')) return { icon: 'bot', tone: 'indigo' }
  if (provides.includes('skills')) return { icon: 'sparkles', tone: 'amber' }
  if (provides.includes('mcp')) return { icon: 'plug', tone: 'emerald' }
  if (provides.includes('ui')) {
    for (const [pattern, glyph] of UI_EXAMPLE_GLYPHS) {
      if (pattern.test(id)) return glyph
    }
    return { icon: 'panel-left', tone: hashTone(id) }
  }
  if (provides.includes('tool')) return { icon: 'code', tone: 'violet' }
  return undefined
}

/** Known package IDs and declared capabilities carry purposeful glyphs; arbitrary IDs keep puzzle. */
export const pluginIconName = (id: string, provides?: readonly string[]): IconName =>
  PLUGIN_GLYPHS.get(id)?.icon ?? glyphForProvides(id, provides)?.icon ?? 'puzzle'

/** Category-tinted squircle palette tone for installed rows and marketplace cards. */
export const pluginIconTone = (item: {
  id: string
  provides?: readonly string[] | undefined
}): IconTileTone => {
  const known = PLUGIN_GLYPHS.get(item.id)
  if (known) return known.tone
  const byProvides = glyphForProvides(item.id, item.provides)
  if (byProvides) return byProvides.tone
  for (const [pattern, tone] of KEYWORD_TONES) {
    if (pattern.test(item.id)) return tone
  }
  return hashTone(item.id)
}

/** Where the plugin comes from: built in, official, community, local or an example. */
export function PluginSourceBadge({ item }: { item: PluginPurposeItem }) {
  const { t } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const origin = pluginOrigin(item)
  return (
    <Badge className={`agnes-plugin-source-badge agnes-plugin-source-badge--${origin}`}>
      <span data-testid="plugin-source-badge" data-origin={origin}>
        {t(`origin.${origin}`)}
      </span>
    </Badge>
  )
}

const INCLUDE_COUNTS = { tool: 'tools', skills: 'skills', mcp: 'mcp', bundle: 'bundles', ui: 'ui' } as const

/**
 * What a plugin brings, in a few words. The package says which kinds it includes and, where its
 * data states one, how many; a kind without a number is counted by the plugin's code, not zero.
 * Author declarations stay separate from observed registrations. Explicit launch declarations
 * identify agents.
 */
export function pluginIncludes(
  item: PluginPurposeItem,
  _value: PluginPresentation | undefined,
  t: (key: string, vars?: Readonly<Record<string, string | number>>) => string,
): string {
  const label = (kind: string) => {
    const key = `provide.${kind === 'skills' ? 'skill' : kind}`
    return t(key) === key ? kind : t(key)
  }
  const includes = item.presentation?.includes
  const kinds: readonly string[] = item.provides ?? []
  if (kinds.length)
    return kinds
      .flatMap((kind) => {
        const count = includes?.counts?.[INCLUDE_COUNTS[kind as keyof typeof INCLUDE_COUNTS]]
        if (kind === 'bundle' && item.agents?.length) {
          const reusable = Math.max(0, (count ?? item.agents.length) - item.agents.length)
          return [
            t('includesItem', { count: item.agents.length, name: t('provide.agent') }),
            ...(reusable ? [t('includesItem', { count: reusable, name: label(kind) })] : []),
          ]
        }
        return count ? t('includesItem', { count, name: label(kind) }) : label(kind)
      })
      .join(' · ')
  return ''
}

/**
 * A package whose content is only Bundle configuration (agents, presets) has no surface of its own
 * to appear on: it is chosen when a conversation starts. That is a fact, not a failed read. A
 * package with any tool, skill or plugin row is not one, even while those are not running: the
 * same test the Host uses to call such a package ready.
 */
const configurationOnly = (item: PluginPurposeItem): 'agents' | 'presets' | undefined => {
  if (item.contributions.length || item.presentation?.rows.length !== 0) return undefined
  if (item.agents?.length) return 'agents'
  // Bundles without a launch entry add presets to compositions; there is no agent to choose.
  return (item.presentation.includes?.counts?.bundles ?? 0) > 0 ? 'presets' : undefined
}

/** The row's small line describes the package's declared capabilities and static counts. */
export function PluginPurposeBadges({
  item,
  value,
}: {
  item: PluginPurposeItem
  value?: PluginPresentation | undefined
}) {
  const { t } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const includes = pluginIncludes(item, value, t)
  if (!item.metadata && !includes && !value?.provides.length) return null
  return (
    <MetaText data-testid="plugin-purpose-badges">
      {includes && <span data-testid="plugin-declared-provides">{t('includes', { items: includes })}</span>}
    </MetaText>
  )
}

export function PluginProvidesChips({ value }: { value: PluginPresentation | undefined }) {
  const { t } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const counts = new Map<string, number>()
  for (const item of value?.provides ?? []) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
  if (!counts.size) return null
  return (
    <MetaText data-testid="plugin-provides">
      {t('includes', {
        items: [...counts]
          .map(
            ([kind, count]) =>
              `${count} ${t(`provide.${kind}`) === `provide.${kind}` ? kind : t(`provide.${kind}`)}`,
          )
          .join(' · '),
      })}
    </MetaText>
  )
}

/** Shared sections inside the host-owned detail dialog. Settings editing stays in its retained tab. */
export function PluginPurposeSections({
  item,
  value,
  permissions,
  versions,
  section,
}: {
  item: PluginPurposeItem
  value: PluginPresentation | undefined
  permissions: ReactNode
  versions: ReactNode
  section?: 'overview' | 'settings' | 'permissions' | 'versions'
}) {
  const { t, locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const purpose = resolvePluginMetadata(item.metadata, locale)
  // The detail's header already says the summary; the overview adds the description only when it
  // says more than that.
  const description =
    purpose?.description && purpose.description.trim() !== purpose.summary?.trim()
      ? purpose.description
      : undefined
  const settings = (item.presentation?.rows ?? []).filter((row) => row.settings)
  return (
    <div className="agnes-settings-stack" data-testid="plugin-purpose-detail">
      {(!section || section === 'overview') && (
        <section data-testid="plugin-overview">
          {/* Inside the overview tab the tab already names this part. */}
          {!section && <h3>{t('overview')}</h3>}
          {description ? (
            <p data-testid="plugin-description">{description}</p>
          ) : (
            !purpose?.description && <PluginProvidesChips value={value} />
          )}
          <p className="agh-plugin-source-line">
            <PluginSourceBadge item={item} />
            <PluginPurposeBadges item={item} value={value} />
          </p>
          {purpose?.docsUrl && (
            <a href={purpose.docsUrl} target="_blank" rel="noopener noreferrer">
              {t('docs')}
            </a>
          )}
        </section>
      )}
      {(!section || (section === 'overview' && !!value?.provides.length)) && (
        <section data-testid="plugin-provides-detail">
          <h3>{t('provides')}</h3>
          <PluginProvidesChips value={value} />
          {!!value?.provides.length && (
            <SettingsTechnicalDetails title={t('technical')}>
              {/* biome-ignore lint/a11y/noRedundantRoles: WebKit drops native list role when list-style is none. */}
              <ul role="list" className="agh-structured-list agh-structured-list--compact">
                {value.provides.map((entry) => (
                  <li key={`${entry.kind}:${entry.id}`}>
                    <code>{entry.id}</code> ·{' '}
                    {t(`provide.${entry.kind}`) === `provide.${entry.kind}`
                      ? entry.kind
                      : t(`provide.${entry.kind}`)}
                    {entry.selected !== undefined && <> · {t(entry.selected ? 'selected' : 'available')}</>}
                    {entry.scope && <> · {entry.scope}</>}
                  </li>
                ))}
              </ul>
            </SettingsTechnicalDetails>
          )}
        </section>
      )}
      {(!section || section === 'overview') && (
        <section data-testid="plugin-appears-detail" className="plugin-purpose-card">
          <h3>{t('appears')}</h3>
          <p data-testid="plugin-appears">
            {value?.appearsIn.length
              ? value.appearsIn.map((surface) => t(`surface.${surface}`)).join(' · ')
              : configurationOnly(item) === 'agents'
                ? t('conversationOnly')
                : configurationOnly(item) === 'presets'
                  ? t('none')
                  : t('unavailable')}
          </p>
        </section>
      )}
      {(!section || section === 'settings') && (
        <section data-testid="plugin-settings-detail" className="plugin-purpose-card">
          <h3>{t('settings')}</h3>
          <p>
            {settings.length
              ? t('settingsHelp')
              : value?.provides.some((entry) => entry.kind === 'settings')
                ? t('settingsSlots')
                : t('noSettings')}
          </p>
        </section>
      )}
      {(!section || section === 'permissions') && (
        <section data-testid="plugin-permissions-detail">
          <h3>{t('permissions')}</h3>
          {permissions}
        </section>
      )}
      {(!section || section === 'versions') && (
        <section data-testid="plugin-versions-detail">
          <h3>{t('versions')}</h3>
          {versions}
        </section>
      )}
    </div>
  )
}
