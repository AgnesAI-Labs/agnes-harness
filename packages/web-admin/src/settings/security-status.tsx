import type { RuntimeSecurityStatus } from '@agnes/protocol'
import {
  Banner,
  Button,
  CopyableValue,
  FactList,
  SettingsBlock,
  SettingsDetails,
  SettingsDrill,
  SettingsItem,
  SettingsList,
  SettingsRow,
  SettingsState,
  SettingsTag,
  setSettingsNavAttention,
  useUiText,
} from '@agnes/web-ui'
import { useEffect } from 'react'

import { SECURITY_NAMESPACE, securityUxCatalog } from './security-locale.js'
import { hasWindowsBoundary, windowsBoundaryText } from './windows-boundary.js'

type Text = (key: string) => string
type Policy = RuntimeSecurityStatus['presetPolicies'][number]
export function SecurityStatusPanel({
  status,
  t,
  view = 'status',
}: {
  status: RuntimeSecurityStatus | undefined
  t: Text
  /** `status` is the one-line state for the permissions page; `details` is the diagnostic record. */
  view?: 'status' | 'details'
}) {
  const { t: ux } = useUiText(SECURITY_NAMESPACE, securityUxCatalog)
  if (!status)
    return (
      <SettingsState tone="empty" data-testid="sandbox-status-unavailable">
        {t('securityUnavailable')}
      </SettingsState>
    )
  const choice = (id: string) => {
    const text = t(`choice.${id}`)
    return text === `choice.${id}` ? id : text
  }
  const provider = (id: string) => {
    const text = t(`providerName.${id}`)
    return text === `providerName.${id}` ? id : text
  }
  const scopes = (values: readonly string[]) =>
    values
      .map((scope) =>
        t(`securityScope.${scope}`) === `securityScope.${scope}` ? scope : t(`securityScope.${scope}`),
      )
      .join(' · ')
  // Retained generations can report several postures for the same session, including identical ones.
  const occurrences = new Map<string, number>()
  const workspaces = status.workspaces.map((workspace) => {
    const identity = JSON.stringify([
      workspace.sessionId,
      workspace.path,
      workspace.preset,
      workspace.permission,
      workspace.provider,
      workspace.policyDigest,
    ])
    const occurrence = occurrences.get(identity) ?? 0
    occurrences.set(identity, occurrence + 1)
    return { workspace, key: `${identity}:${occurrence}` }
  })
  const windows = (workspace: (typeof status.workspaces)[number], detail: boolean) =>
    windowsBoundaryText(workspace, status.platform.os, t, detail)
  const sideEffects = hasWindowsBoundary(status) && (
    <p className="agnes-settings-note" data-testid="windows-acl-side-effects">
      {t('windowsAclSideEffects')}
    </p>
  )
  // A Host that reports permission levels apart lists them in their own table; an older one keeps
  // them among the presets, shown as before.
  const levels = status.permissionPolicies
  const policyTable = (testId: string, heading: string, column: string, rows: readonly Policy[]) => (
    <div className="security-details-section">
      <h4 className="security-details-heading">{heading}</h4>
      <section
        className="runtime-table-scroll"
        aria-label={heading}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need to scroll the wide permission table.
        tabIndex={0}
      >
        <table data-testid={testId}>
          <thead>
            <tr>
              <th>{column}</th>
              <th>{t('sandboxLevel')}</th>
              <th>{t('required')}</th>
              <th>{t('onUnavailable')}</th>
              <th>{t('approvalPolicy')}</th>
              <th>{t('commandNetwork')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((policy) => (
              <tr key={policy.id}>
                <td>{choice(policy.id)}</td>
                <td>{policy.boundary ? t('windowsAclLevel') : policy.level}</td>
                <td>{t(policy.required ? 'yes' : 'no')}</td>
                <td>{t(policy.onUnavailable)}</td>
                <td>{provider(policy.approvalPolicy)}</td>
                <td>{t(`network.${policy.networkMode}`)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  )
  if (view === 'details')
    return (
      <div className="agnes-settings-stack security-details-panel" data-testid="security-details">
        <p className="agnes-settings-note">{t('probeHelp')}</p>
        <SettingsBlock label={t('platformProbe')}>
          <SettingsItem
            label={t(`enforcement.${status.platform.l1.level}`)}
            description={status.platform.l1.reason ? t('securityProbeIssue') : undefined}
          >
            <span className="agnes-settings-value">{scopes(status.platform.l1.scope) || '—'}</span>
          </SettingsItem>
          {status.platform.l1.reason && (
            <SettingsItem label={ux('reason')} stacked>
              <CopyableValue label={ux('reason')} value={status.platform.l1.reason} />
            </SettingsItem>
          )}
        </SettingsBlock>
        {levels &&
          policyTable('permission-level-status', t('permissionRequirements'), t('permissionLevel'), levels)}
        {policyTable(
          'permission-preset-status',
          t(levels ? 'presetIsolationRequirements' : 'permissionRequirements'),
          t('presets'),
          status.presetPolicies,
        )}
        <div className="security-details-section">
          <h4 className="security-details-heading">{t('workspacePosture')}</h4>
          {!status.workspaces.length ? (
            <p className="agnes-settings-note">{t('noWorkspacePosture')}</p>
          ) : (
            <SettingsList>
              {workspaces.map(({ workspace, key }) => (
                <SettingsRow key={key} data-testid="workspace-sandbox-status" title={workspace.path}>
                  <FactList
                    flat
                    rows={[
                      {
                        key: 'workspace',
                        label: t('workspace'),
                        value: workspace.path,
                        mono: true,
                        layout: 'stacked',
                      },
                      { key: 'preset', label: t('presets'), value: choice(workspace.preset) },
                      ...(workspace.permission
                        ? [
                            {
                              key: 'permission',
                              label: t('permissionLevel'),
                              value: (
                                <span data-testid="workspace-permission">{choice(workspace.permission)}</span>
                              ),
                            },
                          ]
                        : []),
                      { key: 'provider', label: t('sandboxProvider'), value: provider(workspace.provider) },
                      { key: 'readiness', label: t('readiness'), value: t(`readiness.${workspace.state}`) },
                      {
                        key: 'enforcement',
                        label: t('enforcement'),
                        value: (
                          <span data-testid="workspace-enforcement">
                            {windows(workspace, true) ??
                              (workspace.provider === 'local' &&
                              workspace.enforcement &&
                              workspace.enforcement.level !== 'full' &&
                              !workspace.enforcement.scope.includes('process') ? (
                                t('noOsIsolation')
                              ) : workspace.enforcement ? (
                                <>
                                  <span>{t(`enforcement.${workspace.enforcement.level}`)}</span>{' '}
                                  {scopes(workspace.enforcement.scope) || '—'}
                                </>
                              ) : (
                                t('unmeasured')
                              ))}
                          </span>
                        ),
                      },
                    ]}
                  />
                  <SettingsDetails title={t('technicalDetails')}>
                    <FactList
                      flat
                      rows={[
                        {
                          key: 'sessionKey',
                          label: t('sessionKey'),
                          value: <CopyableValue label={t('sessionKey')} value={workspace.sessionId} />,
                        },
                        {
                          key: 'policyDigest',
                          label: t('policyDigest'),
                          value: workspace.policyDigest ? (
                            <CopyableValue label={t('policyDigest')} value={workspace.policyDigest} />
                          ) : (
                            '—'
                          ),
                        },
                      ]}
                    />
                  </SettingsDetails>
                </SettingsRow>
              ))}
            </SettingsList>
          )}
        </div>
        {sideEffects}
      </div>
    )
  const level = status.platform.l1.level
  const tone =
    level === 'full' ? 'ok' : level === 'partial' ? 'warn' : level === 'unprobed' ? 'muted' : 'error'
  const all = ['file', 'process', 'network']
  const missing = all.filter((scope) => !status.platform.l1.scope.includes(scope as never))
  const value =
    level === 'full'
      ? scopes(status.platform.l1.scope)
      : level === 'partial'
        ? ux('missing', { list: scopes(missing) })
        : level === 'unprobed'
          ? ux('unprobedHelp')
          : ''
  const platform = t(`platform.${status.platform.os}`)
  return (
    <SettingsBlock label={ux('isolation')} data-testid="sandbox-security-status" data-level={level}>
      <NavAttention tone={tone} />
      <SettingsDrill
        id="isolation"
        data-testid="sandbox-isolation"
        label={ux('commandIsolation')}
        hint={platform}
        info={ux('isolationHelp')}
        title={ux('isolationDetails')}
        value={
          <>
            <SettingsTag
              tone={tone}
              data-testid={level === 'unprobed' ? 'sandbox-status-unprobed' : undefined}
            >
              {ux(`state.${level}`)}
            </SettingsTag>
            {value}
          </>
        }
      >
        {level === 'partial' && <Banner tone="warning">{ux('partialImpact')}</Banner>}
        {level === 'unavailable' && (
          <Banner
            tone="error"
            action={
              <Button
                appearance="ghost"
                size="small"
                href="https://github.com/AgnesAI-Labs/agnes-harness/blob/feat/agh-plugin-core/docs/guide/sandbox-providers.md"
              >
                {ux('protectionHelp')}
              </Button>
            }
          >
            {ux('partial')}
          </Banner>
        )}
        <SettingsBlock label={ux('thisComputer')} data-testid="security-platform">
          <SettingsItem label={ux('system')}>
            <span className="agnes-settings-value">{platform}</span>
          </SettingsItem>
          <SettingsItem label={ux('state')}>
            <SettingsTag tone={tone}>{ux(`state.${level}`)}</SettingsTag>
          </SettingsItem>
          <SettingsItem label={ux('scope')}>
            <span className="agnes-settings-value">{scopes(status.platform.l1.scope) || '—'}</span>
          </SettingsItem>
          <SettingsItem label={ux('reason')}>
            <span className="agnes-settings-value" title={status.platform.l1.reason}>
              {status.platform.l1.reason ? t('securityProbeIssue') : '—'}
            </span>
          </SettingsItem>
        </SettingsBlock>
        <SettingsBlock label={ux('perWorkspace')} data-testid="security-workspaces">
          {!status.workspaces.length && <SettingsItem label={t('noWorkspacePosture')} />}
          {workspaces.map(({ workspace, key }) => {
            // The Windows contract is partial whatever level arrives beside it.
            const enforcement = workspace.enforcement?.boundary
              ? 'partial'
              : (workspace.enforcement?.level ?? 'unprobed')
            const workspaceTone =
              enforcement === 'full'
                ? 'ok'
                : enforcement === 'partial'
                  ? 'warn'
                  : enforcement === 'unprobed'
                    ? 'muted'
                    : 'error'
            return (
              <SettingsItem
                key={key}
                data-testid="workspace-sandbox-status"
                label={<span translate="no">{workspace.path}</span>}
                description={[
                  choice(workspace.preset),
                  workspace.permission && choice(workspace.permission),
                  provider(workspace.provider),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <span className="agnes-settings-value" data-testid="workspace-enforcement">
                  <SettingsTag tone={workspaceTone}>{ux(`state.${enforcement}`)}</SettingsTag>
                  {windows(workspace, false) ??
                    (workspace.enforcement ? scopes(workspace.enforcement.scope) || '—' : '')}
                </span>
              </SettingsItem>
            )
          })}
        </SettingsBlock>
        {sideEffects}
        <p className="agnes-settings-note">{ux('platformOnly')}</p>
      </SettingsDrill>
    </SettingsBlock>
  )
}

/** Yellow and red isolation states put a dot on Permissions and security in the navigation. */
function NavAttention({ tone }: { tone: string }) {
  useEffect(() => {
    const attention = tone === 'warn' ? 'warn' : tone === 'error' ? 'error' : undefined
    setSettingsNavAttention('security', attention)
    return () => setSettingsNavAttention('security', undefined)
  }, [tone])
  return null
}
