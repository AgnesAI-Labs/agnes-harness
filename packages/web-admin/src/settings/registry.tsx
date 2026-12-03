import type {
  PackageCatalogDescriptor,
  PackageInstalledDescriptor,
  PluginGenerationStatus,
  RuntimeAdminSnapshot,
} from '@agnes/protocol'
import { CredentialsPage } from '@agnes/resource-control-web/credentials'
import { type SettingsSection, settingsSections, type UiExtensionContext } from '@agnes/web-client'
import {
  Button,
  Icon,
  SettingsBlock,
  SettingsDrill,
  SettingsExpand,
  SettingsGroup,
  SettingsItem,
  SettingsTechnicalDetails,
  scopedResourceKey,
  useResource,
  useSettingsSubpages,
} from '@agnes/web-ui'
import { type ReactNode, useEffect, useState } from 'react'
import type { PluginAdminApi } from '../admin/plugins/api.js'
import { BundlesPanel, SessionDefaultsPanel } from '../admin/plugins/control-panel.js'
import { ApplicationPanel } from './application.js'
import { AutoReviewPanel } from './auto-review.js'
import { ContextPanel } from './context.js'
import { DiagnosticsPanel } from './diagnostics.js'
import { ExamplesPanel } from './examples.js'
import { JobsPanel } from './jobs-panel.js'
import { PermissionDefaults } from './permission-defaults.js'
import { PinsPanel } from './pins.js'
import {
  GenerationsPanel,
  IsolationDetailsPanel,
  LocalPluginsPanel,
  ProvidersPanel,
  PublicationPanel,
} from './runtime-panels.js'
import type { SchedulesApi } from './schedules.js'
import { SecurityStatusPanel } from './security-status.js'
import { PromptRows } from './system-prompt.js'

export type RuntimeSettingsContext = {
  api: PluginAdminApi | undefined
  canSave: boolean
  /** Whether leftover plugin files may be released (the plugin removal permission). */
  canRelease?: boolean
  /** Whether workspace plugins may be trusted (the package trust permission). */
  canTrust?: boolean
  canInstall: boolean
  pluginText(key: string): string
  installed: readonly PackageInstalledDescriptor[]
  generations: PluginGenerationStatus | undefined
  children?: ReactNode
  onRefresh(): Promise<void>
  onReview(item: PackageCatalogDescriptor): void
  navigate(id: string): void
  schedules?: SchedulesApi | undefined
  snapshot: RuntimeAdminSnapshot | undefined
}

/** The everyday model setting uses the same defaults as the registered Run configuration page. */
export function PrimarySessionModel({
  api,
  canSave,
  pluginText,
}: Pick<RuntimeSettingsContext, 'api' | 'canSave' | 'pluginText'>) {
  return <SessionDefaultsPanel api={api} canSave={canSave} t={pluginText} modelOnly />
}

// Native account/resource panes keep their stable IDs and controller lifetime.
const NativePaneBridge = () => null
for (const [id, group, pane, navigationId, key, order] of [
  // Native everyday pages share the registry with application adoption.
  ['general', 'general', 'appearance', 'appearance-settings', 'appearanceNav', 0],
  ['model', 'accounts', 'model', 'model-settings', 'modelNav', 10],
] as const) {
  if (!settingsSections.get(id))
    settingsSections.register({
      id,
      group,
      nativePane: pane,
      navigationId,
      titleKey: `settings-shell.${key}`,
      groupTitleKey: id === 'general' ? 'settings-shell.group.general' : `settings-shell.${key}`,
      icon: group,
      order,
      component: NativePaneBridge,
    })
}

/**
 * Runtime details under Integrations: a subpage of technical records, each opening in place. The runtime catalog is
 * cached when the subpage opens and revalidated on window focus.
 */
function RuntimeDetails({ c, t }: { c: RuntimeSettingsContext; t: UiExtensionContext['t'] }) {
  const [open, setOpen] = useState(false)
  const resource = useResource(
    open && c.api ? scopedResourceKey(c.api, 'settings:runtime:details') : undefined,
    () => {
      if (!c.api) throw new Error('Admin unavailable')
      return c.api.runtime()
    },
  )
  const snapshot = resource.data
  const busy = resource.loading
  const failed = !!resource.error
  const providers = snapshot?.providers ?? []
  // A mutation in here (trust, rescan, migration) changes what this subpage shows: re-read its own
  // runtime snapshot as well as the page's.
  const refresh = async () => {
    resource.reload()
    await c.onRefresh()
  }
  const generations = c.generations?.generations ?? []
  return (
    <SettingsDrill
      id="runtime-details"
      data-testid="plugin-diagnostics"
      label={t('technicalDetails')}
      description={t('runtimeDetailsHelp')}
      onClick={() => setOpen(true)}
    >
      <SettingsBlock
        state={failed ? 'error' : busy && !snapshot ? 'loading' : undefined}
        onReload={resource.reload}
        data-testid="runtime-details"
      >
        {snapshot && (
          <>
            <SettingsExpand
              label={t('presetRequirements')}
              value={t('presetCount', {
                count: snapshot.security?.presetPolicies.length ?? snapshot.presets.length,
              })}
              data-testid="settings-subsection-isolation"
            >
              <IsolationDetailsPanel snapshot={snapshot} t={t} />
            </SettingsExpand>
            <SettingsExpand
              label={t('providerTypes')}
              value={t('providerCount', {
                kinds: new Set(providers.map((entry) => entry.kind)).size,
                count: providers.length,
              })}
              data-testid="settings-subsection-provider-types"
            >
              <ProvidersPanel snapshot={snapshot} t={t} />
            </SettingsExpand>
          </>
        )}
        <SettingsExpand
          label={t('generation')}
          hint={t('generationHelp')}
          value={generations.length ? t('generationCount', { count: generations.length }) : undefined}
          data-testid="runtime-generations"
        >
          <GenerationsPanel
            status={c.generations}
            api={c.api}
            canSave={c.canSave}
            t={t}
            onRefresh={refresh}
          />
        </SettingsExpand>
        {snapshot && (
          <SettingsExpand label={t('publication')} data-testid="runtime-publication">
            <PublicationPanel snapshot={snapshot} t={t} />
          </SettingsExpand>
        )}
        {snapshot && c.api && (
          <SettingsExpand label={t('local')} hint={t('localShort')} data-testid="runtime-local">
            <LocalPluginsPanel
              api={c.api}
              snapshot={snapshot}
              canSave={c.canSave}
              canTrust={!!c.canTrust}
              t={t}
              onRefresh={refresh}
            />
          </SettingsExpand>
        )}
      </SettingsBlock>
    </SettingsDrill>
  )
}
function DiagnosticIsolation({
  api,
  t,
}: Pick<RuntimeSettingsContext, 'api'> & { t: UiExtensionContext['t'] }) {
  const { stack } = useSettingsSubpages()
  const [intended, setIntended] = useState(false)
  const read = intended || stack.includes('isolation')
  const prepare = () => setIntended(true)
  // Warm this drill on pointer or keyboard intent. Other diagnostic actions do not need the catalog.
  const status = useResource(
    read && api ? scopedResourceKey(api, 'settings:security-details') : undefined,
    async () => {
      if (!api) throw new Error('Admin unavailable')
      return api.runtime()
    },
    { page: false },
  )
  return (
    <SettingsDrill
      id="isolation"
      data-testid="sandbox-isolation"
      label={t('security')}
      onPointerEnter={prepare}
      onFocus={prepare}
    >
      <SettingsBlock
        state={!status.data ? (status.error ? 'error' : status.loading ? 'loading' : undefined) : undefined}
        onReload={status.reload}
      >
        {status.data && <SecurityStatusPanel status={status.data.security} t={t} view="details" />}
      </SettingsBlock>
    </SettingsDrill>
  )
}
function AdvancedComposition({ c, t }: { c: RuntimeSettingsContext; t: UiExtensionContext['t'] }) {
  const [visited, setVisited] = useState(false)
  const { stack } = useSettingsSubpages()
  const load = visited || stack.includes('bundles')
  const capability = useResource(
    load && c.api ? scopedResourceKey(c.api, 'settings:bundle-presets') : undefined,
    async () => {
      if (!c.api) throw new Error('Admin unavailable')
      return c.api.runtime()
    },
  )
  return (
    <SettingsTechnicalDetails
      title={t('technicalDetails')}
      id="settings-subsection-composition"
      data-testid="run-config-technical"
      onOpenChange={(open) => {
        if (open) setVisited(true)
      }}
    >
      <p>{t('compositionDetailsHelp')}</p>
      {load && (
        <BundlesPanel
          api={c.api}
          canSave={c.canSave}
          t={c.pluginText}
          presets={capability.data?.presets ?? []}
        />
      )}
    </SettingsTechnicalDetails>
  )
}
function hasNativeRaf(): boolean {
  return (
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    typeof navigator === 'object' &&
    !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
    document.visibilityState !== 'hidden' &&
    /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
  )
}

function ModelsSettingsSection({
  c,
  t,
}: {
  c: RuntimeSettingsContext
  t: (key: string, vars?: Record<string, string | number>) => string
}) {
  const [stage, setStage] = useState(() => (hasNativeRaf() ? 0 : 3))
  useEffect(() => {
    if (stage >= 3) return
    const frame = requestAnimationFrame(() => setStage((current) => current + 1))
    return () => cancelAnimationFrame(frame)
  }, [stage])
  return (
    <>
      <SettingsGroup>
        <SettingsItem icon="bot" label={t('agentGallery')}>
          <Button appearance="link" onClick={() => c.navigate('examples')}>
            {t('browseAgents')} <Icon name="chevron-right" />
          </Button>
        </SettingsItem>
      </SettingsGroup>
      {stage >= 1 && (
        <div id="settings-subsection-models" tabIndex={-1} className="agnes-settings-anchor">
          <SessionDefaultsPanel
            api={c.api}
            canSave={c.canSave}
            t={c.pluginText}
            providers={c.snapshot?.providers}
          />
        </div>
      )}
      {stage >= 2 && (
        <div id="settings-subsection-context" tabIndex={-1} className="agnes-settings-anchor">
          <ContextPanel canSave={c.canSave} />
        </div>
      )}
      {stage >= 3 && <PromptRows canSave={c.canSave} />}
    </>
  )
}

const definitions: readonly [
  string,
  string,
  number,
  (c: RuntimeSettingsContext, t: UiExtensionContext['t']) => ReactNode,
][] = [
  ['application', 'application', 30, (c) => <ApplicationPanel api={c.api} canSave={c.canSave} />],
  [
    'security',
    'security',
    20,
    (c) => (
      <>
        {c.snapshot && (
          <>
            {/* What a new session may do comes first; review and isolation qualify it. The default
             permission and preset are chosen here only. */}
            <PermissionDefaults
              presets={c.snapshot.presets}
              permissions={c.snapshot.permissions}
              security={c.snapshot.security}
            />
            <AutoReviewPanel canSave={c.canSave} />
          </>
        )}
        {/* Keys are part of what the agent may use; they need no runtime catalog to list. */}
        <div id="settings-subsection-credentials" tabIndex={-1}>
          <CredentialsPage section />
        </div>
      </>
    ),
  ],
  ['accounts', 'models', 11, (c, t) => <ModelsSettingsSection c={c} t={t} />],
  [
    'advanced',
    'diagnostics',
    81,
    (c, t) => (
      <DiagnosticsPanel
        maintenance={
          <>
            {settingsSections.get('background-jobs') && (
              <SettingsItem label={t('settings-shell.jobs')}>
                <Button
                  appearance="link"
                  data-testid="diagnostics-open-jobs"
                  onClick={() => c.navigate('background-jobs')}
                >
                  {t('open')} <Icon name="chevron-right" />
                </Button>
              </SettingsItem>
            )}
            <DiagnosticIsolation api={c.api} t={t} />
            <AdvancedComposition c={c} t={t} />
            <SettingsDrill
              id="plugin-file-cleanup"
              data-testid="runtime-pins"
              label={t('pinsTitle')}
              description={t('pinsHelp')}
            >
              <PinsPanel api={c.api} canRelease={!!c.canRelease} t={t} />
            </SettingsDrill>
          </>
        }
        integrations={<RuntimeDetails c={c} t={t} />}
      />
    ),
  ],
]
for (const [group, id, order, render] of definitions) {
  const entry: SettingsSection = {
    group,
    id,
    order,
    icon:
      id === 'application'
        ? 'puzzle'
        : id === 'models'
          ? 'agent'
          : id === 'diagnostics'
            ? 'diagnostics'
            : group,
    titleKey: id === 'plugins' ? 'settings-shell.page.installed' : `settings-shell.page.${id}`,
    groupTitleKey: group === 'advanced' ? 'settings-shell.advanced' : `settings-shell.group.${group}`,
    navigationId: id === 'plugins' ? 'plugin-management' : `runtime-settings-${id}`,
    component: ({ context }) => render(context.data as RuntimeSettingsContext, context.t),
    runtimeCatalog: ['models', 'security'].includes(id),
  }
  if (!settingsSections.get(id)) settingsSections.register(entry)
}

/**
 * The plugin admin's own two pages. They are not settings sections: the workbench shows plugins on
 * a page of their own, and only the standalone admin page lists them beside the settings sections.
 */
export const PLUGIN_ADMIN_PAGES: readonly SettingsSection[] = (
  [
    ['plugins', 'settings-shell.page.installed', 10, (c) => c.children],
    [
      'discover',
      'settings-shell.page.discover',
      11,
      (c, t) => (
        <>
          <ExamplesPanel
            api={c.api}
            canInstall={c.canInstall}
            installed={c.installed}
            t={t}
            onReview={c.onReview}
            onBundles={() => c.navigate('bundles')}
          />
          {c.children}
        </>
      ),
    ],
  ] as const satisfies readonly (readonly [
    string,
    string,
    number,
    (c: RuntimeSettingsContext, t: UiExtensionContext['t']) => ReactNode,
  ])[]
).map(([id, titleKey, order, render]) => ({
  id,
  group: 'plugins',
  order,
  icon: 'plugins',
  titleKey,
  groupTitleKey: 'settings-shell.group.plugins',
  runtimeCatalog: false,
  component: ({ context }) => render(context.data as RuntimeSettingsContext, context.t),
}))

/** Installed by the provider-independent jobs client contribution. */
export function registerJobsSettingsContribution(): () => void {
  if (settingsSections.get('background-jobs')) return () => undefined
  return settingsSections.register({
    id: 'background-jobs',
    group: 'advanced',
    order: 82,
    icon: 'terminal',
    runtimeCatalog: false,
    titleKey: 'settings-shell.jobs',
    groupTitleKey: 'settings-shell.advanced',
    component: ({ context }) => (
      <JobsPanel
        onBackToDiagnostics={() =>
          (context.data as RuntimeSettingsContext | undefined)?.navigate('diagnostics')
        }
      />
    ),
  })
}
