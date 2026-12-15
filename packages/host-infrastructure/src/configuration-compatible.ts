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
  normalizeConfigModel,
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

/** Capacity for a model nobody described; the account's model defaults can lower the budget. */
const CONTEXT_WINDOW = 128_000
const MAX_TOKENS = 8_192
const MAX_MODELS = 4096

const declared = (id: string, knownModel: KnownModels): ConfigModel => {
  const known = knownModel(id)
  return {
    id,
    name: id,
    contextWindow: known?.contextWindow ?? CONTEXT_WINDOW,
    maxTokens: known?.maxTokens ?? MAX_TOKENS,
  }
}

/** Older declared accounts materialized both fallback limits even when neither was set. */
export function upgradeLegacyLimits(model: ConfigModel, knownModel: KnownModels): ConfigModel {
  if (model.limitsUserOverride || model.contextWindow !== CONTEXT_WINDOW || model.maxTokens !== MAX_TOKENS)
    return model
  const known = knownModel(model.id)
  return known ? { ...model, contextWindow: known.contextWindow, maxTokens: known.maxTokens } : model
}

/** The registry's stand-in address is not an address: an account has to give one. */
function requireAddress(entry: CompatibleEntry, baseUrl: string): void {
  if (baseUrl.replace(/\/$/, '') === entry.baseUrl.replace(/\/$/, ''))
    throw new ConfigurationError('CONFIG_INVALID_INPUT', undefined, undefined, 'baseUrl')
}

/**
 * Accept effort mappings from the editor. Older clients can echo a previously saved
 * mapping on the same connection, but cannot create or change one.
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
    const model = normalizeConfigModel(candidate)
    if (
      model === undefined ||
      model.reasoning !== undefined ||
      model.thinkingLevelMap !== undefined ||
      (model.thinkingEfforts !== undefined &&
        !selection?.modelSelection &&
        !isDeepStrictEqual(model.thinkingEfforts, efforts.get(model.id))) ||
      model.audioRole !== undefined
    )
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    if (!chatModelAllowed(model.id)) throw new ConfigurationError('CONFIG_CHAT_MODEL_REQUIRED')
    const legacy = model.input && Object.keys(model).every((k) => ['id', 'name', 'input'].includes(k))
    const declaredModel = { ...declared(model.id, knownModel), ...model }
    if (
      model.maxTokens !== undefined &&
      declaredModel.contextWindow === CONTEXT_WINDOW &&
      declaredModel.maxTokens === MAX_TOKENS
    )
      declaredModel.limitsUserOverride = true
    if (
      selection?.modelSelection &&
      !model.maxTokens &&
      declaredModel.contextWindow &&
      declaredModel.maxTokens
    )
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
    includeRetainedModels?: boolean
    baseUrl: string
    apiKey: string | undefined
    row: Readonly<{ models: ConfigModel[]; credentialRef: string; baseUrl: string }> | undefined
  },
  deps: {
    chatModelAllowed: (id: string) => boolean
    knownModel: KnownModels
    catalogFacts?: (api: string, baseUrl: string) => Promise<ReadonlyMap<string, CatalogueFacts>>
    list: (api: string, baseUrl: string, credential: string | undefined) => Promise<Listing>
    readCredential: (ref: string) => Promise<{ kind: string; provider: string; value?: string } | null>
  },
): Promise<ConfigTestResult> {
  const { entry, row } = args
  requireAddress(entry, args.baseUrl)
  const stored = row ? await deps.readCredential(row.credentialRef) : null
  const saved =
    stored?.kind === 'api-key' && stored.provider === entry.id && stored.value !== KEYLESS_CREDENTIAL
      ? stored.value
      : undefined
  const listing = await deps.list(entry.api, args.baseUrl, args.apiKey ?? saved)
  if ('failure' in listing) return { models: [], verified: false, catalogueError: listing.failure }
  const sameConnection = row?.baseUrl === args.baseUrl && (args.apiKey === undefined || args.apiKey === saved)
  const savedModels = new Map(sameConnection ? row.models.map((model) => [model.id, model]) : [])
  const ids = listing.ids.filter(deps.chatModelAllowed)
  const offered = new Set(ids)
  const contexts = new Map(Object.entries(listing.contextWindows ?? {}))
  const outputs = new Map(Object.entries(listing.maxTokens ?? {}))
  const inputs = new Map(Object.entries(listing.inputs ?? {}))
  const catalog: ReadonlyMap<string, CatalogueFacts> =
    (await deps.catalogFacts?.(entry.api, args.baseUrl)) ?? new Map()
  return {
    // Even an empty result confirms that the requested preview matched this saved connection.
    ...(args.preview && args.includeRetainedModels && sameConnection
      ? { retainedModels: row.models.filter((model) => !offered.has(model.id)) }
      : {}),
    models: ids.map((id) => {
      // What the endpoint reports wins, then what the catalogues know about the same id.
      const contextWindow = contexts.get(id) ?? catalog.get(id)?.contextWindow
      const maxTokens = outputs.get(id) ?? catalog.get(id)?.maxTokens
      const savedModel = savedModels.get(id)
      const input = savedModel?.inputUserOverride
        ? savedModel.input
        : (inputs.get(id) ?? catalog.get(id)?.input ?? deps.knownModel(id)?.input)
      const { input: _oldInput, ...base } = savedModel ?? declared(id, deps.knownModel)
      const mapping =
        listing.thinkingLevelMaps && Object.hasOwn(listing.thinkingLevelMaps, id)
          ? listing.thinkingLevelMaps[id]
          : undefined
      const ceiling = base.limitsUserOverride ? base : undefined
      return revalidateDefaults(
        {
          ...structuredClone(base),
          ...(args.preview && mapping && base.thinkingEfforts === undefined
            ? { reasoning: true, thinkingLevelMap: mapping }
            : {}),
          ...(contextWindow === undefined
            ? {}
            : {
                contextWindow: Math.min(contextWindow, ceiling?.contextWindow ?? Infinity),
              }),
          ...(maxTokens === undefined
            ? {}
            : {
                maxTokens: Math.min(maxTokens, ceiling?.maxTokens ?? Infinity),
              }),
          ...(input === undefined ? {} : { input: [...input] }),
        },
        base.defaultSettings,
      )
    }),
    verified: true,
    ...(listing.excludedModelIds?.length ? { excludedModelIds: [...listing.excludedModelIds] } : {}),
  }
}

/** A returning draft may contain an older echo. Verify those input declarations on save;
 * a hand-declared id absent from the listing still belongs to the account. */
export async function reconcileDeclaredInputs(
  models: ConfigModel[],
  reset: ReadonlySet<string>,
  refresh: () => Promise<ConfigTestResult>,
): Promise<ConfigModel[]> {
  const fresh = await refresh()
  const offered = new Map(fresh.models.map((model) => [model.id, model]))
  return models
    .filter((m) => !fresh.excludedModelIds?.includes(m.id))
    .map((model) => {
      if (model.inputUserOverride || (!model.input && !reset.has(model.id))) return model
      const { input: _echo, inputUserOverride: _flag, ...rest } = model
      const input = fresh.verified ? offered.get(model.id)?.input : ['text' as const]
      return { ...rest, ...(input ? { input: [...input] } : {}) }
    })
}

/**
 * A declared model as a chat record: declared input or text fallback, native tool calls. A model the known-model table
 * describes replays its reasoning signature and takes the table's limits unless the
 * person gave their own; any other model has the default capacity and drops reasoning. Without an explicit mapping, reasoning
 * stays false because with
 * `reasoning: true` pi-ai would send thinking as disabled on DeepSeek's API and switch the system
 * prompt to the `developer` role on unknown gateways. Replay needs neither.
 */
function compatibleModelRecord(
  account: Readonly<{ route: string; baseUrl: string }>,
  api: string,
  model: ConfigModel,
  knownModel: KnownModels,
): ModelRecord {
  const known = knownModel(model.id)
  const record: ModelRecord = {
    id: model.id,
    name: model.name,
    api,
    route: account.route,
    baseUrl: account.baseUrl,
    reasoning: false,
    input: [...(known?.input ?? ['text'])],
    ...(model.cost ? {} : { pricingUnknown: true as const }),
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow ?? known?.contextWindow ?? CONTEXT_WINDOW,
    maxTokens: model.maxTokens ?? known?.maxTokens ?? MAX_TOKENS,
    toolCallFormats: ['native'],
    thinkingReplay: known?.thinkingReplay ?? 'drop',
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
