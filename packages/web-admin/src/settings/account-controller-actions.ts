import type {
  ConfigAccount,
  ConfigAccountInput,
  ConfigModel,
  ConfigProvider,
  ConfigSnapshot,
  ConfigTestResult,
  ModelSettings,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import type { SettingsAccountsProps } from '@agnes/web-ui'
import { catalogueErrorText } from './account-compatible.js'
import {
  type AccountRequestInput,
  buildAccountListCacheKey,
  buildConfigSnapshotSignature,
  buildSavePayload,
  collectAccountSaveInputs,
  executeAccountSave,
  loadConfigurationBundle,
  resolveSavedAccountId,
  runOAuthModelCheck,
  syncAccountControlState,
  syncAuthMethodSelect,
  validateStandardTestResult,
  waitForSettingsFrame,
} from './account-controller-helpers.js'
import { type accountForm, endpointHost, fieldError } from './account-form.js'
import { type AccountModelPayload, switchModelPayload } from './account-model-payload.js'
import { providerValue } from './account-provider-options.js'
import type { accountRelayGuide } from './account-relay-guide.js'
import {
  cleanApiKey,
  isAuthFailureError,
  normalizeBaseUrl,
  type RelayKeyDetection,
  type RelaySwitchTarget,
  recordAccountVerification,
  type SavedProviderSummary,
  unverifiedAccountIds,
} from './account-smart-defaults.js'
import { accountWelcome, type RelayPreset } from './account-tiles.js'
import { configurationReason, errorText, renderAccountKeyHint, type SettingsElements } from './dialog.js'
import { reportAccountSaved } from './feedback.js'
import { installedKeyRejected } from './model-input-changes.js'

type Translator = (key: string, vars?: Record<string, string | number>) => string

export async function runAccountConnectionTest(params: {
  automatic: boolean
  includeRetainedModels?: boolean
  preview?: ((result: ConfigTestResult) => void) | undefined
  client: Client['config']
  isOAuth: boolean
  isCompatible: boolean
  oauthOperationId: string | undefined
  selectedModel: string
  baseUrl: string
  savedBaseUrl: string | undefined
  credentialConfigured: boolean
  readRequest(): AccountRequestInput
  installed: boolean
  refreshCatalogue(): Promise<void>
  ownsTest(checkDraft?: boolean): boolean
  getTested(): ConfigTestResult | undefined
  setTested(next: ConfigTestResult | undefined): void
  setTestPending(value: boolean): void
  setLastAuthFailed(value: boolean): void
  onCompatibleListed(result: ConfigTestResult): ConfigTestResult | undefined
  getCompatibleTested(): ConfigTestResult | undefined
  clearErrors(): void
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  setError(error: unknown, notify?: boolean): void
  renderModels(models?: readonly ConfigModel[]): void
  updateButtons(): void
  tr: Translator
}): Promise<void> {
  if (params.oauthOperationId) {
    if (!params.selectedModel) return
    params.setTestPending(true)
    params.clearErrors()
    params.updateButtons()
    await runOAuthModelCheck({
      client: params.client,
      operationId: params.oauthOperationId,
      model: params.selectedModel,
      ownsTest: params.ownsTest,
      onVerified: () => {
        const current = params.getTested()
        if (current) params.setTested({ ...current, verified: true })
      },
      onError: (error) => params.setError(error),
      onDone: () => {
        params.setTestPending(false)
        params.updateButtons()
      },
      say: params.say,
      tr: params.tr,
    })
    return
  }
  let request: AccountRequestInput
  try {
    request = params.readRequest()
  } catch (error) {
    params.setError(error)
    return
  }
  params.setTestPending(true)
  params.clearErrors()
  params.say(params.tr('settings.step.second', { host: endpointHost(params.baseUrl) }), 'progress')
  params.updateButtons()
  try {
    const movedCompatibleEndpoint =
      params.isCompatible &&
      Boolean(params.savedBaseUrl) &&
      normalizeBaseUrl(params.baseUrl) !== normalizeBaseUrl(params.savedBaseUrl)
    const testRequest =
      movedCompatibleEndpoint &&
      (Boolean(request.apiKey) || !params.credentialConfigured) &&
      request.accountId
        ? { ...request, accountId: `reprobe-${request.accountId.replace(/^acct-/, '').slice(0, 39)}` }
        : request
    const result = await params.client.test({
      ...testRequest,
      ...(params.preview ? { previewOnly: true } : {}),
      ...(params.preview && params.includeRetainedModels ? { includeRetainedModels: true } : {}),
      ...(params.isOAuth && params.selectedModel ? { model: params.selectedModel } : {}),
    })
    if (!params.ownsTest()) return
    params.preview?.(result)
    if (!params.preview && result.catalogueEffect) {
      await params.refreshCatalogue()
      if (!params.ownsTest()) return
    }
    if (!params.preview && params.isOAuth) params.setTested(result)
    if (!params.preview && params.isCompatible) {
      params.setTested(params.onCompatibleListed(result))
      if (result.verified) params.say(params.tr('settings.step.third', { count: result.models.length }), 'ok')
      else params.say('')
      params.renderModels()
      return
    }
    const verdict = validateStandardTestResult({
      result,
      hasApiKey: Boolean(request.apiKey),
      credentialConfigured: params.credentialConfigured,
      catalogueErrorText,
      tr: params.tr,
    })
    params.setLastAuthFailed(verdict.authFailed)
    if (verdict.notConfigured) {
      params.say(params.tr('settings.state.notConfigured'))
      return
    }
    if (verdict.error) throw verdict.error
    if (!params.preview) params.setTested(result)
    params.say(params.tr('settings.step.third', { count: result.models.length }), 'ok')
    params.clearErrors()
    if (!params.preview) params.renderModels(result.models)
  } catch (error) {
    if (!params.ownsTest()) return
    if (params.preview) {
      if (isAuthFailureError(error)) params.setLastAuthFailed(true)
      params.setError(error, !params.automatic)
      return
    }
    if (installedKeyRejected(error, request.apiKey, params.installed)) {
      await params.refreshCatalogue()
      if (!params.ownsTest()) return
    }
    if (isAuthFailureError(error)) params.setLastAuthFailed(true)
    const previous = params.getTested()
    params.setTested(
      params.isCompatible
        ? params.getCompatibleTested()
        : params.isOAuth && previous
          ? { ...previous, verified: false }
          : undefined,
    )
    params.renderModels()
    params.setError(error, !params.automatic)
  } finally {
    // A draft edit can retire the result while this request still owns the busy state.
    if (params.ownsTest(false)) {
      params.setTestPending(false)
      params.updateButtons()
    }
  }
}

export async function runAccountSaveFlow(params: {
  client: Client['config']
  oauthOperationId: string | undefined
  modelId: string
  editor: AccountModelPayload | undefined
  verifiedByProbe: boolean
  isCompatible: boolean
  editingId: string | undefined
  expectedRevision: number | undefined
  accountName: HTMLInputElement | undefined
  hasModelSettingsControls: boolean
  readRequest(): AccountRequestInput
  readTimeouts(): Parameters<Client['config']['save']>[0]['networkTimeouts']
  readModelSettings(): ModelSettings
  readCompatibleModels(): readonly ConfigModel[]
  readDeclaredModels(): readonly ConfigModel[]
  isCurrent(strict?: boolean): boolean
  hasFormError(): boolean
  clearErrors(): void
  setSavePending(value: boolean): void
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  setError(error: unknown): void
  setRefreshError(message: string): void
  clearApiKey(): void
  onCommitted(saved: ConfigSnapshot): void
  onSaved(saved: ConfigSnapshot): Promise<void>
  onError(error: unknown): void
  onFinishSuccess(): void
  updateButtons(): void
  tr: Translator
}): Promise<void> {
  let request: AccountRequestInput
  let defaultSettings: ModelSettings | undefined
  let networkTimeouts: Parameters<Client['config']['save']>[0]['networkTimeouts']
  try {
    ;({ request, networkTimeouts, defaultSettings } = collectAccountSaveInputs({
      readRequest: params.readRequest,
      readTimeouts: params.readTimeouts,
      readModelSettings: params.readModelSettings,
      hasModelSettingsControls: params.hasModelSettingsControls,
      accountName: params.accountName,
      editingId: params.editingId,
      fieldError,
      tr: params.tr,
    }))
  } catch (error) {
    params.setError(error)
    return
  }
  params.setSavePending(true)
  params.clearErrors()
  params.say(params.tr('settings.step.saving'))
  params.updateButtons()
  try {
    const saved = await executeAccountSave({
      client: params.client,
      oauthId: params.oauthOperationId,
      modelId: params.modelId,
      networkTimeouts,
      defaultSettings,
      savePayload: {
        ...buildSavePayload({
          request,
          label: params.accountName && params.editingId ? params.accountName.value.trim() : undefined,
          modelId: params.modelId,
          networkTimeouts,
          isCompatible: params.isCompatible,
          compatibleModels: !params.editor && params.isCompatible ? params.readCompatibleModels() : [],
          declaredModels: params.editor || params.isCompatible ? [] : params.readDeclaredModels(),
          defaultSettings,
          expectedRevision: params.expectedRevision,
        }),
        ...params.editor,
      },
      tr: params.tr,
    })
    recordAccountVerification({
      accountId: resolveSavedAccountId(saved, params.editingId),
      providerId: request.providerId,
      baseUrl: request.baseUrl,
      verifiedByProbe: params.verifiedByProbe,
    })
    if (!params.isCurrent(true)) {
      try {
        await params.onSaved(saved)
      } catch (error) {
        try {
          params.onError(error)
        } catch {
          // Error reporting is best effort after the dialog has gone stale.
        }
      }
      return
    }
    params.onCommitted(saved)
    reportAccountSaved(saved.effect)
    try {
      await params.onSaved(saved)
    } catch {
      params.setRefreshError(params.tr('settings.saved.refreshFailed'))
      return
    }
    if (params.isCurrent(false)) params.onFinishSuccess()
  } catch (error) {
    if (params.isCurrent(true)) params.setError(error)
  } finally {
    if (!params.isCurrent(true) || !params.hasFormError()) params.clearApiKey()
    params.setSavePending(false)
    if (params.isCurrent(false)) params.updateButtons()
  }
}

export async function runAccountRowAction(params: {
  client: Client['config']
  accountId: string
  action: ConfigAccountInput['action']
  expectedRevision: number
  isCurrent(): boolean
  setSavePending(value: boolean): void
  clearApiKey(): void
  updateButtons(): void
  onSaved(saved: ConfigSnapshot): Promise<void>
  setRefreshError(message: string): void
  onApplied(saved: ConfigSnapshot): void
  setError(error: unknown): void
  tr: Translator
}): Promise<void> {
  params.setSavePending(true)
  params.clearApiKey()
  params.updateButtons()
  try {
    const saved = await params.client.account({
      accountId: params.accountId,
      action: params.action,
      expectedRevision: params.expectedRevision,
    })
    reportAccountSaved(saved.effect)
    try {
      await params.onSaved(saved)
    } catch {
      if (params.isCurrent()) params.setRefreshError(params.tr('settings.saved.refreshFailed'))
    }
    if (params.isCurrent()) params.onApplied(saved)
  } catch (error) {
    if (params.isCurrent()) params.setError(error)
  } finally {
    params.setSavePending(false)
    if (params.isCurrent()) params.updateButtons()
  }
}

export async function runAccountModelSwitch(params: {
  client: Client['config']
  account: ConfigAccount
  editor: ConfigProvider | undefined
  model: string
  expectedRevision: number
  isCurrent(): boolean
  setSavePending(value: boolean): void
  updateButtons(): void
  onSaved(saved: ConfigSnapshot): Promise<void>
  setRefreshError(message: string): void
  onApplied(saved: ConfigSnapshot): void
  setError(error: unknown): void
  tr: Translator
}): Promise<void> {
  params.setSavePending(true)
  params.updateButtons()
  try {
    const saved = await params.client.save(
      switchModelPayload(
        params.account,
        params.model,
        params.expectedRevision,
        !!params.editor,
        params.editor?.explicitModelRemovals,
      ),
    )
    reportAccountSaved(saved.effect)
    try {
      await params.onSaved(saved)
    } catch {
      if (params.isCurrent()) params.setRefreshError(params.tr('settings.saved.refreshFailed'))
    }
    if (params.isCurrent()) params.onApplied(saved)
  } catch (error) {
    if (params.isCurrent()) params.setError(error)
  } finally {
    params.setSavePending(false)
    if (params.isCurrent()) params.updateButtons()
  }
}

export async function runVerifyAndSave(params: {
  canRun: boolean
  endpointValid(): boolean
  readInput(): unknown
  setError(error: unknown): void
  needsTest(): boolean
  runTest(): Promise<void>
  canProceedAfterTest(): boolean
  getRevision(): number | undefined
  runSave(): Promise<void>
  hasFormError(): boolean
}): Promise<boolean> {
  if (!params.canRun) return false
  if (!params.endpointValid()) {
    try {
      params.readInput()
    } catch (error) {
      params.setError(error)
    }
    return false
  }
  if (params.needsTest()) await params.runTest()
  if (!params.canProceedAfterTest()) return false
  const previous = params.getRevision()
  await params.runSave()
  return params.getRevision() !== previous && !params.hasFormError()
}

/** Fetches settings configuration and applies it without clobbering warm opens or an active account draft. */
export async function runConfigurationLoad(params: {
  client: Client['config']
  silent: boolean
  isCurrent(): boolean
  getLoadPhase(): string
  setLoadPhase(phase: 'loading' | 'error'): void
  getCurrent(): { configuration: ConfigSnapshot | undefined; providers: readonly ConfigProvider[] }
  isEditorVisible(): boolean
  onSilentSync(snapshot: ConfigSnapshot, providers: ConfigProvider[], changed: boolean): void
  onLoaded(snapshot: ConfigSnapshot, providers: ConfigProvider[], afterPaint: (fn: () => void) => void): void
  setError(error: unknown): void
  tr: Translator
}): Promise<void> {
  const realBrowser =
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    typeof navigator === 'object' &&
    !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
    document.visibilityState !== 'hidden' &&
    /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
  if (!realBrowser && !params.silent && params.isCurrent() && params.getLoadPhase() !== 'loading')
    params.setLoadPhase('loading')
  const currentState = params.getCurrent()
  const previousSig = params.silent
    ? buildConfigSnapshotSignature(currentState.configuration, currentState.providers)
    : ''
  try {
    if (realBrowser) {
      await waitForSettingsFrame()
      if (!params.isCurrent()) return
    }
    const bundlePromise = loadConfigurationBundle(params.client, params.tr)
    let settled = false
    void bundlePromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await waitForSettingsFrame()
    if (!params.isCurrent()) return
    if (realBrowser && !settled && !params.silent && params.getLoadPhase() !== 'loading')
      params.setLoadPhase('loading')
    const { snapshot, providers: nextProviders } = await bundlePromise
    if (!params.isCurrent()) return
    const nextSig = params.silent ? buildConfigSnapshotSignature(snapshot, nextProviders) : ''
    if (params.silent) {
      if (previousSig && previousSig === nextSig) {
        params.onSilentSync(snapshot, nextProviders, false)
        return
      }
      if (params.isEditorVisible()) {
        params.onSilentSync(snapshot, nextProviders, true)
        return
      }
    }
    const deferred: Array<() => void> = []
    params.onLoaded(snapshot, nextProviders, (fn) => deferred.push(fn))
    if (deferred.length) {
      await waitForSettingsFrame()
      if (!params.isCurrent()) return
      for (const fn of deferred) fn()
    }
  } catch (error) {
    if (params.isCurrent() && !params.silent) {
      params.setError(error)
      params.setLoadPhase('error')
    }
  }
}

/** Wires provider and auth-method selects, keeping unsaved keys across new-account provider switches without auto-probing. */
export function bindProviderAndAuthSelects(params: {
  ui: Pick<SettingsElements, 'provider' | 'authMethod' | 'authMethodField' | 'baseUrl' | 'apiKey'>
  getProviders(): readonly ConfigProvider[]
  getProviderId(): string
  isPreservingKey(): boolean
  hasSelectedAccount(): boolean
  isCompatible(): boolean
  isOAuth(): boolean
  clearOAuth(): void
  clearPreferredModelHint(): void
  onResetFlags(next: { activePresetKey: string; keyAuthorized?: boolean }): void
  suggestLabel(label: string): void
  resetCompatibleAndInputs(): void
  renderKeyHint(): void
  resetTest(): void
  tr: Translator
}): void {
  params.ui.provider.addEventListener('change', () => {
    params.clearOAuth()
    const preserving = params.isPreservingKey()
    const manualKeptKey =
      !preserving && !params.hasSelectedAccount() ? cleanApiKey(params.ui.apiKey.value) : ''
    if (!preserving && !manualKeptKey) params.clearPreferredModelHint()
    const selected = params.getProviders().find((provider) => provider.id === params.getProviderId())
    params.suggestLabel(selected?.label ?? '')
    params.ui.baseUrl.value = params.isCompatible() ? '' : (selected?.baseUrl ?? '')
    params.resetCompatibleAndInputs()
    syncAuthMethodSelect(
      params.ui,
      selected,
      params.ui.provider.value.endsWith(':oauth') ? 'oauth' : undefined,
      params.tr,
    )
    if (manualKeptKey && !params.isOAuth()) {
      params.ui.apiKey.value = manualKeptKey
      params.onResetFlags({ activePresetKey: '', keyAuthorized: false })
    } else if (!preserving) {
      params.ui.apiKey.value = ''
      params.onResetFlags({ activePresetKey: '', keyAuthorized: true })
    } else {
      params.onResetFlags({ activePresetKey: '' })
    }
    params.renderKeyHint()
    params.resetTest()
  })
  params.ui.authMethod.addEventListener('change', () => {
    params.clearOAuth()
    const selected = params.getProviders().find((provider) => provider.id === params.getProviderId())
    if (selected) params.ui.provider.value = providerValue(selected, params.ui.authMethod.value)
    if (selected && params.isOAuth()) params.ui.baseUrl.value = selected.baseUrl
    params.ui.apiKey.value = ''
    params.onResetFlags({ activePresetKey: '', keyAuthorized: true })
    params.renderKeyHint()
    params.resetTest()
  })
}

/** Synchronizes account controls and (when visible) the editor subpanels, returning whether the relay guide is active. */
export function syncSettingsControlsAndEditor(params: {
  ui: SettingsElements
  accountName: HTMLInputElement | undefined
  accountBody: HTMLElement | null | undefined
  connected: boolean
  busy: boolean
  oauthSelected: boolean
  oauthActive: boolean
  endpointValid: boolean
  isCompatible: boolean
  syncEditor: boolean
  providerId: string
  providers: readonly ConfigProvider[]
  loadPhase: string
  accountStep: 'provider' | 'connection'
  hasSelectedAccount: boolean
  inline: boolean
  modelReady: boolean
  manager: boolean
  adding: boolean
  tested: ConfigTestResult | undefined
  chosenModel: ConfigModel | undefined
  lastTestAuthFailed: boolean
  savedProvider: SavedProviderSummary | undefined
  catalogueKnown: boolean
  timeouts: { connectTimeoutMs?: number; requestTimeoutMs?: number }
  compatibleShow(visible: boolean, disabled: boolean, endpointValid: boolean): void
  renderModelInputs(model: ConfigModel | undefined, disabled: boolean): void
  relayGuide: ReturnType<typeof accountRelayGuide>
  onSwitchRelay(target: RelaySwitchTarget, detection: RelayKeyDetection): void
  form: ReturnType<typeof accountForm>
  syncProviderPicker(): void
  tr: Translator
}): boolean {
  if (params.syncEditor)
    params.compatibleShow(
      !params.manager && params.isCompatible && !params.oauthSelected && params.accountStep === 'connection',
      !params.connected || params.busy,
      params.endpointValid,
    )
  syncAccountControlState({
    ui: params.ui,
    accountName: params.accountName,
    accountBody: params.accountBody,
    connected: params.connected,
    busy: params.busy,
    oauthSelected: params.oauthSelected,
    oauthActive: params.oauthActive,
    endpointValid: params.endpointValid,
    providerId: params.providerId,
    loadPhase: params.loadPhase,
    accountStep: params.accountStep,
    hasSelectedAccount: params.hasSelectedAccount,
    modelReady: params.modelReady,
    manager: params.manager,
    adding: params.adding,
    tested: params.tested,
    tr: params.tr,
  })
  if (!params.syncEditor) return false
  if (!params.manager)
    params.renderModelInputs(params.chosenModel, !params.connected || params.busy || params.oauthActive)
  const currentProvider = params.providers.find((row) => row.id === params.providerId)
  const relayGuideActive = Boolean(
    params.relayGuide.sync({
      provider: currentProvider,
      providers: params.providers,
      apiKey: params.ui.apiKey.value,
      authFailed: params.lastTestAuthFailed,
      oauth: params.oauthSelected,
      disabled: !params.connected || params.busy || params.hasSelectedAccount,
      step: params.accountStep,
      onSwitch: params.onSwitchRelay,
    }),
  )
  renderAccountKeyHint(
    params.ui,
    params.savedProvider,
    params.providerId,
    params.connected,
    params.oauthSelected,
    relayGuideActive,
  )
  params.form.sync({
    step: params.accountStep,
    editing: params.hasSelectedAccount,
    inline: params.inline,
    provider: currentProvider,
    oauth: params.oauthSelected,
    tested: params.tested,
    catalogue: params.catalogueKnown,
    manager: params.manager,
    endpointValid: params.endpointValid,
    relayGuideActive,
    timeouts: params.timeouts,
  })
  params.syncProviderPicker()
  return relayGuideActive
}

/** Renders the chat accounts list and auxiliary model panels with cache-key deduplication. */
export function syncSettingsAccountList(params: {
  configuration: ConfigSnapshot | undefined
  accounts: readonly ConfigAccount[]
  providers: readonly ConfigProvider[]
  loadPhase: 'idle' | 'loading' | 'ready' | 'empty' | 'error'
  connected: boolean
  busy: boolean
  editingId: string | undefined
  removingId: string | undefined
  force: boolean
  retryButton: HTMLButtonElement | undefined
  setLoadPhase(next: 'ready' | 'empty'): void
  renderAuxiliaryPanels(
    configuration: ConfigSnapshot | undefined,
    canSave: boolean,
    editingId: string | undefined,
    localeKey?: string,
  ): void
  renderAccountList(props: SettingsAccountsProps, cacheKey?: string): void
  onWelcomePick(id: string, preset?: RelayPreset): void
  onClose(): void
  onEdit(id: string): void
  onSelectPrimaryModel?(row: ConfigAccount, modelId: string): void
  onAction(row: ConfigAccount, action: ConfigAccountInput['action']): void
  onCancelRemove(): void
  tr: Translator
}): void {
  const lang = document.documentElement.lang || 'en'
  let phase = params.loadPhase
  if (phase === 'ready' || phase === 'empty') {
    phase = params.accounts.length ? 'ready' : 'empty'
    params.setLoadPhase(phase)
  }
  const unverified = unverifiedAccountIds(params.accounts)
  const disabled = !params.connected || phase === 'loading' || params.busy
  const cacheKey = params.force
    ? undefined
    : buildAccountListCacheKey({
        configuration: params.configuration,
        loadPhase: phase,
        disabled,
        editingId: params.editingId,
        removingId: params.removingId,
        providers: params.providers,
        accounts: params.accounts,
        unverified,
        lang,
      })
  params.renderAccountList(
    {
      accounts: params.accounts,
      phase,
      unverifiedAccountIds: unverified,
      ...accountWelcome(params.providers, params.tr, params.onWelcomePick, params.onClose),
      onRetry: () => params.retryButton?.click(),
      defaultAccountId: params.configuration?.defaultAccountId,
      disabled,
      editingId: params.editingId,
      removingId: params.removingId,
      t: params.tr,
      onEdit: params.onEdit,
      ...(params.onSelectPrimaryModel ? { onSelectPrimaryModel: params.onSelectPrimaryModel } : {}),
      onAction: params.onAction,
      onCancelRemove: params.onCancelRemove,
    },
    cacheKey,
  )
  if (params.configuration !== undefined)
    params.renderAuxiliaryPanels(
      params.configuration,
      params.connected && !params.busy,
      params.editingId,
      lang,
    )
}

/** Formats and routes a settings error to its field or the app-level error sink without leaking secrets. */
export function reportSettingsError(params: {
  error: unknown
  notify: boolean
  secret: string
  formError(error: unknown, message: string): boolean
  say(text: string): void
  onError(error: unknown): void
  tr: Translator
}): void {
  const cleaned = cleanApiKey(params.secret)
  const translated = configurationReason(params.error, params.tr)
  const message = errorText(params.error, params.secret, params.tr)
  if (!params.formError(params.error, message)) return
  params.say('')
  if (!params.notify) return
  try {
    params.onError(params.secret || cleaned || translated ? new Error(message) : params.error)
  } catch {
    // An app-level error sink cannot break the dialog's own cleanup path.
  }
}

/** Resolves status line copy and tone for an OAuth authorization state update. */
export function oauthReadyNotice(
  modelCount: number,
  testPending: boolean,
  tr: Translator,
): { text: string; tone: '' | 'progress' | 'ok' } {
  if (modelCount) return { text: tr('settings.oauth.authorizedVerify'), tone: 'ok' }
  return testPending
    ? { text: tr('settings.oauth.awaitingAuth'), tone: 'progress' }
    : { text: tr('settings.oauth.cancelled'), tone: '' }
}

/** Coordinates saved-account row actions (default/enable/disable/remove) and primary model switches. */
export function createAccountRowMutations(ctx: {
  client: Client['config']
  canMutate(): boolean
  editorProvider(provider: string): ConfigProvider | undefined
  getConfiguration(): ConfigSnapshot | undefined
  getLifecycle(): number
  isCurrent(token: number): boolean
  getRemovingId(): string | undefined
  setRemovingId(id: string | undefined): void
  setSavePending(value: boolean): void
  updateButtons(): void
  renderAccounts(): void
  onSaved(saved: ConfigSnapshot): Promise<void>
  setRefreshError(message: string): void
  onApplied(saved: ConfigSnapshot): void
  clearApiKey(): void
  setError(error: unknown): void
  tr: Translator
}) {
  const shared = (token: number, expectedRevision: number) => ({
    client: ctx.client,
    expectedRevision,
    isCurrent: () => ctx.isCurrent(token),
    setSavePending: ctx.setSavePending,
    updateButtons: ctx.updateButtons,
    onSaved: ctx.onSaved,
    setRefreshError: ctx.setRefreshError,
    onApplied: ctx.onApplied,
    setError: ctx.setError,
    tr: ctx.tr,
  })
  return {
    async accountAction(row: ConfigAccount, action: ConfigAccountInput['action']): Promise<void> {
      const config = ctx.getConfiguration()
      if (!ctx.canMutate() || !config) return
      if (action === 'remove' && ctx.getRemovingId() !== row.accountId) {
        ctx.setRemovingId(row.accountId)
        ctx.renderAccounts()
        return
      }
      await runAccountRowAction({
        ...shared(ctx.getLifecycle(), config.revision),
        accountId: row.accountId,
        action,
        clearApiKey: ctx.clearApiKey,
      })
    },
    async selectPrimaryModel(row: ConfigAccount, model: string): Promise<void> {
      const config = ctx.getConfiguration()
      if (!ctx.canMutate() || !config) return
      await runAccountModelSwitch({
        ...shared(ctx.getLifecycle(), config.revision),
        account: row,
        model,
        editor: ctx.editorProvider(row.providerId),
      })
    },
  }
}
