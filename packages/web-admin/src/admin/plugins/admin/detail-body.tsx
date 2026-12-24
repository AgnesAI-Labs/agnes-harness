import {
  type PackageCatalogDescriptor,
  type PackageDocsGetParams,
  type PackageDocsGetResult,
  type PackageInstalledDescriptor,
  type PackageSource,
  resolvePluginMetadata,
} from '@agnes/protocol'
import {
  Badge,
  Button,
  CapabilityList,
  CopyableValue,
  type DetailActionSpec,
  FactList,
  type FactRow,
  PluginPrimaryStatus,
  PluginPurposeSections,
  SettingsState,
  SettingsTechnicalDetails,
  sourceLabel,
  Tag,
} from '@agnes/web-ui'
import { StaticPluginMarkdown } from '@agnes/web-ui/conversation'
import { type ReactNode, useLayoutEffect, useState } from 'react'
import type { PluginAdminApi } from '../api.js'
import {
  CapabilityReview,
  capabilityRequests,
  FailureHelp,
  ProvenanceReview,
  resolveTrustOrigin,
} from '../capability-review.js'
import { PluginConfigTab } from '../config-tab.js'
import { GenerationDrainSummary, pluginFailureMessage } from '../control-panel.js'
import { PluginDetailCopy } from '../detail-copy.js'
import { McpRequirements } from '../mcp-requirements.js'
import { ADMIN_FEATURES, hasFeature } from '../types.js'
import { AdditiveUiDetail } from './additive-ui-detail.js'
import { PluginModelUsage } from './model-usage.js'
import type { PluginAdminViewContext } from './page.js'

type Item = PackageInstalledDescriptor | PackageCatalogDescriptor

function collectDeclaredSlots(item: Item): string[] {
  const declared = new Set<string>()
  if ('declaredCapabilities' in item) {
    for (const slot of item.declaredCapabilities?.slots ?? []) declared.add(slot)
  }
  for (const contribution of item.contributions) {
    if (contribution.kind === 'extension') {
      for (const slot of contribution.capabilities.slots ?? []) declared.add(slot)
      for (const slot of contribution.client?.slots ?? []) declared.add(slot)
    } else if (contribution.kind === 'client' && 'client' in contribution) {
      for (const slot of contribution.client?.slots ?? []) declared.add(slot)
    }
  }
  return [...declared]
}

function buildTechnicalRows(
  item: Item,
  installed: PackageInstalledDescriptor | undefined,
  slots: readonly string[],
  locale: string,
  t: PluginAdminViewContext['t'],
  adminT: PluginAdminViewContext['adminT'],
): FactRow[] {
  const extensionEntries = (item.presentation?.rows ?? []).map((row) => row.id)
  const declaredSlots = collectDeclaredSlots(item)
  const sourceText = sourceLabel(item.source as PackageSource, adminT, {
    bundled: installed?.bundledOrigin !== undefined,
  })
  const extensionText = extensionEntries.join(', ')
  const declaredSlotsText = declaredSlots.join(', ')
  const browserSlotsText = slots.length
    ? slots.join(locale === 'en' ? ', ' : '、')
    : t('fact.no-browser-slots')
  return [
    { key: 'package-id', label: t('fact.package-id'), value: item.id, mono: true },
    {
      key: 'source',
      label: t('fact.source'),
      value: sourceText,
      mono: true,
      layout: sourceText.includes('/') || sourceText.length > 32 ? 'stacked' : undefined,
    },
    {
      key: 'integrity',
      label: t('fact.integrity'),
      value: <CopyableValue label={t('fact.integrity')} value={item.integrity} />,
      layout: 'stacked',
    },
    ...(extensionEntries.length
      ? [
          {
            key: 'extension-entries',
            label: t('fact.extension-entries'),
            value: extensionText,
            mono: true,
            layout:
              extensionEntries.length > 1 || extensionText.length > 32 ? ('stacked' as const) : undefined,
          },
        ]
      : []),
    ...(declaredSlots.length
      ? [
          {
            key: 'declared-slots',
            label: t('fact.declared-slots'),
            value: declaredSlotsText,
            mono: true,
            layout:
              declaredSlots.length > 1 || declaredSlotsText.length > 32 ? ('stacked' as const) : undefined,
          },
        ]
      : []),
    ...('license' in item ? [{ key: 'license', label: t('fact.license'), value: item.license }] : []),
    ...(installed
      ? [
          {
            key: 'browser-slots',
            label: t('fact.browser-slots'),
            value: browserSlotsText,
            layout: 'stacked' as const,
          },
          {
            key: 'cleanup',
            label: t('fact.cleanup'),
            value: t(installed.cleanupPending ? 'fact.cleanup-pending' : 'fact.cleanup-none'),
          },
        ]
      : []),
  ]
}

function buildRuntimeRows(
  item: Item,
  installed: PackageInstalledDescriptor,
  view: PluginAdminViewContext,
  runtime: ReturnType<PluginAdminViewContext['runtimeState']>,
  generation: { state?: string; historicalSessions?: number } | undefined,
): FactRow[] {
  const { t, adminT } = view
  return [
    { key: 'installed', label: t('status.installed'), value: item.version, mono: true },
    {
      key: 'trust',
      label: t('detail.trust'),
      value: t(installed.trusted ? 'detail.trusted' : 'detail.untrusted'),
    },
    {
      key: 'desired',
      label: t('status.desired'),
      value: adminT(installed.desired === 'enabled' ? 'desired.enabled' : 'desired.disabled'),
    },
    { key: 'actual', label: t('status.actual'), value: adminT(`actual.${installed.actual}`) },
    {
      key: 'actual-version',
      label: t('status.actualVersion'),
      value: installed.actualVersion ?? t('fact.unavailable'),
      mono: !!installed.actualVersion,
    },
    {
      key: 'actual-integrity',
      label: t('status.actualIntegrity'),
      value: installed.actualIntegrity ? (
        <CopyableValue label={t('status.actualIntegrity')} value={installed.actualIntegrity} />
      ) : (
        t('fact.unavailable')
      ),
    },
    {
      key: 'current-generation',
      label: t('status.currentGeneration'),
      value: view.state.generations?.currentGenerationId ?? t('fact.unavailable'),
      mono: !!view.state.generations?.currentGenerationId,
      layout:
        view.state.generations?.currentGenerationId && view.state.generations.currentGenerationId.length > 24
          ? 'stacked'
          : undefined,
    },
    {
      key: 'browser',
      label: t('status.browser'),
      value:
        runtime?.reason === 'native-ui-not-admitted'
          ? t('status.nativeUiBlocked')
          : (runtime?.phase ?? t('fact.unavailable')),
    },
    { key: 'generation', label: t('status.generation'), value: generation?.state ?? t('fact.unavailable') },
    {
      key: 'bound',
      label: t('status.bound'),
      value: installed.boundSessions ?? t('fact.unavailable'),
      mono: installed.boundSessions !== undefined,
    },
    {
      key: 'draining',
      label: t('status.draining'),
      value: installed.drainingSessions ?? t('fact.unavailable'),
      mono: installed.drainingSessions !== undefined,
    },
    {
      key: 'historical',
      label: t('status.historical'),
      value: generation?.historicalSessions ?? t('fact.unavailable'),
      mono: generation?.historicalSessions !== undefined,
    },
    {
      key: 'cleanup',
      label: t('fact.cleanup'),
      value: t(installed.cleanupPending ? 'fact.cleanup-pending' : 'fact.cleanup-none'),
    },
    {
      key: 'reason-code',
      label: t('status.reasonCode'),
      value: installed.primaryStatus?.reasonCode ?? t('fact.unavailable'),
      mono: !!installed.primaryStatus?.reasonCode,
    },
    ...(runtime?.error
      ? [
          {
            key: 'runtime-error',
            label: t('detail.state'),
            value: [runtime.error.code, runtime.error.phase, ...(runtime.error.roles ?? [])]
              .filter(Boolean)
              .join(' · '),
            mono: true,
            layout: 'stacked' as const,
          },
        ]
      : []),
  ]
}

function Actions({ actions }: { actions: readonly DetailActionSpec[] }) {
  if (!actions.length) return null
  return (
    <div className="plugin-detail-actions">
      {actions.map((action) => (
        <Button
          key={action.label}
          appearance={action.danger ? 'danger' : 'secondary'}
          disabled={action.disabled ?? false}
          {...(action.title ? { disabledReason: action.title, title: action.title } : {})}
          onClick={action.onClick}
        >
          {action.label}
        </Button>
      ))}
    </div>
  )
}

function PluginDocsRead({
  api,
  id,
  expectedIntegrity,
  epoch,
  locale,
  onUnsupported,
  loading,
  fallback,
}: {
  api: PluginAdminApi
  id: string
  expectedIntegrity: string
  epoch: string
  locale: PackageDocsGetParams['locale']
  onUnsupported(epoch: string): void
  loading: ReactNode
  fallback: ReactNode
}) {
  // The keyed tab body owns one read and one authority snapshot, not the polling view.
  const [reader] = useState(() => api)
  const [result, setResult] = useState<PackageDocsGetResult>()
  useLayoutEffect(() => {
    const controller = new AbortController()
    void reader.docsGet({ id, expectedIntegrity, locale }, controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return
        if (next === undefined) onUnsupported(epoch)
        else setResult(next)
      },
      () => {
        if (!controller.signal.aborted) setResult({ found: false })
      },
    )
    return () => controller.abort()
  }, [epoch, expectedIntegrity, id, locale, onUnsupported, reader])
  if (result === undefined) return loading
  if (!result.found) return fallback
  return <StaticPluginMarkdown source={result.markdown} locale={result.locale} />
}

/**
 * The tabs of one plugin's detail: what it is, its settings, what it may do, its versions and its
 * own documentation. Actions sit on the tab they belong to instead of one menu at the bottom.
 */
export function PluginDetailBody({
  view,
  item,
  actions,
}: {
  view: PluginAdminViewContext
  item: Item
  actions: readonly DetailActionSpec[]
}) {
  const { t, adminT } = view
  const locale = view.locale.getSnapshot()
  const purpose = resolvePluginMetadata(item.metadata, locale)
  const installed = 'desired' in item ? item : undefined
  const context = view.state.context
  const [unsupportedDocsEpoch, setUnsupportedDocsEpoch] = useState<string>()
  const docsEpoch = context?.docsConnectionEpoch
  const offerDocs =
    installed &&
    context &&
    docsEpoch &&
    docsEpoch !== unsupportedDocsEpoch &&
    view.state.connection === 'connected' &&
    context.permissions.includes('packages.read') &&
    hasFeature(context, ADMIN_FEATURES.docs)
  const api = view.api
  const docsLoading = <p role="status">{t('detail.docsLoading')}</p>
  const docsLink = purpose?.docsUrl && (
    <a href={purpose.docsUrl} target="_blank" rel="noopener noreferrer">
      {t('detail.openDocs')}
    </a>
  )
  const update = installed ? view.availableBundledUpdate(installed) : undefined
  const runtime = view.runtimeState(item.id)
  const nativeUiBlocked = [...view.state.runtime.values()].some(
    (state) => state.packageId === item.id && state.reason === 'native-ui-not-admitted',
  )
  const failureReason =
    runtime?.error?.message ??
    (installed && installed.actual !== 'running' ? installed.actualReason : undefined)
  const uiRetry =
    installed?.trusted &&
    runtime?.phase === 'failed' &&
    (!installed.primaryStatus || installed.primaryStatus.nextAction === 'none')
      ? view.primaryAction(installed)
      : undefined
  const presentation = view.presentationOf(item)
  const generation = view.state.generations?.plugins.find((plugin) => plugin.id === item.id)
  const slots = installed ? (view.actualSlots?.(item.id) ?? []) : []
  const capabilitySummary = installed ? capabilityRequests(installed.declaredCapabilities, t) : []
  const grouped = (group: DetailActionSpec['group']) => actions.filter((action) => action.group === group)
  const trustOrigin = installed
    ? resolveTrustOrigin({
        bundled: installed.bundledOrigin !== undefined,
        provenance: installed.provenance,
        source: installed.source,
      })
    : resolveTrustOrigin({ source: item.source })
  const technicalRows = buildTechnicalRows(item, installed, slots, locale, t, adminT)
  const overviewSource = installed
    ? sourceLabel(item.source as PackageSource, adminT, {
        bundled: installed.bundledOrigin !== undefined,
      })
    : undefined
  const overviewRows: FactRow[] = installed
    ? [
        {
          key: 'state',
          label: t('detail.state'),
          value: (
            <PluginPrimaryStatus status={installed.primaryStatus} action={view.primaryAction(installed)} />
          ),
        },
        {
          key: 'trust',
          label: t('detail.trust'),
          value: t(installed.trusted ? 'detail.trusted' : 'detail.untrusted'),
        },
        ...(installed.presentation?.requiredMcp?.length
          ? [
              {
                key: 'required-mcp',
                label: t('mcp.required'),
                value: (
                  <McpRequirements
                    presentation={installed.presentation}
                    requirements={installed.mcpRequirements}
                    t={t}
                  />
                ),
                layout: 'stacked' as const,
              },
            ]
          : []),
        { key: 'version', label: t('detail.version'), value: item.version, mono: true },
        {
          key: 'source',
          label: t('fact.source'),
          value: overviewSource ?? '',
          layout:
            overviewSource && (overviewSource.includes('/') || overviewSource.length > 32)
              ? 'stacked'
              : undefined,
        },
      ]
    : [
        {
          key: 'compatibility',
          label: t('detail.compatibility'),
          value: t(
            (item as PackageCatalogDescriptor).compatibility === 'unsupported'
              ? 'state.unsupported'
              : 'detail.compatible',
          ),
        },
      ]
  const versionRows: FactRow[] = [
    { key: 'version', label: t('detail.version'), value: item.version, mono: true },
    ...(update
      ? [
          {
            key: 'bundled-update',
            label: t('detail.bundled-update'),
            value: `${item.version} → ${update.version}`,
            mono: true,
          },
        ]
      : []),
    ...(installed
      ? [
          {
            key: 'rollback-target',
            label: t('fact.rollback-target'),
            value: installed.rollbackTarget ? installed.rollbackTarget.version : t('fact.unavailable'),
            mono: !!installed.rollbackTarget,
          },
        ]
      : []),
  ]
  const runtimeRows = installed ? buildRuntimeRows(item, installed, view, runtime, generation) : []
  return (
    <PluginConfigTab
      key={item.id}
      // biome-ignore lint/style/noNonNullAssertion: a detail only opens once the admin context is known.
      context={view.state.context!}
      id={item.id}
      installed={!!installed}
      onClose={() => view.closeDetail()}
      settingsSummary={
        <PluginPurposeSections
          item={item}
          value={presentation}
          section="settings"
          permissions={null}
          versions={null}
        />
      }
      permissions={
        <section data-testid="plugin-permissions-detail" className="agnes-settings-stack">
          {installed && (
            <>
              <ProvenanceReview
                value={installed.provenance}
                source={installed.source}
                integrity={installed.integrity}
                capabilityHash={installed.capabilityHash}
                bundled={installed.bundledOrigin !== undefined}
                leadingRows={[
                  {
                    key: 'trust',
                    label: t('detail.trust'),
                    value: installed.trusted ? (
                      <Badge tone="ok">{t('detail.trusted')}</Badge>
                    ) : (
                      <Tag tone="warn">{t('detail.untrusted')}</Tag>
                    ),
                  },
                ]}
                t={t}
              />
              <CapabilityReview
                value={installed.declaredCapabilities}
                ownerApplication={installed.bundledOrigin?.ownerApplication === true}
                origin={trustOrigin}
                t={t}
              />
            </>
          )}
          {installed &&
          (installed.actual === 'failed' || installed.blockers.length || runtime?.phase === 'failed') ? (
            <FailureHelp
              reason={
                installed.blockers.length
                  ? 'capability blocked'
                  : (runtime?.error?.message ?? installed.actualReason ?? '')
              }
              t={t}
            />
          ) : undefined}
          <Actions actions={grouped('trust')} />
        </section>
      }
      versions={
        <section data-testid="plugin-versions-detail" className="agnes-settings-stack">
          <FactList rows={versionRows} />
          <GenerationDrainSummary
            status={view.state.generations}
            installed={view.state.installed.filter((row) => row.id === item.id)}
            t={t}
            nameOf={() => purpose?.displayName ?? item.id}
          />
          <Actions actions={grouped('versions')} />
          <SettingsTechnicalDetails data-testid="plugin-technical">
            <FactList flat rows={technicalRows} />
            <div className="plugin-detail-copy-row">
              <PluginDetailCopy
                value={JSON.stringify(
                  { id: item.id, version: item.version, source: item.source, integrity: item.integrity },
                  null,
                  2,
                )}
              />
            </div>
          </SettingsTechnicalDetails>
        </section>
      }
      docs={
        offerDocs || purpose?.description || docsLink ? (
          <section data-testid="plugin-docs-detail" className="agnes-settings-stack">
            {purpose?.description && <p className="plugin-docs-summary">{purpose.description}</p>}
            {offerDocs && api && api.docsConnectionEpochFor(context) === docsEpoch ? (
              <PluginDocsRead
                key={JSON.stringify([
                  context.profile,
                  context.authScope,
                  docsEpoch,
                  installed.id,
                  installed.integrity,
                  locale,
                ])}
                api={api}
                id={installed.id}
                expectedIntegrity={installed.integrity}
                epoch={docsEpoch}
                locale={locale}
                onUnsupported={setUnsupportedDocsEpoch}
                loading={docsLoading}
                fallback={docsLink || <SettingsState>{t('detail.docsEmpty')}</SettingsState>}
              />
            ) : (
              docsLink || (offerDocs ? docsLoading : undefined)
            )}
          </section>
        ) : undefined
      }
    >
      {update && (
        <SettingsState>
          {t('detail.bundled-update')}: {item.version} → {update.version}
        </SettingsState>
      )}
      {failureReason && (
        <SettingsState tone="error">
          {pluginFailureMessage(failureReason, t, runtime?.error?.code)}
          {uiRetry && (
            <Button disabled={uiRetry.disabled} onClick={() => void uiRetry.run()}>
              {uiRetry.label}
            </Button>
          )}
        </SettingsState>
      )}
      {nativeUiBlocked && (
        <SettingsState data-testid="plugin-native-ui-not-admitted">
          {t('status.nativeUiNotAdmitted')}
        </SettingsState>
      )}
      {installed?.additiveUiEligible === true &&
        api &&
        context &&
        view.state.connection === 'connected' &&
        view.can('packages.activate') &&
        hasFeature(context, ADMIN_FEATURES.additiveUi) && (
          <AdditiveUiDetail
            key={JSON.stringify([
              context.profile,
              context.clientId,
              context.authScope,
              context.docsConnectionEpoch,
              installed.integrity,
            ])}
            api={api}
            item={installed}
            profile={context.profile}
            view={view}
          />
        )}
      <PluginPurposeSections
        item={item}
        value={presentation}
        section="overview"
        permissions={null}
        versions={null}
      />
      <FactList rows={overviewRows} />
      {installed && (
        <section className="plugin-overview-capabilities" aria-label={t('fact.provides')}>
          <h3>{t('fact.provides')}</h3>
          {capabilitySummary.length ? (
            <CapabilityList items={capabilitySummary} variant="tags" />
          ) : (
            <p className="plugin-overview-capability-empty">{t('capability.none')}</p>
          )}
        </section>
      )}
      {installed?.declaredCapabilities?.model === true && api && (
        <PluginModelUsage key={`${item.id}@${installed.integrity}`} api={api} id={item.id} t={t} />
      )}
      {installed && (
        <SettingsTechnicalDetails data-testid="plugin-runtime-technical">
          <p className="plugin-review-note">{t('status.dimensions')}</p>
          <FactList flat rows={runtimeRows} />
          <div className="plugin-detail-copy-row">
            <PluginDetailCopy
              value={JSON.stringify(
                {
                  packageId: item.id,
                  integrity: item.integrity,
                  actualIntegrity: installed.actualIntegrity,
                  currentGenerationId: view.state.generations?.currentGenerationId,
                  generation: generation?.state,
                },
                null,
                2,
              )}
            />
          </div>
        </SettingsTechnicalDetails>
      )}
      <Actions actions={grouped('overview')} />
    </PluginConfigTab>
  )
}
