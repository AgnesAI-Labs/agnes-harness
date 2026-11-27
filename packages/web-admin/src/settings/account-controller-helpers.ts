import type {
  ConfigAccount,
  ConfigModel,
  ConfigProvider,
  ConfigSnapshot,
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
import { cleanApiKey } from './account-smart-defaults.js'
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
  return (props: SettingsAccountsProps): void => {
    const current = optionalElement('config-accounts', 'div')
    if (rendered && rendered !== current) {
      unmountRegion(rendered)
      rendered = undefined
    }
    if (!current) return
    rendered = current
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
  return (
    configuration: ConfigSnapshot | undefined,
    canSave: boolean,
    editingId: string | undefined,
  ): void => {
    const slotsHost = optionalElement('config-auxiliary-models', 'div')
    if (renderedSlots && renderedSlots !== slotsHost) unmountRegion(renderedSlots)
    renderedSlots = slotsHost
    if (slotsHost) renderRegion(slotsHost, modelSlotsPanel(configuration, params.tr))
    const sideHost = optionalElement('config-side-models', 'div')
    if (renderedSideModels && renderedSideModels !== sideHost) unmountRegion(renderedSideModels)
    renderedSideModels = sideHost
    if (sideHost)
      renderRegion(
        sideHost,
        sideModelsPanel({
          client: params.client,
          configuration,
          canSave,
          onSaved: params.onSaved,
        }),
      )
    const guard = optionalElement('config-account-guard', 'p')
    if (guard) guard.hidden = !editingId || editingId !== configuration?.defaultAccountId
  }
}
