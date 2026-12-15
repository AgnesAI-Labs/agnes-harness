import type { ConfigAccount, ConfigModel, ConfigTestResult, ModelSettings } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { renderRegion, setSettingsSelectOptions, unmountRegion } from '@agnes/web-ui'
import { compatibleModelsPanel } from './account-compatible.js'
import { buildModelDraftKey } from './account-controller-helpers.js'
import type { accountForm } from './account-form.js'
import { accountModelInputs } from './account-model-inputs.js'
import { accountModelPayload, legacyDeclaration } from './account-model-payload.js'
import { modelChoiceLabel } from './account-save.js'
import {
  canUseSavedModelsOf,
  hasUnverifiedSavedChangesOf,
  normalizeBaseUrl,
} from './account-smart-defaults.js'
import { option, optionalElement, type SettingsElements } from './dialog.js'
import { modelEditorError } from './model-editor.js'
import { AccountModelManager } from './model-manager.js'

export type ModelDraftSnapshot = { models: ConfigModel[]; original: ConfigModel[] }

export function createAccountModels(ctx: {
  ui: SettingsElements
  form: ReturnType<typeof accountForm>
  dialog: HTMLDialogElement | undefined
  enabled(): boolean
  disabled(): boolean
  visible(): boolean
  account(): ConfigAccount | undefined
  providerId(): string
  compatible(): boolean
  choose(models: readonly ConfigModel[], current: string): string
  discover(): Promise<ConfigTestResult>
  legacyFetch(): void
  changed(): void
  update(): void
}) {
  const { ui, form } = ctx
  const host = optionalElement('config-account-model-manager', 'div')
  const active = () => !!host?.isConnected && ctx.enabled()
  let mounted = false
  let generation = 0
  let adding = false
  let focusError: { id: string } | undefined
  let selection: ConfigModel[] = []
  let original = new Map<string, ConfigModel>()
  let verified = false
  let excluded = new Set<string>()
  let legacy: ConfigTestResult | undefined
  const result = (): ConfigTestResult | undefined => (active() ? { models: selection, verified } : legacy)
  const chosen = () => result()?.models.find((entry) => entry.id === ui.models.value)
  const drafts = new Map<string, ModelSettings>()
  const key = (id: string) => buildModelDraftKey(ctx.providerId(), ui.authMethod.value, ui.baseUrl.value, id)
  const inputs = accountModelInputs(optionalElement('config-model-inputs', 'div'), () => {
    ctx.changed()
    renderSettings()
    ctx.update()
  })
  const compatible = compatibleModelsPanel(
    optionalElement('config-compatible-models', 'div'),
    () => {
      legacy = compatible.tested()
      render()
    },
    ctx.legacyFetch,
  )
  const catalogueKnown = () =>
    active() || (ctx.compatible() && (compatible.hasListed() || !!ctx.account()?.models.length))
  const readSettings = () => form.readModelSettings(chosen())
  function renderSettings() {
    if (active()) return
    if (ctx.visible()) inputs.render(chosen(), ctx.disabled())
    form.renderModelSettings(
      chosen(),
      drafts.get(key(ui.models.value)) ??
        ctx.account()?.models.find((entry) => entry.id === ui.models.value)?.defaultSettings ??
        chosen()?.defaultSettings ??
        {},
    )
  }
  function render(models: readonly ConfigModel[] = result()?.models ?? []) {
    const current = ui.models.value
    setSettingsSelectOptions(ui.models, [
      option(modelChoiceLabel(models.length, catalogueKnown()), ''),
      ...models.map((model) => option(model.name.trim() || model.id, model.id)),
    ])
    ui.models.value = ctx.choose(models, current)
    renderSettings()
    ctx.update()
  }
  function sync(disabled: boolean) {
    const show = active()
    ctx.dialog?.classList.toggle('account-model-manager-enabled', show)
    if (!host || !show) {
      if (host && mounted) unmountRegion(host)
      mounted = false
      return
    }
    mounted = true
    const epoch = generation
    renderRegion(
      host,
      <AccountModelManager
        key={generation}
        models={selection}
        defaultId={ui.models.value}
        allowAdd={ctx.compatible()}
        disabled={disabled}
        discover={ctx.discover}
        {...(focusError ? { focusError } : {})}
        onAddingChange={(value) => {
          if (epoch !== generation) return
          adding = value
          ctx.changed()
          ctx.update()
        }}
        onChange={(next) => {
          if (epoch !== generation || disabled) return
          for (const model of next) if (!original.has(model.id)) original.set(model.id, model)
          selection = next
          focusError = undefined
          ctx.changed()
          render()
        }}
      />,
    )
  }
  function reset(sameConnection = false, restored?: ModelDraftSnapshot) {
    const account = ctx.account()
    const sameAccount =
      account?.providerId === ctx.providerId() &&
      account.authType === ui.authMethod.value &&
      normalizeBaseUrl(account.baseUrl) === normalizeBaseUrl(ui.baseUrl.value)
    const saved = sameConnection && sameAccount ? account.models : []
    legacy = ctx.compatible()
      ? compatible.tested()
      : sameConnection && account?.models.length
        ? { models: account.models, verified: false }
        : undefined
    generation++
    adding = false
    focusError = undefined
    selection = restored?.models ?? [...saved]
    original = new Map((restored?.original ?? saved).map((model) => [model.id, model]))
    verified = false
    excluded.clear()
  }
  return {
    compatible,
    inputs,
    active,
    render,
    renderSettings,
    readSettings,
    sync,
    chosen,
    catalogueKnown,
    result,
    reset,
    ready(
      accountName: string | undefined,
      changed: (account: ConfigAccount) => boolean,
      oauthPending: boolean,
    ) {
      const account = ctx.account()
      const tested = result()
      if (tested?.verified || (oauthPending && ui.models.value)) return true
      const canUseSaved = canUseSavedModelsOf({
        account,
        tested,
        providerId: ctx.providerId(),
        authMethod: ui.authMethod.value,
        baseUrl: ui.baseUrl.value,
        apiKey: ui.apiKey.value,
      })
      if (active()) return ctx.compatible() || canUseSaved
      return hasUnverifiedSavedChangesOf({
        account,
        canUseSaved,
        model: ui.models.value,
        accountName,
        networkChanged: account ? changed(account) : false,
      })
    },
    setLegacy(value: ConfigTestResult | undefined) {
      legacy = value
    },
    clearDrafts() {
      drafts.clear()
      inputs.reset()
    },
    remember() {
      if (!active()) drafts.set(key(ui.models.value), readSettings())
    },
    legacyModels: () => inputs.models(compatible.models((id) => drafts.get(key(id)))).map(legacyDeclaration),
    signature: () => (active() ? JSON.stringify([selection, adding]) : inputs.signature()),
    snapshot: () => (active() ? { models: selection, original: [...original.values()] } : undefined),
    adding: () => active() && adding,
    payload: () => (active() ? accountModelPayload(selection, ctx.compatible(), original) : undefined),
    probe(result: ConfigTestResult) {
      verified = result.verified && !result.catalogueError
      if (verified) excluded = new Set(result.excludedModelIds)
    },
    validate() {
      if (!active()) return true
      if (adding || !chosen() || !selection.length) return false
      const ids = new Set<string>()
      for (const model of selection) {
        const message = excluded.has(model.id)
          ? tr('settings.config.modelUnavailable')
          : ids.has(model.id) || selection.length > 4096
            ? tr('settings.config.invalidInput')
            : modelEditorError(model)
        if (message) {
          focusError = { id: model.id }
          form.error(new Error(message), message)
          ctx.update()
          return false
        }
        ids.add(model.id)
      }
      return true
    },
  }
}
