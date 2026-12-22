import type { ModelRecord } from '@agnes/protocol'
import {
  type Api,
  getSupportedThinkingLevels,
  type Model,
  type Provider as PiProvider,
} from '@earendil-works/pi-ai'
import { type ModelCatalogueFacts, readModelCatalogueFacts } from '../../catalogue-facts.js'
import { isChatModelId } from '../../chat-model.js'
import { isUsableCredential } from '../../credentials.js'
import { nativeToolCallFormats } from '../../decode/prose-calls.js'
import { AGNES_SYS1_BASE_URL, AGNES_SYS1_WIRE_API } from '../agnes-sys1/index.js'
import { JEV_WIRE_API } from '../jev/index.js'
import { MEDIA_IMAGE_WIRE_API } from '../media/wire-image.js'
import { OPENAI_AUDIO_WIRE_API } from '../openai-audio/wire.js'
import type { ManualRoute } from './index.js'
import { PiAdapter, type PiStream } from './index.js'
import { KNOWN_THINKING_CORRECTIONS } from './known-thinking-corrections.js'

export type ApiKeyProviderId =
  | 'deepseek'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'qwen'
  | 'moonshot'
  | 'kimi-coding'
  | 'zai'
  | 'openrouter'
  | 'minimax'
  | 'xai'
  | 'agnes-ai'
  | 'groq'
  | 'together'
  | 'cerebras'
  | 'nvidia'
  | 'huggingface'
  | 'moonshotai-cn'
  | 'zai-coding-cn'
  | 'typesafe-systemone'
  | 'agnes-sys1'
  | 'openai-audio'
  | 'agnes-media-image'
  | 'openai-compatible'

export type ApiKeyProviderErrorCode =
  | 'UNKNOWN_PROVIDER'
  | 'PROVIDER_CONTRACT'
  | 'CREDENTIAL_INVALID'
  | 'CATALOG_INVALID'
  | 'CATALOG_UNAVAILABLE'
  | 'NO_MODELS'

/** A fixed-message failure: response bodies and credentials never become exception text or fields. */
export class ApiKeyProviderError extends Error {
  constructor(
    readonly code: ApiKeyProviderErrorCode,
    readonly status?: number,
  ) {
    super(
      code === 'UNKNOWN_PROVIDER'
        ? 'Unknown API-key provider.'
        : code === 'PROVIDER_CONTRACT'
          ? 'The installed provider catalogue does not match its pinned Agnes route.'
          : code === 'CREDENTIAL_INVALID'
            ? 'The API key is not usable.'
            : code === 'CATALOG_INVALID'
              ? 'The provider model catalogue is invalid.'
              : code === 'NO_MODELS'
                ? 'The API key has no supported models in the installed catalogue.'
                : 'The provider model catalogue is unavailable.',
    )
    this.name = 'ApiKeyProviderError'
  }
}

export type ApiKeyAdapterOptions = {
  /** An authenticated remote catalogue may only narrow the trusted pi catalogue, never add to it. */
  modelIds?: readonly string[]
  streamImpl?: PiStream
  maxRetries?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Per-provider construction options for the startup-time API-key route table. */
export type ApiKeyAdaptersOptions = Readonly<{
  adapters?: Readonly<Partial<Record<ApiKeyProviderId, ApiKeyAdapterOptions>>>
}>

export type ApiKeyCatalogOptions = {
  credential: string
  signal: AbortSignal
  request?: typeof globalThis.fetch
  timeoutMs?: number
}

export type ApiKeyProviderRegistryEntry = Readonly<{
  id: ApiKeyProviderId
  displayName: string
  availability: 'available'
  route: ApiKeyProviderId
  api: string
  baseUrl: string
  /** Former default addresses, exactly as saved: a saved account at one reads at `baseUrl`. */
  retiredBaseUrls?: readonly string[]
  credentialRef: `secret://${ApiKeyProviderId}/default`
  sourceProviderId: string
  /**
   * Config-time marker mirrored from the model-adapter registration. A payload-only entry serves no
   * conversation catalogue: it stays out of chat projections, and runtime exclusion keeps reading
   * the adapter registration's own capabilities. A declared-models entry chats, but has no
   * catalogue either: each account names its own models.
   */
  capabilities?: Readonly<{ payloadOnly?: boolean; declaredModels?: boolean }>
  modelsUrl?: string
  createAdapter(options?: ApiKeyAdapterOptions): Promise<PiAdapter>
  /** Present only where the provider publishes a compatible, pinned model-list endpoint. */
  fetchModels?: (options: ApiKeyCatalogOptions) => Promise<readonly string[]>
}>

type ProviderSpec = Readonly<{
  id: ApiKeyProviderId
  displayName: string
  api: string
  baseUrl: string
  retiredBaseUrls?: readonly string[]
  sourceProviderId: string
  modelsUrl?: string
  load: () => Promise<PiProvider>
  fetchModels?: (options: ApiKeyCatalogOptions) => Promise<readonly string[]>
}>

const load = async <T extends PiProvider>(module: Promise<Record<string, unknown>>, name: string) => {
  const factory = (await module)[name]
  if (typeof factory !== 'function') throw new ApiKeyProviderError('PROVIDER_CONTRACT')
  return (factory as () => T)()
}

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
const DEEPSEEK_MODELS_URL = `${DEEPSEEK_BASE_URL}/models`

const specs: readonly ProviderSpec[] = [
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    api: 'openai-completions',
    baseUrl: DEEPSEEK_BASE_URL,
    sourceProviderId: 'deepseek',
    modelsUrl: DEEPSEEK_MODELS_URL,
    load: () => load(import('@earendil-works/pi-ai/providers/deepseek'), 'deepseekProvider'),
    fetchModels: fetchDeepSeekModels,
  },
  {
    id: 'openai',
    displayName: 'OpenAI',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    sourceProviderId: 'openai',
    load: () => load(import('@earendil-works/pi-ai/providers/openai'), 'openaiProvider'),
  },
  {
    id: 'anthropic',
    displayName: 'Anthropic / Claude',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    sourceProviderId: 'anthropic',
    load: () => load(import('@earendil-works/pi-ai/providers/anthropic'), 'anthropicProvider'),
  },
  {
    id: 'google',
    displayName: 'Google / Gemini',
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    sourceProviderId: 'google',
    load: () => load(import('@earendil-works/pi-ai/providers/google'), 'googleProvider'),
  },
  {
    id: 'qwen',
    displayName: 'Qwen',
    api: 'openai-completions',
    baseUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    sourceProviderId: 'qwen-token-plan',
    load: () => load(import('@earendil-works/pi-ai/providers/qwen-token-plan'), 'qwenTokenPlanProvider'),
  },
  {
    id: 'moonshot',
    displayName: 'Moonshot / Kimi',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.ai/v1',
    sourceProviderId: 'moonshotai',
    load: () => load(import('@earendil-works/pi-ai/providers/moonshotai'), 'moonshotaiProvider'),
  },
  {
    id: 'kimi-coding',
    displayName: 'Kimi Coding Plan',
    api: 'openai-completions',
    baseUrl: 'https://api.kimi.com/coding/v1',
    retiredBaseUrls: ['https://api.kimi.com/coding', 'https://api.kimi.com/coding/'],
    sourceProviderId: 'kimi-coding',
    load: () => load(import('@earendil-works/pi-ai/providers/kimi-coding'), 'kimiCodingProvider'),
  },
  {
    id: 'zai',
    displayName: 'Z.ai / GLM',
    api: 'openai-completions',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    sourceProviderId: 'zai',
    load: () => load(import('@earendil-works/pi-ai/providers/zai'), 'zaiProvider'),
  },
  {
    id: 'openrouter',
    displayName: 'OpenRouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    sourceProviderId: 'openrouter',
    load: () => load(import('@earendil-works/pi-ai/providers/openrouter'), 'openrouterProvider'),
  },
  {
    id: 'minimax',
    displayName: 'MiniMax',
    api: 'anthropic-messages',
    baseUrl: 'https://api.minimax.io/anthropic',
    sourceProviderId: 'minimax',
    load: () => load(import('@earendil-works/pi-ai/providers/minimax'), 'minimaxProvider'),
  },
  {
    id: 'xai',
    displayName: 'xAI',
    api: 'openai-responses',
    baseUrl: 'https://api.x.ai/v1',
    sourceProviderId: 'xai',
    load: () => load(import('@earendil-works/pi-ai/providers/xai'), 'xaiProvider'),
  },
  {
    id: 'agnes-ai',
    displayName: 'Agnes AI',
    api: 'openai-completions',
    baseUrl: 'https://api.agnes-ai.cn/v1',
    sourceProviderId: 'agnes-ai',
    load: () => load(import('./providers/agnes-ai.js'), 'agnesAiProvider'),
  },
  {
    id: 'groq',
    displayName: 'Groq',
    api: 'openai-completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    sourceProviderId: 'groq',
    load: () => load(import('@earendil-works/pi-ai/providers/groq'), 'groqProvider'),
  },
  {
    id: 'together',
    displayName: 'Together AI',
    api: 'openai-completions',
    baseUrl: 'https://api.together.ai/v1',
    sourceProviderId: 'together',
    load: () => load(import('@earendil-works/pi-ai/providers/together'), 'togetherProvider'),
  },
  {
    id: 'cerebras',
    displayName: 'Cerebras',
    api: 'openai-completions',
    baseUrl: 'https://api.cerebras.ai/v1',
    sourceProviderId: 'cerebras',
    load: () => load(import('@earendil-works/pi-ai/providers/cerebras'), 'cerebrasProvider'),
  },
  {
    id: 'nvidia',
    displayName: 'NVIDIA',
    api: 'openai-completions',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    sourceProviderId: 'nvidia',
    load: () => load(import('@earendil-works/pi-ai/providers/nvidia'), 'nvidiaProvider'),
  },
  {
    id: 'huggingface',
    displayName: 'Hugging Face',
    api: 'openai-completions',
    baseUrl: 'https://router.huggingface.co/v1',
    sourceProviderId: 'huggingface',
    load: () => load(import('@earendil-works/pi-ai/providers/huggingface'), 'huggingfaceProvider'),
  },
  {
    id: 'moonshotai-cn',
    displayName: 'Moonshot / Kimi (moonshot.cn)',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    sourceProviderId: 'moonshotai-cn',
    load: () => load(import('@earendil-works/pi-ai/providers/moonshotai-cn'), 'moonshotaiCnProvider'),
  },
  {
    id: 'zai-coding-cn',
    displayName: 'GLM Coding (bigmodel.cn)',
    api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    sourceProviderId: 'zai-coding-cn',
    load: () => load(import('@earendil-works/pi-ai/providers/zai-coding-cn'), 'zaiCodingCnProvider'),
  },
] as const

const protocolThinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** `T` with `undefined` removed from its optional fields, as JSON carries it. */
type Defined<T> = T extends object ? { [K in keyof T]: Defined<Exclude<T[K], undefined>> } : T

/** A copy of pi's catalogue data, which types absent fields as `undefined`; the protocol record omits them. */
const withoutUndefined = <T>(value: T): Defined<T> => JSON.parse(JSON.stringify(value))

function modelCost(model: Model<Api>): ModelRecord['cost'] {
  const tiers = 'tiers' in model.cost && Array.isArray(model.cost.tiers) ? model.cost.tiers : []
  const all = [model.cost, ...tiers]
  return {
    input: Math.max(...all.map((cost) => cost.input)),
    output: Math.max(...all.map((cost) => cost.output)),
    cacheRead: Math.max(...all.map((cost) => cost.cacheRead)),
    cacheWrite: Math.max(...all.map((cost) => cost.cacheWrite)),
  }
}

/**
 * Converts data from pi's installed, versioned catalogue; remote catalogues supply ids only.
 * A known correction (verified against the provider's own docs) replaces the catalogue's
 * reasoning/thinkingLevelMap outright when one exists for this model id.
 */
export function modelRecord(
  spec: { id: string; api: string; baseUrl: string },
  model: Model<Api>,
): ModelRecord {
  const correction = KNOWN_THINKING_CORRECTIONS[model.id]
  const reasoning = correction ? true : model.reasoning
  const supported = correction ? new Set(Object.keys(correction)) : new Set(getSupportedThinkingLevels(model))
  const thinkingLevelMap = Object.fromEntries(
    protocolThinkingLevels.flatMap((level) => {
      if (!supported.has(level)) return []
      const mapped = correction ? correction[level] : model.thinkingLevelMap?.[level]
      return [[level, typeof mapped === 'string' ? mapped : level]]
    }),
  )
  return {
    id: model.id,
    name: model.name,
    api: spec.api,
    route: spec.id,
    baseUrl: spec.baseUrl,
    reasoning,
    ...(reasoning && Object.keys(thinkingLevelMap).length > 0 ? { thinkingLevelMap } : {}),
    input: [...model.input],
    ...(model.inputLimits ? { inputLimits: withoutUndefined(model.inputLimits) } : {}),
    cost: modelCost(model),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...(model.samplingParams
      ? {
          samplingParams: structuredClone(model.samplingParams) as Exclude<
            ModelRecord['samplingParams'],
            undefined
          >,
        }
      : {}),
    ...(model.headers ? { headers: { ...model.headers } } : {}),
    ...(model.compat
      ? {
          compat: structuredClone(model.compat) as Exclude<ModelRecord['compat'], undefined>,
        }
      : {}),
    toolCallFormats: nativeToolCallFormats(model.id),
    thinkingReplay: 'native',
    contract_id: null,
  }
}

const MODEL_ID = /^[^\p{Cc}\p{Z}\s]{1,256}$/u

function checkedModelIds(ids: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (ids === undefined) return undefined
  if (ids.length === 0 || ids.length > 1024 || ids.some((id) => !MODEL_ID.test(id)))
    throw new ApiKeyProviderError('CATALOG_INVALID')
  const selected = new Set(ids)
  if (selected.size !== ids.length) throw new ApiKeyProviderError('CATALOG_INVALID')
  return selected
}

async function providerRoutes(spec: ProviderSpec, modelIds?: readonly string[]): Promise<ManualRoute[]> {
  const provider = await spec.load()
  if (provider.id !== spec.sourceProviderId || provider.baseUrl !== spec.baseUrl)
    throw new ApiKeyProviderError('PROVIDER_CONTRACT')
  const selected = checkedModelIds(modelIds)
  const models = provider
    .getModels()
    .filter(
      (model) =>
        isChatModelId(model.id) &&
        model.provider === spec.sourceProviderId &&
        model.api === spec.api &&
        model.baseUrl === spec.baseUrl &&
        (selected === undefined || selected.has(model.id)),
    )
    .map((model) => modelRecord(spec, model))
  if (models.length === 0) throw new ApiKeyProviderError('NO_MODELS')
  return [
    {
      route: spec.id,
      api: spec.api,
      baseUrl: spec.baseUrl,
      credentialRef: `secret://${spec.id}/default`,
      models,
    },
  ]
}

async function createAdapter(spec: ProviderSpec, options: ApiKeyAdapterOptions = {}): Promise<PiAdapter> {
  return new PiAdapter({
    id: spec.id,
    manualRoutes: await providerRoutes(spec, options.modelIds),
    ...(options.streamImpl ? { streamImpl: options.streamImpl } : {}),
    ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
}

/**
 * TypeSafe System One answers a payload instead of chat messages, so it has no pi catalogue to pin
 * against: asking this entry for a chat adapter is a wiring mistake, refused with PROVIDER_CONTRACT.
 */
const JEV_PROVIDER: ApiKeyProviderRegistryEntry = Object.freeze({
  id: 'typesafe-systemone',
  displayName: 'TypeSafe System One',
  availability: 'available',
  route: 'typesafe-systemone',
  api: JEV_WIRE_API,
  baseUrl: 'https://openrouter.ai/api/v1',
  credentialRef: 'secret://typesafe-systemone/default',
  sourceProviderId: 'typesafe-systemone',
  capabilities: { payloadOnly: true },
  createAdapter: () => Promise.reject(new ApiKeyProviderError('PROVIDER_CONTRACT')),
})

const AGNES_SYS1_PROVIDER: ApiKeyProviderRegistryEntry = Object.freeze({
  ...JEV_PROVIDER,
  id: AGNES_SYS1_WIRE_API,
  displayName: 'Agnes Sys1',
  route: AGNES_SYS1_WIRE_API,
  api: AGNES_SYS1_WIRE_API,
  baseUrl: AGNES_SYS1_BASE_URL,
  credentialRef: 'secret://agnes-sys1/default',
  sourceProviderId: AGNES_SYS1_WIRE_API,
})

/**
 * Speech to text and text to speech answer a payload, so this entry has no pi catalogue either. The
 * default address is SiliconFlow's; an account may point it at any OpenAI-style audio API.
 */
const OPENAI_AUDIO_PROVIDER: ApiKeyProviderRegistryEntry = Object.freeze({
  id: 'openai-audio',
  displayName: 'Voice',
  availability: 'available',
  route: 'openai-audio',
  api: OPENAI_AUDIO_WIRE_API,
  baseUrl: 'https://api.siliconflow.cn/v1',
  credentialRef: 'secret://openai-audio/default',
  sourceProviderId: 'openai-audio',
  capabilities: { payloadOnly: true },
  createAdapter: () => Promise.reject(new ApiKeyProviderError('PROVIDER_CONTRACT')),
})

/** Dedicated image generation side accounts (OpenRouter / OpenAI Images / compatible endpoints). */
const MEDIA_IMAGE_PROVIDER: ApiKeyProviderRegistryEntry = Object.freeze({
  id: 'agnes-media-image',
  displayName: 'Image Generation',
  availability: 'available',
  route: 'agnes-media-image',
  api: MEDIA_IMAGE_WIRE_API,
  baseUrl: 'https://openrouter.ai/api/v1',
  credentialRef: 'secret://agnes-media-image/default',
  sourceProviderId: 'agnes-media-image',
  capabilities: { payloadOnly: true },
  createAdapter: () => Promise.reject(new ApiKeyProviderError('PROVIDER_CONTRACT')),
})

/**
 * Any server that speaks OpenAI chat completions at an address the person gives: relays,
 * aggregators, self-hosted gateways. Nothing is pinned, so there is no default address (the
 * reserved `.invalid` name stands in for one) and no adapter to build here; each account declares
 * its models and Host renders their routes.
 */
const OPENAI_COMPATIBLE_PROVIDER: ApiKeyProviderRegistryEntry = Object.freeze({
  id: 'openai-compatible',
  displayName: 'OpenAI-compatible endpoint',
  availability: 'available',
  route: 'openai-compatible',
  api: 'openai-completions',
  baseUrl: 'https://endpoint.invalid/v1',
  credentialRef: 'secret://openai-compatible/default',
  sourceProviderId: 'openai-compatible',
  capabilities: { declaredModels: true },
  createAdapter: () => Promise.reject(new ApiKeyProviderError('PROVIDER_CONTRACT')),
})

/** The entries backed by a pinned pi catalogue: the ones built into the startup route table. */
const chatProvider = (entry: ApiKeyProviderRegistryEntry): boolean => !entry.capabilities

export const API_KEY_PROVIDER_REGISTRY: readonly ApiKeyProviderRegistryEntry[] = Object.freeze([
  ...specs.map((spec) =>
    Object.freeze({
      id: spec.id,
      displayName: spec.displayName,
      availability: 'available' as const,
      route: spec.id,
      api: spec.api,
      baseUrl: spec.baseUrl,
      ...(spec.retiredBaseUrls ? { retiredBaseUrls: spec.retiredBaseUrls } : {}),
      credentialRef: `secret://${spec.id}/default` as const,
      sourceProviderId: spec.sourceProviderId,
      ...(spec.modelsUrl ? { modelsUrl: spec.modelsUrl } : {}),
      createAdapter: (options?: ApiKeyAdapterOptions) => createAdapter(spec, options),
      ...(spec.fetchModels ? { fetchModels: spec.fetchModels } : {}),
    }),
  ),
  JEV_PROVIDER,
  AGNES_SYS1_PROVIDER,
  OPENAI_AUDIO_PROVIDER,
  MEDIA_IMAGE_PROVIDER,
  OPENAI_COMPATIBLE_PROVIDER,
])

/**
 * The only credential references that an API-key client may leave unbound at startup.  Supplying
 * this set to `createProvider` preserves fail-fast assembly for every other route while letting a
 * first-run UI register the chat choices before the user has entered any keys.
 */
export const API_KEY_CREDENTIAL_REFS: ReadonlySet<string> = new Set(
  API_KEY_PROVIDER_REGISTRY.filter(chatProvider).map((entry) => entry.credentialRef),
)

/**
 * Creates the complete, fixed API-key chat route table once at startup.  This never reads a
 * credential and therefore cannot block a first launch; an unconfigured route returns AUTH from
 * PiAdapter before network I/O when the user actually selects it.
 */
export async function createApiKeyProviderAdapters(
  options: ApiKeyAdaptersOptions = {},
): Promise<readonly PiAdapter[]> {
  const adapters = await Promise.all(
    API_KEY_PROVIDER_REGISTRY.filter(chatProvider).map((entry) =>
      entry.createAdapter(options.adapters?.[entry.id]),
    ),
  )
  return Object.freeze(adapters)
}

/** Catalogue-only input for the public model-adapter factory; no adapter or credentials are created. */
export async function createApiKeyProviderConfigs(): Promise<
  readonly { id: string; routes: ManualRoute[] }[]
> {
  return Promise.all(specs.map(async (spec) => ({ id: spec.id, routes: await providerRoutes(spec) })))
}

/** Installed catalogue facts only: no network, adapter, credential or profile access. */
export async function getModelCatalogueFacts(
  api: string,
  baseUrl: string,
  options?: Readonly<{ byId?: boolean }>,
): Promise<ReadonlyMap<string, ModelCatalogueFacts>> {
  return readModelCatalogueFacts(
    specs,
    async (spec) => ({ records: (await providerRoutes(spec)).flatMap((route) => route.models) }),
    api,
    baseUrl,
    options?.byId ?? true,
  )
}

const byId = new Map(API_KEY_PROVIDER_REGISTRY.map((entry) => [entry.id, entry]))

export function getApiKeyProvider(id: string): ApiKeyProviderRegistryEntry | undefined {
  return byId.get(id as ApiKeyProviderId)
}

const MAX_CATALOG_BYTES = 1024 * 1024
const MAX_MODELS = 1024

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const wanted = [...expected].sort()
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index])
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function boundedText(response: Response): Promise<string> {
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_CATALOG_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new ApiKeyProviderError('CATALOG_INVALID')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_CATALOG_BYTES) throw new ApiKeyProviderError('CATALOG_INVALID')
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    if (error instanceof ApiKeyProviderError) throw error
    throw new ApiKeyProviderError('CATALOG_INVALID')
  } finally {
    reader.releaseLock()
  }
}

function parseDeepSeekModels(value: unknown, credential: string): readonly string[] {
  if (!object(value) || !exactKeys(value, ['data', 'object']) || value.object !== 'list')
    throw new ApiKeyProviderError('CATALOG_INVALID')
  if (!Array.isArray(value.data) || value.data.length === 0 || value.data.length > MAX_MODELS)
    throw new ApiKeyProviderError('CATALOG_INVALID')
  const ids: string[] = []
  for (const item of value.data) {
    if (
      !object(item) ||
      !exactKeys(item, ['id', 'object', 'owned_by']) ||
      typeof item.id !== 'string' ||
      !MODEL_ID.test(item.id) ||
      item.id.includes(credential) ||
      item.object !== 'model' ||
      item.owned_by !== 'deepseek'
    )
      throw new ApiKeyProviderError('CATALOG_INVALID')
    ids.push(item.id)
  }
  if (new Set(ids).size !== ids.length) throw new ApiKeyProviderError('CATALOG_INVALID')
  return Object.freeze(ids)
}

async function fetchDeepSeekModels(options: ApiKeyCatalogOptions): Promise<readonly string[]> {
  if (!isUsableCredential(options.credential) || !/^[\x21-\x7e]{8,65536}$/.test(options.credential))
    throw new ApiKeyProviderError('CREDENTIAL_INVALID')
  const timeoutMs = options.timeoutMs ?? 30_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
    throw new ApiKeyProviderError('CATALOG_UNAVAILABLE')
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([options.signal, timeout])
  const request = options.request ?? globalThis.fetch
  let response: Response
  try {
    signal.throwIfAborted()
    response = await request(new URL(DEEPSEEK_MODELS_URL), {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json', Authorization: `Bearer ${options.credential}` },
      signal,
    })
  } catch {
    throw new ApiKeyProviderError('CATALOG_UNAVAILABLE')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new ApiKeyProviderError('CATALOG_UNAVAILABLE', response.status)
  }
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => undefined)
    throw new ApiKeyProviderError('CATALOG_INVALID')
  }
  let value: unknown
  try {
    value = JSON.parse(await boundedText(response))
  } catch (error) {
    if (error instanceof ApiKeyProviderError) throw error
    throw new ApiKeyProviderError('CATALOG_INVALID')
  }
  return parseDeepSeekModels(value, options.credential)
}
