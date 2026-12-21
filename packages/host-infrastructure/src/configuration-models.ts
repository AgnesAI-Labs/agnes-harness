import type { ConfigAccount, ConfigModel, ModelRecord, ModelSettings } from '@agnes/protocol'
import { minimumContextBudget } from '@agnes/protocol'
import { ConfigurationError } from './configuration-error.js'

const levels = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function normalizeModelSettings(value: unknown): ModelSettings | undefined {
  if (!object(value) || Object.keys(value).some((key) => !['thinking', 'contextWindow'].includes(key)))
    return undefined
  if ('thinking' in value && (typeof value.thinking !== 'string' || !levels.has(value.thinking)))
    return undefined
  if (
    'contextWindow' in value &&
    (!Number.isSafeInteger(value.contextWindow) || (value.contextWindow as number) < 1)
  )
    return undefined
  return { ...value } as ModelSettings
}

/** Validate a model draft before reconciling its adapter-owned capabilities. */
export function normalizeConfigModelFields(value: unknown): ConfigModel | undefined {
  if (
    !object(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          'id',
          'name',
          'thinkingEfforts',
          'reasoning',
          'thinkingLevelMap',
          'contextWindow',
          'maxTokens',
          'cost',
          'defaultSettings',
          'audioRole',
          'mediaCapabilities',
          'mediaWire',
          'input',
          'inputUserOverride',
          'limitsUserOverride',
        ].includes(key),
    )
  )
    return undefined
  if (typeof value.id !== 'string' || !/^[^\p{Cc}\p{Z}\s]{1,256}$/u.test(value.id)) return undefined
  if (
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    [...value.name].length > 256 ||
    /\p{Cc}/u.test(value.name)
  )
    return undefined
  const map = (v: unknown) =>
    object(v) &&
    Object.keys(v).length > 0 &&
    Object.entries(v).every(
      ([key, wire]) => levels.has(key) && typeof wire === 'string' && wire.trim().length > 0,
    )
  if ('thinkingEfforts' in value && value.thinkingEfforts !== false && !map(value.thinkingEfforts))
    return undefined
  if ('thinkingLevelMap' in value && !map(value.thinkingLevelMap)) return undefined
  if (
    'input' in value &&
    (!Array.isArray(value.input) ||
      value.input.length === 0 ||
      new Set(value.input).size !== value.input.length ||
      value.input.some((one) => one !== 'text' && one !== 'image'))
  )
    return undefined
  if (
    'inputUserOverride' in value &&
    (typeof value.inputUserOverride !== 'boolean' || (value.inputUserOverride && !value.input))
  )
    return undefined
  if ('limitsUserOverride' in value && value.limitsUserOverride !== true) return undefined
  if ('reasoning' in value && typeof value.reasoning !== 'boolean') return undefined
  if (
    'contextWindow' in value &&
    (!Number.isSafeInteger(value.contextWindow) || (value.contextWindow as number) < 1)
  )
    return undefined
  if ('maxTokens' in value && (!Number.isSafeInteger(value.maxTokens) || (value.maxTokens as number) < 1))
    return undefined
  if (
    'cost' in value &&
    (!object(value.cost) ||
      Object.keys(value.cost).length !== 4 ||
      !['input', 'output', 'cacheRead', 'cacheWrite'].every(
        (key) =>
          typeof (value.cost as Record<string, unknown>)[key] === 'number' &&
          Number.isFinite((value.cost as Record<string, unknown>)[key] as number) &&
          (value.cost as Record<string, number>)[key]! >= 0,
      ))
  )
    return undefined
  if ('audioRole' in value && value.audioRole !== 'transcribe' && value.audioRole !== 'speech')
    return undefined
  if (
    'mediaCapabilities' in value &&
    (!Array.isArray(value.mediaCapabilities) ||
      new Set(value.mediaCapabilities).size !== value.mediaCapabilities.length ||
      value.mediaCapabilities.some((one) => one !== 'image' && one !== 'video'))
  )
    return undefined
  if (
    'mediaWire' in value &&
    value.mediaWire !== 'openrouter-images' &&
    value.mediaWire !== 'chat-modalities' &&
    value.mediaWire !== 'openai-images' &&
    value.mediaWire !== 'openai-videos'
  )
    return undefined
  if ('defaultSettings' in value && normalizeModelSettings(value.defaultSettings) === undefined)
    return undefined
  return structuredClone(value) as ConfigModel
}

/** Decode both legacy model rows and the current capability/default projection. */
export function normalizeConfigModel(value: unknown): ConfigModel | undefined {
  const model = normalizeConfigModelFields(value)
  if (model?.defaultSettings && !supportsModelSettings(model, model.defaultSettings)) return undefined
  return model
}

export function checkedDefaults(model: ConfigModel, value: unknown): ModelSettings {
  const settings = normalizeModelSettings(value)
  if (
    !settings ||
    !supportsModelSettings(model, settings) ||
    (settings.contextWindow !== undefined &&
      settings.contextWindow < minimumContextBudget(model.contextWindow))
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return settings
}

export function checkedConfigModel(model: ConfigModel) {
  const checked = normalizeConfigModel(model)
  if (!checked) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return checked
}

/** Keep each durable preference only while the current model still supports it. */
export function revalidateDefaults(
  model: ConfigModel,
  previous: ConfigModel['defaultSettings'],
): ConfigModel {
  const { defaultSettings: _old, ...base } = model
  const settings = Object.fromEntries(
    Object.entries(previous ?? {}).filter(([key, value]) => supportsModelSettings(base, { [key]: value })),
  )
  return Object.keys(settings).length ? { ...base, defaultSettings: settings } : base
}

export function supportsModelSettings(
  model: Pick<ConfigModel, 'reasoning' | 'thinkingLevelMap' | 'thinkingEfforts' | 'contextWindow'>,
  settings: ModelSettings,
): boolean {
  const reasoning = model.thinkingEfforts === false ? false : model.thinkingEfforts ? true : model.reasoning
  const map = model.thinkingEfforts || model.thinkingLevelMap
  return (
    (settings.thinking === undefined ||
      (reasoning === true && (!map || Object.hasOwn(map, settings.thinking)))) &&
    (settings.contextWindow === undefined ||
      model.contextWindow === undefined ||
      (settings.contextWindow >= minimumContextBudget(model.contextWindow) &&
        settings.contextWindow <= model.contextWindow))
  )
}

/** Catalogue defaults and saved input declarations are projected together when re-testing. */
export function configModel(record: ModelRecord, saved?: ConfigModel): ConfigModel {
  const effective = applyModelConfiguration(record, saved)
  return {
    id: effective.id,
    name: effective.name,
    reasoning: effective.reasoning,
    input: [...effective.input],
    ...(saved?.inputUserOverride ? { inputUserOverride: true } : {}),
    ...(effective.thinkingLevelMap ? { thinkingLevelMap: effective.thinkingLevelMap } : {}),
    contextWindow: effective.contextWindow,
    maxTokens: effective.maxTokens,
    ...(saved?.thinkingEfforts === undefined ? {} : { thinkingEfforts: saved.thinkingEfforts }),
    ...(saved?.defaultSettings === undefined ? {} : { defaultSettings: saved.defaultSettings }),
    ...(saved?.mediaCapabilities === undefined ? {} : { mediaCapabilities: [...saved.mediaCapabilities] }),
    ...(saved?.mediaWire === undefined ? {} : { mediaWire: saved.mediaWire }),
  }
}

/** Preserve retired rows for Settings while excluding their accounts from default routing. */
export async function staticAccountModels(
  catalogue: Promise<{ records: ModelRecord[] }>,
  account: { accountId: string; model: string; models: ConfigModel[] },
  unavailable: Set<string>,
): Promise<ConfigModel[]> {
  const { records } = await catalogue.catch(() => ({ records: [] }))
  const byId = new Map(records.map((record) => [record.id, record]))
  if (!byId.has(account.model)) unavailable.add(account.accountId)
  return account.models.map((saved) => {
    const record = byId.get(saved.id)
    return record ? configModel(record, saved) : structuredClone(saved)
  })
}

/** Project an installed catalogue while retaining each model's saved configuration. */
export function configModels(
  records: readonly ModelRecord[],
  saved: readonly ConfigModel[] = [],
): ConfigModel[] {
  return records.map((record) =>
    configModel(
      record,
      saved.find((model) => model.id === record.id),
    ),
  )
}

export function applyModelConfiguration(record: ModelRecord, saved?: ConfigModel): ModelRecord {
  let effective = record
  if (saved?.thinkingEfforts === false) {
    const { thinkingLevelMap: _drop, ...rest } = record
    effective = { ...rest, reasoning: false }
  } else if (saved?.thinkingEfforts)
    effective = { ...record, reasoning: true, thinkingLevelMap: saved.thinkingEfforts }
  return {
    ...effective,
    ...(saved?.input === undefined ? {} : { input: [...saved.input] }),
    ...(saved?.defaultSettings === undefined ? {} : { defaultSettings: saved.defaultSettings }),
    ...(saved?.mediaCapabilities === undefined ? {} : { mediaCapabilities: [...saved.mediaCapabilities] }),
    ...(saved?.mediaWire === undefined ? {} : { mediaWire: saved.mediaWire }),
  }
}

export function resetInputOverrides(models: unknown) {
  return new Set<string>(
    Array.isArray(models) ? models.filter((m) => m?.inputUserOverride === false).map((m) => m.id) : [],
  )
}

/** Only explicit choices survive a fresh endpoint listing. */
export function explicitModelInputs(
  models: ConfigModel[],
  reset: ReadonlySet<string>,
  legacyCatalogue = false,
) {
  return models.map((model) => {
    if (!reset.has(model.id) && model.inputUserOverride) return model
    if (
      legacyCatalogue &&
      !reset.has(model.id) &&
      model.maxTokens === undefined &&
      model.input?.length === 1 &&
      model.input[0] === 'text'
    )
      return { ...model, inputUserOverride: true }
    const { input: _echo, inputUserOverride: _flag, ...rest } = model
    return rest
  })
}

/** Catalogue accounts may customize input types and media generation declarations, never introduce models. */
export function applyInputOverrides(models: ConfigModel[], value: unknown): ConfigModel[] {
  if (value === undefined) return models
  if (!Array.isArray(value) || value.length === 0 || value.length > 4096)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const declarations = value.map(normalizeConfigModel)
  const allowedKeys = new Set(['id', 'name', 'input', 'inputUserOverride', 'mediaCapabilities', 'mediaWire'])
  if (
    declarations.some(
      (m) =>
        !m ||
        (m.input === undefined && m.mediaCapabilities === undefined && m.mediaWire === undefined) ||
        !models.some((base) => base.id === m.id),
    ) ||
    declarations.some((m) => m && Object.keys(m).some((k) => !allowedKeys.has(k))) ||
    new Set(declarations.map((m) => m?.id)).size !== declarations.length
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return models.map((m) => {
    const found = declarations.find((d) => d?.id === m.id)
    if (!found) return m
    const next: ConfigModel = {
      ...m,
      ...(found.input !== undefined && found.inputUserOverride !== false
        ? { input: [...found.input], inputUserOverride: true }
        : {}),
    }
    if (found.mediaCapabilities !== undefined) {
      if (found.mediaCapabilities.length > 0) next.mediaCapabilities = [...found.mediaCapabilities]
      else delete next.mediaCapabilities
    }
    if (found.mediaWire !== undefined) next.mediaWire = found.mediaWire
    else if (found.mediaCapabilities !== undefined && found.mediaCapabilities.length === 0)
      delete next.mediaWire
    return next
  })
}

/** What the built-in catalogues say about one model id: the input types it accepts and its limits. */
export type CatalogueFacts = Readonly<{
  input?: ModelRecord['input']
  contextWindow: number
  maxTokens: number
}>

/** The input types part of catalogue facts, for ids whose catalogues agree on at least one. */
export function factsInputs(
  facts: ReadonlyMap<string, CatalogueFacts>,
): ReadonlyMap<string, ModelRecord['input']> {
  const inputs = new Map<string, ModelRecord['input']>()
  for (const [id, fact] of facts) if (fact.input) inputs.set(id, fact.input)
  return inputs
}

export const QWEN_PREVIEW_MODEL = 'qwen4-max-preview'

export async function retiredQwenPreview(
  row: { id: string; authType: string; model: string; models: readonly { id: string }[] },
  records: () => Promise<readonly { id: string }[]>,
): Promise<'selected' | 'secondary' | undefined> {
  if (row.id !== 'qwen' || row.authType !== 'api-key') return
  const selection = row.model === QWEN_PREVIEW_MODEL ? 'selected' : 'secondary'
  if (selection === 'secondary' && !row.models.some(({ id }) => id === QWEN_PREVIEW_MODEL)) return
  if (!(await records()).some(({ id }) => id === QWEN_PREVIEW_MODEL)) return selection
}

export async function filterRetiredMediaAccount<
  T extends { id: string; authType: string; model: string; models: ConfigModel[] },
>(row: T, records: () => Promise<readonly { id: string }[]>): Promise<T | undefined> {
  const retired = await retiredQwenPreview(row, records)
  if (retired === 'selected') return undefined
  return retired ? { ...row, models: row.models.filter(({ id }) => id !== QWEN_PREVIEW_MODEL) } : row
}

export function projectConfigAccount(
  row: Pick<ConfigAccount, 'accountId' | 'label' | 'route' | 'baseUrl' | 'model' | 'enabled'> & {
    id: string
    authType: 'api-key' | 'oauth'
    networkTimeouts?: ConfigAccount['networkTimeouts'] | undefined
  },
  models: ConfigModel[],
  availability: Pick<ConfigAccount, 'credentialConfigured' | 'credentialIssue'>,
): ConfigAccount {
  return {
    accountId: row.accountId,
    label: row.label,
    providerId: row.id,
    route: row.route,
    baseUrl: row.baseUrl,
    ...(row.networkTimeouts === undefined ? {} : { networkTimeouts: row.networkTimeouts }),
    model: row.model,
    models,
    enabled: row.enabled,
    authType: row.authType,
    ...availability,
  }
}
