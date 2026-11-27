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
import { tr } from '@agnes/web-foundation/locale-bridge'
import { renderRegion, setDisclosureOpen, setSettingsSelectOptions } from '@agnes/web-ui'
import { oauthControls } from './oauth-controls.js'
import { createAccountPickers } from './provider-picker.js'
import { compatibleModelsPanel } from './settings/account-compatible.js'
import { runAccountConnectionTest, runAccountSaveFlow } from './settings/account-controller-actions.js'
import {
  applyProviderSelectionValues,
  applyRelaySwitchValues,
  bindAccountDialogControls,
  bindSettingsDialogShellEvents,
  buildAccountListCacheKey,
  buildAccountRequest,
  buildDraftSignature,
  buildModelDraftKey,
  buildOAuthStartInput,
  createAccountListRenderer,
  createAuxiliaryPanelsRenderer,
  loadConfigurationBundle,
  syncAccountControlState,
  syncAuthMethodSelect,
} from './settings/account-controller-helpers.js'
import { accountForm, endpointHost, fieldError } from './settings/account-form.js'
import { accountModelInputs } from './settings/account-model-inputs.js'
import { accountNetworkFields } from './settings/account-network.js'
import { bindAccountPage, linkedAccountRestorer, showAccountDiscard } from './settings/account-page.js'
import { providerValue, renderAccountProviders } from './settings/account-provider-options.js'
import { accountRelayGuide } from './settings/account-relay-guide.js'
import { modelChoiceLabel } from './settings/account-save.js'
import {
  canUseSavedModelsOf,
  cleanApiKey,
  detectGatewayKeyMismatch,
  hasUnverifiedSavedChangesOf,
  isValidCompatibleEndpoint,
  modelHintForProvider,
  pickDefaultModel,
  type RelayKeyDetection,
  type RelaySwitchTarget,
  savedProviderOf,
  unverifiedAccountIds,
} from './settings/account-smart-defaults.js'
import {
  accountWelcome,
  COMPATIBLE_PROVIDER,
  defaultAccountLabel,
  providerTiles,
  type RelayPreset,
  settledTest,
  syncKeyConsole,
} from './settings/account-tiles.js'
import {
  closeSettingsDialog,
  configurationReason,
  errorText,
  focusable,
  option,
  optionalElement,
  readElements,
  renderAccountKeyHint,
  setDialogOpen,
  showSettingsDialog,
} from './settings/dialog.js'
import { reportAccountSaved } from './settings/feedback.js'
import { isSideProvider } from './settings/side-models/model.js'

export type SettingsControllerOptions = {
  client: Client
  onSaved(snapshot: ConfigSnapshot): Promise<void>
  onError(error: unknown): void
  beforeOpen?(): boolean
  /** The dialog has just opened; its host owns the URL. */
  onOpen?(): void
  /** The dialog was open and has just closed, by any route. */
  onClose?(): void
}

export type SettingsController = {
  openAccount(route?: string): Promise<void>
  open(): Promise<void>
  close(): void
  isOpen(): boolean
  refreshLocale(): void
  attachInline(host: HTMLElement): () => void
  submitInline(): Promise<boolean>
  setConnected(connected: boolean): void
}

type AsyncPhase = 'idle' | 'loading' | 'ready' | 'empty' | 'error'

/**
 * Owns only the configuration dialog. The app supplies the SDK client and decides what a saved
 * snapshot means for the current session; this controller never creates a second client or reads
 * provider credentials from another store.
 */
export function createSettingsController(options: SettingsControllerOptions): SettingsController {
  const ui = readElements()
  const form = accountForm(ui)
  const networkFields = accountNetworkFields(
    optionalElement('config-account-network', 'div') ?? null,
    tr,
    () => {
      revision += 1
      updateButtons()
    },
  )
  const providerPicker = createAccountPickers(ui)
  let connected = true
  let configuration: ConfigSnapshot | undefined
  // The model pane is independently reconcilable. Resolve its list at the point of use.
  const accountList = () => optionalElement('config-accounts', 'div')
  const renderAccountList = createAccountListRenderer()
  // The account dialog itself belongs to the stable settings shell, so an in-flight edit survives
  // a model-pane replacement.
  const accountDialog = optionalElement('account-dialog', 'dialog')
  const accountDialogTitle = optionalElement('config-detail-title', 'h3')
  const accountDialogContext = optionalElement('config-account-context', 'p')
  const accountName = optionalElement('config-account-name', 'input')
  const accountBody = accountDialog?.querySelector<HTMLElement>('.account-dialog-body')
  const chatAccounts = () => configuration?.accounts?.filter((row) => !isSideProvider(row.providerId))
  // Leaving the page by Back or the browser drops the draft, as closing the dialog did.
  const accountRestore = linkedAccountRestorer(
    ui.dialog,
    () => open(),
    chatAccounts,
    (id) => editAccount(id),
  )
  const accountPage = bindAccountPage(
    ui.dialog,
    accountBody,
    accountDialog,
    () => discardAccount(),
    accountRestore,
  )
  const advanced = optionalElement('config-account-advanced', 'div')
  let inlineHost: HTMLElement | undefined
  let accountStep: 'provider' | 'connection' = 'connection'
  const compatibleEndpointValid = (): boolean =>
    !isCompatible() || isValidCompatibleEndpoint(ui.baseUrl.value)
  const editorVisible = (): boolean =>
    !accountDialog ||
    !!inlineHost?.isConnected ||
    accountDialog.open ||
    Boolean(accountBody?.hasAttribute('data-page'))
  const resetKeyFieldUi = (): void => {
    window.dispatchEvent(new CustomEvent('agnes:account-draft-reset'))
  }
  const autoTest = settledTest(() => {
    if (
      !connected ||
      testPending ||
      savePending ||
      accountStep !== 'connection' ||
      (!ui.dialog.open && !inlineHost?.isConnected)
    )
      return
    if (isCompatible() && ui.baseUrl.value.trim() && !isValidCompatibleEndpoint(ui.baseUrl.value)) {
      setError(fieldError('baseUrl', tr('settings.config.invalidBaseUrl')), false)
      return
    }
    if (compatibleEndpointValid()) void test(true)
  })
  let draftBaseline = ''
  let accountFocusReturn: HTMLElement | null = null
  const draftSignature = () =>
    buildDraftSignature({
      ui,
      accountName: accountName?.value,
      compatibleModelIds: isCompatible() ? compatible.models().map((model) => model.id) : [],
      modelInputsSignature: modelInputs.signature(),
    })
  let editingId: string | undefined
  let removingId: string | undefined
  const selectedAccount = (): ConfigAccount | undefined =>
    chatAccounts()?.find((row) => row.accountId === editingId)
  const defaultLabel = (base: string): string =>
    defaultAccountLabel(base, configuration?.accounts?.map((row) => row.label) ?? [])
  const savedProvider = () => savedProviderOf(configuration, selectedAccount())
  let providers: ConfigProvider[] = []
  let lastTestAuthFailed = false
  let preferredModelHint: string | undefined
  let preservedDraftKey = ''
  let preservingKey = false
  let relayGuideActive = false
  const relayGuide = accountRelayGuide(() => optionalElement('config-relay-guide', 'div'))
  const modelInputs = accountModelInputs(optionalElement('config-model-inputs', 'div'), () => {
    revision += 1
    renderModelSettings()
    updateButtons()
  })
  const modelDrafts = new Map<string, ModelSettings>()
  const modelDraftKey = (modelId: string): string =>
    buildModelDraftKey(providerId(), ui.authMethod.value, ui.baseUrl.value, modelId)
  let tested: ConfigTestResult | undefined
  let testPending = false
  let savePending = false
  let loadPhase: AsyncPhase = 'idle'
  let testGeneration = 0
  let revision = 0
  let lifecycle = 0
  let opening: Promise<void> | undefined
  let focusReturn: HTMLElement | null = null
  let suggestedAccountLabel: string | undefined
  const providerId = () => ui.provider.value.split(':')[0] ?? ''
  const isCompatible = () => providerId() === COMPATIBLE_PROVIDER
  // An OpenAI-compatible account declares its models: listed ones picked, others typed by hand.
  const compatible = compatibleModelsPanel(
    optionalElement('config-compatible-models', 'div'),
    () => {
      tested = compatible.tested()
      renderModels()
    },
    () => void test(),
  )
  // A saved account has already been connected, so its models count as known even before a re-listing.
  const catalogueKnown = (): boolean =>
    isCompatible() && (compatible.hasListed() || !!selectedAccount()?.models.length)
  const canUseSavedModels = (): boolean =>
    canUseSavedModelsOf({
      account: selectedAccount(),
      tested,
      providerId: providerId(),
      authMethod: ui.authMethod.value,
      baseUrl: ui.baseUrl.value,
      apiKey: ui.apiKey.value,
    })
  const isOAuth = () => ui.authMethod.value === 'oauth'
  const hasUnverifiedSavedChanges = (): boolean =>
    hasUnverifiedSavedChangesOf({
      account: selectedAccount(),
      canUseSaved: canUseSavedModels(),
      model: ui.models.value,
      accountName: accountName?.value,
      networkChanged: selectedAccount() ? networkFields.changed(selectedAccount()!) : false,
    })

  const oauth = oauthControls(ui.oauthMount, options.client.config, {
    input: () =>
      buildOAuthStartInput({
        configuration,
        editingId,
        accountName,
        provider: providers.find((row) => row.id === providerId()),
        onSuggestLabel: (label) => {
          suggestedAccountLabel = label
        },
        tr,
      }),
    provider: () => providers.find((provider) => provider.id === providerId()),
    pending: (value) => {
      testGeneration += 1
      testPending = value
      if (value) form.clearErrors()
      updateButtons()
    },
    ready: (models) => {
      tested = models.length ? { models, verified: true } : undefined
      say(
        models.length
          ? tr('settings.oauth.authorizedVerify')
          : testPending
            ? tr('settings.oauth.awaitingAuth')
            : tr('settings.oauth.cancelled'),
        models.length ? 'ok' : testPending ? 'progress' : '',
      )
      renderModels()
      if (models.length) ui.models.focus()
    },
    error: (error) => setError(error),
  })
  const modelReadyForSave = (): boolean =>
    !!tested?.verified ||
    (isOAuth() && oauth.operation() !== undefined && ui.models.value !== '') ||
    hasUnverifiedSavedChanges()
  const current = (token: number, inputRevision?: number): boolean =>
    token === lifecycle &&
    (ui.dialog.open || !!inlineHost?.isConnected) &&
    (inputRevision === undefined || inputRevision === revision)

  /** The one status line under the key: what is happening, toned so success and waiting read apart. */
  const say = (text: string, tone: '' | 'progress' | 'ok' | 'warn' = ''): void => {
    ui.state.textContent = text
    ui.state.dataset.tone = tone
  }
  const setError = (error: unknown, notify = true): void => {
    const secret = ui.apiKey.value
    const cleaned = cleanApiKey(secret)
    const translated = configurationReason(error, tr)
    const message = errorText(error, secret, tr)
    // A field's own error is told under it; leave a verified connection status intact.
    if (!form.error(error, message)) return
    say('')
    // A test nobody asked for by hand reports on its own line only.
    if (!notify) return
    try {
      options.onError(secret || cleaned || translated ? new Error(message) : error)
    } catch {
      // An app-level error sink cannot break the dialog's own cleanup path.
    }
  }

  const setLoadPhase = (phase: AsyncPhase): void => {
    loadPhase = phase
    const currentAccountList = accountList()
    if (currentAccountList) currentAccountList.dataset.state = phase
    if (ui.retry) ui.retry.hidden = phase !== 'error'
    if (phase === 'loading') say(tr('settings.state.reading'))
    if (phase === 'error') say(tr('settings.state.readFailed'))
    updateButtons()
  }

  const updateButtons = (): void => {
    const busy = loadPhase === 'loading' || testPending || savePending
    const oauthSelected = isOAuth()
    const endpointValid = compatibleEndpointValid()
    const syncEditor = editorVisible()
    renderAccounts()
    oauth.visible(oauthSelected)
    oauth.disabled(!connected || busy)
    networkFields.disabled(!connected || busy)
    if (syncEditor)
      compatible.show(
        isCompatible() && !oauthSelected && accountStep === 'connection',
        !connected || busy,
        endpointValid,
      )
    syncAccountControlState({
      ui,
      accountName,
      accountBody,
      connected,
      busy,
      oauthSelected,
      oauthActive: oauth.operation() !== undefined,
      endpointValid,
      providerId: providerId(),
      loadPhase,
      accountStep,
      hasSelectedAccount: selectedAccount() !== undefined,
      modelReady: modelReadyForSave(),
      tested,
      tr,
    })
    if (!syncEditor) return
    modelInputs.render(chosenModel(), !connected || busy || !!oauth.operation())
    const currentProvider = providers.find((row) => row.id === providerId())
    relayGuideActive = Boolean(
      relayGuide.sync({
        provider: currentProvider,
        providers,
        apiKey: ui.apiKey.value,
        authFailed: lastTestAuthFailed,
        oauth: oauthSelected,
        disabled: !connected || busy || !!selectedAccount(),
        step: accountStep,
        onSwitch: switchToRelay,
      }),
    )
    renderAccountKeyHint(ui, savedProvider(), providerId(), connected, oauthSelected, relayGuideActive)
    form.sync({
      step: accountStep,
      editing: !!selectedAccount(),
      inline: !!inlineHost,
      provider: currentProvider,
      oauth: oauthSelected,
      tested,
      catalogue: catalogueKnown(),
      endpointValid,
      relayGuideActive,
      timeouts: networkFields.values(),
    })
    providerPicker.sync()
  }

  const renderModels = (models: readonly ConfigModel[] = tested?.models ?? []): void => {
    const previousModel = ui.models.value
    setSettingsSelectOptions(ui.models, [
      option(modelChoiceLabel(models.length, catalogueKnown()), ''),
      ...models.map((model) => option(model.name.trim() || model.id, model.id)),
    ])
    ui.models.value = pickDefaultModel(models, {
      previous: previousModel,
      saved: savedProvider()?.model,
      preferredHint: preferredModelHint,
    })
    renderModelSettings()
    updateButtons()
  }

  const chosenModel = () => tested?.models.find((entry) => entry.id === ui.models.value)
  const readModelSettings = (): ModelSettings => form.readModelSettings(chosenModel())
  const renderModelSettings = (): void => {
    if (editorVisible())
      modelInputs.render(chosenModel(), !connected || testPending || savePending || !!oauth.operation())
    form.renderModelSettings(
      chosenModel(),
      modelDrafts.get(modelDraftKey(ui.models.value)) ??
        selectedAccount()?.models.find((entry) => entry.id === ui.models.value)?.defaultSettings ??
        chosenModel()?.defaultSettings ??
        {},
    )
  }

  const renderKeyHint = (): void => {
    renderAccountKeyHint(ui, savedProvider(), providerId(), connected, isOAuth(), relayGuideActive)
    syncKeyConsole(providerId(), ui.baseUrl.value)
  }

  const renderProviders = (): void => {
    renderAccountProviders(ui, providers, savedProvider()?.id)
    const selected = providers.find((provider) => provider.id === providerId())
    const saved = savedProvider()
    const savedAuth = saved && 'authType' in saved ? saved.authType : undefined
    syncAuthMethodSelect(ui, selected, savedAuth, tr)
    if (selected) ui.provider.value = providerValue(selected, ui.authMethod.value)
    networkFields.load(selectedAccount())
    ui.baseUrl.value = savedProvider()?.baseUrl ?? selected?.baseUrl ?? ''
    // A saved credential is represented only by credentialConfigured. It is never read back here.
    ui.apiKey.value = ''
    renderKeyHint()
  }

  const resetTest = (clearError = true): void => {
    revision += 1
    testGeneration += 1
    testPending = false
    autoTest.cancel()
    const retest = !!tested?.verified
    const saved = selectedAccount()
    tested = isCompatible()
      ? compatible.tested()
      : saved?.models.length
        ? { models: saved.models, verified: false }
        : undefined
    ui.models.value = ''
    renderModels()
    if (clearError) form.clearErrors()
    // Only a connection that had passed needs telling that its result no longer holds.
    say(
      retest
        ? tr('settings.state.connectionChanged')
        : !saved && !ui.apiKey.value.trim() && !isOAuth()
          ? tr('settings.state.notConfigured')
          : '',
      retest ? 'warn' : '',
    )
  }
  /** A changed key is tested once typing settles, at once after a paste; an emptied field tests nothing. */
  const connectionChanged = (delay: number): void => {
    resetTest()
    renderKeyHint()
    const key = cleanApiKey(ui.apiKey.value)
    const relayMismatch = !isOAuth() && detectGatewayKeyMismatch(providerId(), key)
    const compatibleHasUrl = isCompatible() && ui.baseUrl.value.trim().length > 0
    const ready = isCompatible() ? compatibleHasUrl : Boolean(key)
    if (!isOAuth() && ready && accountStep === 'connection' && !relayMismatch) autoTest.schedule(delay)
  }

  const input = () =>
    buildAccountRequest({
      providerId: providerId(),
      providers,
      baseUrlRaw: ui.baseUrl.value,
      apiKeyRaw: ui.apiKey.value,
      editingId,
      account: selectedAccount(),
      isCompatible: isCompatible(),
      isOAuth: isOAuth(),
      tr,
    })

  const close = (): void => {
    if (ui.dialog.hasAttribute('data-closing')) return
    const wasOpen = ui.dialog.open
    oauth.clear()
    testPending = false
    lastTestAuthFailed = false
    preferredModelHint = undefined
    preservedDraftKey = ''
    resetKeyFieldUi()
    closeAccountDialog()
    lifecycle += 1
    revision += 1
    opening = undefined
    tested = undefined
    loadPhase = 'idle'
    const currentAccountList = accountList()
    if (currentAccountList) currentAccountList.dataset.state = 'idle'
    if (ui.retry) ui.retry.hidden = true
    ui.apiKey.value = ''
    closeSettingsDialog(ui.dialog, () => {
      if (focusReturn?.isConnected) focusReturn.focus({ preventScroll: true })
      focusReturn = null
    })
    if (wasOpen) options.onClose?.()
    updateButtons()
  }

  const load = async (token: number): Promise<void> => {
    if (current(token) && loadPhase !== 'loading') setLoadPhase('loading')
    try {
      const { snapshot, providers: nextProviders } = await loadConfigurationBundle(options.client.config, tr)
      if (!current(token)) return
      configuration = snapshot
      editingId = snapshot.defaultAccountId ?? chatAccounts()?.[0]?.accountId
      if (snapshot.accounts && !editingId) editingId = `acct-${crypto.randomUUID()}`
      if (accountName) accountName.value = selectedAccount()?.label ?? ''
      removingId = undefined
      providers = nextProviders
      tested = undefined
      form.clearErrors()
      say('')
      renderProviders()
      loadPhase = chatAccounts()?.length ? 'ready' : 'empty'
      const currentAccountList = accountList()
      if (currentAccountList) currentAccountList.dataset.state = loadPhase
      if (ui.retry) ui.retry.hidden = true
      renderModels()
    } catch (error) {
      if (current(token)) {
        setError(error)
        setLoadPhase('error')
      }
    }
  }

  const test = async (automatic = false): Promise<void> => {
    if (!connected || testPending || savePending) return
    const token = lifecycle
    const inputRevision = revision
    const generation = ++testGeneration
    await runAccountConnectionTest({
      automatic,
      client: options.client.config,
      isOAuth: isOAuth(),
      isCompatible: isCompatible(),
      oauthOperationId: isOAuth() ? oauth.operation() : undefined,
      selectedModel: ui.models.value,
      baseUrl: ui.baseUrl.value,
      credentialConfigured: Boolean(savedProvider()?.credentialConfigured),
      readRequest: input,
      ownsTest: () => current(token, inputRevision) && generation === testGeneration,
      getTested: () => tested,
      setTested: (next) => {
        tested = next
      },
      setTestPending: (value) => {
        testPending = value
      },
      setLastAuthFailed: (value) => {
        lastTestAuthFailed = value
      },
      onCompatibleListed: (result) => {
        compatible.listed(result)
        return compatible.tested()
      },
      getCompatibleTested: () => compatible.tested(),
      clearErrors: () => form.clearErrors(),
      say,
      setError,
      renderModels,
      updateButtons,
      tr,
    })
  }

  const save = async (): Promise<void> => {
    if (
      !connected ||
      testPending ||
      savePending ||
      !compatibleEndpointValid() ||
      !tested?.models.length ||
      !modelReadyForSave() ||
      !ui.models.value
    )
      return
    const token = lifecycle
    const inputRevision = revision
    await runAccountSaveFlow({
      client: options.client.config,
      oauthOperationId: oauth.operation(),
      modelId: ui.models.value,
      verifiedByProbe: isCompatible() ? compatible.hasVerifiedProbe() : true,
      isCompatible: isCompatible(),
      editingId,
      expectedRevision: configuration?.revision,
      accountName,
      hasModelSettingsControls: Boolean(ui.thinking || ui.contextWindow),
      readRequest: input,
      readTimeouts: () => networkFields.read(),
      readModelSettings,
      readCompatibleModels: () =>
        modelInputs.models(compatible.models((id) => modelDrafts.get(modelDraftKey(id)))),
      readDeclaredModels: () => modelInputs.declarations(tested?.models ?? []),
      isCurrent: (strict = false) => current(token, strict ? inputRevision : undefined),
      hasFormError: () => form.hasError(),
      clearErrors: () => form.clearErrors(),
      setSavePending: (value) => {
        savePending = value
      },
      say,
      setError,
      setRefreshError: (message) => {
        ui.error.textContent = message
      },
      clearApiKey: () => {
        ui.apiKey.value = ''
      },
      onCommitted: (saved) => {
        configuration = saved
        tested = undefined
        preservedDraftKey = ''
        oauth.clear()
        resetKeyFieldUi()
        ui.state.textContent = ''
      },
      onSaved: options.onSaved,
      onError: options.onError,
      onFinishSuccess: () => {
        closeAccountDialog()
        renderAccounts()
      },
      updateButtons,
      tr,
    })
  }

  const verifyAndSave = async (): Promise<boolean> => {
    if (!connected || testPending || savePending || loadPhase === 'loading' || loadPhase === 'error')
      return false
    if (!compatibleEndpointValid()) {
      try {
        input()
      } catch (error) {
        setError(error)
      }
      return false
    }
    const token = lifecycle
    const inputRevision = revision
    if (!modelReadyForSave() || !tested?.models.length || !ui.models.value) await test()
    if (
      !current(token, inputRevision) ||
      !compatibleEndpointValid() ||
      !modelReadyForSave() ||
      !ui.models.value
    )
      return false
    const previous = configuration?.revision
    await save()
    return configuration?.revision !== previous && !form.hasError()
  }
  const switchToRelay = (target: RelaySwitchTarget, detection: RelayKeyDetection) => {
    const preservedKey = cleanApiKey(ui.apiKey.value)
    preferredModelHint = detection.preferredModelHint
    preservedDraftKey = ''
    lastTestAuthFailed = false
    applyRelaySwitchValues({
      ui,
      providerId: target.providerId,
      baseUrl: target.baseUrl,
      preservedKey,
      setPreserving: (value) => {
        preservingKey = value
      },
    })
    suggestLabel(tr(target.accountLabelKey))
    renderKeyHint()
    updateButtons()
    if (target.autoTest && preservedKey) {
      say(tr('accounts.relayGuide.switched', { target: tr(target.accountLabelKey) }), 'progress')
      void test(true)
    } else {
      say(tr('accounts.relayGuide.switchedCustom'), '')
      ui.baseUrl.focus()
    }
  }
  const selectProvider = (id: string, preset?: RelayPreset) => {
    const keptKey = !selectedAccount() ? preservedDraftKey : ''
    preservedDraftKey = ''
    if (!keptKey) preferredModelHint = undefined
    lastTestAuthFailed = false
    applyProviderSelectionValues({
      ui,
      id,
      preset,
      keptKey,
      isOAuth,
      suggestLabel,
      setPreserving: (value) => {
        preservingKey = value
      },
    })
    accountStep = 'connection'
    renderKeyHint()
    updateButtons()
    if (keptKey && !isOAuth() && compatibleEndpointValid()) {
      const relayMismatch = detectGatewayKeyMismatch(providerId(), keptKey)
      if (!relayMismatch) void test(true)
    }
    if (isCompatible() && !preset) ui.baseUrl.focus()
    else if (!isOAuth()) ui.apiKey.focus()
  }
  /** A name the person has not typed follows the choice: the preset, else the endpoint's host. */
  const suggestLabel = (base: string) => {
    if (!accountName || !suggestedAccountLabel || accountName.value !== suggestedAccountLabel) return
    accountName.value = defaultLabel(base)
    suggestedAccountLabel = accountName.value
  }
  const renderProviderChoices = () => {
    const host = optionalElement('config-provider-choices', 'div')
    if (host) renderRegion(host, providerTiles(providers, tr, selectProvider))
  }

  const editAccount = (id?: string): void => {
    if (savePending || testPending) return
    modelDrafts.clear()
    modelInputs.reset()
    lastTestAuthFailed = false
    preferredModelHint = undefined
    preservedDraftKey = ''
    resetKeyFieldUi()
    editingId = id ?? `acct-${crypto.randomUUID()}`
    suggestedAccountLabel = undefined
    removingId = undefined
    if (accountName) accountName.value = selectedAccount()?.label ?? ''
    renderProviders()
    compatible.reset(selectedAccount()?.models ?? [])
    if (accountName && !id) {
      accountName.value = defaultLabel(providers.find((p) => p.id === providerId())?.label ?? '')
      suggestedAccountLabel = accountName.value
    }
    accountStep = id || inlineHost ? 'connection' : 'provider'
    if (advanced) setDisclosureOpen(advanced, false)
    renderProviderChoices()
    if (!inlineHost) openAccountDialog()
    resetTest()
    say('')
    if (accountDialogTitle)
      accountDialogTitle.textContent = id
        ? tr('settings.account.detailsTitle')
        : tr('settings.account.addTitle')
    if (accountDialogContext) accountDialogContext.textContent = id ? tr('settings.account.editContext') : ''
    showAccountDiscard(false)
    draftBaseline = draftSignature()
  }

  /** Open an account page when settings provides one; otherwise use its dialog, falling back to open when showModal is unavailable. */
  const openAccountDialog = (): void => {
    if (!accountDialog || accountPage.open(!selectedAccount(), editingId)) return
    setDialogOpen(accountDialog, true)
    accountFocusReturn = focusable(document.activeElement) ? document.activeElement : null
    ui.provider.focus()
  }

  const closeAccountDialog = (): void => {
    autoTest.cancel()
    providerPicker.close()
    if (oauth.operation() || (testPending && isOAuth())) oauth.clear()
    // Closing this draft invalidates API-key tests as well as OAuth. The settings shell can
    // remain open, so its lifecycle alone cannot reject a late response (which may echo a key).
    revision += 1
    testGeneration += 1
    testPending = false
    updateButtons()
    if (!accountPage.leave() && accountDialog) setDialogOpen(accountDialog, false)
  }
  const accountAction = async (row: ConfigAccount, action: ConfigAccountInput['action']): Promise<void> => {
    if (!connected || savePending || testPending || !configuration) return
    if (action === 'remove' && removingId !== row.accountId) {
      removingId = row.accountId
      renderAccounts()
      return
    }
    const token = lifecycle
    savePending = true
    ui.apiKey.value = ''
    updateButtons()
    try {
      const saved = await options.client.config.account({
        accountId: row.accountId,
        action,
        expectedRevision: configuration.revision,
      })
      reportAccountSaved(saved.effect)
      try {
        await options.onSaved(saved)
      } catch {
        if (current(token)) ui.error.textContent = tr('settings.saved.refreshFailed')
      }
      if (!current(token)) return
      configuration = saved
      removingId = undefined
      if (!selectedAccount()) editingId = saved.defaultAccountId ?? chatAccounts()?.[0]?.accountId
      if (!editingId) editingId = `acct-${crypto.randomUUID()}`
      if (accountName) accountName.value = selectedAccount()?.label ?? ''
      renderProviders()
      resetTest()
      renderAccounts()
      ui.state.textContent = ''
    } catch (error) {
      if (current(token)) setError(error)
    } finally {
      savePending = false
      if (current(token)) updateButtons()
    }
  }
  const renderAuxiliaryPanels = createAuxiliaryPanelsRenderer({
    client: options.client.config,
    tr,
    onSaved: async (saved) => {
      await options.onSaved(saved)
      configuration = saved
      renderAccounts()
    },
  })
  const renderAccounts = (force = false): void => {
    const lang = document.documentElement.lang || 'en'
    renderAuxiliaryPanels(configuration, connected && !savePending && !testPending, editingId, lang)
    const accounts = chatAccounts() ?? []
    if (loadPhase === 'ready' || loadPhase === 'empty') loadPhase = accounts.length ? 'ready' : 'empty'
    const unverified = unverifiedAccountIds(accounts.map((row) => row.accountId))
    const disabled = !connected || loadPhase === 'loading' || testPending || savePending
    const cacheKey = force
      ? undefined
      : buildAccountListCacheKey({
          configuration,
          loadPhase,
          disabled,
          editingId,
          removingId,
          providers,
          accounts,
          unverified,
          lang,
        })
    renderAccountList(
      {
        accounts,
        phase: loadPhase,
        unverifiedAccountIds: unverified,
        ...accountWelcome(providers, tr, () => editAccount(), selectProvider, close),
        onRetry: () => ui.retry?.click(),
        defaultAccountId: configuration?.defaultAccountId,
        disabled,
        editingId,
        removingId,
        t: tr,
        onEdit: editAccount,
        onAction: (row, action) => void accountAction(row, action),
        onCancelRemove: () => {
          removingId = undefined
          renderAccounts()
        },
      },
      cacheKey,
    )
  }
  const discardAccount = () => {
    preservedDraftKey = ''
    resetKeyFieldUi()
    showAccountDiscard(false)
    ui.apiKey.value = ''
    closeAccountDialog()
    if (accountFocusReturn?.isConnected) accountFocusReturn.focus()
  }
  const requestCloseAccount = () => {
    if (draftSignature() !== draftBaseline) {
      showAccountDiscard(true)
      return
    }
    discardAccount()
  }
  bindAccountDialogControls({
    accountDialog,
    onKeep: () => {
      showAccountDiscard(false)
      ui.apiKey.focus()
    },
    onDiscard: discardAccount,
    onRequestClose: requestCloseAccount,
    onBack: () => {
      if (testPending || savePending) return
      autoTest.cancel()
      revision += 1
      testGeneration += 1
      testPending = false
      preservedDraftKey = !selectedAccount() ? cleanApiKey(ui.apiKey.value) : ''
      if (preservedDraftKey && !preferredModelHint) preferredModelHint = modelHintForProvider(providerId())
      accountStep = 'provider'
      updateButtons()
    },
  })
  ui.provider.addEventListener('change', () => {
    oauth.clear()
    if (!preservingKey) preferredModelHint = undefined
    lastTestAuthFailed = false
    const selected = providers.find((provider) => provider.id === providerId())
    suggestLabel(selected?.label ?? '')
    // A compatible endpoint's registry address is a stand-in; the person gives the real one.
    ui.baseUrl.value = isCompatible() ? '' : (selected?.baseUrl ?? '')
    if (!preservingKey) ui.apiKey.value = ''
    compatible.reset([])
    modelInputs.reset()
    syncAuthMethodSelect(ui, selected, ui.provider.value.endsWith(':oauth') ? 'oauth' : undefined, tr)
    renderKeyHint()
    resetTest()
    updateButtons()
  })
  ui.authMethod.addEventListener('change', () => {
    oauth.clear()
    lastTestAuthFailed = false
    const selected = providers.find((provider) => provider.id === providerId())
    if (selected) ui.provider.value = providerValue(selected, ui.authMethod.value)
    if (selected && isOAuth()) ui.baseUrl.value = selected.baseUrl
    ui.apiKey.value = ''
    renderKeyHint()
    resetTest()
    updateButtons()
  })
  bindSettingsDialogShellEvents({
    ui,
    accountName,
    onAccountNameInput: updateButtons,
    onBaseUrlInput: () => {
      lastTestAuthFailed = false
      if (isCompatible()) {
        compatible.clearListed()
        const rawUrl = ui.baseUrl.value.trim()
        if (!rawUrl || isValidCompatibleEndpoint(rawUrl))
          suggestLabel(endpointHost(rawUrl) || tr('accounts.compatibleName'))
      }
      connectionChanged(1000)
    },
    onApiKeyChanged: (delay) => {
      lastTestAuthFailed = false
      if (isCompatible()) compatible.clearProbeVerification()
      connectionChanged(delay)
    },
    onApiKeyCleaned: updateButtons,
    onApiKeySubmit: () => {
      if (inlineHost) document.querySelector<HTMLButtonElement>('[data-testid="first-run-next"]')?.click()
      else void verifyAndSave()
    },
    onModelSettingChange: () => {
      try {
        modelDrafts.set(modelDraftKey(ui.models.value), readModelSettings())
        form.clearErrors()
      } catch (error) {
        setError(error)
      }
    },
    onModelChange: () => {
      renderModelSettings()
      if (isOAuth() && !oauth.operation() && tested) tested = { ...tested, verified: false }
      updateButtons()
    },
    onTestClick: () => void test(),
    onFormSubmit: () => {
      if (accountStep === 'provider') {
        accountStep = 'connection'
        updateButtons()
        ui.apiKey.focus()
      } else void verifyAndSave()
    },
    onClose: () => close(),
    onAddAccount: () => editAccount(),
    onRetry: () => {
      if ((!ui.dialog.open && !inlineHost) || opening || !connected) return
      const token = ++lifecycle
      const pending = load(token)
        .then(() => {
          if (inlineHost && current(token) && loadPhase !== 'error') editAccount()
        })
        .finally(() => {
          if (opening === pending) opening = undefined
        })
      opening = pending
    },
  })
  updateButtons()

  const open = (): Promise<void> => {
    if (
      options.beforeOpen?.() ||
      (opening && ui.dialog.open) ||
      !ui.dialog.isConnected ||
      !ui.models.isConnected
    )
      return opening ?? Promise.resolve()
    if (!ui.dialog.open) {
      const active = document.activeElement
      focusReturn = focusable(active) ? active : null
    }
    const token = ++lifecycle
    tested = undefined
    showSettingsDialog(ui.dialog, options.onOpen)
    setLoadPhase('loading')
    const work = connected
      ? load(token)
      : Promise.resolve().then(() => {
          if (current(token)) {
            setError(new Error(tr('settings.state.offline')))
            setLoadPhase('error')
          }
        })
    const pending = work.finally(() => {
      if (opening === pending) opening = undefined
    })
    opening = pending
    return pending
  }

  const setConnected = (value: boolean): void => {
    if (connected === value) {
      updateButtons()
      return
    }
    connected = value
    if (!value) {
      oauth.clear()
      testPending = false
    }
    lifecycle += 1
    resetTest(false)
    if (!connected) {
      // Allow a reconnect to start a fresh load even if the old network request never settles.
      opening = undefined
      ui.apiKey.value = ''
      say(tr('settings.state.disconnected'))
      setLoadPhase('error')
    }
    renderKeyHint()
    updateButtons()
    if (connected && !opening) {
      if (inlineHost) {
        const token = ++lifecycle
        void load(token).then(() => {
          if (current(token) && loadPhase !== 'error') editAccount()
        })
      } else if (ui.dialog.open) void open()
    }
  }

  return {
    attachInline(host) {
      if (!accountBody || !accountDialog) return () => {}
      close()
      inlineHost = host
      host.append(accountBody)
      accountBody.dataset.inline = 'true'
      accountStep = 'connection'
      const token = ++lifecycle
      void load(token).then(() => {
        if (current(token) && loadPhase !== 'error') editAccount()
      })
      return () => {
        if (inlineHost !== host) return
        accountDialog.append(accountBody)
        delete accountBody.dataset.inline
        inlineHost = undefined
        close()
      }
    },
    isOpen: () => ui.dialog.open && !ui.dialog.hasAttribute('data-closing'),
    submitInline: verifyAndSave,
    open,
    openAccount: accountRestore.openRoute,
    close,
    refreshLocale: () => {
      renderAccounts(true)
      networkFields.render()
    },
    setConnected,
  }
}
