import type {
  ConfigAccount,
  ConfigModel,
  ConfigProvider,
  ConfigSnapshot,
  ConfigTestResult,
  ModelSettings,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import {
  renderRegion,
  SettingsAccounts,
  type SettingsAccountsProps,
  setSettingsSelectOptions,
  unmountRegion,
} from '@agnes/web-ui'
import { createElement } from 'react'
import { providerValue, renderAccountProviders } from './account-provider-options.js'
import { applySaveState } from './account-save.js'
import {
  cleanApiKey,
  detectGatewayKeyMismatch,
  isSameDraftOrigin,
  isValidCompatibleEndpoint,
  type PreservedAccountDraft,
  type RelaySwitchTarget,
  type SavedProviderSummary,
} from './account-smart-defaults.js'
import { COMPATIBLE_PROVIDER } from './account-tiles.js'
import { option, optionalElement, type SettingsElements } from './dialog.js'
import { modelSlotsPanel } from './model-slots.js'
import { sideModelsPanel } from './side-models.js'

type Translator = (key: string, vars?: Record<string, string | number>) => string

export type AccountRequestInput = {
  providerId: string
  accountId?: string
  baseUrl?: string
  apiKey?: string
}

/** Sorts provider catalog so Agnes AI comes first and localizes the compatible endpoint label. */
export function normalizeProviders(providers: readonly ConfigProvider[], tr: Translator): ConfigProvider[] {
  return [...providers]
    .sort((a, b) => +(b.id === 'agnes-ai') - +(a.id === 'agnes-ai'))
    .map((row) => (row.id === COMPATIBLE_PROVIDER ? { ...row, label: tr('accounts.compatibleName') } : row))
}

/** Syncs the auth-method select options and visibility for the currently selected provider. */
export function syncAuthMethodSelect(
  ui: Pick<SettingsElements, 'authMethod' | 'authMethodField'>,
  selected: ConfigProvider | undefined,
  preferredAuth: string | undefined,
  tr: Translator,
): readonly string[] {
  const methods: readonly string[] = selected?.authMethods ?? [selected?.authType ?? 'api-key']
  setSettingsSelectOptions(
    ui.authMethod,
    methods.map((method) =>
      option(method === 'oauth' ? tr('settings.provider.subscriptionLogin') : 'API Key', method),
    ),
  )
  ui.authMethod.value =
    preferredAuth && methods.includes(preferredAuth) ? preferredAuth : (methods[0] ?? 'api-key')
  ui.authMethodField.hidden = methods.length < 2
  return methods
}

/** Wires the account dialog's discard, cancel, back, close and backdrop listeners. */
export function bindAccountDialogControls(params: {
  accountDialog: HTMLDialogElement | undefined
  onKeep(): void
  onDiscard(): void
  onRequestClose(): void
  onBack(): void
}): void {
  optionalElement('config-account-keep', 'button')?.addEventListener('click', params.onKeep)
  optionalElement('config-account-discard-confirm', 'button')?.addEventListener('click', params.onDiscard)
  optionalElement('config-account-cancel', 'button')?.addEventListener('click', params.onRequestClose)
  optionalElement('config-account-back', 'button')?.addEventListener('click', params.onBack)
  optionalElement('config-provider-change', 'button')?.addEventListener('click', params.onBack)
  optionalElement('account-dialog-close', 'button')?.addEventListener('click', params.onRequestClose)
  params.accountDialog?.addEventListener('click', (event) => {
    if (event.target === params.accountDialog) params.onRequestClose()
  })
  params.accountDialog?.addEventListener('cancel', (event) => {
    event.preventDefault()
    params.onRequestClose()
  })
}

/** Keeps the chat accounts list region mounted cleanly across settings pane replacements. */
export function createAccountListRenderer() {
  let rendered: HTMLElement | undefined
  let lastKey = ''
  return (props: SettingsAccountsProps, cacheKey?: string): void => {
    const current = optionalElement('config-accounts', 'div')
    if (rendered && rendered !== current) {
      unmountRegion(rendered)
      rendered = undefined
      lastKey = ''
    }
    if (!current) return
    if (cacheKey && rendered === current && lastKey === cacheKey) return
    rendered = current
    lastKey = cacheKey ?? ''
    if (props.phase) current.dataset.state = props.phase
    renderRegion(current, createElement(SettingsAccounts, props))
  }
}

/** Binds API key paste/input/blur auto-cleaning and Enter-to-submit behavior. */
export function bindApiKeyInput(params: {
  input: HTMLInputElement
  onChanged(delay: number): void
  onCleaned(): void
  onSubmit(): void
}): void {
  let pasted = false
  params.input.addEventListener('paste', () => {
    pasted = true
  })
  params.input.addEventListener('input', () => {
    if (pasted || /[\r\n\u200B-\u200D\uFEFF\u2060]/.test(params.input.value)) {
      const cleaned = cleanApiKey(params.input.value)
      if (cleaned !== params.input.value) params.input.value = cleaned
    }
    params.onChanged(pasted ? 0 : 1000)
    pasted = false
  })
  params.input.addEventListener('blur', () => {
    const cleaned = cleanApiKey(params.input.value)
    if (cleaned !== params.input.value) {
      params.input.value = cleaned
      params.onCleaned()
    }
  })
  params.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      params.onSubmit()
    }
  })
}

/** Builds a serializable draft signature to detect unsaved account dialog edits. */
export function buildDraftSignature(params: {
  ui: Pick<
    SettingsElements,
    'provider' | 'authMethod' | 'baseUrl' | 'apiKey' | 'models' | 'thinking' | 'contextWindow'
  >
  accountName: string | undefined
  compatibleModelIds: readonly string[]
  modelInputsSignature: string
}): string {
  const { ui } = params
  return JSON.stringify([
    ui.provider.value,
    ui.authMethod.value,
    params.accountName,
    ui.baseUrl.value,
    ui.apiKey.value,
    ui.models.value,
    ui.thinking?.value,
    ui.contextWindow?.value,
    params.compatibleModelIds,
    params.modelInputsSignature,
  ])
}

/** Validates and constructs the test/save connection request from form fields. */
export function buildAccountRequest(params: {
  providerId: string
  providers: readonly ConfigProvider[]
  baseUrlRaw: string
  apiKeyRaw: string
  editingId: string | undefined
  account: ConfigAccount | undefined
  isCompatible: boolean
  isOAuth: boolean
  tr: Translator
}): AccountRequestInput {
  const selected = params.providers.find((provider) => provider.id === params.providerId)
  if (!params.providerId || !selected) throw new Error(params.tr('settings.provider.required'))
  const baseUrl = params.baseUrlRaw.trim()
  const apiKey = cleanApiKey(params.apiKeyRaw)
  if (params.isCompatible) {
    if (!baseUrl)
      throw Object.assign(new Error(params.tr('accounts.saveNeedsEndpoint')), { field: 'baseUrl' })
    if (!isValidCompatibleEndpoint(baseUrl))
      throw Object.assign(new Error(params.tr('settings.config.invalidBaseUrl')), { field: 'baseUrl' })
  }
  const row = params.account
  // A compatible account may have no key to re-enter: the backend refuses to move a stored one.
  const moved = row && baseUrl && row.baseUrl.replace(/\/$/, '') !== baseUrl.replace(/\/$/, '')
  if (moved && !apiKey && !params.isCompatible)
    throw Object.assign(new Error(params.tr('settings.key.endpointChanged')), { field: 'apiKey' })
  if (!params.isOAuth && row?.authType === 'oauth' && !apiKey)
    throw new Error(params.tr('settings.provider.switchKeyRequired'))
  return {
    providerId: params.providerId,
    ...(params.editingId ? { accountId: params.editingId } : {}),
    // An explicit provider default must survive the client boundary so Host can reset a saved
    // custom endpoint. An empty field remains an omitted override per Config*Input semantics.
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  }
}

/** Builds the `config.save` payload for an API-key or compatible account. */
export function buildSavePayload(params: {
  request: AccountRequestInput
  label: string | undefined
  modelId: string
  networkTimeouts: Parameters<Client['config']['save']>[0]['networkTimeouts']
  isCompatible: boolean
  compatibleModels: readonly ConfigModel[]
  declaredModels: readonly ConfigModel[]
  defaultSettings: ModelSettings | undefined
  expectedRevision: number | undefined
}): Parameters<Client['config']['save']>[0] {
  return {
    ...params.request,
    ...(params.label ? { label: params.label } : {}),
    model: params.modelId,
    ...(params.networkTimeouts === undefined ? {} : { networkTimeouts: params.networkTimeouts }),
    ...(params.isCompatible
      ? { models: [...params.compatibleModels] }
      : params.declaredModels.length
        ? { models: [...params.declaredModels] }
        : {}),
    ...(params.defaultSettings === undefined ? {} : { defaultSettings: params.defaultSettings }),
    ...(params.expectedRevision !== undefined ? { expectedRevision: params.expectedRevision } : {}),
  }
}

/** Keeps auxiliary-slot and side-model panels mounted cleanly across pane reconciliations. */
export function createAuxiliaryPanelsRenderer(params: {
  client: Client['config']
  tr: Translator
  onSaved(saved: ConfigSnapshot): Promise<void>
}) {
  let renderedSlots: HTMLElement | undefined
  let renderedSideModels: HTMLElement | undefined
  let lastSlotsKey = ''
  let lastSideKey = ''
  return (
    configuration: ConfigSnapshot | undefined,
    canSave: boolean,
    editingId: string | undefined,
    localeKey = '',
  ): void => {
    const rev = configuration?.revision ?? -1
    const acctSig = configuration?.accounts?.map((a) => `${a.accountId}:${a.enabled}`).join(',') ?? ''
    const slotsHost = optionalElement('config-auxiliary-models', 'div')
    if (renderedSlots && renderedSlots !== slotsHost) {
      unmountRegion(renderedSlots)
      lastSlotsKey = ''
    }
    renderedSlots = slotsHost
    const slotsKey = `${rev}|${acctSig}|${localeKey}`
    if (slotsHost && slotsKey !== lastSlotsKey) {
      lastSlotsKey = slotsKey
      renderRegion(slotsHost, modelSlotsPanel(configuration, params.tr))
    }
    const sideHost = optionalElement('config-side-models', 'div')
    if (renderedSideModels && renderedSideModels !== sideHost) {
      unmountRegion(renderedSideModels)
      lastSideKey = ''
    }
    renderedSideModels = sideHost
    const sideKey = `${rev}|${acctSig}|${canSave}|${localeKey}`
    if (sideHost && sideKey !== lastSideKey) {
      lastSideKey = sideKey
      renderRegion(
        sideHost,
        sideModelsPanel({
          client: params.client,
          configuration,
          canSave,
          onSaved: params.onSaved,
        }),
      )
    }
    const guard = optionalElement('config-account-guard', 'p')
    if (guard) guard.hidden = !editingId || editingId !== configuration?.defaultAccountId
  }
}

/** Builds a scoped cache key for per-model draft settings so edits never leak across providers or endpoints. */
export function buildModelDraftKey(
  providerId: string,
  authMethod: string,
  baseUrl: string,
  modelId: string,
): string {
  return `${providerId}|${authMethod}|${baseUrl.trim().replace(/\/$/, '')}|${modelId}`
}

/** Builds the shallow cache key used to skip redundant account-list React reconciliations. */
export function buildAccountListCacheKey(params: {
  configuration: ConfigSnapshot | undefined
  loadPhase: string
  disabled: boolean
  editingId: string | undefined
  removingId: string | undefined
  providers: readonly ConfigProvider[]
  accounts: readonly ConfigAccount[]
  unverified: ReadonlySet<string>
  lang: string
}): string {
  return [
    params.configuration?.revision ?? -1,
    params.configuration?.defaultAccountId ?? '',
    params.loadPhase,
    params.disabled,
    params.editingId ?? '',
    params.removingId ?? '',
    params.providers.map((p) => p.id).join(','),
    params.accounts
      .map((a) => `${a.accountId}:${a.enabled}:${a.model}:${a.label}:${a.credentialConfigured}`)
      .join(','),
    [...params.unverified].sort().join(','),
    params.lang,
  ].join('|')
}

/** Synchronizes disabled states, save availability and step chrome across account dialog controls. */
export function syncAccountControlState(params: {
  ui: SettingsElements
  accountName: HTMLInputElement | undefined
  accountBody: HTMLElement | null | undefined
  connected: boolean
  busy: boolean
  oauthSelected: boolean
  oauthActive: boolean
  endpointValid: boolean
  providerId: string
  loadPhase: string
  accountStep: 'provider' | 'connection'
  hasSelectedAccount: boolean
  modelReady: boolean
  tested: ConfigTestResult | undefined
  tr: Translator
}): void {
  const { ui, connected, busy, oauthSelected, oauthActive, endpointValid } = params
  ui.apiKey.closest<HTMLElement>('.account-key-field')?.toggleAttribute('hidden', oauthSelected)
  ui.provider.disabled = !connected || busy || oauthActive || params.hasSelectedAccount
  ui.authMethod.disabled = !connected || busy || oauthActive
  if (params.accountName) params.accountName.disabled = !connected || busy || oauthActive
  ui.baseUrl.disabled = !connected || busy || oauthSelected
  ui.apiKey.disabled = !connected || busy || oauthSelected
  ui.test.disabled =
    !connected ||
    busy ||
    !endpointValid ||
    (oauthSelected &&
      (oauthActive ? !params.tested?.models.length || !ui.models.value : !params.hasSelectedAccount))
  ui.models.disabled =
    !connected ||
    busy ||
    !endpointValid ||
    !params.tested?.models.length ||
    (!oauthSelected && !params.tested.verified)
  if (ui.thinking) ui.thinking.disabled = ui.models.disabled
  if (ui.contextWindow) ui.contextWindow.disabled = ui.models.disabled
  applySaveState(ui.save, {
    unavailable: !connected || busy || !params.providerId || params.loadPhase === 'error',
    step: params.accountStep,
    oauth: oauthSelected,
    oauthReady: params.modelReady,
    endpointInvalid: !endpointValid,
    tested: params.tested,
    model: ui.models.value,
  })
  ui.save.textContent = params.tr(params.accountStep === 'provider' ? 'accounts.continue' : 'accounts.save')
  ui.save.setAttribute('aria-busy', String(busy))
  if (params.accountBody) params.accountBody.dataset.accountStep = params.accountStep
  const back = optionalElement('config-account-back', 'button')
  if (back) {
    back.hidden = params.accountStep !== 'connection' || params.hasSelectedAccount
    back.disabled = busy
  }
}

/** Builds the OAuth `start` payload after ensuring the draft has a non-empty label. */
export function buildOAuthStartInput(params: {
  configuration: ConfigSnapshot | undefined
  editingId: string | undefined
  accountName: HTMLInputElement | undefined
  provider: ConfigProvider | undefined
  onSuggestLabel(label: string): void
  tr: Translator
}) {
  if (!params.configuration || !params.editingId || !params.accountName || !params.provider)
    throw new Error(params.tr('settings.account.notLoaded'))
  const label = params.accountName.value.trim() || params.provider.label
  if (!params.accountName.value.trim()) params.onSuggestLabel(label)
  params.accountName.value = label
  return {
    action: 'start' as const,
    providerId: params.provider.id,
    accountId: params.editingId,
    label,
    expectedRevision: params.configuration.revision,
  }
}

/** Resolves the saved account ID from a save snapshot so verification metadata tracks the persisted row. */
export function resolveSavedAccountId(
  saved: ConfigSnapshot,
  editingId: string | undefined,
): string | undefined {
  return (
    saved.accounts?.find((row) => row.accountId === editingId)?.accountId ??
    saved.defaultAccountId ??
    editingId
  )
}

/** Validates an API-key `config.test` response, throwing a plain-language error when unusable. */
export function validateStandardTestResult(params: {
  result: ConfigTestResult
  hasApiKey: boolean
  credentialConfigured: boolean
  catalogueErrorText(error: NonNullable<ConfigTestResult['catalogueError']>): string
  tr: Translator
}): { authFailed: boolean; notConfigured?: boolean; error?: Error } {
  const { result, tr } = params
  if (result.catalogueError) {
    const authFailed =
      result.catalogueError.reason === 'http' &&
      (result.catalogueError.status === 401 || result.catalogueError.status === 403)
    return { authFailed, error: new Error(params.catalogueErrorText(result.catalogueError)) }
  }
  if (!result.verified) {
    if (!params.hasApiKey && !params.credentialConfigured) return { authFailed: false, notConfigured: true }
    return { authFailed: false, error: new Error(tr('settings.config.verificationUnknown')) }
  }
  if (result.models.length === 0)
    return { authFailed: false, error: new Error(tr('settings.provider.noCatalog')) }
  return { authFailed: false }
}

/** Executes the final save RPC, handling either an active OAuth commit or a standard API-key save. */
export async function executeAccountSave(params: {
  client: Client['config']
  oauthId: string | undefined
  modelId: string
  networkTimeouts: Parameters<Client['config']['save']>[0]['networkTimeouts']
  defaultSettings: ModelSettings | undefined
  savePayload: Parameters<Client['config']['save']>[0]
  tr: Translator
}): Promise<ConfigSnapshot> {
  if (params.oauthId) {
    const oauthResult = await params.client.oauth({
      action: 'commit',
      operationId: params.oauthId,
      model: params.modelId,
      ...(params.networkTimeouts === undefined ? {} : { networkTimeouts: params.networkTimeouts }),
      ...(params.defaultSettings === undefined ? {} : { defaultSettings: params.defaultSettings }),
    })
    if (!oauthResult.snapshot) throw new Error(params.tr('settings.oauth.saveIncomplete'))
    return oauthResult.snapshot
  }
  return params.client.save(params.savePayload)
}

/** Wires form, dialog and retry event listeners for the account settings controller. */
export function bindSettingsDialogShellEvents(params: {
  ui: SettingsElements
  accountName: HTMLInputElement | undefined
  onAccountNameInput(): void
  onBaseUrlInput(): void
  onApiKeyChanged(delay: number): void
  onApiKeyCleaned(): void
  onApiKeySubmit(): void
  onModelSettingChange(): void
  onModelChange(): void
  onTestClick(): void
  onFormSubmit(): void
  onClose(): void
  onAddAccount(): void
  onRetry(): void
}): void {
  const { ui } = params
  params.accountName?.addEventListener('input', params.onAccountNameInput)
  ui.baseUrl.addEventListener('input', params.onBaseUrlInput)
  bindApiKeyInput({
    input: ui.apiKey,
    onChanged: params.onApiKeyChanged,
    onCleaned: params.onApiKeyCleaned,
    onSubmit: params.onApiKeySubmit,
  })
  for (const control of [ui.thinking, ui.contextWindow])
    control?.addEventListener('change', params.onModelSettingChange)
  ui.models.addEventListener('change', params.onModelChange)
  ui.test.addEventListener('click', params.onTestClick)
  ui.form.addEventListener('submit', (event) => {
    event.preventDefault()
    params.onFormSubmit()
  })
  ui.close.addEventListener('click', params.onClose)
  ui.dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    params.onClose()
  })
  ui.dialog.addEventListener('click', (event) => {
    const target = event.target as { closest?: (selector: string) => Element | null } | null
    if (target?.closest?.('#config-add-account')) {
      params.onAddAccount()
      return
    }
    if (event.target === ui.dialog) params.onClose()
  })
  ui.retry?.addEventListener('click', params.onRetry)
}

/** Switches form values to a relay target while preserving the user's cleaned API key. */
export function applyRelaySwitchValues(params: {
  ui: Pick<SettingsElements, 'provider' | 'baseUrl' | 'apiKey'>
  providerId: string
  baseUrl: string
  preservedKey: string
  setPreserving(value: boolean): void
}): void {
  params.setPreserving(true)
  params.ui.provider.value = params.providerId
  params.ui.provider.dispatchEvent(new Event('change', { bubbles: true }))
  params.setPreserving(false)
  params.ui.baseUrl.value = params.baseUrl
  params.ui.apiKey.value = params.preservedKey
}

/** Applies a chosen provider tile (and optional gateway preset) while optionally preserving a draft key. */
export function applyProviderSelectionValues(params: {
  ui: Pick<SettingsElements, 'provider' | 'baseUrl' | 'apiKey'>
  id: string
  preset: { baseUrl: string; label: string } | undefined
  keptKey: string
  restoredBaseUrl?: string | undefined
  isOAuth(): boolean
  suggestLabel(label: string): void
  setPreserving(value: boolean): void
}): void {
  params.setPreserving(Boolean(params.keptKey))
  params.ui.provider.value = params.id
  params.ui.provider.dispatchEvent(new Event('change', { bubbles: true }))
  params.setPreserving(false)
  if (params.preset) {
    params.ui.baseUrl.value = params.preset.baseUrl
    params.suggestLabel(params.preset.label)
  } else if (params.id === COMPATIBLE_PROVIDER && params.restoredBaseUrl) {
    params.ui.baseUrl.value = params.restoredBaseUrl
  }
  if (params.keptKey && !params.isOAuth()) params.ui.apiKey.value = params.keptKey
}

/** Validates save inputs and returns the request, network timeouts and optional model settings. */
export function collectAccountSaveInputs<TRequest, TTimeouts>(params: {
  readRequest(): TRequest
  readTimeouts(): TTimeouts
  readModelSettings(): ModelSettings
  hasModelSettingsControls: boolean
  accountName: HTMLInputElement | undefined
  editingId: string | undefined
  fieldError(field: string, message: string): Error
  tr: Translator
}): { request: TRequest; networkTimeouts: TTimeouts; defaultSettings: ModelSettings | undefined } {
  const request = params.readRequest()
  const networkTimeouts = params.readTimeouts()
  const defaultSettings = params.hasModelSettingsControls ? params.readModelSettings() : undefined
  if (params.accountName && params.editingId && !params.accountName.value.trim())
    throw params.fieldError('name', params.tr('settings.account.nameRequired'))
  return { request, networkTimeouts, defaultSettings }
}

/** Fetches the config snapshot and provider catalog together. */
export async function loadConfigurationBundle(
  client: Client['config'],
  tr: Translator,
): Promise<{ snapshot: ConfigSnapshot; providers: ConfigProvider[] }> {
  const [snapshot, result] = await Promise.all([client.get(), client.providers()])
  return { snapshot, providers: normalizeProviders(result.providers, tr) }
}

/** Runs an OAuth model verification call and updates test state/messages cleanly. */
export async function runOAuthModelCheck(params: {
  client: Client['config']
  operationId: string
  model: string
  ownsTest(): boolean
  onVerified(): void
  onError(error: unknown): void
  onDone(): void
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  tr: Translator
}): Promise<void> {
  params.say(params.tr('settings.step.testingModel'), 'progress')
  try {
    await params.client.oauth({ action: 'test', operationId: params.operationId, model: params.model })
    if (params.ownsTest()) {
      params.onVerified()
      params.say(params.tr('settings.step.modelVerified'), 'ok')
    }
  } catch (error) {
    if (params.ownsTest()) params.onError(error)
  } finally {
    if (params.ownsTest()) params.onDone()
  }
}

/** Projects provider/auth/baseUrl fields for the active draft without reading stored secrets back. */
export function syncProviderFormFields(params: {
  ui: SettingsElements
  providers: readonly ConfigProvider[]
  saved: SavedProviderSummary | undefined
  preferredProviderId?: string | undefined
  providerId(): string
  tr: Translator
}): void {
  const preferredId = params.preferredProviderId?.split(':')[0]
  const preferredAuth = params.preferredProviderId?.endsWith(':oauth') ? 'oauth' : undefined
  renderAccountProviders(params.ui, params.providers, params.saved?.id ?? preferredId)
  const selected = params.providers.find((provider) => provider.id === params.providerId())
  const savedAuth = params.saved && 'authType' in params.saved ? params.saved.authType : preferredAuth
  syncAuthMethodSelect(params.ui, selected, savedAuth, params.tr)
  if (selected) params.ui.provider.value = providerValue(selected, params.ui.authMethod.value)
  params.ui.baseUrl.value = params.saved?.baseUrl ?? selected?.baseUrl ?? ''
  params.ui.apiKey.value = ''
}

/** Builds a compact signature for a fetched configuration bundle to skip no-op silent refreshes. */
export function buildConfigSnapshotSignature(
  snapshot: ConfigSnapshot | undefined,
  providers: readonly ConfigProvider[],
): string {
  if (!snapshot) return ''
  return [
    snapshot.revision,
    snapshot.defaultAccountId ?? '',
    snapshot.configured ? 1 : 0,
    providers.map((p) => `${p.id}:${p.baseUrl}`).join(','),
    (snapshot.accounts ?? [])
      .map((a) => `${a.accountId}:${a.enabled}:${a.model}:${a.label}:${a.baseUrl}:${a.credentialConfigured}`)
      .join(','),
  ].join('|')
}

/** Waits one browser paint frame before hydrating a cold settings dialog, without stalling fake-timer tests. */
export function waitForColdSettingsPaint(): Promise<void> {
  if (
    typeof requestAnimationFrame !== 'function' ||
    typeof document === 'undefined' ||
    document.visibilityState === 'hidden'
  )
    return Promise.resolve()
  if (!/\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame)))
    return Promise.resolve()
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve())
  })
}

/** Resolves the status text shown after resetting a connection draft. */
export function resetTestNotice(params: {
  retest: boolean
  hasSaved: boolean
  apiKey: string
  isOAuth: boolean
  keyNeedsAuth?: boolean | undefined
  isCompatible?: boolean | undefined
  hasBaseUrl?: boolean | undefined
  tr: Translator
}): { text: string; tone: '' | 'warn' } {
  if (params.keyNeedsAuth && !params.isOAuth)
    return {
      text: params.tr(
        params.isCompatible && !params.hasBaseUrl
          ? 'accounts.preservedKeyCustom'
          : 'accounts.preservedKeyReady',
      ),
      tone: '',
    }
  if (params.retest) return { text: params.tr('settings.state.connectionChanged'), tone: 'warn' }
  if (!params.hasSaved && !params.apiKey.trim() && !params.isOAuth)
    return { text: params.tr('settings.state.notConfigured'), tone: '' }
  return { text: '', tone: '' }
}

/** Updates account dialog heading and subtitle for add vs edit modes. */
export function syncAccountDialogCopy(
  title: HTMLElement | undefined,
  context: HTMLElement | undefined,
  editing: boolean,
  tr: Translator,
): void {
  if (title) title.textContent = tr(editing ? 'settings.account.detailsTitle' : 'settings.account.addTitle')
  if (context) context.textContent = editing ? tr('settings.account.editContext') : ''
}

/** Completes post-selection status/probe behavior after switching via the provider wall. */
export function finalizeProviderSelection(params: {
  kept: PreservedAccountDraft | undefined
  keptKey: string
  providerId: string
  presetKey: string
  baseUrl: string
  isOAuth: boolean
  isCompatible: boolean
  hasPreset: boolean
  endpointValid: boolean
  setKeyAuthorized(value: boolean): void
  ui: Pick<SettingsElements, 'baseUrl' | 'apiKey'>
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  runAutoTest(): void
  tr: Translator
}): void {
  if (params.keptKey && !params.isOAuth) {
    const sameOrigin = isSameDraftOrigin(params.kept, params.providerId, params.baseUrl, params.presetKey)
    params.setKeyAuthorized(sameOrigin)
    if (sameOrigin && params.endpointValid) {
      if (!detectGatewayKeyMismatch(params.providerId, params.keptKey)) params.runAutoTest()
    } else {
      params.say(
        params.tr(
          params.isCompatible && !params.baseUrl.trim()
            ? 'accounts.preservedKeyCustom'
            : 'accounts.preservedKeyReady',
        ),
      )
    }
  } else {
    params.setKeyAuthorized(true)
  }
  if (params.isCompatible && !params.hasPreset) params.ui.baseUrl.focus()
  else if (!params.isOAuth) params.ui.apiKey.focus()
}

/** Completes one-click relay switching after form values are applied. */
export function finalizeRelaySwitch(params: {
  target: RelaySwitchTarget
  preservedKey: string
  ui: Pick<SettingsElements, 'baseUrl'>
  suggestLabel(label: string): void
  renderKeyHint(): void
  updateButtons(): void
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  runAutoTest(): void
  tr: Translator
}): void {
  params.suggestLabel(params.tr(params.target.accountLabelKey))
  params.renderKeyHint()
  params.updateButtons()
  if (params.target.autoTest && params.preservedKey) {
    params.say(
      params.tr('accounts.relayGuide.switched', { target: params.tr(params.target.accountLabelKey) }),
      'progress',
    )
    params.runAutoTest()
  } else {
    params.say(params.tr('accounts.relayGuide.switchedCustom'), '')
    params.ui.baseUrl.focus()
  }
}
