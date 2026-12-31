import { isDeepStrictEqual } from 'node:util'
import type {
  AuxiliaryModelSlots,
  ConfigModel,
  ConfigSaveInput,
  ConfigTestResult,
  ModelRecord,
  RouteDecl,
  SessionDefaults,
} from '@agnes/protocol'
import { ConfigurationError } from './configuration-error.js'
import {
  applyModelConfiguration,
  type CatalogueFacts,
  normalizeConfigModelFields,
  revalidateDefaults,
} from './configuration-models.js'
import { isPayloadOnlyEntry } from './configuration-payload-only.js'

type CompatibleEntry = Readonly<{
  id: string
  api: string
  baseUrl: string
  capabilities?: Readonly<{ declaredModels?: boolean }>
}>
/** What the injected known-model table says about an id; the table itself lives in the AI package. */
export type KnownModels = (id: string) =>
  | Readonly<{
      contextWindow: number
      maxTokens: number
      thinkingReplay: 'native'
      input?: readonly ModelRecord['input'][number][]
    }>
  | undefined
type Listing =
  | Readonly<{
      excludedModelIds?: readonly string[]
      ids: readonly string[]
      thinkingLevelMaps?: Readonly<Record<string, Readonly<Record<string, string>>>>
      contextWindows?: Readonly<Record<string, number>>
      maxTokens?: Readonly<Record<string, number>>
      inputs?: Readonly<Record<string, readonly ModelRecord['input'][number][]>>
    }>
  | Readonly<{ failure: NonNullable<ConfigTestResult['catalogueError']> }>

/**
 * An entry for any OpenAI-compatible server at an address the person gives. Its accounts declare
 * their own models: what the endpoint lists, or ids typed by hand, never a reviewed catalogue.
 */
export const isCompatibleEntry = (entry: {
  api: string
  capabilities?: Readonly<{ declaredModels?: boolean }>
}): boolean => entry.capabilities?.declaredModels === true

/** Whether an account of this entry carries its own model list rather than a catalogue's. */
export const declaresModels = (entry: {
  api: string
  capabilities?: Readonly<{ payloadOnly?: boolean; declaredModels?: boolean }>
}): boolean => isPayloadOnlyEntry(entry) || isCompatibleEntry(entry)

/**
 * What a keyless account stores in place of a key. The wire library sends no request without one,
 * so a server that wants none is sent this, never another account's key. Listing sends nothing.
 */
export const KEYLESS_CREDENTIAL = 'no-key'

/**
 * Capacity for a model nobody described. It stays cautious: an endpoint refuses a request whose
 * output limit does not fit its real window, and a window assumed too large delays compaction until
 * the endpoint refuses the whole conversation.
 */
const FALLBACK_LIMITS = { contextWindow: 128_000, maxTokens: 8_192 } as const
/** A model described with a window this large is given room for long answers. */
const LARGE_CONTEXT_WINDOW = 1_000_000
const LARGE_WINDOW_MAX_TOKENS = 128_000

/** Limits for a model that no table knows, given the window its endpoint or its user declared. */
const unknownModelLimits = (contextWindow: number = FALLBACK_LIMITS.contextWindow) => ({
  contextWindow,
  maxTokens:
    contextWindow >= LARGE_CONTEXT_WINDOW
      ? LARGE_WINDOW_MAX_TOKENS
      : Math.min(contextWindow, FALLBACK_LIMITS.maxTokens),
})

const hasFallbackLimits = (model: ConfigModel) =>
  model.contextWindow === FALLBACK_LIMITS.contextWindow && model.maxTokens === FALLBACK_LIMITS.maxTokens
const MAX_MODELS = 4096

const declared = (id: string, knownModel: KnownModels, contextWindow?: number): ConfigModel => {
  const limits = knownModel(id) ?? unknownModelLimits(contextWindow)
  return { id, name: id, contextWindow: limits.contextWindow, maxTokens: limits.maxTokens }
}

/** Older declared accounts materialized both fallback limits even when neither was set. */
export function upgradeLegacyLimits(model: ConfigModel, knownModel: KnownModels): ConfigModel {
  if (model.limitsUserOverride || !hasFallbackLimits(model)) return model
  const known = knownModel(model.id)
  return known ? { ...model, contextWindow: known.contextWindow, maxTokens: known.maxTokens } : model
}

/** The registry's stand-in address is not an address: an account has to give one. */
function requireAddress(entry: CompatibleEntry, baseUrl: string): void {
  if (baseUrl.replace(/\/$/, '') === entry.baseUrl.replace(/\/$/, ''))
    throw new ConfigurationError('CONFIG_INVALID_INPUT', undefined, undefined, 'baseUrl')
}

/** Only standard Chat Completions efforts may be adopted without explicit configuration. */
function standardThinkingMap(map: ConfigModel['thinkingLevelMap']): ConfigModel['thinkingLevelMap'] {
  if (!map) return
  const entries = Object.entries(map)
  if (entries.some(([level]) => level !== 'off') && entries.every(([level, effort]) => level === effort))
    return map
}

/**
 * The editor may set effort overrides. Legacy callers may echo an unchanged override from the same
 * connection or echo standard catalogue capability fields, which are replaced on save.
 */
function compatibleModels(
  entry: CompatibleEntry,
  baseUrl: string,
  value: unknown,
  chatModelAllowed: (id: string) => boolean,
  knownModel: KnownModels,
  selection?: Pick<ConfigSaveInput, 'model' | 'defaultSettings' | 'modelSelection'>,
  previous?: readonly ConfigModel[],
): ConfigModel[] {
  requireAddress(entry, baseUrl)
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MODELS)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const efforts = new Map(previous?.map((m) => [m.id, m.thinkingEfforts]))
  const models = value.map((row) => {
    const candidate =
      row !== null &&
      typeof row === 'object' &&
      !Array.isArray(row) &&
      'id' in row &&
      selection !== undefined &&
      row.id === selection.model &&
      selection.defaultSettings !== undefined
        ? { ...row, defaultSettings: selection.defaultSettings }
        : row
    const model = normalizeConfigModelFields(candidate)
    if (
      model === undefined ||
      model.audioRole !== undefined ||
      (model.thinkingEfforts !== undefined &&
        !selection?.modelSelection &&
        !isDeepStrictEqual(model.thinkingEfforts, efforts.get(model.id))) ||
      ((model.reasoning !== undefined || model.thinkingLevelMap !== undefined) &&
        (selection?.modelSelection ||
          model.reasoning !== true ||
          !standardThinkingMap(model.thinkingLevelMap)))
    )
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    if (!chatModelAllowed(model.id)) throw new ConfigurationError('CONFIG_CHAT_MODEL_REQUIRED')
    const legacy = model.input && Object.keys(model).every((k) => ['id', 'name', 'input'].includes(k))
    // Marked limits are ceilings for later reports, so one that was not chosen stays absent.
    const declaredModel: ConfigModel = model.limitsUserOverride
      ? { ...model }
      : { ...declared(model.id, knownModel, model.contextWindow), ...model }
    // For a known model the pair is a choice: without the mark, the table values would replace it.
    if (model.maxTokens !== undefined && knownModel(model.id) && hasFallbackLimits(declaredModel))
      declaredModel.limitsUserOverride = true
    if (!model.maxTokens && declaredModel.contextWindow && declaredModel.maxTokens)
      declaredModel.maxTokens = Math.min(declaredModel.contextWindow, declaredModel.maxTokens)
    return { ...declaredModel, ...(legacy ? { inputUserOverride: true } : {}) }
  })
  if (new Set(models.map((model) => model.id)).size !== models.length)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return models
}

/**
 * Lists what the endpoint offers, with the given key, the saved one, or none. Every listed id is
 * offered unless it is a known generation model; a listing that fails is not an error but an unverified result that says why, so the
 * models can still be typed by hand.
 */
async function testCompatibleAccount(
  args: {
    entry: CompatibleEntry
    preview?: boolean
    baseUrl: string
    apiKey: string | undefined
    saved?: ConfigModel[] | undefined
    saving?: boolean
  },
  deps: {
    chatModelAllowed: (id: string) => boolean
    knownModel: KnownModels
    catalogFacts?: (api: string, baseUrl: string) => Promise<ReadonlyMap<string, CatalogueFacts>>
    list: (api: string, baseUrl: string, credential: string | undefined) => Promise<Listing>
  },
): Promise<ConfigTestResult> {
  const { entry, baseUrl, apiKey } = args
  requireAddress(entry, baseUrl)
  const listing = await deps.list(entry.api, baseUrl, apiKey)
  if ('failure' in listing) {
    const { reason, status } = listing.failure
    const unavailable =
      reason === 'network' || reason === 'timeout' || (reason === 'http' && status !== 401 && status !== 403)
    // A manual save can proceed without /models. Only use facts saved for this same connection.
    const models = args.saving && unavailable ? (args.saved ?? []) : []
    return { models, verified: false, catalogueError: listing.failure }
  }
  const savedModels = new Map(args.saved?.map((model) => [model.id, model]))
  const ids = listing.ids.filter(deps.chatModelAllowed)
  const contexts = new Map(Object.entries(listing.contextWindows ?? {}))
  const outputs = new Map(Object.entries(listing.maxTokens ?? {}))
  const inputs = new Map(Object.entries(listing.inputs ?? {}))
  const catalog: ReadonlyMap<string, CatalogueFacts> =
    (await deps.catalogFacts?.(entry.api, args.baseUrl)) ?? new Map()
  return {
    models: ids.map((id) => {
      // What the endpoint reports wins, then what the catalogues know about the same id.
      const contextWindow = contexts.get(id) ?? catalog.get(id)?.contextWindow
      const savedModel = savedModels.get(id)
      // The saved fallback pair is not a choice, although earlier versions marked it as one when an
      // editor sent it back. A window reported later replaces both of its limits.
      const undescribed = !deps.knownModel(id) && (!savedModel || hasFallbackLimits(savedModel))
      const maxTokens =
        outputs.get(id) ??
        catalog.get(id)?.maxTokens ??
        (undescribed && contextWindow !== undefined ? unknownModelLimits(contextWindow).maxTokens : undefined)
      const input = savedModel?.inputUserOverride
        ? savedModel.input
        : (inputs.get(id) ?? catalog.get(id)?.input ?? deps.knownModel(id)?.input)
      const {
        input: _oldInput,
        reasoning: _oldReasoning,
        thinkingLevelMap: _oldMap,
        ...base
      } = savedModel ?? declared(id, deps.knownModel)
      const maps = listing.thinkingLevelMaps
      const mapping = maps && Object.hasOwn(maps, id) ? maps[id] : undefined
      const thinkingLevelMap = args.preview ? mapping : standardThinkingMap(mapping)
      if (undescribed && contextWindow !== undefined) delete base.limitsUserOverride
      const ceiling = base.limitsUserOverride ? base : undefined
      const window = Math.min(
        contextWindow ?? base.contextWindow ?? Infinity,
        ceiling?.contextWindow ?? Infinity,
      )
      const output = maxTokens ?? base.maxTokens
      return revalidateDefaults(
        {
          ...structuredClone(base),
          ...(thinkingLevelMap && base.thinkingEfforts === undefined
            ? { reasoning: true, thinkingLevelMap }
            : {}),
          ...(contextWindow === undefined ? {} : { contextWindow: window }),
          ...(output === undefined
            ? {}
            : { maxTokens: Math.min(output, ceiling?.maxTokens ?? Infinity, window) }),
          ...(input === undefined ? {} : { input: [...input] }),
        },
        base.defaultSettings,
      )
    }),
    verified: true,
    ...(listing.excludedModelIds?.length ? { excludedModelIds: [...listing.excludedModelIds] } : {}),
  }
}

/** Reconcile returning catalogue echoes without replacing user choices or hand-entered IDs. */
export async function reconcileDeclaredModels(
  models: ConfigModel[],
  reset: ReadonlySet<string>,
  refresh: () => Promise<ConfigTestResult>,
): Promise<ConfigModel[]> {
  const fresh = await refresh()
  const offered = new Map(fresh.models.map((model) => [model.id, model]))
  const excluded = new Set(fresh.excludedModelIds)
  return models
    .filter((m) => !excluded.has(m.id))
    .map((model) => {
      const { reasoning: _echo, thinkingLevelMap: oldMap, ...fields } = model
      const next: ConfigModel = fields
      const listed = offered.get(model.id)
      const thinkingLevelMap =
        model.thinkingEfforts === undefined && listed?.reasoning === true
          ? standardThinkingMap(listed.thinkingLevelMap)
          : undefined
      if (thinkingLevelMap) {
        next.reasoning = true
        next.thinkingLevelMap = thinkingLevelMap
      }
      const defaults = next.defaultSettings
      if (
        defaults?.thinking !== undefined &&
        model.thinkingEfforts === undefined &&
        oldMap &&
        Object.hasOwn(oldMap, defaults.thinking) &&
        (!thinkingLevelMap || !Object.hasOwn(thinkingLevelMap, defaults.thinking))
      ) {
        // A stale draft may echo a now unavailable default. Keep its independent context budget;
        // an explicitly requested default is still checked against the fresh model by the caller.
        if (defaults.contextWindow !== undefined)
          next.defaultSettings = { contextWindow: defaults.contextWindow }
        else delete next.defaultSettings
      }
      if (!model.inputUserOverride && (model.input || reset.has(model.id))) {
        const input = fresh.verified ? listed?.input : (['text'] as const)
        if (input) next.input = [...input]
        else delete next.input
        delete next.inputUserOverride
      }
      return next
    })
}

/**
 * Probed standard efforts use the standard chat field and native replay of signed reasoning,
 * without changing the system role or adding history placeholders. Without probed efforts,
 * reasoning that the endpoint returned is still replayed, and explicit user overrides apply. Efforts
 * that the account declares turn native replay on for a known model too.
 */
function compatibleModelRecord(
  account: Readonly<{ route: string; baseUrl: string }>,
  api: string,
  model: ConfigModel,
  knownModel: KnownModels,
): ModelRecord {
  const known = knownModel(model.id)
  const limits = known ?? unknownModelLimits(model.contextWindow)
  const contextWindow = model.contextWindow ?? limits.contextWindow
  const thinkingLevelMap =
    model.thinkingEfforts === undefined && model.reasoning === true
      ? standardThinkingMap(model.thinkingLevelMap)
      : undefined
  const record: ModelRecord = {
    id: model.id,
    name: model.name,
    api,
    route: account.route,
    baseUrl: account.baseUrl,
    reasoning: thinkingLevelMap !== undefined,
    ...(thinkingLevelMap
      ? {
          thinkingLevelMap,
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            thinkingFormat: 'openai',
            requiresReasoningContentOnAssistantMessages: false,
          },
        }
      : {}),
    input: [...(known?.input ?? ['text'])],
    ...(model.cost ? {} : { pricingUnknown: true as const }),
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: Math.min(model.maxTokens ?? limits.maxTokens, contextWindow),
    toolCallFormats: ['native'],
    // Declared levels make it a reasoning model under any name, such as a gateway's own alias. A
    // provider with interleaved thinking refuses or degrades a tool loop whose reasoning is missing.
    // Reasoning goes back only when the endpoint returned some. A model that does not get its own
    // reasoning back plans the whole task again at each step. Turning reasoning off also stops this.
    thinkingReplay:
      thinkingLevelMap || model.thinkingEfforts
        ? 'native'
        : (known?.thinkingReplay ?? (model.thinkingEfforts === false ? 'drop' : 'native')),
    contract_id: null,
  }
  return applyModelConfiguration(record, model)
}

function compatibleRoute(
  account: Readonly<{
    route: string
    baseUrl: string
    label: string
    credentialRef: string
    model: string
    models: readonly ConfigModel[]
    networkTimeouts?: ConfigSaveInput['networkTimeouts']
  }>,
  api: string,
  chatModelAllowed: (id: string) => boolean,
  knownModel: KnownModels,
): RouteDecl & { models: ModelRecord[] } {
  if (!chatModelAllowed(account.model)) throw new ConfigurationError('CONFIG_CHAT_MODEL_REQUIRED')
  const models = account.models
    .filter((model) => chatModelAllowed(model.id))
    .map((model) => compatibleModelRecord(account, api, model, knownModel))
  models.sort((a, b) => (a.id === account.model ? -1 : b.id === account.model ? 1 : 0))
  return {
    route: account.route,
    api,
    baseUrl: account.baseUrl,
    ...(account.networkTimeouts === undefined ? {} : { networkTimeouts: account.networkTimeouts }),
    credentialRef: account.credentialRef,
    displayName: account.label,
    models,
  }
}

/** Missing declarations inherit catalogue facts without rewriting saved accounts. */
function inputDefaults(model: ConfigModel, inputs: ReadonlyMap<string, ModelRecord['input']>): ConfigModel {
  const input = model.input ?? inputs.get(model.id)
  return { ...structuredClone(model), ...(input === undefined ? {} : { input: [...input] }) }
}

/** Bind the adapter-owned conversation policy at the existing configuration assembly boundary. */
export function chatModelPolicy(chatModelAllowed: (id: string) => boolean, knownModel: KnownModels) {
  const requireModel = (id: string, payloadOnly = false): void => {
    if (!payloadOnly && !chatModelAllowed(id)) throw new ConfigurationError('CONFIG_CHAT_MODEL_REQUIRED')
  }
  return {
    requireModel,
    models: (
      models: readonly ConfigModel[],
      payloadOnly: boolean,
      inputs: ReadonlyMap<string, ModelRecord['input']> = new Map(),
    ): ConfigModel[] =>
      models
        .filter((model) => payloadOnly || chatModelAllowed(model.id))
        .map((model) => inputDefaults(model, inputs)),
    requireSlots(slots: AuxiliaryModelSlots): void {
      if (slots.fast) requireModel(slots.fast.model)
      if (slots.verifier) requireModel(slots.verifier.model)
    },
    defaults(defaults: SessionDefaults | undefined, installed = false): SessionDefaults | undefined {
      if (installed && defaults?.model && !chatModelAllowed(defaults.model)) {
        const { model: _removed, ...remaining } = defaults
        return remaining
      }
      if (defaults?.model) requireModel(defaults.model)
      return defaults
    },
    compatibleModels: (
      entry: CompatibleEntry,
      baseUrl: string,
      value: unknown,
      selection?: Pick<ConfigSaveInput, 'model' | 'defaultSettings' | 'modelSelection'>,
      previous?: readonly ConfigModel[],
    ) => compatibleModels(entry, baseUrl, value, chatModelAllowed, knownModel, selection, previous),
    testCompatibleAccount: (
      args: Parameters<typeof testCompatibleAccount>[0],
      deps: Omit<Parameters<typeof testCompatibleAccount>[1], 'chatModelAllowed' | 'knownModel'>,
    ) => testCompatibleAccount(args, { ...deps, chatModelAllowed, knownModel }),
    compatibleRoute: (
      account: Parameters<typeof compatibleRoute>[0],
      api: string,
      inputs: ReadonlyMap<string, ModelRecord['input']> = new Map(),
    ) =>
      compatibleRoute(
        { ...account, models: account.models.map((model) => inputDefaults(model, inputs)) },
        api,
        chatModelAllowed,
        knownModel,
      ),
  }
}
