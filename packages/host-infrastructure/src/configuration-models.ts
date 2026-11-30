import type { ConfigModel, ModelRecord, ModelSettings } from '@agnes/protocol'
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

/** Decode both legacy model rows and the current capability/default projection. */
export function normalizeConfigModel(value: unknown): ConfigModel | undefined {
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
        ].includes(key),
    )
  )
    return undefined
  if (typeof value.id !== 'string' || !/^[^\p{Cc}\p{Z}\s]{1,256}$/u.test(value.id)) return undefined
  if (
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    value.name.length > 256 ||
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
          Number.isFinite((value.cost as Record<string, unknown>)[key] as number),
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
  const model = structuredClone(value) as ConfigModel
  if (model.defaultSettings && !supportsModelSettings(model, model.defaultSettings)) return undefined
  return model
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
      settings.contextWindow <= model.contextWindow)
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
    ...(effective.thinkingLevelMap ? { thinkingLevelMap: effective.thinkingLevelMap } : {}),
    contextWindow: effective.contextWindow,
    ...(saved?.thinkingEfforts === undefined ? {} : { thinkingEfforts: saved.thinkingEfforts }),
    ...(saved?.defaultSettings === undefined ? {} : { defaultSettings: saved.defaultSettings }),
    ...(saved?.mediaCapabilities === undefined ? {} : { mediaCapabilities: [...saved.mediaCapabilities] }),
    ...(saved?.mediaWire === undefined ? {} : { mediaWire: saved.mediaWire }),
  }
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

/** Catalogue accounts may customize input types and media generation declarations, never introduce models. */
export function applyInputOverrides(models: ConfigModel[], value: unknown): ConfigModel[] {
  if (value === undefined) return models
  if (!Array.isArray(value) || value.length === 0 || value.length > 4096)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const declarations = value.map(normalizeConfigModel)
  const allowedKeys = new Set(['id', 'name', 'input', 'mediaCapabilities', 'mediaWire'])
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
      ...(found.input !== undefined ? { input: [...found.input] } : {}),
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
