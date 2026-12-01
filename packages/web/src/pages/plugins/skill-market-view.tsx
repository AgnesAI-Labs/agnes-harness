import type { SkillFeedEntry } from '@agnes/resource-control-web/types'
import {
  Badge,
  Banner,
  Button,
  CatalogCard,
  CatalogIcon,
  Count,
  EmptyState,
  Icon,
  IconButton,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginPresentationCatalog,
  SearchBar,
  Segmented,
  SettingsState,
  usePushStack,
  useUiText,
} from '@agnes/web-ui'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import type { PluginView } from './admin-view.js'
import { CatalogSections, catalogCategories, groupCatalog } from './catalog-sections.js'
import { pickRecommendedItems, SKILL_RECOMMENDATIONS } from './market-recommendations.js'
import { type RecommendationCardView, RecommendationRow } from './recommendation-cards.js'
import { openPlugins, type PluginSegment, pluginPage, pluginPageId } from './route.js'
import {
  skillFeedCategoryLabel,
  skillFeedDescription,
  skillFeedDisplayName,
  skillFeedMatches,
  skillNeedsUpdate,
} from './skill-feed-match.js'
import type { useSkillMarket } from './use-skill-market.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

/** Dual-segment Skills tab: Skill Market (default) + Installed Skills (hosting AGH ResourcesTab). */
export function SkillMarketTab({
  segment,
  skillMarket,
  view,
  t,
  onInstallEntry,
  installedPanel,
}: {
  segment: PluginSegment
  skillMarket: ReturnType<typeof useSkillMarket>
  view: PluginView | undefined
  t: Text
  onInstallEntry(entry: SkillFeedEntry): void
  installedPanel: ReactNode
}) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const pages = usePushStack()
  const hasSkillSubpage = pages.stack.some((entry) => {
    const parsed = pluginPage(entry)
    return parsed?.kind === 'skill' || parsed?.kind === 'run'
  })
  const [query, setQuery] = useState('')
  const term = query.trim().toLocaleLowerCase(locale)
  const canInstall = view?.canEffect('packages.install') ?? false

  const sorted = useMemo(
    () =>
      [...skillMarket.state.entries].sort((a, b) =>
        skillFeedDisplayName(a, locale).localeCompare(skillFeedDisplayName(b, locale), locale),
      ),
    [skillMarket.state.entries, locale],
  )
  const filtered = useMemo(
    () => sorted.filter((entry) => skillFeedMatches(entry, term, locale)),
    [sorted, term, locale],
  )
  const categories = useMemo(
    () =>
      catalogCategories(
        sorted,
        (entry) => entry.category,
        (entry, id) => skillFeedCategoryLabel(entry, locale) || id,
      ),
    [sorted, locale],
  )
  const groups = useMemo(
    () => groupCatalog(filtered, categories, (entry) => entry.category, t('market.categoryOther')),
    [filtered, categories, t],
  )

  const openSkillDetail = useCallback(
    (entry: SkillFeedEntry) => pages.open(pluginPageId({ kind: 'skill-market', id: entry.id })),
    [pages],
  )

  const recommendations = useMemo<readonly RecommendationCardView[]>(() => {
    if (term) return []
    return SKILL_RECOMMENDATIONS.flatMap((card) => {
      const picked = pickRecommendedItems(sorted, card.categoryId, card.id)
      if (picked.length === 0) return []
      return [
        {
          card,
          items: picked.map((entry) => {
            const name = skillFeedDisplayName(entry, locale)
            const installed = skillMarket.installedFor(entry)
            const update = skillNeedsUpdate(entry, installed)
            const installable = Boolean(entry.source && canInstall)
            return {
              id: entry.id,
              name,
              icon: <CatalogIcon id={entry.id} category="skills" marketCategory={entry.category} size={16} />,
              onOpen: () => openSkillDetail(entry),
              action:
                installed && !update ? (
                  <Badge tone="off">{t('market.installed')}</Badge>
                ) : (
                  <Button
                    size="small"
                    disabled={!installable}
                    {...(installable ? {} : { disabledReason: t('add.forbidden') })}
                    onClick={() => onInstallEntry(entry)}
                  >
                    {update ? t('market.update') : t('market.install')}
                  </Button>
                ),
            }
          }),
        },
      ]
    })
  }, [term, sorted, locale, skillMarket, canInstall, openSkillDetail, onInstallEntry, t])

  const renderCard = (entry: SkillFeedEntry) => {
    const name = skillFeedDisplayName(entry, locale)
    const installed = skillMarket.installedFor(entry)
    const update = skillNeedsUpdate(entry, installed)
    const installable = Boolean(entry.source && canInstall)
    return (
      <CatalogCard
        key={entry.id}
        testId="skill-feed-card"
        pluginId={entry.id}
        icon={<CatalogIcon id={entry.id} category="skills" marketCategory={entry.category} />}
        title={name}
        titleLabel={t('market.details', { name })}
        description={skillFeedDescription(entry, locale)}
        onOpen={() => openSkillDetail(entry)}
        actions={
          update ? (
            <Button
              size="small"
              data-testid="skill-feed-update"
              disabled={!installable}
              {...(installable ? {} : { disabledReason: t('add.forbidden') })}
              onClick={() => onInstallEntry(entry)}
            >
              {t('market.update')}
            </Button>
          ) : installed ? (
            <Badge tone="off">{t('market.installed')}</Badge>
          ) : (
            <Button
              size="small"
              data-testid="skill-feed-install"
              disabled={!installable}
              {...(installable
                ? {}
                : {
                    disabledReason: entry.source ? t('add.forbidden') : t('skill.market.unavailableArchive'),
                  })}
              onClick={() => onInstallEntry(entry)}
            >
              {t('market.install')}
            </Button>
          )
        }
      />
    )
  }

  return (
    <>
      <div className="plugins-market-toolbar" data-testid="skills-segment-toolbar">
        <Segmented<PluginSegment>
          navigation="tabs"
          label={t('segment.aria')}
          value={segment}
          onChange={(next) => openPlugins('skills', next)}
          options={[
            {
              value: 'market',
              testId: 'skills-segment-market',
              label: (
                <span className="plugins-segment-label">
                  <span>{t('segment.skillMarket')}</span>
                  <Count value={filtered.length} label={t('segment.skillMarket')} />
                </span>
              ),
            },
            {
              value: 'installed',
              testId: 'skills-segment-installed',
              label: (
                <span className="plugins-segment-label">
                  <span>{t('segment.installed')}</span>
                  <Count value={skillMarket.state.installed.length} label={t('segment.installed')} />
                </span>
              ),
            },
          ]}
        />
        {segment === 'market' && (
          <div className="plugins-market-toolbar-controls">
            <SearchBar
              label={t('segment.skillMarket')}
              placeholder={t('skill.market.searchPlaceholder')}
              value={query}
              onChange={setQuery}
            />
            <IconButton
              name="refresh-cw"
              label={t('refresh')}
              disabled={skillMarket.state.loading}
              onClick={() => void skillMarket.load(true)}
            />
          </div>
        )}
      </div>

      {segment === 'market' ? (
        <>
          {skillMarket.state.feedStatus === 'failed' && (
            <Banner tone="error" data-testid="skill-market-error">
              {t('skill.market.unavailable')}{' '}
              <Button appearance="link" size="small" onClick={() => void skillMarket.load(true)}>
                {t('mcp.market.retry')}
              </Button>
            </Banner>
          )}
          <RecommendationRow cards={recommendations} t={t} />
          {skillMarket.state.loading && filtered.length === 0 ? (
            <SettingsState tone="loading">{t('skill.market.loading')}</SettingsState>
          ) : filtered.length === 0 ? (
            <EmptyState
              className="plugin-empty"
              icon={<Icon name="file-text" size={48} />}
              title={term ? t('skill.market.none') : t('skill.market.empty')}
            />
          ) : (
            <CatalogSections
              categories={categories}
              groups={groups}
              renderItem={renderCard}
              allLabel={t('market.categoryAll')}
              ariaLabel={t('market.categoriesAria')}
              foldLabels={{
                showAll: (count) => t('market.showAll', { count }),
                showLess: t('market.showLess'),
              }}
              testId="skill-market-sections"
            />
          )}
          <p className="plugins-market-footer">
            <span>{t('skill.market.footerHint')}</span>
            <Button appearance="link" size="small" onClick={() => openPlugins('skills', 'installed')}>
              {t('skill.market.footerImport')}
            </Button>
          </p>
          {hasSkillSubpage && <div hidden>{installedPanel}</div>}
        </>
      ) : (
        installedPanel
      )}
    </>
  )
}
