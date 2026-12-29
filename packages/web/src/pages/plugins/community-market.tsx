import type {
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageCommunityVersionV3,
  PackageSource,
} from '@agnes/protocol'
import {
  Button,
  Drawer,
  FactList,
  type FactRow,
  Icon,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginPresentationCatalog,
  Tag,
  TextSelect,
  useUiText,
} from '@agnes/web-ui'
import { memo, type ReactNode, useEffect, useState } from 'react'
import type { PluginView } from './admin-view.js'
import {
  type CommunityInstallState,
  communityRepositoryUrl,
  compareSemver,
  pinnedCommit,
} from './community-install-state.js'
import { MarketPin, type PinControl } from './market-pins.js'
import { MarketArtwork, MarketByline, marketDisplayName, marketVersion } from './market-presentation.js'
import { MarketScreenshot } from './market-screenshot.js'

type Snapshot = NonNullable<PackageCatalogPage['communityIndex']>
export type CommunityRepository = Snapshot['items'][number]
type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

export function marketInstallBlocker(view: PluginView, t: Text) {
  if (view.state.connection !== 'forbidden') {
    if (view.state.loading) return t('market.loading')
    if (view.state.inventoryAuthoritative === false) return t('market.inventoryFailed')
  }
  return view.canEffect('packages.install') ? undefined : t('add.forbidden')
}

const DEFAULT_INSTALL_STATE: CommunityInstallState = { kind: 'not-installed' }

function communityPresentation(row: CommunityRepository, locale: string, t: Text) {
  const description = communityText(row.summary, locale) || row.description || t('community.noDescription')
  return {
    name: marketDisplayName(
      communityText(row.title, locale) || row.name || row.fullName,
      description,
      locale,
    ),
    description,
    author: row.author || row.fullName.split('/')[0],
    id: row.name || row.fullName,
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

// Scope feedback to one release and installed state. A refresh must not silently
// retarget a retry to a different commit, package or installation mode.
function checkTarget(state: CommunityInstallState, source: PackageSource, version?: string) {
  const installed = state.kind === 'not-installed' ? undefined : state.installed
  return JSON.stringify([source.type, source.ref, version, installed?.version, installed?.integrity])
}

export const CommunityCard = memo(function CommunityCard({
  row,
  featured,
  view,
  checked,
  compatibilityKnown,
  id,
  pinned,
  toggle,
  t,
  onView,
  installState = DEFAULT_INSTALL_STATE,
}: {
  row: CommunityRepository
  featured: boolean
  view: PluginView
  checked: string | undefined
  compatibilityKnown: boolean
  t: Text
  onView(row: CommunityRepository, trigger: HTMLElement): void
  installState?: CommunityInstallState | undefined
} & PinControl) {
  const { locale, t: purposeText } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const presentation = communityPresentation(row, locale, t)
  const { name, description, author } = presentation
  const firstVersion = row.versions?.[0]
  const metadata = firstVersion && 'compatibility' in firstVersion ? firstVersion : undefined
  const provides = metadata?.provides
  const incompatible = compatibilityKnown && metadata?.compatibility.kind === 'incompatible'
  const kind = provides?.[0]
  const type = kind
    ? purposeText(`provide.${kind === 'skills' ? 'skill' : kind}`)
    : t('community.typeUnknown')
  const version = firstVersion && marketVersion(firstVersion.version)
  const update = installState.kind === 'update-available'
  const installed = !update && installState.kind !== 'not-installed'
  const warning = incompatible && t(update ? 'community.updateIncompatible' : 'market.incompatible')
  const available = update && !incompatible
  const checking = view.inspecting(id)
  const failure = checked && !checking ? view.inspectFailure(id) : undefined
  const failedVersion =
    failure && row.versions?.find((item) => checkTarget(installState, item.source, item.version) === checked)
  const retrySource: PackageSource | undefined =
    failedVersion?.source ??
    (failure && !row.versions && row.ecosystem === 'agh'
      ? { type: 'git', ref: `git:${communityRepositoryUrl(row)}.git` }
      : undefined)
  const retry =
    retrySource &&
    checkTarget(installState, retrySource, failedVersion?.version) === checked &&
    (!failedVersion || pinnedCommit(retrySource, communityRepositoryUrl(row)))
      ? communityDetailsAction(
          installState,
          failedVersion?.version,
          view.canEffect('packages.install') &&
            !(
              compatibilityKnown &&
              failedVersion &&
              'compatibility' in failedVersion &&
              failedVersion.compatibility.kind === 'incompatible'
            ),
          t,
        )
      : undefined
  return (
    <article className="plugins-page-card community-market-card" data-testid="community-card">
      <MarketScreenshot id={id} name={name} t={t} onView={(trigger) => onView(row, trigger)} />
      <header>
        <MarketArtwork name={name} id={presentation.id} provides={provides} />
        <div>
          <h3>
            <Button
              appearance="ghost"
              className="plugins-page-card-title"
              title={presentation.id}
              onClick={(event) => onView(row, event.currentTarget)}
            >
              {name}
            </Button>
          </h3>
          <MarketByline label={author} badge={featured ? t('market.featured') : undefined} />
        </div>
      </header>
      <p className="community-market-summary">{description}</p>
      <footer>
        <div className="plugins-page-card-footer-meta">
          {warning ? (
            <Tag tone="warn">{warning}</Tag>
          ) : available ? (
            <Tag tone="info">
              {t('community.updateAvailable', { version: marketVersion(installState.latestVersion) })}
            </Tag>
          ) : (
            <span className="market-card-type">{type}</span>
          )}
          {version && !available && <MetaText>{version}</MetaText>}
        </div>
        <MarketPin pin={{ id, pinned, toggle }} name={name} t={t} />
        <Button
          size="small"
          className={installed ? 'plugins-page-installed-label' : 'plugins-page-install-pill'}
          data-testid="community-view"
          onClick={(event) => onView(row, event.currentTarget)}
        >
          {installed && <Icon name="check" size={16} />}
          {t(installed ? 'community.installed' : available ? 'community.update' : 'community.view')}
        </Button>
      </footer>
      {checking && <div role="status">{view.t('review.checking')}</div>}
      {failure && retry && retrySource && (
        <div className="plugins-page-card-error" role="alert" data-testid="market-install-error">
          <span>
            {failedVersion && marketVersion(failedVersion.version)}{' '}
            {view.t('review.check-failed', { reason: failure.message || view.errorMessage(failure) })}
          </span>
          <Button
            appearance="link"
            size="small"
            data-testid="market-install-retry"
            disabled={retry.disabled}
            onClick={(event) => {
              if (!view.inspecting(id))
                void view.inspect(
                  retrySource,
                  retry.mode,
                  event.currentTarget,
                  retry.mode === 'update' ? retry.installedId : undefined,
                  id,
                )
            }}
          >
            {view.t('review.retry')}
          </Button>
        </div>
      )}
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
  onCheck,
  pin,
  installState = DEFAULT_INSTALL_STATE,
}: {
  row: CommunityRepository | null
  view: PluginView
  t: Text
  onClose(): void
  onSkillImport?(url: string): void
  onCheck(key: string, target: string): void
  pin?: PinControl | undefined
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
  // Each release in the shared repository has its own package root at the selected commit.
  const sourceUrl =
    commit && row?.fullName.toLowerCase() === 'agnesai-labs/agh-plugins' ? `${url}/tree/${commit}` : url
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
  const blocker = marketInstallBlocker(view, t)
  const canInstall = !blocker
  const incompatible = compatibility?.kind === 'incompatible'
  const checking = !!pin && view.inspecting(pin.id)
  const inspectAction = communityDetailsAction(
    installState,
    selected?.version,
    canInstall && !incompatible,
    t,
  )
  const importSkill =
    !row?.versions &&
    row?.ecosystem !== 'agh' &&
    view.state.context?.features?.includes('packages.skill-import.v1') &&
    onSkillImport
  const warning = incompatible ? t('market.incompatibleHint') : blocker
  const hint = warning ?? (inspectAction.disabled ? inspectAction.label : t('market.inspectHint'))
  const presentation = row && communityPresentation(row, locale, t)
  const facts: FactRow[] = []
  if (row && presentation) {
    if (typeof row.id === 'string' && row.id !== row.fullName) {
      facts.push({ label: t('market.pluginId'), value: row.id, mono: true })
    }
    facts.push({ label: t('market.source'), value: `${t('source.community')} · ${presentation.author}` })
    if (selected && row.versions) {
      facts.push({
        label: t('community.version'),
        value:
          row.versions.length === 1 ? (
            marketVersion(selected.version)
          ) : (
            <div className="community-market-version-picker">
              <TextSelect<string>
                id="community-version"
                data-testid="community-version-picker"
                aria-label={t('community.version')}
                value={selected.version}
                options={row.versions.map(({ version }) => ({
                  value: version,
                  label: marketVersion(version),
                }))}
                onChange={(version) => {
                  if (version) setChoice({ id: row.id, version })
                }}
              />
            </div>
          ),
      })
    }
    if (commit) {
      facts.push({
        label: t('community.commit'),
        value: (
          <a href={`${url}/commit/${commit}`} target="_blank" rel="noopener noreferrer">
            <code>{commit}</code>
          </a>
        ),
        mono: true,
      })
    }
    if (installState.kind !== 'not-installed') {
      facts.push({
        label: t('community.installedVersion'),
        value: marketVersion(installState.installed.version),
      })
    }
    if (metadata) {
      facts.push(
        {
          label: t('community.compatibility'),
          value: (
            <span className="community-market-verdict">
              <Tag tone={incompatible ? 'bad' : 'info'}>
                {t(`community.compatibility.${compatibility?.kind ?? 'unknown'}`)}
              </Tag>
              {range && <code>{range}</code>}
            </span>
          ),
        },
        {
          label: t('market.type'),
          value:
            metadata.provides?.map((kind) => view.t(`kind.${kind}`)).join(' · ') ||
            t('community.typeUnknown'),
        },
        {
          label: t('community.commitTime'),
          value: committedAt ? (
            <time dateTime={committedAt.toISOString()}>
              {new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
                committedAt,
              )}
            </time>
          ) : (
            t('community.notRecorded')
          ),
        },
      )
    }
    facts.push({ label: t('community.repository'), value: row.fullName, mono: true })
  }
  return (
    <MarketDetailFrame
      name={presentation?.name}
      t={t}
      onClose={onClose}
      footer={
        row && (
          <div className="market-detail-footer">
            {(inspection || importSkill) && (
              <div className="market-detail-note" role="status" data-warning={!!warning}>
                <Icon
                  name={warning ? 'triangle-alert' : inspectAction.disabled ? 'circle-check' : 'shield-check'}
                />
                <span>{hint}</span>
              </div>
            )}
            <div className="community-market-actions">
              <Button onClick={onClose}>{t('market.backToMarket')}</Button>
              {inspection && (
                <Button
                  appearance="primary"
                  data-testid="community-inspect"
                  disabled={inspectAction.disabled || checking}
                  loading={checking}
                  {...(warning ? { disabledReason: warning } : {})}
                  onClick={(event) => {
                    if (!pin || view.inspecting(pin.id)) return
                    onCheck(pin.id, checkTarget(installState, inspection, selected?.version))
                    onClose()
                    void view.inspect(
                      inspection,
                      inspectAction.mode,
                      event.currentTarget,
                      inspectAction.mode === 'update' ? inspectAction.installedId : undefined,
                      pin.id,
                    )
                  }}
                >
                  {incompatible ? t('market.incompatible') : inspectAction.label}
                </Button>
              )}
              {importSkill && (
                <Button appearance="primary" disabled={!canInstall} onClick={() => importSkill(url)}>
                  {t('skill.import.check')}
                </Button>
              )}
            </div>
          </div>
        )
      }
    >
      {presentation && (
        <div className="agnes-settings-stack" data-testid="community-details">
          <div className="market-detail-header">
            <MarketArtwork name={presentation.name} id={presentation.id} provides={metadata?.provides} />
            <h3>{presentation.name}</h3>
            {pin && <MarketPin pin={pin} name={presentation.name} t={t} />}
          </div>
          <p className="community-market-description">{presentation.description}</p>
          {pin && <MarketScreenshot key={pin.id} id={pin.id} name={presentation.name} t={t} detail />}
          <FactList rows={facts} />
          <div className="community-market-links">
            <a href={sourceUrl} target="_blank" rel="noopener noreferrer">
              {t('community.repository')}
            </a>
            <a href={`${url}/releases`} target="_blank" rel="noopener noreferrer">
              {t('community.releases')}
            </a>
          </div>
          <div className="community-market-compatibility">
            {metadata ? (
              <>
                <p>{t('community.compatibilityNotice')}</p>
                <p>{t('community.commitTimeNotice')}</p>
              </>
            ) : (
              <Tag tone="info">{t('community.unverified')}</Tag>
            )}
          </div>
        </div>
      )}
    </MarketDetailFrame>
  )
}

// Both catalogs use the existing marketplace detail surface. Name the dialog
// after its plugin for screen readers while keeping the visible section title.
function MarketDetailFrame({
  name,
  onClose,
  t,
  footer,
  children,
}: {
  name: string | undefined
  onClose(): void
  t: Text
  footer: ReactNode
  children: ReactNode
}) {
  return (
    <Drawer
      open={name !== undefined}
      title={
        <>
          <span aria-hidden="true">{t('market.overview')}</span>
          <span className="visually-hidden">{name}</span>
        </>
      }
      onClose={onClose}
      closeLabel={t('community.close')}
      className="community-market-details market-details"
      footer={footer}
    >
      {children}
    </Drawer>
  )
}

export function MarketOverview({
  item,
  pin,
  name,
  summary,
  origin,
  version,
  installed,
  capabilities,
  compatibility,
  check,
  blocker,
  onManage,
  onClose,
  t,
}: {
  item: PackageCatalogDescriptor
  pin: PinControl
  name: string
  summary: string
  origin: string
  version: ReactNode
  installed: string | undefined
  capabilities: readonly string[] | undefined
  compatibility: string
  check: ReactNode
  blocker: string | undefined
  onManage(): void
  onClose(): void
  t: Text
}) {
  const unsupported = item.compatibility === 'unsupported'
  const current = installed === item.version
  const warning = unsupported ? t('market.incompatibleHint') : check ? blocker : undefined
  const manage = (
    <Button data-testid="market-manage" appearance={check ? 'link' : 'primary'} onClick={onManage}>
      {t('market.manage')}
    </Button>
  )
  return (
    <MarketDetailFrame
      name={name}
      t={t}
      onClose={onClose}
      footer={
        <div className="market-detail-footer">
          {(unsupported || current || check) && (
            <div className="market-detail-note" role="status" data-warning={!!warning}>
              <Icon name={warning ? 'triangle-alert' : current ? 'circle-check' : 'shield-check'} />
              <span>{warning ?? t(current ? 'community.installedCurrent' : 'market.inspectHint')}</span>
            </div>
          )}
          <div className="community-market-actions">
            <Button onClick={onClose}>{t('market.backToMarket')}</Button>
            {check || manage}
          </div>
        </div>
      }
    >
      <div className="agnes-settings-stack" data-testid="market-details">
        <div className="market-detail-header">
          <MarketArtwork name={name} id={item.id} provides={item.provides} />
          <h3>{name}</h3>
          <MarketPin pin={pin} name={name} t={t} />
        </div>
        <p className="community-market-description">{summary}</p>
        <MarketScreenshot key={pin.id} id={pin.id} name={name} t={t} detail />
        <FactList
          rows={[
            { key: 'id', label: t('market.pluginId'), value: item.id, mono: true },
            { key: 'source', label: t('market.source'), value: origin },
            { key: 'version', label: t('community.version'), value: version },
            ...(installed
              ? [
                  {
                    key: 'installed',
                    label: t('community.installedVersion'),
                    value: marketVersion(installed),
                  },
                ]
              : []),
            {
              key: 'type',
              label: t('market.type'),
              value: capabilities?.join(' · ') || t('community.typeUnknown'),
            },
            {
              key: 'compatibility',
              label: t('community.compatibility'),
              value: <Tag tone={unsupported ? 'bad' : 'info'}>{compatibility}</Tag>,
            },
          ]}
        />
        {check && <div className="community-market-links">{manage}</div>}
      </div>
    </MarketDetailFrame>
  )
}
