import type { AuxiliaryModelSlots, ConfigModel, ConfigSaveInput, ConfigTestResult } from '@agnes/protocol'
import { ConfigurationError } from './configuration-error.js'
import {
  applyInputOverrides,
  checkedConfigModel,
  revalidateDefaults,
  supportsModelSettings,
} from './configuration-models.js'
import { parseModel } from './configuration-request.js'
import type { StoredAccount } from './configuration-state.js'

type Preferences = { modelSelection?: string[]; modelOverrides?: ConfigModel[] }
type Account = Preferences & { model: string; models: ConfigModel[] }

const invalid = () => new ConfigurationError('CONFIG_INVALID_INPUT')
const unavailable = () => new ConfigurationError('CONFIG_MODEL_UNAVAILABLE')

function checkEditorModel(model: ConfigModel) {
  const { contextWindow, maxTokens, mediaCapabilities, mediaWire } = model
  if (contextWindow !== undefined && maxTokens !== undefined && maxTokens > contextWindow) throw invalid()
  if (
    mediaWire &&
    (mediaCapabilities?.length !== 1 ||
      (mediaWire === 'openai-videos') !== mediaCapabilities.includes('video'))
  )
    throw invalid()
  return checkedConfigModel(model)
}

// Keep a valid historical budget hidden from the editor. The editor cannot write a new one.
function defaults(model: ConfigModel, previous: ConfigModel | undefined, patch: ConfigModel) {
  const contextWindow = previous?.defaultSettings?.contextWindow
  const thinking = patch.defaultSettings?.thinking
  const settings = {
    ...(contextWindow !== undefined && supportsModelSettings(model, { contextWindow })
      ? { contextWindow }
      : {}),
    ...(thinking === undefined ? {} : { thinking }),
  }
  if (Object.keys(settings).length) model.defaultSettings = settings
  else delete model.defaultSettings
}

function project(model: ConfigModel, override: ConfigModel) {
  // A stored preference may carry a reasoning marker solely for validating its
  // default. Only a real mapping may introduce reasoning on a new catalogue.
  const { reasoning: _marker, ...fields } = override
  const next = { ...model, ...fields }
  if (override.defaultSettings !== undefined) defaults(next, model, override)
  if (override.thinkingEfforts === false) {
    next.reasoning = false
    delete next.thinkingLevelMap
  } else if (override.thinkingEfforts) {
    next.reasoning = true
    next.thinkingLevelMap = override.thinkingEfforts
  }
  if (override.mediaCapabilities !== undefined && !override.mediaWire) delete next.mediaWire
  if (!next.mediaCapabilities?.length) delete next.mediaCapabilities
  return next
}

function automaticLimits(next: ConfigModel) {
  if (next.contextWindow && next.maxTokens) next.maxTokens = Math.min(next.maxTokens, next.contextWindow)
  return revalidateDefaults(next, next.defaultSettings)
}

function refreshed(model: ConfigModel, override: ConfigModel) {
  return automaticLimits(project(model, override))
}

/** A refresh can remove candidates. A preference must never create a route for a missing id. */
export function selectedModels(models: ConfigModel[], account: Preferences) {
  if (!account.modelSelection && !account.modelOverrides) return models
  const selected = account.modelSelection && new Set(account.modelSelection)
  const overrides = new Map(account.modelOverrides?.map((m) => [m.id, m]))
  return models
    .filter((m) => !selected || selected.has(m.id))
    .map((model) => {
      const override = overrides.get(model.id)
      if (!override) return model
      return refreshed(model, override)
    })
}

type BoundAccount = { route: string; models: readonly { id: string }[] }

// A subscription can move a model to another route when its default transport changes.
export function requireBoundModels(
  previous: readonly BoundAccount[],
  next: readonly BoundAccount[],
  slots?: AuxiliaryModelSlots,
) {
  for (const target of Object.values(slots ?? {})) {
    if (!target || !previous.some((row) => row.route === target.route)) continue
    if (!next.some((row) => row.route === target.route && row.models.some((m) => m.id === target.model)))
      throw unavailable()
  }
}

// Decide how to obtain model facts before probing. Only a matched connection
// can supply prior state. An unchanged-membership flag alone is not proof.
export function catalogueEditPolicy(
  input: ConfigSaveInput,
  prior: StoredAccount | undefined,
  source: 'static' | 'dynamic' | 'declared' | 'subscription',
) {
  if (
    !prior ||
    input.apiKey !== undefined ||
    input.enabled !== undefined ||
    input.makeDefault !== undefined ||
    input.model !== prior.model
  )
    return 'probe'
  const renamed = input.label !== undefined && input.label !== prior.label
  if (input.modelSelection === undefined && input.models === undefined && renamed) return 'legacy-rename'
  if (
    !input.preserveModelSelection ||
    !input.modelSelection ||
    !Array.isArray(input.models) ||
    input.models.length ||
    input.modelLimitResets ||
    input.defaultSettings !== undefined
  )
    return 'probe'

  // Live membership may change independently of the draft. Validate it against
  // the installed catalogue and its snapshots even during an account edit.
  if (source === 'dynamic') return 'allow-installed'
  if (source !== 'static' || (!renamed && input.networkTimeouts === undefined)) return 'probe'
  const ids = new Set(input.modelSelection)
  return ids.size === input.modelSelection.length &&
    ids.size === prior.models.length &&
    prior.models.every((model) => ids.has(model.id))
    ? 'reuse-saved'
    : 'probe'
}

function checkSelection(
  input: ConfigSaveInput,
  models: ConfigModel[],
  declared: boolean,
  published?: ReadonlySet<string>,
) {
  const selection = input.modelSelection
  if (
    !Array.isArray(selection) ||
    !selection.length ||
    selection.length > 4096 ||
    input.defaultSettings !== undefined
  )
    throw invalid()
  const selected = new Set(selection.map(parseModel))
  if (selected.size !== selection.length || !selected.has(input.model)) throw invalid()
  const offered = new Set(models.map((m) => m.id))
  for (const id of selected) {
    if (offered.has(id)) continue
    // A transient auto-discovered row can disappear between opening and saving.
    // Its ID validates the draft only. It must not become a persisted or routable model.
    if (!published?.has(id)) throw unavailable()
    selected.delete(id)
  }
  if (declared && (input.modelLimitResets || !input.models || models.length !== selection.length))
    throw invalid()
  const seen = new Set<string>()
  if (input.models !== undefined && !Array.isArray(input.models)) throw invalid()
  for (const patch of input.models ?? []) {
    if (
      !patch ||
      !selected.has(patch.id) ||
      seen.has(patch.id) ||
      patch.defaultSettings?.contextWindow !== undefined ||
      patch.reasoning !== undefined ||
      patch.thinkingLevelMap !== undefined ||
      patch.audioRole !== undefined ||
      (!declared && patch.cost !== undefined)
    )
      throw invalid()
    seen.add(patch.id)
  }
  return selected
}

function mergeOverride(saved: ConfigModel | undefined, patch: ConfigModel) {
  const override: ConfigModel = { ...saved, ...patch }
  if (patch.mediaCapabilities !== undefined && !patch.mediaWire) delete override.mediaWire
  if (override.inputUserOverride === false) {
    delete override.input
    delete override.inputUserOverride
  } else if (override.input) override.inputUserOverride = true
  if (override.defaultSettings?.thinking && override.thinkingEfforts === undefined) override.reasoning = true
  else delete override.reasoning
  return checkedConfigModel(override)
}

// Older clients send input/media declarations and the primary model's defaults separately.
// Validate their narrower payload before merging it into any saved editor preferences.
function legacyCatalogue(input: ConfigSaveInput, models: ConfigModel[], existing?: Account) {
  const preferences = copyPreferences(existing)
  const selection = preferences.modelSelection && new Set(preferences.modelSelection)
  const updated = applyInputOverrides(
    selection ? models.filter((m) => selection.has(m.id)) : models,
    input.models,
  )
  if (!preferences.modelOverrides) return { ...preferences, models: updated }
  const edits = new Map(input.models?.map((model) => [model.id, model]))
  preferences.modelOverrides = preferences.modelOverrides.map((saved) => {
    const edit = edits.get(saved.id)
    const settings = saved.id === input.model ? input.defaultSettings : undefined
    if (!edit && settings === undefined) return saved
    // The legacy name identifies the catalogue row. Only the editor can change an alias.
    const patch = { ...edit, id: saved.id, name: saved.name }
    if (settings !== undefined)
      patch.defaultSettings = settings.thinking ? { thinking: settings.thinking } : {}
    return mergeOverride(saved, patch)
  })
  return { ...preferences, models: selectedModels(updated, preferences) }
}

// Automatic catalogues can publish and bind a model between two account saves.
// A saved slot proves prior selection on this route, never live availability.
export function withBoundChoices(account: Account & { route: string }, slots?: AuxiliaryModelSlots): Account {
  if (account.modelSelection || !slots) return account
  const missing = new Set<string>()
  for (const target of Object.values(slots)) {
    if (target?.route === account.route && !account.models.some((model) => model.id === target.model))
      missing.add(target.model)
  }
  if (!missing.size) return account
  return { ...account, models: [...account.models, ...Array.from(missing, (id) => ({ id, name: id }))] }
}

// Only an existing selection on this connection can outlive a verified omission.
// Older writers may have retained just the chosen ID and its sparse overrides.
function retainedChoices(account: Account, offered: Set<string>) {
  const saved = new Map(account.models.map((m) => [m.id, m]))
  const ids = account.modelSelection ?? [...saved.keys()]
  return ids.filter((id) => !offered.has(id)).map((id) => saved.get(id) ?? { id, name: id })
}

export function previewRetained(result: ConfigTestResult, account: Account, published?: Set<string>) {
  if (!result.verified) return result
  const visible = new Set(result.models.map((m) => m.id).filter((id) => !published || published.has(id)))
  const retainedModels = selectedModels(retainedChoices(account, visible), account)
  // An empty list also confirms the saved connection for a negotiated preview.
  return { ...result, retainedModels }
}

export function prepareModels(
  input: ConfigSaveInput,
  models: ConfigModel[],
  declared: boolean,
  existing: Account | undefined,
  publishedIds?: ReadonlySet<string>,
  dynamic = false,
): Preferences & { models: ConfigModel[] } {
  const prior = new Map(existing?.models.map((m) => [m.id, m]))
  const offered = new Set(models.map((m) => m.id))
  if (dynamic && existing) {
    // Store dormant preferences alongside live rows, but never publish them as available.
    const dormant = retainedChoices(existing, offered)
    if (input.model !== existing.model && !offered.has(input.model)) throw unavailable()
    models = [...models, ...dormant]
  }
  if (input.modelSelection === undefined) {
    if (declared) {
      return {
        models: models.map((model) => {
          const saved = prior.get(model.id)
          if (saved?.thinkingEfforts === undefined || model.thinkingEfforts !== undefined) return model
          return checkedConfigModel({
            ...model,
            thinkingEfforts: saved.thinkingEfforts,
            ...(!model.defaultSettings && saved.defaultSettings
              ? { defaultSettings: saved.defaultSettings }
              : {}),
          })
        }),
      }
    }
    return legacyCatalogue(input, models, existing)
  }
  const followCatalogue = dynamic && input.preserveModelSelection && existing && !existing.modelSelection
  const selected = checkSelection(input, models, declared, followCatalogue ? publishedIds : undefined)
  if (declared) {
    if (input.removedModelIds && existing) {
      const removed = new Set(input.removedModelIds)
      if (existing.models.some((m) => !selected.has(m.id) && !removed.has(m.id))) throw invalid()
    }
    return {
      models: models.map((model) => {
        defaults(model, prior.get(model.id), model)
        return checkEditorModel(model)
      }),
    }
  }
  const overrides = new Map(existing?.modelOverrides?.map((m) => [m.id, m]))
  const patches = new Map(input.models?.map((m) => [m.id, m]))
  // Apply clears to sparse overrides before projecting the freshly probed limits.
  for (const reset of input.modelLimitResets ?? []) {
    if (
      !reset ||
      Object.keys(reset).length !== 2 ||
      !selected.has(reset.id) ||
      (reset.field !== 'contextWindow' && reset.field !== 'maxTokens') ||
      patches.get(reset.id)?.[reset.field] !== undefined
    )
      throw invalid()
    const previous = overrides.get(reset.id)
    if (!previous) continue
    const remaining = { ...previous }
    delete remaining[reset.field]
    overrides.set(reset.id, remaining)
  }
  if (input.removedModelIds !== undefined) {
    const removed = new Set(input.removedModelIds)
    // An editor's snapshot can be older than either the save probe or the published catalogue.
    for (const id of existing?.modelSelection ?? prior.keys()) {
      if (!removed.has(id) && (dynamic || offered.has(id) || existing?.modelSelection)) selected.add(id)
    }
    if (followCatalogue) for (const id of offered) selected.add(id)
    for (const id of removed) overrides.delete(id)
  } else {
    // Pre-negotiation editors sent a replacement list, without explicit removals.
    const visible = publishedIds ?? offered
    for (const id of existing?.modelSelection ?? []) if (!visible.has(id)) selected.add(id)
    for (const id of visible) if (!selected.has(id)) overrides.delete(id)
  }
  if (selected.size > 4096) throw invalid()
  const updated = models
    .filter((m) => selected.has(m.id))
    .map((model) => {
      const patch = patches.get(model.id)
      const saved = overrides.get(model.id)
      if (!patch) return saved ? refreshed(model, saved) : model
      const next = project(saved ? project(model, saved) : model, patch)
      if (patch.defaultSettings?.thinking && !supportsModelSettings(next, patch.defaultSettings))
        throw invalid()
      if (patch.inputUserOverride === false) {
        // The fresh listing already excluded this override. Do not project the old input back onto it.
        if (model.input) next.input = model.input
        else delete next.input
        delete next.inputUserOverride
      } else if (patch.input) next.inputUserOverride = true
      overrides.set(model.id, mergeOverride(saved, patch))
      // Apply the same ceiling as a fresh read. A conflicting explicit output
      // limit must still fail, including when only its context was edited.
      const explicit =
        patch.maxTokens !== undefined || (patch.contextWindow !== undefined && saved?.maxTokens !== undefined)
      return checkEditorModel(
        explicit ? revalidateDefaults(next, next.defaultSettings) : automaticLimits(next),
      )
    })
  return {
    models: updated,
    ...(followCatalogue ? {} : { modelSelection: [...selected] }),
    // An empty override list records an editor reset without freezing catalogue membership.
    ...(overrides.size || followCatalogue ? { modelOverrides: [...overrides.values()] } : {}),
  }
}

export function copyPreferences(account?: Preferences): Preferences {
  return {
    ...(account?.modelSelection ? { modelSelection: account.modelSelection } : {}),
    ...(account?.modelOverrides ? { modelOverrides: account.modelOverrides } : {}),
  }
}
