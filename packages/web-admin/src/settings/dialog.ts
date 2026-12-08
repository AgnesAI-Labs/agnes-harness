import { tr } from '@agnes/web-foundation/locale-bridge'
import { appServerErrorMessage } from '@agnes/web-ui'
import { cleanApiKey } from './account-smart-defaults.js'
import { COMPATIBLE_PROVIDER } from './account-tiles.js'

export const CONFIGURATION_REASON_KEYS: Readonly<Record<string, string>> = {
  CONFIG_AUTH_FAILED: 'settings.config.authFailed',
  CONFIG_AUTH_EXPIRED: 'settings.config.authExpired',
  CONFIG_AUTH_BUSY: 'settings.config.authBusy',
  CONFIG_INVALID_INPUT: 'settings.config.invalidInput',
  CONFIG_UNKNOWN_PROVIDER: 'settings.config.unknownProvider',
  CONFIG_ENDPOINT_OVERRIDE_UNSUPPORTED: 'settings.config.endpointUnsupported',
  CONFIG_CREDENTIAL_REQUIRED: 'settings.config.credentialRequired',
  CONFIG_CREDENTIAL_REJECTED: 'settings.config.credentialRejected',
  CONFIG_CREDENTIAL_PERMISSIONS: 'settings.config.credentialPermissions',
  CONFIG_CREDENTIAL_NO_SPACE: 'settings.config.credentialNoSpace',
  CONFIG_CREDENTIAL_READ_ONLY: 'settings.config.credentialReadOnly',
  CONFIG_CREDENTIAL_INVALID: 'settings.config.credentialInvalid',
  CONFIG_CREDENTIAL_STORE: 'settings.config.credentialStore',
  CONFIG_PROVIDER_UNAVAILABLE: 'settings.config.providerUnavailable',
  CONFIG_TEST_FAILED: 'settings.config.testFailed',
  CONFIG_SUBSCRIPTION_AUTH: 'settings.config.subscriptionAuth',
  CONFIG_SUBSCRIPTION_QUOTA: 'settings.config.subscriptionQuota',
  CONFIG_SUBSCRIPTION_RATE_LIMIT: 'settings.config.subscriptionRateLimit',
  CONFIG_SUBSCRIPTION_TIMEOUT: 'settings.config.subscriptionTimeout',
  CONFIG_SUBSCRIPTION_MODEL: 'settings.config.subscriptionModel',
  CONFIG_SUBSCRIPTION_FAILED: 'settings.config.subscriptionFailed',
  CONFIG_MODEL_UNAVAILABLE: 'settings.config.modelUnavailable',
  CONFIG_REVISION_CONFLICT: 'settings.config.revisionConflict',
  CONFIG_PERSIST_FAILED: 'settings.config.persistFailed',
  CONFIG_INVALID_STATE: 'settings.config.invalidState',
}

/** Only known form fields from the configuration boundary may direct focus or field copy. */
export function configurationField(error: unknown): 'baseUrl' | 'apiKey' | 'credentialRef' | undefined {
  if (!error || typeof error !== 'object') return undefined
  const data = 'data' in error && error.data && typeof error.data === 'object' ? error.data : error
  const field = 'field' in data ? data.field : undefined
  return field === 'baseUrl' || field === 'apiKey' || field === 'credentialRef' ? field : undefined
}

const INLINE_DIAGNOSTIC_SUFFIX = /\s*(?:诊断\s*ID[：:]|Diagnostic\s+ID[：:]?)\s*[0-9a-f-]{8,}\.?\s*$/i

export function configurationReason(error: unknown, t: (key: string) => string = tr): string | undefined {
  const field = configurationField(error)
  if (field === 'baseUrl') {
    if (error instanceof Error && error.message && error.message === t('accounts.saveNeedsEndpoint'))
      return error.message
    return t('settings.config.invalidBaseUrl')
  }
  if (field === 'apiKey') return t('settings.key.endpointChanged')
  const rawData =
    error !== null &&
    typeof error === 'object' &&
    'data' in error &&
    error.data &&
    typeof error.data === 'object'
      ? (error.data as Record<string, unknown>)
      : undefined
  const rawReason =
    typeof rawData?.reason === 'string'
      ? rawData.reason
      : typeof rawData?.code === 'string'
        ? rawData.code
        : undefined
  if (rawReason === 'CONFIG_CREDENTIAL_REJECTED') return t('settings.config.credentialRejected')
  const localized = appServerErrorMessage(error, document.documentElement.lang)
  if (localized) return localized.replace(INLINE_DIAGNOSTIC_SUFFIX, '').trim()
  if (error !== null && typeof error === 'object') {
    const data =
      'data' in error && error.data !== null && typeof error.data === 'object' ? error.data : undefined
    const reason =
      data && 'reason' in data && typeof data.reason === 'string'
        ? data.reason
        : data && 'code' in data && typeof data.code === 'string'
          ? data.code
          : undefined
    const key = reason === undefined ? undefined : CONFIGURATION_REASON_KEYS[reason]
    if (key !== undefined) {
      const message = t(key)
      if (!reason?.startsWith('CONFIG_CREDENTIAL_') || !data) return message
      const metadata = data as { part?: unknown; check?: unknown; mode?: unknown; expectedMode?: unknown }
      const parts = ['home', 'secrets', 'auth', 'locks', 'store']
      if (typeof metadata.part !== 'string' || !parts.includes(metadata.part) || metadata.check !== 'mode')
        return message
      const mode =
        typeof metadata.mode === 'string' && /^[0-7]{4}$/.test(metadata.mode) ? metadata.mode : undefined
      const expected =
        metadata.expectedMode === '0600' || metadata.expectedMode === '0700'
          ? metadata.expectedMode
          : undefined
      return [
        message,
        t(`settings.config.part.${metadata.part}`),
        ...(mode ? [`${t('settings.config.currentMode')}: ${mode}`] : []),
        ...(expected ? [`${t('settings.config.expectedMode')}: ${expected}`] : []),
      ].join(' · ')
    }
  }
  return undefined
}

export type SettingsElements = {
  dialog: HTMLDialogElement
  form: HTMLFormElement
  provider: HTMLSelectElement
  authMethod: HTMLSelectElement
  authMethodField: HTMLElement
  oauthMount: HTMLElement
  baseUrl: HTMLInputElement
  apiKey: HTMLInputElement
  test: HTMLButtonElement
  models: HTMLSelectElement
  thinking?: HTMLSelectElement | undefined
  contextWindow?: HTMLInputElement | undefined
  save: HTMLButtonElement
  error: HTMLParagraphElement
  state: HTMLParagraphElement
  keyHint: HTMLParagraphElement | undefined
  retry: HTMLButtonElement | undefined
  close: HTMLButtonElement
}

export function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const found = document.getElementById(id)
  if (!found || found.tagName.toLowerCase() !== tag) throw new Error(`missing ${tag}#${id}`)
  return found as HTMLElementTagNameMap[K]
}

export function optionalElement<K extends keyof HTMLElementTagNameMap>(
  id: string,
  tag: K,
): HTMLElementTagNameMap[K] | undefined {
  const found = document.getElementById(id)
  return found?.tagName.toLowerCase() === tag ? (found as HTMLElementTagNameMap[K]) : undefined
}

export function readElements(): SettingsElements {
  return {
    dialog: element('config', 'dialog'),
    form: element('config-form', 'form'),
    provider: element('config-provider', 'select'),
    authMethod: element('config-auth-method', 'select'),
    authMethodField: element('config-auth-method-field', 'div'),
    oauthMount: element('config-oauth-controls', 'div'),
    baseUrl: element('config-base-url', 'input'),
    apiKey: element('config-api-key', 'input'),
    test: element('config-test', 'button'),
    models: element('config-model', 'select'),
    thinking: optionalElement('config-thinking', 'select'),
    contextWindow: optionalElement('config-context-window', 'input'),
    save: element('config-save', 'button'),
    error: element('config-error', 'p'),
    state: element('config-state', 'p'),
    keyHint: optionalElement('config-key-hint', 'p'),
    retry: optionalElement('config-retry', 'button'),
    close: element('config-close', 'button'),
  }
}

export const option = (label: string, value: string) => ({ label, value })

export function errorText(error: unknown, secret: string, t: (key: string) => string): string {
  const rawMessage =
    configurationReason(error, t) ??
    (error instanceof Error ? error.message : t('settings.config.requestFailed'))
  let message = rawMessage.replace(INLINE_DIAGNOSTIC_SUFFIX, '').trim()
  const candidates = [...new Set([secret, secret.trim(), cleanApiKey(secret)].filter(Boolean))]
  for (const token of candidates) message = message.split(token).join('[redacted]')
  return message
}

export function focusable(value: Element | null): value is HTMLElement {
  return value !== null && typeof (value as HTMLElement).focus === 'function'
}

/** Open a dialog modally, or close it; a DOM without the dialog methods falls back to the attribute. */
export function setDialogOpen(dialog: HTMLDialogElement, open: boolean): void {
  if (dialog.open === open) return
  try {
    if (open) dialog.showModal()
    else dialog.close()
  } catch {
    // Minimal DOM implementations and older embedders may expose only the open attribute.
    dialog.toggleAttribute('open', open)
  }
}

const settingsExit = new WeakMap<HTMLDialogElement, () => void>()
const settingsOpenFrame = new WeakMap<HTMLDialogElement, () => void>()
const emptyStateWaiter = new WeakMap<Document, MutationObserver>()

function isRealBrowserFrame(): boolean {
  return (
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    typeof navigator === 'object' &&
    !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
    document.visibilityState !== 'hidden' &&
    /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
  )
}

function setEmptyStatePaused(doc: Document, paused: boolean): void {
  emptyStateWaiter.get(doc)?.disconnect()
  emptyStateWaiter.delete(doc)
  const empty = doc.getElementById('empty-state')
  if (empty) {
    if (paused) empty.dataset.settingsPaused = ''
    else delete empty.dataset.settingsPaused
    return
  }
  if (!paused || typeof MutationObserver !== 'function' || !doc.body) return
  const observer = new MutationObserver(() => {
    const mounted = doc.getElementById('empty-state')
    if (!mounted) return
    mounted.dataset.settingsPaused = ''
    observer.disconnect()
    emptyStateWaiter.delete(doc)
  })
  observer.observe(doc.body, { childList: true, subtree: true })
  emptyStateWaiter.set(doc, observer)
}

/** Keep the top layer in place while it fades, without leaving its controls interactive. */
export function closeSettingsDialog(dialog: HTMLDialogElement, restore: () => void): void {
  settingsOpenFrame.get(dialog)?.()
  setEmptyStatePaused(dialog.ownerDocument, false)
  if (settingsExit.has(dialog)) return
  const view = dialog.ownerDocument.defaultView
  const duration = view?.getComputedStyle(dialog).getPropertyValue('--motion-layer-exit').trim()
  const milliseconds = Number.parseFloat(duration ?? '') * (duration?.endsWith('ms') ? 1 : 1000)
  if (!dialog.open || !milliseconds || view?.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    setDialogOpen(dialog, false)
    restore()
    return
  }
  const cancel = () => {
    clearTimeout(timer)
    dialog.removeEventListener('transitionend', onEnd)
    dialog.removeAttribute('data-closing')
    dialog.inert = false
    settingsExit.delete(dialog)
  }
  const finish = () => {
    setDialogOpen(dialog, false)
    cancel()
    restore()
  }
  const onEnd = (event: TransitionEvent) => {
    if (event.target === dialog && event.propertyName === 'opacity' && !event.pseudoElement) finish()
  }
  const timer = setTimeout(finish, milliseconds + 34)
  settingsExit.set(dialog, cancel)
  dialog.addEventListener('transitionend', onEnd)
  dialog.dataset.closing = ''
  dialog.inert = true
}

/** Show the settings surface once; its host commits the corresponding address. */
export function showSettingsDialog(dialog: HTMLDialogElement, onOpen?: () => void): void {
  const resume = settingsExit.get(dialog)
  if (resume) {
    resume()
    dialog.querySelector<HTMLElement>('#config-close')?.focus({ preventScroll: true })
    setEmptyStatePaused(dialog.ownerDocument, true)
    onOpen?.()
    return
  }
  if (dialog.open) return
  setEmptyStatePaused(dialog.ownerDocument, true)
  if (isRealBrowserFrame()) {
    settingsOpenFrame.get(dialog)?.()
    dialog.dataset.opening = ''
    setDialogOpen(dialog, true)
    const frame = requestAnimationFrame(() => {
      delete dialog.dataset.opening
      settingsOpenFrame.delete(dialog)
    })
    settingsOpenFrame.set(dialog, () => {
      cancelAnimationFrame(frame)
      delete dialog.dataset.opening
      settingsOpenFrame.delete(dialog)
    })
  } else {
    setDialogOpen(dialog, true)
  }
  onOpen?.()
}

/** Explain whether the stored key may still be used for the current destination. */
export function renderAccountKeyHint(
  ui: SettingsElements,
  saved: { id: string; baseUrl: string; credentialConfigured: boolean } | null | undefined,
  providerId: string,
  connected: boolean,
  oauth: boolean,
  suppressHint = false,
): void {
  if (!ui.keyHint) return
  const endpointChanged =
    saved &&
    ui.baseUrl.value.trim() &&
    saved.baseUrl.replace(/\/$/, '') !== ui.baseUrl.value.trim().replace(/\/$/, '')
  // A compatible endpoint's key is optional, and when the relay guide is visible avoid competing helper lines.
  ui.keyHint.textContent =
    suppressHint || (!oauth && providerId === COMPATIBLE_PROVIDER)
      ? ''
      : tr(
          oauth
            ? 'settings.key.oauthHint'
            : endpointChanged
              ? 'settings.key.endpointChanged'
              : connected && saved?.id === providerId && saved.credentialConfigured
                ? 'settings.key.savedHint'
                : connected
                  ? 'settings.key.inputHint'
                  : 'settings.key.offlineCleared',
        )
}
