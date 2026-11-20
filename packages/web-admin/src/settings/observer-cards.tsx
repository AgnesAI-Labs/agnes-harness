import type {
  AdminObservabilityResult,
  ObserverAdminChannel,
  ObserverAdminSnapshot,
} from '@agnes/protocol/gen/app-server'
import {
  Button,
  type LocaleTranslator,
  SettingsBlock,
  SettingsDrill,
  SettingsItem,
  SettingsTag,
  StateSwitch,
} from '@agnes/web-ui'
import { ObservabilityPanel } from './observability.js'
import type { ObserverApi, ObserverOperation } from './observer-api.js'
import { observerReasonKey } from './observer-locale.js'
import {
  type ObserverStatus,
  observerReady,
  otlpDelivery,
  otlpDestination,
  otlpStatus,
  sessionStatus,
  trajectoryStatus,
  usageExternalStatus,
  usageStatus,
} from './observer-model.js'
import { UsageRecords } from './observer-viewer.js'

/** What every card reads from the panel: the owner snapshot, the selected session and the one mutation path. */
export type ObserverCardContext = {
  t: LocaleTranslator
  locale: string
  api: ObserverApi
  snapshot: ObserverAdminSnapshot | undefined
  sessionId: string | undefined
  /** The page may write and the backend did not report read-only. */
  canChange: boolean
  /** The admin connection may save at all (the legacy OTLP form keeps its own disabled view). */
  canSave: boolean
  busy: boolean
  run(operation: ObserverOperation, params: Record<string, unknown>): void
}

function StatusTag({
  c,
  status,
  testId,
}: {
  c: ObserverCardContext
  status: ObserverStatus
  testId: string
}) {
  return (
    <SettingsTag tone={status.tone} data-testid={testId} data-state={status.key}>
      {c.t(status.key)}
    </SettingsTag>
  )
}
const reason = (c: ObserverCardContext, status: ObserverStatus | undefined, fallback?: string) =>
  status?.reason ? c.t(observerReasonKey(status.reason)) : fallback

/** Every owner mutation carries the namespace and revision the page last read. */
function cas(c: ObserverCardContext) {
  const ready = observerReady(c.snapshot)
  return ready
    ? { expectedPolicyNamespaceId: ready.policyNamespaceId, expectedPolicyRevision: ready.revision }
    : undefined
}

/** One session's grant for an enabled channel with a destination: granted or not, with grant and revoke. */
function SessionGrant({
  c,
  name,
  channel,
  help = 'grantHelp',
}: {
  c: ObserverCardContext
  name: 'otlp' | 'usage' | 'trajectory'
  channel: ObserverAdminChannel | undefined
  help?: string
}) {
  const status = sessionStatus(channel)
  const expected = cas(c)
  if (!c.sessionId || !status || !channel?.destinationId || !expected) return null
  const params = { ...expected, sessionId: c.sessionId, channel: name, destinationId: channel.destinationId }
  return (
    <SettingsItem label={c.t('thisSession')} description={reason(c, status, c.t(help))}>
      <StatusTag c={c} status={status} testId={`observer-${name}-session`} />
      {c.canChange && channel.canActivate && channel.state !== 'active' && (
        <Button
          size="small"
          data-testid={`observer-${name}-grant`}
          disabled={c.busy}
          onClick={() => c.run('activate', params)}
        >
          {c.t('grant')}
        </Button>
      )}
      {c.canChange && channel.canRevoke && (
        <Button
          size="small"
          data-testid={`observer-${name}-revoke`}
          disabled={c.busy}
          onClick={() => c.run('revoke', params)}
        >
          {c.t('revoke')}
        </Button>
      )}
    </SettingsItem>
  )
}

/** Channel 1: effective state, collector, delivery and drops; its settings form opens one level down. */
export function OtlpCard({
  c,
  legacy,
  onLegacy,
}: {
  c: ObserverCardContext
  legacy: AdminObservabilityResult | undefined
  onLegacy(value: AdminObservabilityResult): void
}) {
  const ready = observerReady(c.snapshot)
  const status = otlpStatus(c.snapshot, legacy)
  const delivery = otlpDelivery(legacy)
  const value = (testId: string, text: string | number) => (
    <span className="agnes-settings-value" data-testid={testId}>
      {text}
    </span>
  )
  return (
    <SettingsBlock label={c.t('otlp')} data-observer-card="otlp" data-testid="observer-otlp">
      <SettingsItem label={c.t('status')} info={c.t('otlpHelp')} description={reason(c, status)}>
        <StatusTag c={c} status={status} testId="observer-otlp-state" />
      </SettingsItem>
      <SettingsItem label={c.t('destination')}>
        {value('observer-otlp-destination', otlpDestination(c.snapshot, legacy) ?? c.t('notSet'))}
      </SettingsItem>
      <SettingsItem label={c.t('lastSuccess')}>
        {value(
          'observer-otlp-last',
          delivery.lastSuccess ? new Date(delivery.lastSuccess).toLocaleString(c.locale) : c.t('never'),
        )}
      </SettingsItem>
      <SettingsItem label={c.t('pendingWork')}>
        {value('observer-otlp-pending', c.t('count', { count: delivery.pending }))}
      </SettingsItem>
      <SettingsItem label={c.t('dropped')}>
        {value('observer-otlp-dropped', c.t('count', { count: delivery.dropped }))}
      </SettingsItem>
      <SessionGrant c={c} name="otlp" channel={ready?.channels.otlp} />
      <ObservabilityPanel
        canSave={c.canSave && !c.snapshot?.readOnly}
        ownerReady={!!ready}
        ownerEnabled={ready?.channels.otlp.enabled === true}
        onSnapshot={onLegacy}
      />
    </SettingsBlock>
  )
}

/** Channel 2: local recording on this device, and external sending gated on a verified receiver. */
export function UsageCard({ c }: { c: ObserverCardContext }) {
  const ready = observerReady(c.snapshot)
  const channel = ready?.channels.usage
  const local = usageStatus(c.snapshot)
  const external = usageExternalStatus(c.snapshot)
  const expected = cas(c)
  return (
    <SettingsBlock label={c.t('usage')} data-observer-card="usage" data-testid="observer-usage">
      <SettingsItem
        label={c.t('recordLocally')}
        info={c.t('usageHelp')}
        description={reason(c, local, c.t('recordLocallyHelp'))}
      >
        <StatusTag c={c} status={local} testId="observer-usage-state" />
        {c.canChange && (
          <StateSwitch
            testId="observer-usage-toggle"
            label={c.t('recordLocally')}
            checked={channel?.enabled ?? false}
            busy={c.busy}
            disabled={c.busy || !channel?.canConfigure || !expected}
            onToggle={(enabled) => {
              if (expected)
                c.run('configure', {
                  ...expected,
                  channel: 'usage',
                  enabled,
                  // Keep a configured destination; switching recording never changes the route.
                  ...(channel?.destinationId ? { destinationId: channel.destinationId } : {}),
                })
            }}
          />
        )}
      </SettingsItem>
      <SettingsItem label={c.t('external')} description={reason(c, external)}>
        <StatusTag c={c} status={external} testId="observer-usage-external" />
        {channel?.endpointHost && <span className="agnes-settings-value">{channel.endpointHost}</span>}
      </SettingsItem>
      <SessionGrant c={c} name="usage" channel={channel} />
      {c.sessionId ? (
        <SettingsDrill
          id="observer-usage-records"
          data-testid="observer-usage-records"
          label={c.t('records')}
          hint={c.t('recordsHelp')}
          description={c.t('viewerHelp')}
        >
          <UsageRecords api={c.api} sessionId={c.sessionId} canChange={c.canChange} />
        </SettingsDrill>
      ) : (
        <SettingsItem label={c.t('records')} description={c.t('recordsNoSession')} />
      )}
    </SettingsBlock>
  )
}

/**
 * Channel 3: on only toward the one verified receiving service the backend offers, then granted per
 * session. Without a verified receiver (production) it stays unavailable with that fixed reason.
 */
export function TrajectoryCard({ c }: { c: ObserverCardContext }) {
  const channel = observerReady(c.snapshot)?.channels.trajectory
  const status = trajectoryStatus(c.snapshot)
  const expected = cas(c)
  const destinationId = channel?.destinationId
  return (
    <SettingsBlock
      label={c.t('trajectory')}
      data-observer-card="trajectory"
      data-testid="observer-trajectory"
    >
      <SettingsItem
        label={c.t('shareTrajectory')}
        info={c.t('trajectoryHelp')}
        description={reason(c, status)}
      >
        <StatusTag c={c} status={status} testId="observer-trajectory-state" />
        {c.canChange && (channel?.enabled || destinationId) && (
          <StateSwitch
            testId="observer-trajectory-toggle"
            label={c.t('shareTrajectory')}
            checked={channel?.enabled ?? false}
            busy={c.busy}
            disabled={
              c.busy ||
              !channel?.canConfigure ||
              !expected ||
              (!channel.enabled && (!destinationId || c.snapshot?.telemetryDisabled === true))
            }
            onToggle={(enabled) => {
              if (expected)
                c.run('configure', {
                  ...expected,
                  channel: 'trajectory',
                  enabled,
                  ...(destinationId ? { destinationId } : {}),
                })
            }}
          />
        )}
      </SettingsItem>
      <SettingsItem label={c.t('destination')}>
        <span className="agnes-settings-value" data-testid="observer-trajectory-destination">
          {channel?.endpointHost ?? c.t('notSet')}
        </span>
      </SettingsItem>
      <SessionGrant c={c} name="trajectory" channel={channel} help="trajectoryGrantHelp" />
    </SettingsBlock>
  )
}
