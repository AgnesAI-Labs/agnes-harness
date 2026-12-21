import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fallbackT, type Translate } from './locales/index.js'
import { createRegionHost } from './region-host.js'
import { SettingsInput } from './settings-layout.js'
import { SettingsOptionSelect } from './settings-option-select.js'
import { Button } from './ui/button.js'
import { Disclosure } from './ui/disclosure.js'
import { Field } from './ui/field.js'
import { Icon } from './ui/icon.js'
import { IconButton } from './ui/icon-button.js'
import { Popover } from './ui/popover.js'

/**
 * Keep the key aligned with the endpoint while help is open. The controller owns the key
 * and replaces the help button with a console link for known gateways.
 */
function AccountKeyField({ t }: { t: Translate }) {
  const [help, setHelp] = useState(false)
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const reset = () => {
      setShown(false)
      setHelp(false)
    }
    window.addEventListener('agnes:account-draft-reset', reset)
    return () => window.removeEventListener('agnes:account-draft-reset', reset)
  }, [])
  return (
    <div className="account-field account-key-field">
      <div className="account-field-head">
        <Field className="form-field" label={t('accounts.apiKeyLabel')} htmlFor="config-api-key" />
        <Popover
          trigger="click"
          placement="topRight"
          motion={{ motionName: '' }}
          open={help}
          onOpenChange={setHelp}
          content={
            <p id="config-key-help" className="account-help">
              {t('accounts.keyHelpText')}
            </p>
          }
        >
          <Button
            id="config-key-help-toggle"
            appearance="link"
            size="small"
            htmlType="button"
            aria-expanded={help}
            aria-controls="config-key-help"
            aria-describedby={help ? 'config-key-help' : undefined}
          >
            {t('accounts.keyHelp')}
          </Button>
        </Popover>
        <Button
          id="config-key-console"
          appearance="link"
          size="small"
          href="https://api.agnes-ai.cn/"
          target="_blank"
          rel="noopener noreferrer"
          hidden
        >
          {t('accounts.keyHelp')}
        </Button>
      </div>
      <span className="account-input">
        <SettingsInput
          id="config-api-key"
          className="account-mono"
          type={shown ? 'text' : 'password'}
          autoComplete="new-password"
          placeholder={t('accounts.keyPlaceholderNew')}
          aria-describedby="config-key-hint"
        />
        <IconButton
          name={shown ? 'eye-off' : 'eye'}
          label={t(shown ? 'accounts.hideKey' : 'accounts.showKey')}
          aria-pressed={shown}
          htmlType="button"
          onClick={() => setShown(!shown)}
        />
      </span>
    </div>
  )
}

/** Read late, because this dialog's fields are driven by the controller outside React. */
export const accountSaveDisabledReason = () =>
  document.getElementById('config-save')?.getAttribute('data-disabled-reason') ?? ''

export function SettingsAccountDialog({ t = fallbackT }: { t?: Translate }) {
  const bodyRef = useRef<HTMLElement>()
  const [body, setBody] = useState<HTMLElement>()
  // The inline first-run controller moves this host. Delegated events move with the portal host,
  // while its fields stay in the application's one React tree.
  const attach = useCallback((dialog: HTMLDialogElement | null) => {
    if (!dialog || bodyRef.current) return
    const node = createRegionHost(dialog, 'section', 'account-dialog-body')
    node.setAttribute('aria-labelledby', 'config-detail-title')
    bodyRef.current = node
    setBody(node)
  }, [])
  useLayoutEffect(
    () => () => {
      bodyRef.current?.remove()
    },
    [],
  )
  return (
    <dialog ref={attach} data-agnes-region="dialog" id="account-dialog" aria-labelledby="config-detail-title">
      <Button
        id="account-dialog-close"
        type="text"
        htmlType="button"
        className="account-dialog-close"
        aria-label={t('accounts.closeAria')}
        title={t('accounts.closeAria')}
      >
        <Icon name="x" />
      </Button>
      {body &&
        createPortal(
          <>
            <div className="config-detail-heading">
              <div>
                <h3 id="config-detail-title">{t('accounts.title')}</h3>
              </div>
              <p id="config-account-context">{t('accounts.context')}</p>
            </div>
            <div className="config-detail-grid">
              <ol id="config-account-steps" className="account-steps" aria-label={t('accounts.stepsAria')}>
                <li data-step="provider">{t('accounts.stepProvider')}</li>
                <li data-step="connection">{t('accounts.stepConnect')}</li>
              </ol>
              <fieldset className="config-section account-provider-step">
                <legend>{t('accounts.connectionLegend')}</legend>
                <Field className="form-field" label={t('accounts.providerLabel')}>
                  <SettingsOptionSelect id="config-provider" />
                </Field>
              </fieldset>
              <div id="config-provider-choices" />
              <div className="account-connection-step">
                <fieldset className="config-section account-connection">
                  <legend>{t('accounts.connectionLegend')}</legend>
                  <div className="account-connection-overview">
                    <div className="account-provider-card" id="config-provider-card">
                      <span className="agnes-settings-logo" id="config-provider-logo" aria-hidden="true" />
                      <span className="account-provider-card-copy">
                        <strong id="config-provider-name" />
                        <span id="config-provider-host" />
                      </span>
                      <Button id="config-provider-change" appearance="link" size="small" htmlType="button">
                        {t('accounts.changeProvider')}
                      </Button>
                    </div>
                    <div className="account-status" id="config-account-status">
                      <p id="config-state" aria-live="polite" />
                      <p id="config-error" role="alert" />
                      <Button id="config-test" appearance="link" size="small" htmlType="button">
                        {t('accounts.testConnection')}
                      </Button>
                      <Button id="config-retry" size="small" htmlType="button" hidden>
                        {t('accounts.retryRead')}
                      </Button>
                    </div>
                  </div>
                  <p className="field-hint account-connect-hint">{t('accounts.connectNext')}</p>
                  <div id="config-auth-method-field" className="account-auth-method">
                    <span hidden>
                      <SettingsOptionSelect id="config-auth-method" />
                    </span>
                    <div id="config-auth-choice" />
                  </div>
                  <div className="account-credentials">
                    <div id="config-endpoint-top-slot" className="account-endpoint-slot">
                      <div id="config-endpoint-host" className="account-endpoint-host">
                        <div className="account-field form-field-wide account-endpoint">
                          <div className="account-field-head">
                            <Field
                              className="form-field"
                              label={t('accounts.baseUrlLabel')}
                              htmlFor="config-base-url"
                            />
                            <Button
                              id="config-base-url-reset"
                              appearance="link"
                              size="small"
                              htmlType="button"
                              hidden
                            >
                              {t('accounts.resetBaseUrl')}
                            </Button>
                          </div>
                          <SettingsInput
                            id="config-base-url"
                            className="account-mono"
                            autoComplete="url"
                            aria-describedby="config-base-url-hint"
                          />
                          <p id="config-base-url-hint" className="field-hint" />
                          <p id="config-base-url-error" className="account-field-error" />
                        </div>
                      </div>
                    </div>
                    <AccountKeyField t={t} />
                  </div>
                  <div id="config-relay-guide" className="form-field-wide" hidden />
                  <p id="config-key-hint" className="field-hint form-field-wide" />
                  <div id="config-oauth-controls" className="form-field-wide" />
                  <Disclosure
                    variant="plain"
                    id="config-account-advanced"
                    summary={t('accounts.advanced')}
                    meta={<span id="config-account-advanced-meta" className="account-advanced-meta" />}
                  >
                    <div className="account-advanced">
                      <div className="account-field">
                        <Field className="form-field" label={t('accounts.nameLabel')}>
                          <SettingsInput
                            id="config-account-name"
                            maxLength={128}
                            autoComplete="off"
                            placeholder={t('accounts.namePlaceholder')}
                            aria-describedby="config-account-name-hint"
                          />
                        </Field>
                        <p id="config-account-name-hint" className="field-hint">
                          {t('accounts.nameHint')}
                        </p>
                        <p id="config-account-name-error" className="account-field-error" />
                      </div>
                      <div className="account-field">
                        <div id="config-account-network" />
                        <p id="config-account-network-error" className="account-field-error" />
                      </div>
                    </div>
                  </Disclosure>
                </fieldset>
                <div id="config-account-model-manager" />
                <div id="config-compatible-models" className="form-field-wide" hidden />
                <div className="account-legacy-model-settings">
                  <div className="account-field">
                    <Field className="form-field" label={t('accounts.defaultThinkingLabel')}>
                      <SettingsOptionSelect id="config-thinking" />
                    </Field>
                    <p id="config-thinking-error" className="account-field-error" />
                  </div>
                  <div id="config-model-inputs" className="form-field-wide" hidden />
                </div>
                {/* Retain the controller's saved budget binding without offering edits. */}
                <div hidden>
                  <Field
                    className="form-field"
                    htmlFor="config-context-window"
                    label={
                      <>
                        {t('accounts.contextBudgetLabel')}
                        <span id="config-model-capacity" className="account-field-aside" />
                      </>
                    }
                  >
                    <span className="account-input">
                      <SettingsInput
                        id="config-context-window"
                        type="text"
                        maxLength={32}
                        placeholder={t('accounts.contextBudgetPlaceholder')}
                        aria-describedby="config-model-settings-hint"
                      />
                      <span className="account-input-suffix">{t('accounts.tokensUnit')}</span>
                    </span>
                  </Field>
                  <p id="config-model-settings-hint" className="field-hint">
                    {t('accounts.modelSettingsHint')}
                  </p>
                </div>
                <p id="config-context-window-error" className="account-field-error" />
                <p id="config-account-guard" className="agnes-settings-note">
                  <Icon name="info" />
                  <span>{t('accounts.guard')}</span>
                </p>
              </div>
            </div>
            <div className="config-detail-footer">
              <fieldset className="config-section config-validation-section" id="config-model-fields">
                <p id="config-model-lock" className="account-lock-note">
                  <Icon name="lock-keyhole" />
                  <span id="config-model-lock-text">{t('accounts.modelLocked')}</span>
                  <Button id="config-model-lock-test" appearance="link" size="small" htmlType="button" hidden>
                    {t('accounts.testNow')}
                  </Button>
                </p>
                <Field className="form-field" label={t('accounts.validationLegend')}>
                  <SettingsOptionSelect id="config-model" modelLabel={t('accounts.validationLegend')} />
                </Field>
              </fieldset>
              <div id="config-account-discard" hidden role="alert">
                <p>{t('accounts.discard')}</p>
                <Button id="config-account-keep" htmlType="button">
                  {t('accounts.keepEditing')}
                </Button>
                <Button id="config-account-discard-confirm" appearance="danger" htmlType="button">
                  {t('accounts.discardAction')}
                </Button>
              </div>
              <div id="config-account-footer-actions" className="agnes-settings-actions">
                <Button id="config-account-back" appearance="ghost" htmlType="button">
                  {t('accounts.back')}
                </Button>
                <Button id="config-account-cancel" appearance="ghost" htmlType="button">
                  {t('accounts.cancel')}
                </Button>
                <Button
                  id="config-save"
                  appearance="primary"
                  htmlType="submit"
                  form="config-form"
                  disabled
                  // The controller owns why saving is unavailable and publishes it on the button.
                  disabledReason={accountSaveDisabledReason}
                >
                  {t('accounts.save')}
                </Button>
              </div>
            </div>
          </>,
          body,
        )}
    </dialog>
  )
}
