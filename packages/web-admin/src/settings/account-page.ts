import type { ConfigAccount, ConfigModel, ConfigProvider } from '@agnes/protocol'
import {
  ACCOUNT_PAGE_IDS,
  isDisclosureOpen,
  preserveRouteParams,
  SUBPAGE_CLOSE_EVENT,
  setDisclosureOpen,
  setSettingsAccountPage,
} from '@agnes/web-ui'
import { buildDraftSignature } from './account-controller-helpers.js'
import type { ModelDraftSnapshot } from './account-model-controller.js'
import type { WelcomeProviderChoice } from './account-selection.js'
import {
  capturePreservedDraft,
  cleanApiKey,
  isSameDraftOrigin,
  isValidCompatibleEndpoint,
  normalizeBaseUrl,
  type PreservedAccountDraft,
  pickDefaultModel,
} from './account-smart-defaults.js'
import type { RelayPreset } from './account-tiles.js'
import { optionalElement, type SettingsElements } from './dialog.js'

/**
 * The account form as a page of the settings dialog. Adding opens 「Add account」 and editing opens the
 * account's page, each borrowing the one form the controller owns; leaving the page gives the form
 * back to its fallback dialog. Leaving by Back or the browser drops the draft (`onLeave`); a close
 * the controller asked for (a save, Cancel) has already done that and is not repeated.
 */
export function bindAccountPage(
  settings: HTMLElement,
  form: HTMLElement | null | undefined,
  fallback: HTMLDialogElement | null | undefined,
  onLeave: () => void,
  /** The add page was opened from outside the controller (a link): start a new account there. */
  onEnter: (mode: 'add' | 'edit', accountId?: string | null) => void,
) {
  let host: HTMLElement | undefined
  let hostMode: 'add' | 'edit' | undefined
  // The controller closed the page itself; its unmount is not a user leaving.
  let closing = false
  // The controller asked for the page; otherwise it was opened by a link.
  let requested = false
  const row = (id: string) =>
    settings.ownerDocument.querySelector<HTMLButtonElement>(`[data-settings-drill="${id}"]`)
  setSettingsAccountPage({
    attach(next, mode, accountId) {
      if (!form || !fallback) return () => {}
      host = next
      hostMode = mode
      next.append(form)
      form.dataset.page = mode
      const shell = settings.querySelector<HTMLElement>('#config-form')
      if (shell) shell.dataset.settingsView = 'detail'
      const fromLink = !requested
      requested = false
      if (fromLink)
        queueMicrotask(() => {
          if (host === next) onEnter(mode, accountId)
        })
      return () => {
        if (host !== next) return
        host = undefined
        hostMode = undefined
        fallback.append(form)
        delete form.dataset.page
        const ours = closing
        closing = false
        const url = new URL(location.href)
        if (url.searchParams.get('settings') === 'model' && url.searchParams.has('account')) {
          url.searchParams.delete('account')
          history.replaceState(history.state, '', preserveRouteParams(url))
        }
        if (!ours)
          queueMicrotask(() => {
            // React is still committing the departing page here. Only its living parent may
            // discard the draft, and a newly attached page owns its own interaction by then.
            if (!host && settings.isConnected && fallback.isConnected) onLeave()
          })
      }
    },
  })
  return {
    /** Open the account page; false when this dialog has none and the fallback dialog is used. */
    open(adding: boolean, accountId?: string): boolean {
      const mode = adding ? 'add' : 'edit'
      const target = row(adding ? ACCOUNT_PAGE_IDS.add : ACCOUNT_PAGE_IDS.edit)
      if (!target) return false
      const url = new URL(location.href)
      if (!adding && accountId) url.searchParams.set('account', accountId)
      else url.searchParams.delete('account')
      history.replaceState(history.state, '', preserveRouteParams(url))
      // Closed a moment ago and opened again before it went away: it simply stays open.
      const reopening = closing && hostMode === mode
      if (reopening) closing = false
      if (reopening || closing || target.getAttribute('aria-expanded') !== 'true') {
        requested = true
        target.click()
      }
      return true
    },
    isOpen: (): boolean => !!host && !closing,
    /** Leave the account page if it is open; false when the form is in the fallback dialog. */
    leave(): boolean {
      if (!host || closing) return !!host
      closing = true
      host.dispatchEvent(new CustomEvent(SUBPAGE_CLOSE_EVENT, { bubbles: true }))
      return true
    },
  }
}

const accountRouteKey = (href: string): string => {
  try {
    const params = new URL(href).searchParams
    return `${params.get('settings') ?? ''}\0${params.get('account') ?? ''}`
  } catch {
    return href
  }
}

/** Restore a linked account only while the same address still owns the surface. */
export function linkedAccountRestorer(
  dialog: HTMLDialogElement,
  open: () => Promise<void>,
  accounts: () => readonly ConfigAccount[] | undefined,
  edit: (id?: string) => void,
) {
  const restore = (mode: 'add' | 'edit', accountId?: string | null) => {
    if (!dialog.isConnected) return
    const route = accountRouteKey(location.href)
    void open().then(() => {
      if (!dialog.isConnected || !dialog.open || accountRouteKey(location.href) !== route) return
      const id = mode === 'edit' ? accountId : undefined
      if (id && !accounts()?.some((account) => account.accountId === id)) return
      edit(id ?? undefined)
    })
  }
  return Object.assign(restore, {
    async openRoute(route?: string) {
      await open()
      if (!dialog.isConnected || !dialog.open) return
      const account = accounts()?.find((row) => row.route === route)
      if (account) edit(account.accountId)
    },
  })
}

export function showAccountDiscard(show: boolean): void {
  const prompt = optionalElement('config-account-discard', 'div')
  const actions = optionalElement('config-account-footer-actions', 'div')
  if (prompt) prompt.hidden = !show
  if (actions) actions.hidden = show
  if (show) optionalElement('config-account-keep', 'button')?.focus()
}

/** Full in-memory snapshot of a dirty Add-account connection step for browser Back → Forward. */
export type PreservedConnectionSnapshot = Readonly<{
  choice: WelcomeProviderChoice
  authMethod: string
  baseUrl: string
  accountName: string
  customLabel: boolean
  networkTimeouts: Readonly<Record<string, number>>
  managedModels?: ModelDraftSnapshot | undefined
  compatibleManualModels: readonly string[]
  selectedModel: string
  selectedModelExplicit: boolean
  advancedOpen: boolean
  dirty: boolean
}>

/** Applies a restored connection snapshot onto the form before probing or baseline capture. */
export function applyRestoredConnection(params: {
  restored: PreservedConnectionSnapshot
  kept: PreservedAccountDraft | undefined
  keptKey: string
  presetKey: string
  providerId: string
  providers: readonly ConfigProvider[]
  initialChoice: WelcomeProviderChoice | undefined
  isCompatible: boolean
  isOAuth: boolean
  baseUrlInput: HTMLInputElement
  accountNameInput: HTMLInputElement | undefined
  advancedEl: HTMLElement | undefined
  loadNetworkTimeouts(account: ConfigAccount | undefined): void
  restoreCompatibleManual(ids: readonly string[], valid: boolean): void
  markCarried(sameOrigin: boolean, hasKey: boolean): void
}): { customLabel: boolean; suggestedLabel: string | undefined; selectedModel: string } {
  const { restored } = params
  params.baseUrlInput.value = restored.baseUrl
  if (params.accountNameInput) params.accountNameInput.value = restored.accountName
  const sameCompatibleEndpoint =
    params.isCompatible &&
    params.providerId === restored.choice.id &&
    normalizeBaseUrl(params.baseUrlInput.value) === normalizeBaseUrl(restored.baseUrl)
  if (sameCompatibleEndpoint && restored.compatibleManualModels.length > 0) {
    params.restoreCompatibleManual(
      restored.compatibleManualModels,
      isValidCompatibleEndpoint(params.baseUrlInput.value),
    )
  }
  const hasTimeoutEdit = Object.keys(restored.networkTimeouts).length > 0
  if (hasTimeoutEdit)
    params.loadNetworkTimeouts({ networkTimeouts: restored.networkTimeouts } as ConfigAccount)
  if (params.keptKey && !params.isOAuth) {
    const sameOrigin = isSameDraftOrigin(
      params.kept,
      params.providerId,
      params.baseUrlInput.value,
      params.presetKey,
    )
    params.markCarried(sameOrigin, true)
  }
  const defaultBaseUrl =
    params.initialChoice?.preset?.baseUrl ??
    params.providers.find((p) => p.id === params.providerId)?.baseUrl ??
    ''
  const baseUrlChanged =
    !params.isCompatible && normalizeBaseUrl(restored.baseUrl) !== normalizeBaseUrl(defaultBaseUrl)
  if (params.advancedEl) {
    setDisclosureOpen(
      params.advancedEl,
      restored.advancedOpen || restored.customLabel || hasTimeoutEdit || baseUrlChanged,
    )
  }
  return {
    customLabel: restored.customLabel,
    suggestedLabel: restored.customLabel ? undefined : restored.accountName || undefined,
    selectedModel: sameCompatibleEndpoint || !params.isCompatible ? restored.selectedModel : '',
  }
}

/** In-memory guard for unsaved account drafts across Settings close and Back/Forward navigation. */
export function createAccountDraftGuard(ctx: {
  ui: Pick<
    SettingsElements,
    'provider' | 'authMethod' | 'baseUrl' | 'apiKey' | 'models' | 'thinking' | 'contextWindow'
  >
  accountName: HTMLInputElement | undefined
  advanced: HTMLElement | undefined
  networkFields: {
    load(account: ConfigAccount | undefined): void
    values(): Readonly<Record<string, number>>
  }
  compatible: {
    models(): readonly ConfigModel[]
    manualModels(): readonly string[]
    restoreManual(ids: readonly string[], valid: boolean): void
  }
  keyAuth: { allowed(): boolean; markCarried(sameOrigin: boolean, hasKey: boolean): void }
  state(): {
    hasSelectedAccount: boolean
    providerId: string
    providers: readonly ConfigProvider[]
    presetKey: string
    suggestedAccountLabel: string | undefined
    managedModels?: ModelDraftSnapshot | undefined
    modelInputsSignature: string
    isCompatible: boolean
    isOAuth: boolean
    onConnectionStep: boolean
  }
}) {
  let draft: PreservedAccountDraft | undefined
  let choice: WelcomeProviderChoice | undefined
  let snapshot: PreservedConnectionSnapshot | undefined
  let restoredModel: string | undefined
  let explicitModel: string | undefined
  let pendingExplicit: Readonly<{ modelId: string; providerId: string; baseUrl: string }> | undefined
  let preset: RelayPreset | undefined
  let pendingClose = false
  let baseline = ''
  const signature = () => {
    const s = ctx.state()
    return `${buildDraftSignature({
      ui: ctx.ui,
      accountName: ctx.accountName?.value,
      compatibleModelIds:
        s.isCompatible && !s.managedModels ? ctx.compatible.models().map((model) => model.id) : [],
      modelInputsSignature: s.modelInputsSignature,
    })}|${JSON.stringify(ctx.networkFields.values())}`
  }
  const isDirty = () => signature() !== baseline
  return {
    draft: () => draft,
    needsKeyCapture(keepPreservedDraft: boolean, id: string | undefined): boolean {
      return Boolean(
        keepPreservedDraft &&
          !id &&
          !ctx.state().hasSelectedAccount &&
          !draft &&
          cleanApiKey(ctx.ui.apiKey.value),
      )
    },
    resetBaseline(forceDirty = false): void {
      baseline = forceDirty ? '' : signature()
    },
    setDraft(next: PreservedAccountDraft | undefined): void {
      draft = next
      if (!next) choice = undefined
    },
    clearSnapshot(): void {
      snapshot = undefined
    },
    clearRestoredModel(): void {
      restoredModel = undefined
      explicitModel = undefined
      pendingExplicit = undefined
    },
    markExplicitModel(modelId: string): void {
      restoredModel = undefined
      pendingExplicit = undefined
      explicitModel = modelId || undefined
    },
    pendingModelFor(providerId: string, baseUrl: string): string | undefined {
      if (!pendingExplicit || pendingExplicit.providerId !== providerId) return undefined
      if (pendingExplicit.baseUrl && normalizeBaseUrl(baseUrl) !== pendingExplicit.baseUrl) return undefined
      return pendingExplicit.modelId
    },
    resolveModelSelection(
      models: readonly ConfigModel[],
      current: string,
      saved?: string,
      preferredHint?: string,
    ): string {
      const pick = (previous: string) => pickDefaultModel(models, { previous, saved, preferredHint })
      if (current) {
        if (!pendingExplicit || pendingExplicit.modelId === current) pendingExplicit = undefined
        restoredModel = undefined
        return pick(current)
      }
      if (pendingExplicit) {
        const s = ctx.state()
        const sameTarget =
          s.providerId === pendingExplicit.providerId &&
          (!s.isCompatible || normalizeBaseUrl(ctx.ui.baseUrl.value) === pendingExplicit.baseUrl)
        if (!sameTarget) {
          pendingExplicit = undefined
        } else if (models.some((model) => model.id === pendingExplicit?.modelId)) {
          const confirmed = pendingExplicit.modelId
          pendingExplicit = undefined
          restoredModel = undefined
          explicitModel = confirmed
          return confirmed
        } else {
          return ''
        }
      }
      const candidate = restoredModel
      if (candidate && models.length > 0) {
        restoredModel = undefined
        return pick(models.some((model) => model.id === candidate) ? candidate : '')
      }
      return pick('')
    },
    setPreset(next: RelayPreset | undefined): void {
      preset = next
    },
    clearAll(): void {
      draft = undefined
      choice = undefined
      snapshot = undefined
      restoredModel = undefined
      explicitModel = undefined
      pendingExplicit = undefined
      preset = undefined
      pendingClose = false
    },
    resetChrome(keepDraft: boolean): void {
      if (!keepDraft) {
        draft = undefined
        choice = undefined
        snapshot = undefined
      }
      restoredModel = undefined
      explicitModel = undefined
      pendingExplicit = undefined
      preset = undefined
      pendingClose = false
    },
    clearPendingClose(): void {
      pendingClose = false
    },
    clearOnEmptyKey(): void {
      draft = undefined
      choice = undefined
    },
    restoreTarget(): { choice: WelcomeProviderChoice; snapshot?: PreservedConnectionSnapshot } | undefined {
      if (snapshot) return { choice: snapshot.choice, snapshot }
      if (!draft?.key) return undefined
      const fallbackChoice = choice ?? (draft.originProviderId ? { id: draft.originProviderId } : undefined)
      return fallbackChoice ? { choice: fallbackChoice } : undefined
    },
    providerFor(
      choice: WelcomeProviderChoice | undefined,
      restored: PreservedConnectionSnapshot | undefined,
    ): string | undefined {
      return restored?.authMethod === 'oauth' && choice?.id && !choice.id.includes(':')
        ? `${choice.id}:oauth`
        : choice?.id
    },
    applyRestored(
      restored: PreservedConnectionSnapshot,
      kept: PreservedAccountDraft | undefined,
      keptKey: string,
      presetKey: string,
      initialChoice: WelcomeProviderChoice | undefined,
    ): { customLabel: boolean; suggestedLabel: string | undefined } {
      const s = ctx.state()
      const applied = applyRestoredConnection({
        restored,
        kept,
        keptKey,
        presetKey,
        providerId: s.providerId,
        providers: s.providers,
        initialChoice,
        isCompatible: s.isCompatible,
        isOAuth: s.isOAuth,
        baseUrlInput: ctx.ui.baseUrl,
        accountNameInput: ctx.accountName,
        advancedEl: ctx.advanced,
        loadNetworkTimeouts: ctx.networkFields.load,
        restoreCompatibleManual: ctx.compatible.restoreManual,
        markCarried: ctx.keyAuth.markCarried,
      })
      restoredModel = undefined
      explicitModel = undefined
      pendingExplicit = undefined
      if (applied.selectedModel) {
        if (restored.selectedModelExplicit) {
          explicitModel = applied.selectedModel
          pendingExplicit = {
            modelId: applied.selectedModel,
            providerId: s.providerId,
            baseUrl: s.isCompatible ? normalizeBaseUrl(ctx.ui.baseUrl.value) : '',
          }
        } else {
          restoredModel = applied.selectedModel
        }
      }
      return { customLabel: applied.customLabel, suggestedLabel: applied.suggestedLabel }
    },
    capture(captureSnapshot = true): PreservedAccountDraft | undefined {
      const s = ctx.state()
      draft = capturePreservedDraft({
        hasSelectedAccount: s.hasSelectedAccount,
        rawKey: ctx.ui.apiKey.value,
        providerId: s.providerId,
        presetKey: s.presetKey,
        baseUrl: ctx.ui.baseUrl.value,
        isCompatible: s.isCompatible,
        keyAuthorized: ctx.keyAuth.allowed(),
        previous: draft,
      })
      if (draft?.key) {
        if (s.onConnectionStep && s.providerId) choice = { id: s.providerId, preset }
      } else {
        choice = undefined
      }
      const dirty = isDirty() || Boolean(draft?.key)
      if (!s.hasSelectedAccount && captureSnapshot && s.onConnectionStep && s.providerId && dirty) {
        const pendingId =
          pendingExplicit &&
          pendingExplicit.providerId === s.providerId &&
          (!s.isCompatible || pendingExplicit.baseUrl === normalizeBaseUrl(ctx.ui.baseUrl.value))
            ? pendingExplicit.modelId
            : ''
        const activeSelected = ctx.ui.models.value || pendingId
        const selectedModelExplicit = Boolean(
          pendingId || (explicitModel && explicitModel === ctx.ui.models.value),
        )
        snapshot = {
          choice: { id: s.providerId, preset },
          authMethod: ctx.ui.authMethod.value,
          baseUrl: ctx.ui.baseUrl.value,
          accountName: ctx.accountName?.value ?? '',
          customLabel: Boolean(ctx.accountName && ctx.accountName.value !== s.suggestedAccountLabel),
          networkTimeouts: { ...ctx.networkFields.values() },
          managedModels: s.managedModels,
          compatibleManualModels:
            s.isCompatible && !s.managedModels ? [...ctx.compatible.manualModels()] : [],
          selectedModel: activeSelected,
          selectedModelExplicit,
          advancedOpen: isDisclosureOpen(ctx.advanced),
          dirty: true,
        }
      } else if (!captureSnapshot || s.hasSelectedAccount || !dirty) {
        snapshot = undefined
      }
      return draft
    },
    requestCloseAccount(discard: () => void): void {
      pendingClose = false
      if (isDirty()) showAccountDiscard(true)
      else discard()
    },
    requestCloseSettings(dialog: HTMLDialogElement, visible: boolean, closeShell: () => void): void {
      if (dialog.hasAttribute('data-closing')) return
      if (visible && isDirty()) {
        pendingClose = true
        showAccountDiscard(true)
        return
      }
      pendingClose = false
      closeShell()
    },
    keepEditing(onConnectionStep: boolean, apiKey: HTMLInputElement): void {
      pendingClose = false
      showAccountDiscard(false)
      if (onConnectionStep) apiKey.focus()
      else optionalElement('config-account-cancel', 'button')?.focus()
    },
    confirmDiscard(discard: () => void, closeShell: () => void): void {
      const shouldClose = pendingClose
      pendingClose = false
      if (shouldClose) closeShell()
      else discard()
    },
  }
}
