import type { ConfigAccount, ConfigModel, ConfigSaveInput } from '@agnes/protocol'
import { COMPATIBLE_PROVIDER } from './account-tiles.js'

export type AccountModelPayload = Pick<
  ConfigSaveInput,
  'modelLimitResets' | 'removedModelIds' | 'preserveModelSelection'
> & {
  modelSelection: string[]
  models: ConfigModel[]
}

function identity(model: ConfigModel): ConfigModel {
  return { id: model.id, name: model.name.trim() ? model.name : model.id }
}

/** Compatible accounts declare the whole selection. Never echo host-only catalogue facts or budgets. */
function declaration(model: ConfigModel): ConfigModel {
  const next = identity(model)
  for (const key of ['contextWindow', 'maxTokens'] as const) {
    if (model[key] !== undefined) next[key] = model[key]
  }
  if (model.limitsUserOverride) next.limitsUserOverride = true
  if (model.cost) next.cost = model.cost
  if (model.input && model.inputUserOverride !== false) next.input = model.input
  if (model.inputUserOverride !== undefined) next.inputUserOverride = model.inputUserOverride
  if (model.mediaCapabilities) next.mediaCapabilities = model.mediaCapabilities
  if (model.mediaWire) next.mediaWire = model.mediaWire
  if (model.thinkingEfforts !== undefined) next.thinkingEfforts = model.thinkingEfforts
  else if (model.thinkingLevelMap) {
    // Standard catalogue efforts are refreshed by Host. Only a nonstandard preview needs adoption.
    const entries = Object.entries(model.thinkingLevelMap)
    if (entries.every(([level]) => level === 'off') || entries.some(([level, wire]) => level !== wire))
      next.thinkingEfforts = model.thinkingLevelMap
  }
  if (model.defaultSettings?.thinking) next.defaultSettings = { thinking: model.defaultSettings.thinking }
  return next
}

function differs(left: unknown, right: unknown) {
  return JSON.stringify(left) !== JSON.stringify(right)
}

/** A catalogue selection is independent of preferences. An untouched projection must not pin a capability. */
function override(model: ConfigModel, base: ConfigModel): ConfigModel | undefined {
  const patch = identity(model)
  let changed = patch.name !== base.name
  for (const key of ['contextWindow', 'maxTokens'] as const) {
    if (model[key] === undefined || model[key] === base[key]) continue
    patch[key] = model[key]
    changed = true
  }
  if (model.thinkingEfforts !== undefined && differs(model.thinkingEfforts, base.thinkingEfforts)) {
    patch.thinkingEfforts = model.thinkingEfforts
    changed = true
  }
  const thinking = model.defaultSettings?.thinking
  if (thinking !== base.defaultSettings?.thinking) {
    patch.defaultSettings = thinking ? { thinking } : {}
    changed = true
  }
  if (differs(model.input, base.input) || model.inputUserOverride !== base.inputUserOverride) {
    if (model.inputUserOverride !== false) patch.input = model.input ?? ['text']
    patch.inputUserOverride = model.inputUserOverride ?? true
    changed = true
  }
  if (differs(model.mediaCapabilities, base.mediaCapabilities) || model.mediaWire !== base.mediaWire) {
    patch.mediaCapabilities = model.mediaCapabilities ?? []
    if (model.mediaWire) patch.mediaWire = model.mediaWire
    changed = true
  }
  return changed ? patch : undefined
}

// Resetting connection fields can empty the selection. Only a confirmed removal
// of a previously visible or retained choice authorizes deleting that ID.
export function modelMembership(
  initial: ReadonlySet<string>,
  selected: readonly ConfigModel[],
  retained: ReadonlyMap<string, ConfigModel>,
  removed: ReadonlyMap<string, ConfigModel>,
) {
  const current = new Set(selected.map((model) => model.id))
  const removedModelIds = [...removed.keys()].filter(
    (id) => !current.has(id) && (initial.has(id) || retained.has(id)),
  )
  const unchanged =
    !removedModelIds.length &&
    [...initial].every((id) => current.has(id)) &&
    selected.every((model) => initial.has(model.id) || retained.has(model.id))
  return {
    removedModelIds,
    ...(unchanged ? { preserveModelSelection: true as const } : {}),
  }
}

export function accountModelPayload(
  selected: readonly ConfigModel[],
  compatible: boolean,
  original: ReadonlyMap<string, ConfigModel> = new Map(),
): AccountModelPayload {
  const models: ConfigModel[] = []
  const modelLimitResets: NonNullable<ConfigSaveInput['modelLimitResets']> = []
  for (const model of selected) {
    const base = original.get(model.id) ?? model
    if (!compatible) {
      for (const field of ['contextWindow', 'maxTokens'] as const)
        if (base[field] !== undefined && model[field] === undefined)
          modelLimitResets.push({ id: model.id, field })
    }
    const patch = compatible ? declaration(model) : override(model, base)
    if (patch) models.push(patch)
  }
  return {
    modelSelection: selected.map((model) => model.id),
    models,
    ...(modelLimitResets.length ? { modelLimitResets } : {}),
  }
}

// An older save path rejects reasoning declarations. Omit the entire preference so Host can
// retain the existing map and its default, including the historical budget.
export function legacyDeclaration(model: ConfigModel): ConfigModel {
  if (model.thinkingEfforts === undefined) return model
  const { thinkingEfforts, thinkingLevelMap, reasoning, defaultSettings, ...rest } = model
  return rest
}

export function switchModelPayload(
  account: ConfigAccount,
  model: string,
  expectedRevision: number,
  editor: boolean,
  explicitRemovals = false,
): ConfigSaveInput {
  const compatible = account.providerId === COMPATIBLE_PROVIDER
  const target = account.models.find((entry) => entry.id === model)
  const defaultSettings =
    compatible && target?.thinkingEfforts !== undefined ? undefined : target?.defaultSettings
  return {
    providerId: account.providerId,
    accountId: account.accountId,
    label: account.label,
    ...(account.baseUrl ? { baseUrl: account.baseUrl } : {}),
    model,
    ...(account.networkTimeouts ? { networkTimeouts: account.networkTimeouts } : {}),
    expectedRevision,
    ...(editor && explicitRemovals ? { removedModelIds: [], preserveModelSelection: true } : {}),
    ...(editor
      ? accountModelPayload(account.models, compatible)
      : {
          ...(compatible && account.models.length ? { models: account.models.map(legacyDeclaration) } : {}),
          ...(defaultSettings ? { defaultSettings } : {}),
        }),
  }
}
