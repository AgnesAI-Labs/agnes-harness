import type { SkillFeedEntry } from '@agnes/resource-control-web/types'
import { sessionStartUrl } from '@agnes/web-admin/settings/runtime-panels'
import {
  Badge,
  Banner,
  Button,
  CatalogIcon,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  PushPage,
  pluginPresentationCatalog,
  SettingsState,
  Tag,
  usePushStack,
  useUiText,
} from '@agnes/web-ui'
import type { PluginView } from './admin-view.js'
import { pluginPage, pluginPageId } from './route.js'
import {
  skillFeedDescription,
  skillFeedDisplayName,
  skillFeedExamples,
  skillNeedsUpdate,
} from './skill-feed-match.js'
import type { useSkillMarket } from './use-skill-market.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

function SkillMarketDetailBody({
  entry,
  skillMarket,
  view,
  t,
  onInstall,
}: {
  entry: SkillFeedEntry
  skillMarket: ReturnType<typeof useSkillMarket>
  view: PluginView | undefined
  t: Text
  onInstall(entry: SkillFeedEntry): void
}) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const installed = skillMarket.installedFor(entry)
  const update = skillNeedsUpdate(entry, installed)
  const canInstall = Boolean(entry.source && view?.canEffect('packages.install'))
  const examples = skillFeedExamples(entry, locale)

  return (
    <div className="plugins-market-detail" data-testid="skill-market-detail">
      <div className="plugins-market-detail-head">
        <CatalogIcon id={entry.id} category="skills" marketCategory={entry.category} size={20} />
        <div>
          <p className="plugins-market-detail-desc">{skillFeedDescription(entry, locale)}</p>
          <MetaText>
            {entry.id}
            {entry.version ? ` · v${entry.version}` : ''}
            {entry.author ? ` · ${entry.author}` : ''}
          </MetaText>
        </div>
      </div>

      {examples.length > 0 && (
        <div className="plugins-market-detail-block">
          <h3>{t('skill.market.examplesTitle')}</h3>
          <div className="plugins-market-examples">
            {examples.map((prompt) => (
              <Button
                key={prompt}
                size="small"
                onClick={() => location.assign(sessionStartUrl(undefined, prompt))}
              >
                {prompt}
              </Button>
            ))}
          </div>
        </div>
      )}

      {entry.supportingFiles && entry.supportingFiles.length > 0 && (
        <div className="plugins-market-detail-block">
          <h3>{t('skill.market.supportingFiles', { count: entry.supportingFiles.length })}</h3>
          <div className="plugins-market-files">
            {entry.supportingFiles.map((file) => (
              <code key={file}>{file}</code>
            ))}
          </div>
        </div>
      )}

      {entry.content && (
        <div className="plugins-market-detail-block">
          <h3>{t('skill.market.contentTitle')}</h3>
          <pre className="plugins-market-code">
            <code>{entry.content}</code>
          </pre>
        </div>
      )}

      <div className="home-push-actions">
        {installed && !update ? (
          <Badge tone="ok">{t('market.installed')}</Badge>
        ) : entry.source ? (
          <Button
            appearance="primary"
            disabled={!canInstall}
            {...(canInstall ? {} : { disabledReason: t('add.forbidden') })}
            onClick={() => onInstall(entry)}
          >
            {update ? t('skill.market.updateArchive') : t('skill.market.installArchive')}
          </Button>
        ) : (
          <Tag tone="info">{t('skill.market.unavailableArchive')}</Tag>
        )}
      </div>
    </div>
  )
}

/** Pushed detail page for any published Skill (`view=skill-market:<id>`). */
export function SkillMarketPages({
  skillMarket,
  view,
  t,
  onInstall,
}: {
  skillMarket: ReturnType<typeof useSkillMarket>
  view: PluginView | undefined
  t: Text
  onInstall(entry: SkillFeedEntry): void
}) {
  const pages = usePushStack()
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const active = pages.stack.flatMap((segment) => {
    const parsed = pluginPage(segment)
    return parsed?.kind === 'skill-market' ? [parsed.id] : []
  })
  return (
    <>
      {active.map((id) => {
        const entry = skillMarket.state.entries.find((row) => row.id === id)
        return (
          <PushPage
            key={id}
            id={pluginPageId({ kind: 'skill-market', id })}
            title={entry ? skillFeedDisplayName(entry, locale) : id}
          >
            {entry ? (
              <SkillMarketDetailBody
                entry={entry}
                skillMarket={skillMarket}
                view={view}
                t={t}
                onInstall={onInstall}
              />
            ) : skillMarket.state.loading ? (
              <SettingsState tone="loading">{t('skill.market.loading')}</SettingsState>
            ) : (
              <Banner tone="warning">{t('skill.market.unavailable')}</Banner>
            )}
          </PushPage>
        )
      })}
    </>
  )
}
