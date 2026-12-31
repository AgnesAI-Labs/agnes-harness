import type { ConfigAccount, ConfigModel, ConfigTestResult, ModelSettings } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { renderRegion, setSettingsSelectOptions, unmountRegion } from '@agnes/web-ui'
import { compatibleModelsPanel } from './account-compatible.js'
import { buildModelDraftKey } from './account-controller-helpers.js'
import type { accountForm } from './account-form.js'
import { accountModelInputs } from './account-model-inputs.js'
import { accountModelPayload, legacyDeclaration, modelMembership } from './account-model-payload.js'
import { modelChoiceLabel } from './account-save.js'
import {
  canUseSavedModelsOf,
  cleanApiKey,
  hasUnverifiedSavedChangesOf,
  normalizeBaseUrl,
} from './account-smart-defaults.js'
import { option, optionalElement, type SettingsElements } from './dialog.js'
import { modelEditorError } from './model-editor.js'
import { AccountModelManager } from './model-manager.js'

export type ModelDraftSnapshot = {
  models: ConfigModel[]
  original: ConfigModel[]
  savedIds: ReadonlySet<string> | undefined
  missingDefault: string | undefined
  retained: ConfigModel[]
  removed: ConfigModel[]
}

function indexModels(models: readonly ConfigModel[]) {
  return new Map(models.map((model) => [model.id, model]))
}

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
  explicitRemovals(): boolean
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
  let retained = new Map<string, ConfigModel>()
  let removed = new Map<string, ConfigModel>()
  // Keep the account's visible IDs pinned to the draft revision across warm refreshes.
  let savedIds: ReadonlySet<string> | undefined
  let missingDefault: string | undefined
  let savedConnection:
    | {
        target: string
        draft?: { models: ModelDraftSnapshot; defaultId: string }
      }
    | undefined
  const keepingMissingDefault = () =>
    !!missingDefault && ctx.explicitRemovals() && ui.models.value === missingDefault
  const membership = () =>
    ctx.explicitRemovals() && savedIds ? modelMembership(savedIds, selection, retained, removed) : undefined
  let verified = false
  let excluded = new Set<string>()
  let legacy: ConfigTestResult | undefined
  function result(): ConfigTestResult | undefined {
    if (!active()) return legacy
    // Only the default picker needs this option. Never create a catalogue row or a model override.
    if (missingDefault && ctx.explicitRemovals() && !removed.has(missingDefault)) {
      const name = `${missingDefault} · ${tr('modelSettings.slots.unavailable')}`
      return { models: [...selection, { id: missingDefault, name }], verified }
    }
    return { models: selection, verified }
  }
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
    const model = chosen()
    if (ctx.visible()) inputs.render(model, ctx.disabled())
    const settings = ctx.compatible()
      ? compatible.settings(ui.models.value)
      : (drafts.get(key(ui.models.value)) ??
        ctx.account()?.models.find((entry) => entry.id === ui.models.value)?.defaultSettings ??
        model?.defaultSettings)
    form.renderModelSettings(model, settings ?? {})
  }
  function render(models: readonly ConfigModel[] = result()?.models ?? [], current = ui.models.value) {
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
        removed={removed}
        retained={ctx.explicitRemovals() ? retained : undefined}
        saved={new Map([...original].filter(([id]) => savedIds?.has(id)))}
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
        onChange={(next, cache) => {
          if (epoch !== generation || disabled) return
          for (const model of next) if (!original.has(model.id)) original.set(model.id, model)
          if (cache) removed = cache
          selection = next
          focusError = undefined
          ctx.changed()
          render()
        }}
      />,
    )
  }
  function snapshot(): ModelDraftSnapshot {
    return {
      models: selection,
      original: [...original.values()],
      savedIds,
      missingDefault,
      retained: [...retained.values()],
      removed: [...removed.values()],
    }
  }

  function loadSelection(
    account: ConfigAccount | undefined,
    saved: ConfigModel[],
    restored?: ModelDraftSnapshot,
  ) {
    selection = restored?.models ?? [...saved]
    savedIds = restored ? restored.savedIds : account && new Set(saved.map((model) => model.id))
    original = indexModels(restored?.original ?? saved)
    retained = indexModels(restored?.retained ?? [])
    removed = indexModels(restored?.removed ?? [])
    missingDefault = restored?.missingDefault
  }

  function reset(sameConnection = false, restored?: ModelDraftSnapshot) {
    const account = ctx.account()
    const sameAccount =
      account?.providerId === ctx.providerId() &&
      account.authType === ui.authMethod.value &&
      normalizeBaseUrl(account.baseUrl) === normalizeBaseUrl(ui.baseUrl.value)
    const saved = sameConnection && sameAccount ? account.models : []
    const savedTarget =
      sameAccount && !cleanApiKey(ui.apiKey.value)
        ? buildModelDraftKey(
            account.providerId,
            ui.authMethod.value,
            normalizeBaseUrl(account.baseUrl),
            account.accountId,
          )
        : undefined
    let defaultId = ''
    if (!account || !active()) savedConnection = undefined
    else if (sameConnection) savedConnection = savedTarget ? { target: savedTarget } : undefined
    else if (savedConnection) {
      // Keep just the original model draft across input events, never a key or temporary listing.
      savedConnection.draft ??= { models: snapshot(), defaultId: ui.models.value }
      if (savedTarget === savedConnection.target) {
        restored = savedConnection.draft.models
        defaultId = savedConnection.draft.defaultId
        delete savedConnection.draft
      }
    }
    legacy = ctx.compatible()
      ? compatible.tested()
      : sameConnection && account?.models.length
        ? { models: account.models, verified: false }
        : undefined
    generation++
    adding = false
    focusError = undefined
    loadSelection(account, saved, restored)
    // Preserve the saved default until the user switches. Host validates catalogue membership.
    if (
      !restored &&
      sameConnection &&
      savedTarget &&
      ctx.explicitRemovals() &&
      account?.authType === 'api-key' &&
      !ctx.compatible() &&
      !savedIds?.has(account.model)
    ) {
      missingDefault = account.model
      retained.set(account.model, { id: account.model, name: account.model })
    }
    verified = false
    excluded.clear()
    return defaultId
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
      if (active()) return
      if (ctx.compatible()) compatible.setSettings(ui.models.value, readSettings())
      else drafts.set(key(ui.models.value), readSettings())
    },
    legacyModels: () => inputs.models(compatible.models()).map(legacyDeclaration),
    signature: () =>
      active() ? JSON.stringify([selection, adding, membership()?.removedModelIds]) : inputs.signature(),
    snapshot: () => (active() ? snapshot() : undefined),
    adding: () => active() && adding,
    payload() {
      if (!active()) return undefined
      const payload = accountModelPayload(selection, ctx.compatible(), original)
      // The wire selection must include the default, even for an account-only edit.
      if (missingDefault && keepingMissingDefault()) payload.modelSelection.push(missingDefault)
      return { ...payload, ...membership() }
    },
    probe(result: ConfigTestResult) {
      verified = result.verified && !result.catalogueError
      if (!verified) return
      excluded = new Set(result.excludedModelIds)
      if (ctx.explicitRemovals() && savedIds && result.retainedModels) {
        // Verified previews include retainedModels only for a matching endpoint and key.
        // Restore in place so the open discovery dialog keeps its pending request.
        const account = ctx.account()
        const draft = savedConnection?.draft
        if (account && draft && savedConnection?.target === key(account.accountId)) {
          const pending = selection
          const current = ui.models.value
          loadSelection(account, account.models, draft.models)
          if (pending.length) {
            selection = [...indexModels([...selection, ...pending]).values()]
            for (const model of pending) removed.delete(model.id)
          }
          delete savedConnection.draft
          render(undefined, current || draft.defaultId)
        }
        // A later catalogue can recover a retained ID without returning it again.
        retained = new Map(retained)
        for (const model of result.retainedModels) if (!savedIds.has(model.id)) retained.set(model.id, model)
      }
    },
    validate() {
      if (!active()) return true
      if (adding || !chosen()) return false
      const count = selection.length + (keepingMissingDefault() ? 1 : 0)
      if ((membership()?.removedModelIds.length ?? 0) > 4096 || count > 4096) {
        const message = tr('settings.config.invalidInput')
        form.error(new Error(message), message)
        return false
      }
      const ids = new Set<string>()
      for (const model of selection) {
        const message = excluded.has(model.id)
          ? tr('settings.config.modelUnavailable')
          : ids.has(model.id)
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
