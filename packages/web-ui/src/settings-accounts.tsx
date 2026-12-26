import type { ConfigAccount, ConfigAccountInput } from '@agnes/protocol'
import type { ReactNode } from 'react'
import { fallbackT, type Translate } from './locales/index.js'
import { ModelFieldSelect } from './model-picker/field.js'
import { SettingsGroup, SettingsState } from './settings-layout.js'
import { Button } from './ui/button.js'
import { Icon } from './ui/icon.js'
import { Loadable } from './ui/loadable.js'
import { Menu } from './ui/menu.js'
import { SettingsPickerSelect } from './ui/picker-select.js'
import { SettingsTag } from './ui/settings-controls.js'
import { StateSwitch } from './ui/state-lights.js'
import { StatusDot } from './ui/status-dot.js'
import { Tag } from './ui/tag.js'

export type SettingsAccountsProps = {
  accounts: readonly ConfigAccount[]
  defaultAccountId?: string | null | undefined
  unverifiedAccountIds?: ReadonlySet<string> | undefined
  disabled: boolean
  phase?: 'idle' | 'loading' | 'ready' | 'empty' | 'error'
  onRetry?(): void
  onAdd?(): void
  providerChoices?: ReactNode
  onDemo?(): void
  saved?: boolean
  onDismissSaved?(): void
  editingId?: string | undefined
  removingId?: string | undefined
  onEdit(id: string): void
  onSelectPrimaryModel?(account: ConfigAccount, modelId: string): void
  onAction(account: ConfigAccount, action: ConfigAccountInput['action']): void
  onCancelRemove(): void
  t?: Translate
}

type AccountStatus = 'inactive' | 'ready' | 'unverified' | 'missing'

const OAUTH_ONLY_PROVIDERS = new Set(['openai-codex', 'github-copilot'])

function isOAuthAccount(account: Pick<ConfigAccount, 'authType' | 'providerId'>): boolean {
  return account.authType === 'oauth' || (!account.authType && OAUTH_ONLY_PROVIDERS.has(account.providerId))
}

function repairKeyFor(account: Pick<ConfigAccount, 'authType' | 'providerId'>): string {
  return isOAuthAccount(account) ? 'accounts.repairOAuth' : 'accounts.repair'
}

/** Indicators distinguish live-verified connections from manually declared endpoints pending first chat. */
function accountStatus(account: ConfigAccount, unverified?: ReadonlySet<string>): AccountStatus {
  if (!account.enabled) return 'inactive'
  if (!account.credentialConfigured) return 'missing'
  return unverified?.has(account.accountId) ? 'unverified' : 'ready'
}

function summaryKeyFor(
  status: AccountStatus,
  account: Pick<ConfigAccount, 'credentialConfigured' | 'authType' | 'providerId'>,
): string | null {
  switch (status) {
    case 'ready':
      return null
    case 'missing':
      return isOAuthAccount(account) ? 'accounts.summaryNeedsOAuth' : 'accounts.summaryNeedsKey'
    case 'unverified':
      return 'accounts.summaryUnverified'
    case 'inactive':
      return account.credentialConfigured ? 'accounts.summaryInactive' : 'accounts.summaryInactiveNeedsKey'
  }
}

/** Crisp monogram badge: IP addresses and custom host:port labels show GW instead of a bare digit like "1". */
function accountMonogram(account: Pick<ConfigAccount, 'label' | 'providerId'>): string {
  const label = account.label.trim()
  if (!label) return '?'
  if (/^\d/.test(label) || (account.providerId === 'openai-compatible' && /^[\d.:[\]]+$/.test(label)))
    return 'GW'
  return (label[0] ?? '?').toUpperCase()
}

/** A stable colour for a provider's logo tile, from its id. */
export function providerHue(providerId: string): number {
  let sum = 0
  for (const char of providerId) sum = (sum * 31 + char.charCodeAt(0)) % 997
  return sum % 6
}

export function SettingsAccounts({
  accounts,
  defaultAccountId,
  unverifiedAccountIds,
  disabled,
  phase,
  onRetry,
  onAdd,
  providerChoices,
  onDemo,
  editingId,
  removingId,
  onEdit,
  onSelectPrimaryModel,
  onAction,
  onCancelRemove,
  t = fallbackT,
}: SettingsAccountsProps) {
  const defaultAccount = defaultAccountId
    ? accounts.find((account) => account.accountId === defaultAccountId)
    : undefined
  const enabledAccounts = accounts.filter((account) => account.enabled)
  const effectiveDefault = defaultAccount?.enabled ? defaultAccount : undefined
  const hasEnabledDefault = Boolean(effectiveDefault)
  const unsetDefault = accounts.length > 0 && !effectiveDefault
  const pickableDefaults = enabledAccounts.filter((account) => account.credentialConfigured)
  const textOr = (key: string, fallbackKey: string) => {
    const value = t(key)
    return value === key ? fallbackT(fallbackKey) : value
  }
  const rows = accounts.map((account) => {
    const isDefault = effectiveDefault?.accountId === account.accountId
    const canTransferDefault = accounts.some(
      (other) => other.enabled && other.accountId !== account.accountId,
    )
    const status = accountStatus(account, unverifiedAccountIds)
    const model = account.models.find((entry) => entry.id === account.model)?.name ?? account.model
    // The default account is guarded: it is neither disabled nor removed until another is default.
    const guarded = isDefault && canTransferDefault
    const items = [
      ...(account.enabled && !isDefault
        ? [{ id: 'default', label: t('accounts.makeDefault'), action: 'default' as const }]
        : []),
      { id: 'edit', label: t('accounts.edit') },
      ...(guarded
        ? []
        : [
            {
              id: account.enabled ? 'disable' : 'enable',
              label: t(account.enabled ? 'accounts.disable' : 'accounts.enable'),
              action: (account.enabled ? 'disable' : 'enable') as ConfigAccountInput['action'],
            },
            { id: 'remove', label: t('accounts.remove'), action: 'remove' as const, danger: true },
          ]),
    ]
    return (
      <div
        key={account.accountId}
        className="agnes-settings-item config-account"
        data-selected={account.accountId === editingId}
        data-status={status}
        data-enabled={account.enabled}
      >
        <span className="agnes-settings-logo" aria-hidden="true">
          {accountMonogram(account)}
        </span>
        <span className="agnes-settings-item-copy">
          <span className="config-account-title">
            <Button
              htmlType="button"
              className="config-account-select"
              appearance="ghost"
              aria-pressed={account.accountId === editingId}
              aria-label={t('accounts.editAria', { label: account.label })}
              disabled={disabled}
              onClick={() => onEdit(account.accountId)}
            >
              {account.label}
            </Button>
            {status === 'missing' ? (
              <Tag tone="bad">
                {t(isOAuthAccount(account) ? 'accounts.missingOAuth' : 'accounts.missing')}
              </Tag>
            ) : status === 'unverified' ? (
              <Tag tone="warn">{t('accounts.unverifiedBadge')}</Tag>
            ) : isDefault ? (
              <SettingsTag tone="muted" className="config-account-status">
                {t('accounts.defaultBadge')}
              </SettingsTag>
            ) : !account.enabled ? (
              <SettingsTag tone="muted">{t('accounts.disabled')}</SettingsTag>
            ) : null}
          </span>
          <span className="agnes-settings-item-description config-account-meta">
            {t('accounts.modelCount', { model, count: account.models.length })}
          </span>
        </span>
        <div className="config-account-actions">
          {(status === 'missing' || !account.credentialConfigured) && (
            <Button
              size="small"
              data-testid={`account-repair-${account.accountId}`}
              onClick={() => onEdit(account.accountId)}
              disabled={disabled}
            >
              {t(repairKeyFor(account))}
            </Button>
          )}
          {!hasEnabledDefault && account.enabled && account.credentialConfigured && (
            <Button
              size="small"
              data-testid={`account-make-default-${account.accountId}`}
              onClick={() => onAction(account, 'default')}
              disabled={disabled}
            >
              {t('accounts.selectDefault') === 'accounts.selectDefault'
                ? t('accounts.makeDefault')
                : t('accounts.selectDefault')}
            </Button>
          )}
          {!guarded && (
            <StateSwitch
              testId={`account-toggle-${account.accountId}`}
              label={`${t(account.enabled ? 'accounts.disable' : 'accounts.enable')} ${account.label}`}
              checked={account.enabled}
              disabled={disabled}
              onToggle={(next) => onAction(account, next ? 'enable' : 'disable')}
            />
          )}
          <Menu
            label={t('accounts.actions', { label: account.label })}
            trigger={
              <Button
                appearance="ghost"
                disabled={disabled}
                aria-label={t('accounts.actions', { label: account.label })}
                title={t('accounts.actions', { label: account.label })}
              >
                <Icon name="ellipsis" />
              </Button>
            }
            items={items.map((item) => ({
              id: item.id,
              label: item.label,
              ariaLabel: `${item.label} ${account.label}`,
              danger: 'danger' in item && !!item.danger,
              onSelect: () =>
                'action' in item && item.action ? onAction(account, item.action) : onEdit(account.accountId),
            }))}
          />
          {removingId === account.accountId && (
            <>
              <Button
                appearance="danger"
                htmlType="button"
                size="small"
                disabled={disabled}
                aria-label={`${t('accounts.confirmRemove')} ${account.label}`}
                onClick={() => onAction(account, 'remove')}
              >
                {t('accounts.confirmRemove')}
              </Button>
              <Button htmlType="button" size="small" disabled={disabled} onClick={onCancelRemove}>
                {t('accounts.cancelRemove')}
              </Button>
            </>
          )}
        </div>
      </div>
    )
  })
  const primaryAccount = effectiveDefault
  const primaryStatus = primaryAccount ? accountStatus(primaryAccount, unverifiedAccountIds) : undefined
  const primaryModelName = primaryAccount
    ? (primaryAccount.models.find((entry) => entry.id === primaryAccount.model)?.name ?? primaryAccount.model)
    : undefined
  const showPrimaryModelPicker = Boolean(
    primaryAccount &&
      primaryAccount.models.length > 1 &&
      onSelectPrimaryModel &&
      primaryAccount.credentialConfigured,
  )
  const primarySummaryNoteKey =
    primaryAccount && primaryStatus ? summaryKeyFor(primaryStatus, primaryAccount) : null
  return (
    <>
      {phase === 'loading' && <Loadable loading hasData={false} shape="rows" />}
      {phase === 'empty' && (
        <SettingsGroup className="config-accounts-welcome" data-state="empty">
          <div className="config-accounts-empty-row">
            <strong className="config-accounts-empty-copy">{t('accounts.empty')}</strong>
            <div className="config-accounts-actions">
              {onDemo && (
                <span className="config-accounts-demo">
                  <Button appearance="ghost" title={t('accounts.demoHelp')} onClick={onDemo}>
                    <Icon name="agnes-settings-demo" />
                    {t('accounts.demo')}
                  </Button>
                </span>
              )}
              <Button
                id="config-add-account"
                appearance="secondary"
                size="small"
                data-testid="accounts-add-primary"
                disabled={disabled}
                onClick={onAdd}
              >
                <Icon name="plus" />
                {t('settings-shell.addAccount')}
              </Button>
            </div>
          </div>
          {providerChoices}
        </SettingsGroup>
      )}
      {phase === 'error' && (
        <SettingsState tone="error">
          {t('accounts.readFailed')}
          <Button onClick={onRetry}>{t('accounts.retryRead')}</Button>
        </SettingsState>
      )}
      {(rows.length > 0 || phase === 'ready') && (
        <SettingsGroup className="config-account-list">
          {unsetDefault && (
            <div
              className="agnes-settings-item config-accounts-summary"
              data-state="unset"
              data-testid="accounts-primary-summary"
            >
              <div className="agnes-settings-item-copy config-accounts-summary-copy">
                <span className="agnes-settings-item-label config-accounts-summary-title">
                  <StatusDot tone="neutral" />
                  <span>{textOr('accounts.summaryUnsetTitle', 'accounts.summaryUnsetTitle')}</span>
                </span>
                <p className="config-accounts-summary-note" data-testid="accounts-primary-summary-note">
                  {pickableDefaults.length > 0
                    ? textOr('accounts.summaryUnsetHint', 'accounts.summaryUnsetHint')
                    : textOr('accounts.summaryUnsetNoEnabledHint', 'accounts.summaryUnsetNoEnabledHint')}
                </p>
              </div>
              {pickableDefaults.length > 0 && (
                <div className="config-accounts-summary-controls">
                  {pickableDefaults.length === 1 && pickableDefaults[0] ? (
                    <Button
                      size="small"
                      appearance="primary"
                      htmlType="button"
                      data-testid="accounts-primary-summary-action"
                      disabled={disabled}
                      onClick={() => {
                        const first = pickableDefaults[0]
                        if (first) onAction(first, 'default')
                      }}
                    >
                      {textOr('accounts.selectDefault', 'accounts.selectDefault')}
                    </Button>
                  ) : (
                    <SettingsPickerSelect
                      id="accounts-default-account-select"
                      data-testid="accounts-default-account-select"
                      label={textOr('accounts.selectDefault', 'accounts.selectDefault')}
                      aria-label={textOr('accounts.selectDefault', 'accounts.selectDefault')}
                      value=""
                      disabled={disabled}
                      onChange={(event) => {
                        const chosen = pickableDefaults.find(
                          (account) => account.accountId === event.target.value,
                        )
                        if (chosen) onAction(chosen, 'default')
                      }}
                    >
                      <option value="">{textOr('accounts.selectDefault', 'accounts.selectDefault')}</option>
                      {pickableDefaults.map((account) => {
                        const modelLabel =
                          account.models.find((entry) => entry.id === account.model)?.name ?? account.model
                        return (
                          <option key={account.accountId} value={account.accountId}>
                            {modelLabel ? `${account.label} · ${modelLabel}` : account.label}
                          </option>
                        )
                      })}
                    </SettingsPickerSelect>
                  )}
                </div>
              )}
            </div>
          )}
          {primaryAccount && primaryStatus && (
            <div
              className="agnes-settings-item config-accounts-summary"
              data-state={primaryStatus}
              data-testid="accounts-primary-summary"
            >
              <div className="agnes-settings-item-copy config-accounts-summary-copy">
                <span className="agnes-settings-item-label config-accounts-summary-title">
                  {t('accounts.summaryLabel')}
                </span>
                <span className="agnes-settings-item-description config-accounts-summary-meta">
                  <StatusDot
                    tone={
                      primaryStatus === 'ready'
                        ? 'success'
                        : primaryStatus === 'unverified'
                          ? 'warning'
                          : primaryStatus === 'missing'
                            ? 'danger'
                            : 'neutral'
                    }
                  />
                  <span>{primaryAccount.label}</span>
                  {!showPrimaryModelPicker && primaryModelName && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{primaryModelName}</span>
                    </>
                  )}
                </span>
                {primarySummaryNoteKey && (
                  <p className="config-accounts-summary-note" data-testid="accounts-primary-summary-note">
                    {t(primarySummaryNoteKey)}
                  </p>
                )}
              </div>
              <div className="config-accounts-summary-controls">
                {showPrimaryModelPicker && onSelectPrimaryModel && (
                  <ModelFieldSelect
                    id="accounts-primary-model-select"
                    data-testid="accounts-primary-model-select"
                    label={t('accounts.primaryModelAria')}
                    aria-label={t('accounts.primaryModelAria')}
                    value={primaryAccount.model}
                    disabled={disabled}
                    onChange={(event) => {
                      const nextModel = event.target.value
                      if (nextModel && nextModel !== primaryAccount.model)
                        onSelectPrimaryModel(primaryAccount, nextModel)
                    }}
                  >
                    {primaryAccount.models.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.name || entry.id}
                      </option>
                    ))}
                  </ModelFieldSelect>
                )}
                <Button
                  size="small"
                  appearance={primaryAccount.credentialConfigured ? 'ghost' : 'primary'}
                  {...(primaryAccount.credentialConfigured
                    ? { className: 'config-accounts-summary-manage' }
                    : {})}
                  htmlType="button"
                  data-testid="accounts-primary-summary-action"
                  disabled={disabled}
                  onClick={() => onEdit(primaryAccount.accountId)}
                >
                  {t(
                    !primaryAccount.credentialConfigured
                      ? repairKeyFor(primaryAccount)
                      : 'accounts.summaryEdit',
                  )}
                </Button>
              </div>
            </div>
          )}
          {rows}
          <Button
            id="config-add-account"
            className="config-account-add"
            type="text"
            disabled={disabled}
            onClick={onAdd}
          >
            <Icon name="plus" />
            {t('settings-shell.addAccount')}
          </Button>
        </SettingsGroup>
      )}
    </>
  )
}
