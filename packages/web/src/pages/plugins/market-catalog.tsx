import { type PackageCatalogDescriptor, resolvePluginMetadata } from '@agnes/protocol'
import {
  ADMIN_LIST_LOCALE_NAMESPACE,
  adminListLocaleCatalog,
  Button,
  Icon,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginOrigin,
  pluginPresentationCatalog,
  Tag,
  TextSelect,
  useUiText,
} from '@agnes/web-ui'
import type { PluginView } from './admin-view.js'
import { compareSemver } from './community-install-state.js'
import { marketInstallBlocker } from './community-market.js'
import { MarketOverview } from './market-overview.js'
import { MarketPin, type PinControl } from './market-pins.js'
import { MarketArtwork, MarketByline, marketDisplayName, marketVersion } from './market-presentation.js'
import { MarketScreenshot } from './market-screenshot.js'
import { pluginSource } from './plugins-tab.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

export type CatalogProps = {
  group: readonly PackageCatalogDescriptor[]
  featured: boolean
  checked: string | undefined
  onCheck(id: string, target: string): void
  pin: PinControl
  version: string | undefined
  setVersion(version: string): void
  view: PluginView
  t: Text
}
function useCatalogItem(
  { group, checked, onCheck, pin, version, setVersion, view, t }: CatalogProps,
  detail?: { finish(): void },
) {
  const item = group.find((row) => row.version === version) ?? group[0]!
  const alternatives = group.filter(
    (row, index) => group.findIndex((entry) => entry.version === row.version) === index,
  )
  const { t: listText } = useUiText(ADMIN_LIST_LOCALE_NAMESPACE, adminListLocaleCatalog)
  const { t: purposeText, locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const capabilities = item.provides?.map((kind) =>
    purposeText(`provide.${kind === 'skills' ? 'skill' : kind}`),
  )
  const purpose = resolvePluginMetadata(item.metadata, locale)
  const name = marketDisplayName(purpose?.displayName ?? item.id, purpose?.summary ?? '', locale)
  const summary = purpose?.summary ?? t('market.noPurpose')
  const installed = view.state.installed.find(
    (row) => row.id === item.id && pluginSource(row) === pluginSource(item),
  )
  const otherSource = !installed && view.state.installed.some((row) => row.id === item.id)
  const action = view.primaryAction(item)
  // Checks from either surface open the same review page. Failures stay on the card.
  // The controller guards operations by package ID. Only the exact card and
  // version that initiated the operation own its progress and retry action.
  const target = JSON.stringify([pin.id, item.version, item.source.type, item.source.ref, item.integrity])
  const ownsCheck = checked === undefined || checked === target
  const checking = ownsCheck && view.inspecting(item.id)
  const failure = ownsCheck ? view.inspectFailure(item.id) : undefined
  const run = () => {
    onCheck(item.id, target)
    void action.run()
  }
  const origin = purposeText(`origin.${pluginOrigin(item)}`)
  const unsupported = item.compatibility === 'unsupported'
  const current = installed?.version === item.version
  const upgrade = installed && compareSemver(item.version, installed.version) === 1
  const versionPicker =
    alternatives.length > 1 ? (
      <TextSelect<string>
        data-testid={detail ? 'market-version-picker' : 'plugin-version-picker'}
        {...(detail
          ? {}
          : {
              className: 'plugins-page-version-chip',
              classNames: {
                root: 'plugins-page-version-control',
                suffix: 'plugins-page-version-suffix',
                popup: { root: 'plugins-page-version-menu', listItem: 'plugins-page-version-option' },
              },
              menuItemSelectedIcon: <Icon name="check" size={20} className="plugins-page-version-check" />,
              variant: 'borderless' as const,
              size: 'small' as const,
            })}
        aria-label={listText('row.version')}
        value={item.version}
        options={alternatives.map((entry) => ({
          value: entry.version,
          label: marketVersion(entry.version),
          title: '',
        }))}
        onChange={setVersion}
      />
    ) : (
      <span className="plugins-page-card-version">{marketVersion(item.version)}</span>
    )
  const blocker = marketInstallBlocker(view, t)
  const check = !otherSource && !current && (
    <Button
      {...(detail
        ? { appearance: 'primary' as const }
        : { size: 'small' as const, className: 'plugins-page-install-pill' })}
      data-testid={detail ? 'market-check' : 'market-install'}
      loading={checking}
      disabled={unsupported || action.disabled || checking || !!blocker}
      {...(blocker ? { disabledReason: blocker } : {})}
      onClick={() => {
        if (detail) detail.finish()
        run()
      }}
    >
      {checking
        ? view.t('review.checking')
        : unsupported
          ? t('market.incompatible')
          : installed && !upgrade
            ? t('market.switchVersion')
            : detail
              ? t(upgrade ? 'community.checkUpdate' : 'community.check')
              : t(upgrade ? 'market.update' : 'market.install')}
    </Button>
  )

  return {
    item,
    name,
    summary,
    origin,
    versionPicker,
    alternatives,
    installed,
    capabilities,
    unsupported,
    listText,
    check,
    blocker,
    current,
    failure,
    checking,
    action,
    otherSource,
    run,
  }
}
export function CatalogOverview(props: CatalogProps & { segment: string; back(): void; finish(): void }) {
  const { view, pin, t, segment, back } = props
  const {
    item,
    name,
    summary,
    origin,
    versionPicker,
    alternatives,
    installed,
    capabilities,
    unsupported,
    listText,
    check,
    blocker,
  } = useCatalogItem(props, props)

  return (
    <MarketOverview
      item={item}
      blocker={blocker}
      pin={pin}
      name={name}
      summary={summary}
      origin={origin}
      version={
        alternatives.length > 1 ? (
          <div className="community-market-version-picker">{versionPicker}</div>
        ) : (
          versionPicker
        )
      }
      installed={installed?.version}
      capabilities={capabilities}
      compatibility={
        unsupported
          ? t('market.incompatible')
          : item.compatibility === 'supported'
            ? listText('compatibility.supported')
            : t(item.compatibility === 'adapted' ? 'market.adapted' : 'market.generationOnly')
      }
      check={check}
      onManage={() => {
        view.selectItem(item)
      }}
      segment={segment}
      onClose={back}
      t={t}
    />
  )
}
export function CatalogCard(props: CatalogProps & { onView(trigger: HTMLElement): void }) {
  const { pin, t, view, featured, onView } = props
  const {
    item,
    name,
    summary,
    origin,
    versionPicker,
    capabilities,
    unsupported,
    check,
    current,
    failure,
    checking,
    action,
    otherSource,
    run,
  } = useCatalogItem(props)
  return (
    <article
      className="plugins-page-card"
      data-plugin-id={item.id}
      data-plugin-version={item.version}
      data-testid="market-card"
    >
      <MarketScreenshot id={pin.id} name={name} t={t} onView={onView} />
      <header>
        <MarketArtwork name={name} id={item.id} provides={item.provides} />
        <div>
          <h3>
            <Button
              appearance="ghost"
              className="plugins-page-card-title"
              title={item.id}
              aria-label={t('market.details', { name })}
              onClick={(event) => onView(event.currentTarget)}
            >
              {name}
            </Button>
          </h3>
          <MarketByline label={origin} badge={featured ? t('market.featured') : undefined} />
        </div>
      </header>
      <p data-testid="plugin-summary">{summary}</p>
      <footer>
        <div className="plugins-page-card-footer-meta">
          {unsupported ? (
            <Tag tone="warn">{t('market.incompatible')}</Tag>
          ) : (
            <MetaText className="market-card-type">
              {capabilities?.[0] ?? t('community.typeUnknown')}
            </MetaText>
          )}
          {versionPicker}
        </div>
        <MarketPin pin={pin} name={name} t={t} />
        {check || (
          <Button
            className={current ? 'plugins-page-installed-label' : 'plugins-page-install-pill'}
            size="small"
            onClick={(event) => onView(event.currentTarget)}
          >
            {current && <Icon name="check" size={16} />}
            {t(current ? 'market.installed' : 'community.view')}
          </Button>
        )}
      </footer>
      {failure && !checking && (
        <div className="plugins-page-card-error" role="alert" data-testid="market-install-error">
          <span>
            {view.t('review.check-failed', { reason: failure.message || view.errorMessage(failure) })}
          </span>
          <Button
            appearance="link"
            size="small"
            data-testid="market-install-retry"
            disabled={unsupported || action.disabled || current || otherSource}
            onClick={run}
          >
            {view.t('review.retry')}
          </Button>
        </div>
      )}
    </article>
  )
}
