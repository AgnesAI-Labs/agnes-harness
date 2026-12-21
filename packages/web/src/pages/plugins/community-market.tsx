import type { PackageCatalogPage, PackageCommunityVersionV3, PackageSource } from '@agnes/protocol'
import {
  Badge,
  Button,
  Drawer,
  FactList,
  IconTile,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginIconName,
  pluginIconTone,
  pluginPresentationCatalog,
  Select,
  Tag,
  useUiText,
} from '@agnes/web-ui'
import { memo, useEffect, useState } from 'react'
import type { PluginView } from './admin-view.js'
import {
  type CommunityInstallState,
  communityRepositoryUrl,
  compareSemver,
  pinnedCommit,
} from './community-install-state.js'

type Snapshot = NonNullable<PackageCatalogPage['communityIndex']>
export type CommunityRepository = Snapshot['items'][number]
type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

const DEFAULT_INSTALL_STATE: CommunityInstallState = { kind: 'not-installed' }

function communityCardFooter(installState: CommunityInstallState, row: CommunityRepository, t: Text) {
  const versionText = row.versions?.[0]?.version || '—'
  switch (installState.kind) {
    case 'not-installed':
      return {
        meta: <MetaText>{versionText}</MetaText>,
        actionLabel: t('community.view'),
      }
    case 'update-available':
      return installState.incompatible
        ? {
            meta: <Tag tone="warn">{t('community.updateIncompatible')}</Tag>,
            actionLabel: t('community.view'),
          }
        : {
            meta: (
              <Tag tone="info">{t('community.updateAvailable', { version: installState.latestVersion })}</Tag>
            ),
            actionLabel: t('community.update'),
          }
    case 'up-to-date':
    case 'installed-newer':
    case 'managed-elsewhere':
      return {
        meta: (
          <>
            <Badge tone="ok">{t('community.installed')}</Badge>
            <MetaText>{versionText}</MetaText>
          </>
        ),
        actionLabel: t('community.view'),
      }
    default: {
      const _exhaustive: never = installState
      return _exhaustive
    }
  }
}

function communityDetailsAction(
  installState: CommunityInstallState,
  selectedVersion: string | undefined,
  canInstall: boolean,
  t: Text,
): { label: string; disabled: boolean } & ({ mode: 'install' } | { mode: 'update'; installedId: string }) {
  switch (installState.kind) {
    case 'up-to-date':
    case 'update-available':
    case 'installed-newer': {
      const selectedCmp =
        selectedVersion !== undefined ? compareSemver(selectedVersion, installState.installed.version) : null
      const isCurrentVersion =
        selectedVersion !== undefined &&
        (selectedVersion === installState.installed.version || selectedCmp === 0)
      const isUpgradeVersion = selectedCmp === 1
      return {
        label: isCurrentVersion
          ? t('community.installedCurrent')
          : isUpgradeVersion
            ? t('community.checkUpdate')
            : t('community.check'),
        disabled: !canInstall || isCurrentVersion,
        mode: 'update',
        installedId: installState.installed.id,
      }
    }
    case 'not-installed':
    case 'managed-elsewhere':
      return {
        label: t('community.check'),
        disabled: !canInstall,
        mode: 'install',
      }
    default: {
      const _exhaustive: never = installState
      return _exhaustive
    }
  }
}

export function communityText(value: CommunityRepository['summary'], locale: string): string {
  if (typeof value === 'string') return value
  if (!value) return ''
  return value[locale.toLowerCase()] ?? value[locale] ?? value.en ?? Object.values(value)[0] ?? ''
}

/** The market has one list. This hook only refreshes its local discovery data. */
export function useCommunityDiscovery(view: PluginView) {
  const api = view.api
  const refresh = view.refreshCommunity
  useEffect(() => {
    if (!api) return
    const read = async () => {
      if (document.visibilityState !== 'hidden') await refresh()
    }
    const timer = setInterval(() => {
      void read()
    }, 60_000)
    window.addEventListener('focus', read)
    document.addEventListener('visibilitychange', read)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', read)
      document.removeEventListener('visibilitychange', read)
    }
  }, [api, refresh])
  return { snapshot: view.state.community, failed: view.state.communityReadFailed ?? false }
}

export const CommunityCard = memo(function CommunityCard({
  row,
  t,
  onView,
  installState = DEFAULT_INSTALL_STATE,
}: {
  row: CommunityRepository
  t: Text
  onView(row: CommunityRepository, trigger: HTMLElement): void
  installState?: CommunityInstallState | undefined
}) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const name = communityText(row.title, locale) || row.name || row.fullName
  const firstVersion = row.versions?.[0]
  const provides = firstVersion && 'compatibility' in firstVersion ? firstVersion.provides : undefined
  const seedId = row.name || row.fullName
  const footer = communityCardFooter(installState, row, t)
  return (
    <article className="plugins-page-card community-market-card" data-testid="community-card">
      <header>
        <IconTile name={pluginIconName(seedId, provides)} tone={pluginIconTone({ id: seedId, provides })} />
        <div>
          <h3>
            <Button
              appearance="ghost"
              className="plugins-page-card-title"
              title={row.name || row.fullName}
              onClick={(event) => onView(row, event.currentTarget)}
            >
              {name}
            </Button>
          </h3>
          <MetaText>{row.author || row.fullName.split('/')[0]}</MetaText>
        </div>
      </header>
      <p className="community-market-summary">
        {communityText(row.summary, locale) || row.description || t('community.noDescription')}
      </p>
      <footer>
        <div className="plugins-page-card-footer-meta">{footer.meta}</div>
        <Button
          size="small"
          className="plugins-page-install-pill"
          data-testid="community-view"
          onClick={(event) => onView(row, event.currentTarget)}
        >
          {footer.actionLabel}
        </Button>
      </footer>
    </article>
  )
})

/** Read-only marketplace detail is the deliberately scoped drawer exception. */
export function CommunityDetails({
  row,
  view,
  t,
  onClose,
  onSkillImport,
  installState = DEFAULT_INSTALL_STATE,
}: {
  row: CommunityRepository | null
  view: PluginView
  t: Text
  onClose(): void
  onSkillImport?(url: string): void
  installState?: CommunityInstallState | undefined
}) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const [choice, setChoice] = useState<{ id: CommunityRepository['id']; version: string }>()
  const selected =
    (row && choice && row.id === choice.id
      ? row.versions?.find((entry) => entry.version === choice.version)
      : undefined) ?? row?.versions?.[0]
  const url = row ? communityRepositoryUrl(row) : ''
  const commit = selected && pinnedCommit(selected.source, url)
  const inspection: PackageSource | undefined =
    selected && commit
      ? selected.source
      : !row?.versions && row?.ecosystem === 'agh'
        ? { type: 'git', ref: `git:${url}.git` }
        : undefined
  const metadata =
    selected && 'compatibility' in selected ? (selected as PackageCommunityVersionV3) : undefined
  const { connection, communityReadFailed } = view.state
  const compatibility =
    communityReadFailed || connection === 'offline' || connection === 'forbidden'
      ? undefined
      : metadata?.compatibility
  const range = compatibility && 'range' in compatibility ? compatibility.range : undefined
  const committedAt =
    metadata?.publishTimestamp === undefined ? null : new Date(metadata.publishTimestamp * 1000)
  const canInstall = view.canEffect('packages.install')
  const inspectAction = communityDetailsAction(installState, selected?.version, canInstall, t)
  return (
    <Drawer
      open={!!row}
      title={row ? communityText(row.title, locale) || row.name || row.fullName : ''}
      onClose={onClose}
      closeLabel={t('community.close')}
      className="community-market-details"
      footer={
        row && (
          <div className="community-market-actions">
            <a href={url} target="_blank" rel="noopener noreferrer">
              {t('community.repository')}
            </a>
            <a href={`${url}/releases`} target="_blank" rel="noopener noreferrer">
              {t('community.releases')}
            </a>
            {inspection && (
              <Button
                disabled={inspectAction.disabled}
                {...(canInstall ? {} : { disabledReason: t('add.forbidden') })}
                onClick={(event) => {
                  onClose()
                  if (inspectAction.mode === 'update') {
                    void view.inspect(inspection, 'update', event.currentTarget, inspectAction.installedId)
                  } else {
                    void view.inspect(inspection, 'install', event.currentTarget)
                  }
                }}
              >
                {inspectAction.label}
              </Button>
            )}
            {!row.versions &&
              row.ecosystem !== 'agh' &&
              onSkillImport &&
              view.state.context?.features?.includes('packages.skill-import.v1') && (
                <Button disabled={!view.canEffect('packages.install')} onClick={() => onSkillImport(url)}>
                  {t('skill.import.check')}
                </Button>
              )}
          </div>
        )
      }
    >
      {row && (
        <div className="agnes-settings-stack" data-testid="community-details">
          <MetaText>{t('source.community')}</MetaText>
          <section className="plugin-review-section" aria-label={t('community.about')}>
            <h3 className="plugin-review-heading">{t('community.about')}</h3>
            <p className="community-market-description">
              {communityText(row.summary, locale) || row.description || t('community.noDescription')}
            </p>
          </section>
          <FactList
            rows={[
              {
                key: 'author',
                label: t('community.author'),
                value: row.author || row.fullName.split('/')[0],
              },
              ...(installState.kind !== 'not-installed'
                ? [
                    {
                      key: 'installedVersion',
                      label: t('community.installedVersion'),
                      value: installState.installed.version,
                    },
                  ]
                : []),
              ...(selected && metadata
                ? [
                    {
                      key: 'type',
                      label: t('market.type'),
                      value:
                        metadata.provides?.map((kind) => view.t(`kind.${kind}`)).join(' · ') ??
                        t('community.typeUnknown'),
                    },
                    {
                      key: 'compatibility',
                      label: t('community.compatibility'),
                      value: (
                        <span className="community-market-verdict">
                          <Tag tone={compatibility?.kind === 'incompatible' ? 'bad' : 'info'}>
                            {t(`community.compatibility.${compatibility?.kind ?? 'unknown'}`)}
                          </Tag>
                          {range && <code>{range}</code>}
                        </span>
                      ),
                    },
                    {
                      key: 'commitTime',
                      label: t('community.commitTime'),
                      value: committedAt ? (
                        <time dateTime={committedAt.toISOString()}>
                          {new Intl.DateTimeFormat(locale, {
                            dateStyle: 'medium',
                            timeStyle: 'short',
                          }).format(committedAt)}
                        </time>
                      ) : (
                        t('community.notRecorded')
                      ),
                    },
                  ]
                : []),
              ...(selected
                ? [
                    {
                      key: 'repository',
                      label: t('community.repository'),
                      value: row.fullName,
                      mono: true,
                    },
                    ...(commit
                      ? [
                          {
                            key: 'commit',
                            label: t('community.commit'),
                            value: (
                              <a href={`${url}/commit/${commit}`} target="_blank" rel="noopener noreferrer">
                                <code>{commit}</code>
                              </a>
                            ),
                            mono: true,
                          },
                        ]
                      : []),
                  ]
                : []),
            ]}
          />
          {row.versions && (
            <label className="community-market-version-picker" htmlFor="community-version">
              <span>{t('community.version')}</span>
              <Select<string>
                id="community-version"
                data-testid="community-version-picker"
                aria-label={t('community.version')}
                virtual={false}
                value={selected?.version ?? null}
                options={row.versions.map((entry) => ({ value: entry.version, label: entry.version }))}
                getPopupContainer={(trigger) => trigger.parentElement ?? trigger}
                onChange={(version) => {
                  if (version) setChoice({ id: row.id, version })
                }}
              />
            </label>
          )}
          <div className="community-market-compatibility">
            {metadata ? (
              <>
                <p>{t('community.compatibilityNotice')}</p>
                <p>{t('community.commitTimeNotice')}</p>
              </>
            ) : (
              <Tag tone="info">{t('community.unverified')}</Tag>
            )}
            <p>{t('community.reviewRequired')}</p>
          </div>
        </div>
      )}
    </Drawer>
  )
}
