import type {
  ConfigAccount,
  ConfigModel,
  ConfigProvider,
  ConfigSnapshot,
  ConfigTestResult,
  ModelSettings,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { setDisclosureOpen, setSettingsSelectOptions } from '@agnes/web-ui'
import { oauthControls } from './oauth-controls.js'
import { createAccountPickers } from './provider-picker.js'
import { compatibleModelsPanel } from './settings/account-compatible.js'
import {
  bindProviderAndAuthSelects,
  createAccountRowMutations,
  oauthReadyNotice,
  reportSettingsError,
  runAccountConnectionTest,
  runAccountSaveFlow,
  runConfigurationLoad,
  runVerifyAndSave,
  syncSettingsAccountList,
  syncSettingsControlsAndEditor,
} from './settings/account-controller-actions.js'
import {
  bindAccountDialogControls,
  bindSettingsDialogShellEvents,
  buildAccountRequest,
  buildModelDraftKey,
  buildOAuthStartInput,
  createAccountListRenderer,
  createAuxiliaryPanelsRenderer,
  resetTestNotice,
  resolveListEditingId,
  syncAccountDialogCopy,
  syncProviderFormFields,
} from './settings/account-controller-helpers.js'
import { accountForm, endpointHost, fieldError } from './settings/account-form.js'
import { accountModelInputs } from './settings/account-model-inputs.js'
import { accountNetworkFields } from './settings/account-network.js'
import {
  bindAccountPage,
  createAccountDraftGuard,
  linkedAccountRestorer,
  type PreservedConnectionSnapshot,
  showAccountDiscard,
} from './settings/account-page.js'
import { accountRelayGuide } from './settings/account-relay-guide.js'
import { modelChoiceLabel } from './settings/account-save.js'
import { createAccountSelectionActions, type WelcomeProviderChoice } from './settings/account-selection.js'
import * as smart from './settings/account-smart-defaults.js'
import {
  COMPATIBLE_PROVIDER,
  createProviderChoicesRenderer,
  defaultAccountLabel,
  settledTest,
  syncKeyConsole,
} from './settings/account-tiles.js'
import * as dlg from './settings/dialog.js'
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
  attachInline(host: HTMLElement, onState?: (state: { endpointValid: boolean }) => void): () => void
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
  const ui = dlg.readElements()
  const form = accountForm(ui)
  const networkFields = accountNetworkFields(
    dlg.optionalElement('config-account-network', 'div') ?? null,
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
  const accountList = () => dlg.optionalElement('config-accounts', 'div')
  const renderAccountList = createAccountListRenderer()
  // The account dialog itself belongs to the stable settings shell, so an in-flight edit survives
  // a model-pane replacement.
  const accountDialog = dlg.optionalElement('account-dialog', 'dialog')
  const accountDialogTitle = dlg.optionalElement('config-detail-title', 'h3')
  const accountDialogContext = dlg.optionalElement('config-account-context', 'p')
  const accountName = dlg.optionalElement('config-account-name', 'input')
  const accountBody = accountDialog?.querySelector<HTMLElement>('.account-dialog-body')
  const chatAccounts = () => configuration?.accounts?.filter((row) => !isSideProvider(row.providerId))
  const accountRestore = linkedAccountRestorer(
    ui.dialog,
    () => open(),
    chatAccounts,
    (id) => {
      const target = !id ? draftGuard.restoreTarget() : undefined
      editAccount(id, Boolean(target), target?.choice, target?.snapshot)
    },
  )
  const accountPage = bindAccountPage(
    ui.dialog,
    accountBody,
    accountDialog,
    () => leaveAccountPage(),
    accountRestore,
  )
  const advanced = dlg.optionalElement('config-account-advanced', 'div')
  let inlineHost: HTMLElement | undefined
  let inlineStateListener: ((state: { endpointValid: boolean }) => void) | undefined
  let lastInlineValid: boolean | undefined
  let accountStep: 'provider' | 'connection' = 'connection'
  const compatibleEndpointValid = (): boolean =>
    !isCompatible() || smart.isValidCompatibleEndpoint(ui.baseUrl.value)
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
    if (isCompatible() && ui.baseUrl.value.trim() && !smart.isValidCompatibleEndpoint(ui.baseUrl.value)) {
      setError(fieldError('baseUrl', tr('settings.config.invalidBaseUrl')), false)
      return
    }
    if (!keyAuth.allowed()) return
    if (compatibleEndpointValid()) void test(true)
  })
  let accountFocusReturn: HTMLElement | null = null
  let editingId: string | undefined
  let draftExpectedRevision: number | undefined
  let removingId: string | undefined
  const selectedAccount = (): ConfigAccount | undefined =>
    chatAccounts()?.find((row) => row.accountId === editingId)
  const defaultLabel = (base: string): string =>
    defaultAccountLabel(base, configuration?.accounts?.map((row) => row.label) ?? [])
  const savedProvider = () => smart.savedProviderOf(configuration, selectedAccount())
  let providers: ConfigProvider[] = []
  let lastTestAuthFailed = false
  let preferredModelHint: string | undefined
  let preservingKey = false
  let activePresetKey = ''
  let relayGuideActive = false
  const relayGuide = accountRelayGuide(() => dlg.optionalElement('config-relay-guide', 'div'))
  const modelInputs = accountModelInputs(dlg.optionalElement('config-model-inputs', 'div'), () => {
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
  const keyAuth = smart.createKeyTargetAuth(providerId, () => activePresetKey, ui, isCompatible)
  // An OpenAI-compatible account declares its models: listed ones picked, others typed by hand.
  const compatible = compatibleModelsPanel(
    dlg.optionalElement('config-compatible-models', 'div'),
    () => {
      tested = compatible.tested()
      renderModels()
    },
    () => {
      keyAuth.authorizeExplicit()
      void test()
    },
  )
  const draftGuard = createAccountDraftGuard({
    ui,
    accountName,
    advanced,
    networkFields,
    compatible,
    keyAuth,
    state: () => ({
      hasSelectedAccount: Boolean(selectedAccount()),
      providerId: providerId(),
      providers,
      presetKey: activePresetKey,
      suggestedAccountLabel,
      modelInputsSignature: modelInputs.signature(),
      isCompatible: isCompatible(),
      isOAuth: isOAuth(),
      onConnectionStep: accountStep === 'connection',
    }),
  })
  // A saved account has already been connected, so its models count as known even before a re-listing.
  const catalogueKnown = (): boolean =>
    isCompatible() && (compatible.hasListed() || !!selectedAccount()?.models.length)
  const canUseSavedModels = (): boolean =>
    smart.canUseSavedModelsOf({
      account: selectedAccount(),
      tested,
      providerId: providerId(),
      authMethod: ui.authMethod.value,
      baseUrl: ui.baseUrl.value,
      apiKey: ui.apiKey.value,
    })
  const isOAuth = () => ui.authMethod.value === 'oauth'
  const hasUnverifiedSavedChanges = (): boolean =>
    smart.hasUnverifiedSavedChangesOf({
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
      const notice = oauthReadyNotice(models.length, testPending, tr)
      say(notice.text, notice.tone)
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
  const setError = (error: unknown, notify = true): void =>
    reportSettingsError({
      error,
      notify,
      secret: ui.apiKey.value,
      formError: form.error,
      say,
      onError: options.onError,
      tr,
    })

  const writeLoadPhase = (phase: AsyncPhase): void => {
    loadPhase = phase
    const list = accountList()
    if (list) list.dataset.state = phase
    if (ui.retry) ui.retry.hidden = phase !== 'error'
  }
  const setLoadPhase = (phase: AsyncPhase): void => {
    writeLoadPhase(phase)
    if (phase === 'loading') say(tr('settings.state.reading'))
    if (phase === 'error') say(tr('settings.state.readFailed'))
    updateButtons()
  }

  const updateButtons = (): void => {
    const busy = loadPhase === 'loading' || testPending || savePending
    const oauthSelected = isOAuth()
    const endpointValid = compatibleEndpointValid()
    if (inlineHost && inlineStateListener && lastInlineValid !== endpointValid) {
      lastInlineValid = endpointValid
      inlineStateListener({ endpointValid })
    }
    const syncEditor = editorVisible()
    renderAccounts()
    oauth.visible(oauthSelected)
    oauth.disabled(!connected || busy)
    networkFields.disabled(!connected || busy)
    const nextGuideActive = syncSettingsControlsAndEditor({
      ui,
      accountName,
      accountBody,
      connected,
      busy,
      oauthSelected,
      oauthActive: oauth.operation() !== undefined,
      endpointValid,
      isCompatible: isCompatible(),
      syncEditor,
      providerId: providerId(),
      providers,
      loadPhase,
      accountStep,
      hasSelectedAccount: selectedAccount() !== undefined,
      inline: !!inlineHost,
      modelReady: modelReadyForSave(),
      tested,
      chosenModel: chosenModel(),
      lastTestAuthFailed,
      savedProvider: savedProvider(),
      catalogueKnown: catalogueKnown(),
      timeouts: networkFields.values(),
      compatibleShow: compatible.show,
      renderModelInputs: modelInputs.render,
      relayGuide,
      onSwitchRelay: (target, detection) => {
        draftGuard.setPreset(
          target.id === 'custom' ? undefined : { label: tr(target.accountLabelKey), baseUrl: target.baseUrl },
        )
        switchToRelay(target, detection)
      },
      form,
      syncProviderPicker: providerPicker.sync,
      tr,
    })
    if (syncEditor) relayGuideActive = nextGuideActive
  }

  const renderModels = (models: readonly ConfigModel[] = tested?.models ?? []): void => {
    const current = ui.models.value
    setSettingsSelectOptions(ui.models, [
      dlg.option(modelChoiceLabel(models.length, catalogueKnown()), ''),
      ...models.map((model) => dlg.option(model.name.trim() || model.id, model.id)),
    ])
    ui.models.value = draftGuard.resolveModelSelection(
      models,
      current,
      savedProvider()?.model,
      preferredModelHint,
    )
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
    dlg.renderAccountKeyHint(ui, savedProvider(), providerId(), connected, isOAuth(), relayGuideActive)
    syncKeyConsole(providerId(), ui.baseUrl.value)
  }

  const renderProviders = (preferredProviderId?: string): void => {
    syncProviderFormFields({ ui, providers, saved: savedProvider(), preferredProviderId, providerId, tr })
    networkFields.load(selectedAccount())
    renderKeyHint()
  }

  const resetTest = (clearError = true, sameConnection = true): void => {
    revision += 1
    testGeneration += 1
    testPending = false
    autoTest.cancel()
    const retest = !!tested?.verified
    const saved = selectedAccount()
    tested = isCompatible()
      ? compatible.tested()
      : sameConnection && saved?.models.length
        ? { models: saved.models, verified: false }
        : undefined
    ui.models.value = ''
    renderModels()
    if (clearError) form.clearErrors()
    const notice = resetTestNotice({
      retest,
      hasSaved: !!saved,
      apiKey: ui.apiKey.value,
      isOAuth: isOAuth(),
      keyNeedsAuth: !keyAuth.allowed(),
      isCompatible: isCompatible(),
      hasBaseUrl: Boolean(ui.baseUrl.value.trim()),
      tr,
    })
    say(notice.text, notice.tone)
  }
  /** A changed key is tested once typing settles, at once after a paste; an emptied field tests nothing. */
  const connectionChanged = (delay: number): void => {
    modelInputs.reset()
    resetTest(true, false)
    renderKeyHint()
    if (!keyAuth.allowed()) return
    const key = smart.cleanApiKey(ui.apiKey.value)
    const relayMismatch = !isOAuth() && smart.detectGatewayKeyMismatch(providerId(), key)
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
    const hasWarmCache = configuration !== undefined && providers.length > 0
    oauth.clear()
    testPending = false
    lastTestAuthFailed = false
    preferredModelHint = undefined
    draftGuard.clearAll()
    activePresetKey = ''
    draftExpectedRevision = undefined
    keyAuth.reset()
    resetKeyFieldUi()
    showAccountDiscard(false)
    closeAccountDialog()
    lifecycle += 1
    revision += 1
    opening = undefined
    tested = undefined
    if (!hasWarmCache) writeLoadPhase('idle')
    if (ui.retry) ui.retry.hidden = true
    ui.apiKey.value = ''
    dlg.closeSettingsDialog(ui.dialog, () => {
      if (focusReturn?.isConnected) focusReturn.focus({ preventScroll: true })
      focusReturn = null
    })
    if (wasOpen) options.onClose?.()
    if (!hasWarmCache) updateButtons()
  }

  const load = (token: number, silent = false): Promise<void> =>
    runConfigurationLoad({
      client: options.client.config,
      silent,
      isCurrent: () => current(token),
      getLoadPhase: () => loadPhase,
      setLoadPhase,
      getCurrent: () => ({ configuration, providers }),
      isEditorVisible: () => Boolean(accountDialog ? editorVisible() : smart.cleanApiKey(ui.apiKey.value)),
      onSilentSync: (snapshot, nextProviders, changed) => {
        configuration = snapshot
        providers = nextProviders
        removingId = undefined
        if (accountStep === 'provider' && editorVisible()) renderProviderChoices()
        if (!changed && draftExpectedRevision === undefined) draftExpectedRevision = snapshot.revision
        if (!changed) return
        writeLoadPhase(chatAccounts()?.length ? 'ready' : 'empty')
        renderAccounts()
      },
      onLoaded: (snapshot, nextProviders, afterPaint) => {
        configuration = snapshot
        providers = nextProviders
        removingId = undefined
        draftExpectedRevision = snapshot.revision
        const keepId = accountBody?.dataset.page === 'add' ? editingId : undefined
        editingId = resolveListEditingId(snapshot, chatAccounts(), editorVisible(), keepId, true)
        if (accountName) accountName.value = selectedAccount()?.label ?? ''
        tested = undefined
        form.clearErrors()
        say('')
        renderProviders()
        writeLoadPhase(chatAccounts()?.length ? 'ready' : 'empty')
        if (accountStep === 'provider' && editorVisible()) renderProviderChoices()
        afterPaint(renderModels)
      },
      setError,
      tr,
    })

  const test = async (automatic = false): Promise<void> => {
    if (!connected || testPending || savePending) return
    if (!isCompatible() || compatibleEndpointValid()) keyAuth.bindTested()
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
      savedBaseUrl: selectedAccount()?.baseUrl,
      credentialConfigured: Boolean(savedProvider()?.credentialConfigured),
      readRequest: input,
      refreshCatalogue: async () => options.onSaved(await options.client.config.get()),
      installed: !!selectedAccount(),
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
        compatible.listed(result, draftGuard.pendingModelFor(providerId(), ui.baseUrl.value))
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
      expectedRevision: draftExpectedRevision ?? configuration?.revision,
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
        draftExpectedRevision = saved.revision
        tested = undefined
        draftGuard.clearAll()
        activePresetKey = ''
        keyAuth.reset()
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

  const setPreserving = (value: boolean) => {
    preservingKey = value
  }
  const verifyAndSave = () => {
    keyAuth.authorizeExplicit()
    const token = lifecycle
    const inputRevision = revision
    return runVerifyAndSave({
      canRun: connected && !testPending && !savePending && loadPhase !== 'loading' && loadPhase !== 'error',
      endpointValid: compatibleEndpointValid,
      readInput: input,
      setError,
      needsTest: () => !modelReadyForSave() || !tested?.models.length || !ui.models.value,
      runTest: () => test(),
      canProceedAfterTest: () =>
        current(token, inputRevision) &&
        compatibleEndpointValid() &&
        modelReadyForSave() &&
        !!ui.models.value,
      getRevision: () => configuration?.revision,
      runSave: save,
      hasFormError: () => form.hasError(),
    })
  }
  /** A name the person has not typed follows the choice: the preset, else the endpoint's host. */
  const suggestLabel = (base: string) => {
    if (!accountName || !suggestedAccountLabel || accountName.value !== suggestedAccountLabel) return
    accountName.value = defaultLabel(base)
    suggestedAccountLabel = accountName.value
  }
  const selection = createAccountSelectionActions({
    ui,
    getSelectedAccount: selectedAccount,
    getPreservedDraft: draftGuard.draft,
    setPreservedDraft: draftGuard.setDraft,
    setPreferredModelHint: (next) => {
      preferredModelHint = next
    },
    setActivePresetKey: (next) => {
      activePresetKey = next
    },
    setLastTestAuthFailed: (next) => {
      lastTestAuthFailed = next
    },
    setAccountStep: (next) => {
      accountStep = next
    },
    getProviderId: providerId,
    isOAuth,
    isCompatible,
    endpointValid: compatibleEndpointValid,
    authorizeDirect: keyAuth.authorizeDirect,
    markCarried: keyAuth.markCarried,
    suggestLabel,
    setPreserving,
    renderKeyHint,
    updateButtons,
    resetDraftBaseline: draftGuard.resetBaseline,
    say,
    runAutoTest: () => void test(true),
    tr,
  })
  const { switchToRelay, selectProvider } = selection
  const providerChoices = createProviderChoicesRenderer(() =>
    dlg.optionalElement('config-provider-choices', 'div'),
  )
  const renderProviderChoices = () =>
    providerChoices.render(providers, tr, (id, preset) => {
      draftGuard.clearSnapshot()
      draftGuard.setPreset(preset)
      selectProvider(id, preset)
    })

  const editAccount = (
    id?: string,
    keepPreservedDraft = false,
    initialChoice?: WelcomeProviderChoice,
    restored?: PreservedConnectionSnapshot,
  ): void => {
    if (savePending || testPending) return
    if (draftGuard.needsKeyCapture(keepPreservedDraft, id)) captureDraftOnLeave()
    const kept = initialChoice && !id ? draftGuard.draft() : undefined
    const presetKey = initialChoice ? smart.presetKeyFor(initialChoice.id, initialChoice.preset) : ''
    modelDrafts.clear()
    modelInputs.reset()
    lastTestAuthFailed = false
    draftGuard.clearPendingClose()
    if (!keepPreservedDraft || id) {
      preferredModelHint = undefined
      draftGuard.clearAll()
    } else if (initialChoice && !kept?.key) preferredModelHint = undefined
    if (restored) draftGuard.clearSnapshot()
    draftGuard.setPreset(initialChoice?.preset)
    activePresetKey = presetKey
    keyAuth.reset()
    resetKeyFieldUi()
    editingId = id ?? `acct-${crypto.randomUUID()}`
    draftExpectedRevision = configuration?.revision
    suggestedAccountLabel = undefined
    removingId = undefined
    if (accountName) accountName.value = selectedAccount()?.label ?? ''
    renderProviders(draftGuard.providerFor(initialChoice, restored))
    const keptKey = initialChoice ? selection.applyInitialWelcomeChoice(initialChoice, kept, presetKey) : ''
    compatible.reset(selectedAccount()?.models ?? [])
    if (accountName && !id) {
      accountName.value = defaultLabel(selection.initialLabelBase(initialChoice, providers))
      suggestedAccountLabel = accountName.value
    }
    accountStep = id || inlineHost || initialChoice ? 'connection' : 'provider'
    if (advanced) setDisclosureOpen(advanced, false)
    if (restored) {
      const applied = draftGuard.applyRestored(restored, kept, keptKey, presetKey, initialChoice)
      suggestedAccountLabel = applied.suggestedLabel
    }
    if (accountStep === 'provider') renderProviderChoices()
    if (!inlineHost) openAccountDialog()
    resetTest()
    if (!initialChoice) say('')
    syncAccountDialogCopy(accountDialogTitle, accountDialogContext, Boolean(id), tr)
    showAccountDiscard(false)
    draftGuard.resetBaseline(Boolean(keptKey || restored?.dirty))
    if (initialChoice) selection.finishProviderPick(kept, keptKey, presetKey, Boolean(initialChoice.preset))
  }

  /** Open an account page when settings provides one; otherwise use its dialog, falling back to open when showModal is unavailable. */
  const openAccountDialog = (): void => {
    if (!accountDialog || accountPage.open(!selectedAccount(), editingId)) return
    dlg.setDialogOpen(accountDialog, true)
    accountFocusReturn = dlg.focusable(document.activeElement) ? document.activeElement : null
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
    draftExpectedRevision = undefined
    if (accountDialog && !inlineHost) editingId = undefined
    accountStep = 'connection'
    if (!accountPage.leave() && accountDialog) dlg.setDialogOpen(accountDialog, false)
    updateButtons()
  }
  const { accountAction, selectPrimaryModel } = createAccountRowMutations({
    client: options.client.config,
    canMutate: () => connected && !savePending && !testPending,
    getConfiguration: () => configuration,
    getLifecycle: () => lifecycle,
    isCurrent: (token) => current(token),
    getRemovingId: () => removingId,
    setRemovingId: (id) => {
      removingId = id
    },
    setSavePending: (value) => {
      savePending = value
    },
    updateButtons,
    renderAccounts: () => renderAccounts(),
    onSaved: options.onSaved,
    setRefreshError: (message) => {
      ui.error.textContent = message
    },
    onApplied: (saved) => {
      configuration = saved
      if (!editorVisible()) draftExpectedRevision = saved.revision
      removingId = undefined
      editingId = resolveListEditingId(saved, chatAccounts(), editorVisible(), selectedAccount()?.accountId)
      if (accountName) accountName.value = selectedAccount()?.label ?? ''
      renderProviders()
      resetTest()
      renderAccounts()
      ui.state.textContent = ''
    },
    clearApiKey: () => {
      ui.apiKey.value = ''
    },
    setError,
    tr,
  })
  const renderAuxiliaryPanels = createAuxiliaryPanelsRenderer({
    client: options.client.config,
    tr,
    onSaved: async (saved) => {
      await options.onSaved(saved)
      configuration = saved
      if (!editorVisible()) draftExpectedRevision = saved.revision
      renderAccounts()
    },
  })
  const renderAccounts = (force = false): void => {
    const writable = connected && !savePending && !testPending && loadPhase !== 'error'
    renderAuxiliaryPanels.publish(configuration, writable, force)
    if (!ui.dialog.open && !inlineHost?.isConnected && configuration === undefined) return
    syncSettingsAccountList({
      configuration,
      accounts: chatAccounts() ?? [],
      providers,
      loadPhase,
      connected,
      busy: savePending || testPending,
      editingId,
      removingId,
      force,
      retryButton: ui.retry,
      setLoadPhase: (next) => {
        loadPhase = next
      },
      renderAuxiliaryPanels,
      renderAccountList,
      onWelcomePick: (id, preset) => editAccount(undefined, true, id ? { id, preset } : undefined),
      onClose: close,
      onEdit: editAccount,
      onSelectPrimaryModel: (row, model) => void selectPrimaryModel(row, model),
      onAction: (row, action) => void accountAction(row, action),
      onCancelRemove: () => {
        removingId = undefined
        renderAccounts()
      },
      tr,
    })
  }
  const captureDraftOnLeave = (captureSnapshot = true) => {
    if (draftGuard.capture(captureSnapshot)?.key && !preferredModelHint)
      preferredModelHint = smart.modelHintForProvider(providerId())
  }
  const clearAccountChrome = (keepDraft: boolean) => {
    if (keepDraft) captureDraftOnLeave()
    draftGuard.resetChrome(keepDraft)
    activePresetKey = ''
    keyAuth.reset()
    resetKeyFieldUi()
    showAccountDiscard(false)
    ui.apiKey.value = ''
    closeAccountDialog()
  }
  const discardAccount = () => {
    clearAccountChrome(false)
    if (accountFocusReturn?.isConnected) accountFocusReturn.focus()
  }
  const leaveAccountPage = () =>
    ui.dialog.open && !ui.dialog.hasAttribute('data-closing') && !selectedAccount()
      ? clearAccountChrome(true)
      : discardAccount()
  bindAccountDialogControls({
    accountDialog,
    onKeep: () => draftGuard.keepEditing(accountStep === 'connection', ui.apiKey),
    onDiscard: () => draftGuard.confirmDiscard(discardAccount, close),
    onRequestClose: () => draftGuard.requestCloseAccount(discardAccount),
    onBack: () => {
      if (savePending) return
      autoTest.cancel()
      revision += 1
      testGeneration += 1
      testPending = false
      captureDraftOnLeave(false)
      accountStep = 'provider'
      renderProviderChoices()
      updateButtons()
    },
  })
  bindProviderAndAuthSelects({
    ui,
    getProviders: () => providers,
    getProviderId: providerId,
    isPreservingKey: () => preservingKey,
    hasSelectedAccount: () => Boolean(selectedAccount()),
    isCompatible,
    isOAuth,
    clearOAuth: () => oauth.clear(),
    clearPreferredModelHint: () => {
      preferredModelHint = undefined
      draftGuard.clearRestoredModel()
    },
    onResetFlags: (next) => {
      lastTestAuthFailed = false
      activePresetKey = next.activePresetKey
      if (!next.activePresetKey) draftGuard.setPreset(undefined)
      keyAuth.onSelectReset(next.keyAuthorized)
    },
    suggestLabel,
    resetCompatibleAndInputs: () => {
      compatible.reset([])
      modelInputs.reset()
    },
    renderKeyHint,
    resetTest,
    tr,
  })
  bindSettingsDialogShellEvents({
    ui,
    accountName,
    onAccountNameInput: updateButtons,
    onBaseUrlInput: () => {
      lastTestAuthFailed = false
      draftGuard.clearRestoredModel()
      if (isCompatible()) {
        compatible.clearListed()
        const rawUrl = ui.baseUrl.value.trim()
        if (!rawUrl || smart.isValidCompatibleEndpoint(rawUrl))
          suggestLabel(endpointHost(rawUrl) || tr('accounts.compatibleName'))
      }
      connectionChanged(1000)
    },
    onApiKeyChanged: (delay) => {
      lastTestAuthFailed = false
      keyAuth.onDirectKeyEdit()
      if (!smart.cleanApiKey(ui.apiKey.value)) draftGuard.clearOnEmptyKey()
      if (isCompatible()) compatible.changeConnection()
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
      draftGuard.markExplicitModel(ui.models.value)
      renderModelSettings()
      if (isOAuth() && !oauth.operation() && tested) tested = { ...tested, verified: false }
      updateButtons()
    },
    onTestClick: () => {
      keyAuth.authorizeExplicit()
      void test()
    },
    onFormSubmit: () => {
      if (!inlineHost && !accountPage.isOpen() && !accountDialog?.open) return
      if (accountStep === 'provider') {
        accountStep = 'connection'
        updateButtons()
        ui.apiKey.focus()
      } else void verifyAndSave()
    },
    onClose: () => draftGuard.requestCloseSettings(ui.dialog, editorVisible(), close),
    onAddAccount: () => editAccount(undefined, true),
    onRetry: () => {
      if ((!ui.dialog.open && !inlineHost) || opening || !connected) return
      const pending = loadForInline(++lifecycle).finally(() => {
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
    if (!ui.dialog.open) focusReturn = dlg.focusable(document.activeElement) ? document.activeElement : null
    const token = ++lifecycle
    const warm = connected && configuration !== undefined && providers.length > 0
    tested = undefined
    dlg.showSettingsDialog(ui.dialog, options.onOpen)
    const work = connected
      ? load(token, warm)
      : Promise.resolve().then(() => {
          if (!current(token)) return
          setError(new Error(tr('settings.state.offline')))
          setLoadPhase('error')
        })
    const pending = work.finally(() => {
      if (opening === pending) opening = undefined
    })
    opening = pending
    return pending
  }

  const loadForInline = (token: number) =>
    load(token).then(() => {
      if (inlineHost && current(token) && loadPhase !== 'error') editAccount()
    })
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
      if (inlineHost) void loadForInline(++lifecycle)
      else if (ui.dialog.open) void open()
    }
  }

  return {
    attachInline(host, onState) {
      if (!accountBody || !accountDialog) return () => {}
      close()
      inlineHost = host
      inlineStateListener = onState
      lastInlineValid = undefined
      host.append(accountBody)
      accountBody.dataset.inline = 'true'
      accountStep = 'connection'
      void loadForInline(++lifecycle)
      return () => {
        if (inlineHost !== host) return
        accountDialog.append(accountBody)
        delete accountBody.dataset.inline
        inlineHost = undefined
        inlineStateListener = undefined
        lastInlineValid = undefined
        close()
      }
    },
    isOpen: () => ui.dialog.open && !ui.dialog.hasAttribute('data-closing'),
    submitInline: verifyAndSave,
    open,
    openAccount: accountRestore.openRoute,
    close,
    refreshLocale: () => {
      providerChoices.reset()
      if (accountStep === 'provider' && editorVisible()) renderProviderChoices()
      renderAccounts(true)
      networkFields.render()
    },
    setConnected,
  }
}
