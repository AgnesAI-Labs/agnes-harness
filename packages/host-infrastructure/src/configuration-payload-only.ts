import {
  AGNES_SYS1_WIRE_API,
  AgnesSys1Adapter,
  API_KEY_PROVIDER_REGISTRY,
  callChatModalitiesImage,
  callOpenAiImages,
  callOpenRouterImages,
  DEFAULT_VIDEO_TIMEOUT_MS,
  generateOpenAiVideo,
  getApiKeyProvider,
  JEV_WIRE_API,
  JevAdapter,
  KNOWN_IMAGE_MODELS,
  KNOWN_VIDEO_MODELS,
  knownModel,
  MEDIA_IMAGE_WIRE_API,
  MediaImageWireError,
  MediaVideoWireError,
  OPENAI_AUDIO_WIRE_API,
  probeOpenAiAudioEndpoint,
  type WireEvent,
} from '@agnes/ai'

export {
  callChatModalitiesImage,
  callOpenAiImages,
  callOpenRouterImages,
  DEFAULT_VIDEO_TIMEOUT_MS,
  generateOpenAiVideo,
  KNOWN_IMAGE_MODELS,
  KNOWN_VIDEO_MODELS,
  MEDIA_IMAGE_WIRE_API,
  MediaImageWireError,
  MediaVideoWireError,
}

import type {
  AuxiliaryModelSlots,
  ConfigModel,
  ConfigSaveInput,
  ConfigTestResult,
  ModelRecord,
  RequestBody,
  RouteDecl,
} from '@agnes/protocol'
import { ConfigurationError } from './configuration-error.js'
import { normalizeConfigModel } from './configuration-models.js'

export type PayloadOnlyCapabilities = Readonly<{ payloadOnly?: boolean }>

/**
 * The config-time capability marker carried by an account's provider registry entry. Runtime
 * exclusion keeps reading the adapter registration; this only answers configuration-layer questions
 * about the entry that owns an account.
 */
export const isPayloadOnlyEntry = (entry: { api: string; capabilities?: PayloadOnlyCapabilities }): boolean =>
  entry.capabilities?.payloadOnly === true

/** A payload-only account binds an existing daemon-managed generic credential, never a raw key. */
export const GENERIC_CREDENTIAL_REF = /^secret:\/\/generic\/[a-f0-9-]{36}$/
/** Dedicated media accounts may also bind an existing account's API key via `account://<accountId>`. */
export const ACCOUNT_CREDENTIAL_REF = /^account:\/\/[a-zA-Z0-9._-]{1,64}$/

const MAX_MODELS = 4096

export function parsePayloadOnlyCredentialRef(value: unknown, api?: string): string {
  const ok =
    typeof value === 'string' &&
    (GENERIC_CREDENTIAL_REF.test(value) ||
      (api === MEDIA_IMAGE_WIRE_API && ACCOUNT_CREDENTIAL_REF.test(value)))
  if (!ok) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return value
}

/** Resolves an `account://<accountId>` credential reference against saved accounts without allowing chains. */
export function resolveLinkedCredentialRef(
  ref: string,
  accounts: readonly Readonly<{ accountId: string; credentialRef: string }>[] | undefined,
): string | undefined {
  if (!ref.startsWith('account://')) return ref
  const source = accounts?.find((a) => a.accountId === ref.slice('account://'.length))
  return source && !source.credentialRef.startsWith('account://') ? source.credentialRef : undefined
}

export function mediaSlotsChanged(before: AuxiliaryModelSlots | undefined, after: AuxiliaryModelSlots) {
  return (['image', 'video'] as const).some((kind) => {
    const previous = before?.[kind]
    const next = after[kind]
    // Removing a slot restores automatic selection. An explicit null disables that default.
    if (!previous || !next) return previous !== next
    return previous.route !== next.route || previous.model !== next.model
  })
}

/** Clears fast/verifier/image/video slots bound to a removed account (or to a media account sharing its credential). */
export function pruneRemovedAccountSlots(
  slots: AuxiliaryModelSlots | undefined,
  removedId: string,
  removedRoutes: readonly string[],
  accounts: readonly Readonly<{ route: string; credentialRef: string }>[],
): void {
  if (!slots) return
  const deadRoutes = new Set([
    ...removedRoutes,
    ...accounts.filter((a) => a.credentialRef === `account://${removedId}`).map((a) => a.route),
  ])
  if (slots.fast && deadRoutes.has(slots.fast.route)) delete slots.fast
  if (slots.verifier && deadRoutes.has(slots.verifier.route)) slots.verifier = null
  if (slots.image && deadRoutes.has(slots.image.route)) delete slots.image
  if (slots.video && deadRoutes.has(slots.video.route)) delete slots.video
}

/**
 * The model list of a payload-only account. Only id, name, contextWindow, maxTokens and an optional
 * cost are editable; capability fields are fixed by the route template below, so a row that carries
 * one is refused rather than silently dropped.
 */
export function parsePayloadOnlyModels(value: unknown, api: string): ConfigModel[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MODELS)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const models = value.map((row) => {
    const model = normalizeConfigModel(row)
    if (
      model === undefined ||
      model.inputUserOverride !== undefined ||
      model.contextWindow === undefined ||
      model.maxTokens === undefined ||
      model.reasoning !== undefined ||
      model.thinkingLevelMap !== undefined ||
      model.thinkingEfforts !== undefined ||
      model.defaultSettings !== undefined
    )
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    return model
  })
  if (new Set(models.map((model) => model.id)).size !== models.length)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  // The voice role belongs to the voice adapter only, and each role serves one model.
  const roles = models.flatMap((model) => (model.audioRole ? [model.audioRole] : []))
  if (roles.length > 0 && (api !== OPENAI_AUDIO_WIRE_API || new Set(roles).size !== roles.length))
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return models
}

type PayloadOnlyAccountRow = {
  accountId: string
  label: string
  id: string
  route: string
  baseUrl: string
  model: string
  models: ConfigModel[]
  credentialRef: string
  enabled: boolean
  authType: 'api-key'
  networkTimeouts?: ConfigSaveInput['networkTimeouts']
}

/**
 * The stored row a payload-only save produces. The account is declared, not probed: its models come
 * from the form, its credential is an existing generic credential reference, and it can never be
 * the default account. The caller still checks the referenced credential resolves.
 */
export function payloadOnlyAccountRow(args: {
  input: ConfigSaveInput
  parsed: Readonly<{ apiKey?: string; model: string; models?: unknown; credentialRef?: string }>
  entryId: string
  existing:
    | Readonly<{
        credentialRef: string
        route: string
        enabled: boolean
        networkTimeouts?: ConfigSaveInput['networkTimeouts']
      }>
    | undefined
  accountId: string
  label: string
  baseUrl: string
}): PayloadOnlyAccountRow {
  const { input, parsed, existing } = args
  if (
    input.accountId === undefined ||
    input.makeDefault === true ||
    parsed.apiKey !== undefined ||
    input.defaultSettings !== undefined
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const entryApi = getApiKeyProvider(args.entryId)?.api ?? ''
  const models = parsePayloadOnlyModels(parsed.models, entryApi)
  if (!models.some((model) => model.id === parsed.model))
    throw new ConfigurationError('CONFIG_MODEL_UNAVAILABLE')
  const credentialRef =
    parsed.credentialRef === undefined
      ? existing?.credentialRef
      : parsePayloadOnlyCredentialRef(parsed.credentialRef, entryApi)
  if (credentialRef === undefined) throw new ConfigurationError('CONFIG_CREDENTIAL_REQUIRED')
  const networkTimeouts =
    input.networkTimeouts === undefined ? existing?.networkTimeouts : input.networkTimeouts
  return {
    accountId: args.accountId,
    label: args.label,
    id: args.entryId,
    route: existing?.route ?? `account-${args.accountId}`,
    baseUrl: args.baseUrl,
    model: parsed.model,
    models,
    credentialRef,
    enabled: input.enabled ?? existing?.enabled ?? true,
    authType: 'api-key',
    ...(networkTimeouts === undefined ? {} : { networkTimeouts }),
  }
}

/**
 * The fixed payload-only model template: declared or known inputs, no reasoning or tool-call formats,
 * thinking dropped on replay and no contract to carry — the fields the account form never offers.
 */
export function payloadOnlyModelRecord(
  account: Readonly<{ route: string; baseUrl: string }>,
  api: string,
  model: ConfigModel,
): ModelRecord {
  if (model.contextWindow === undefined || model.maxTokens === undefined)
    throw new ConfigurationError('CONFIG_MODEL_UNAVAILABLE')
  return {
    id: model.id,
    name: model.name,
    api,
    route: account.route,
    baseUrl: account.baseUrl,
    reasoning: false,
    input: [...(model.input ?? knownModel(model.id)?.input ?? ['text'])],
    ...(model.cost ? {} : { pricingUnknown: true as const }),
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    toolCallFormats: [],
    thinkingReplay: 'drop',
    contract_id: null,
    ...(model.audioRole ? { audioRole: model.audioRole } : {}),
    ...(model.mediaCapabilities ? { mediaCapabilities: [...model.mediaCapabilities] } : {}),
    ...(model.mediaWire ? { mediaWire: model.mediaWire } : {}),
  }
}

export function payloadOnlyRoute(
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
): RouteDecl & { models: ModelRecord[] } {
  const models = account.models.map((model) => payloadOnlyModelRecord(account, api, model))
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

/**
 * The api-key registry entries' capability markers keyed by wire api, in the shape
 * `payloadOnlyRoutes` asks for. The registry marker is the only capability fact the configuration
 * layer may read; runtime exclusion keeps reading the adapter registrations.
 */
export function payloadOnlyApiCapabilities(): readonly {
  id: string
  capabilities: PayloadOnlyCapabilities
}[] {
  return API_KEY_PROVIDER_REGISTRY.map((entry) => ({
    id: entry.api,
    capabilities: entry.capabilities ?? {},
  }))
}

const PROBE_TIMEOUT_MS = 30_000

export type PayloadProbeOutcome = 'ok' | 'throttled' | 'auth' | 'failed'

type PayloadProbeArgs = {
  baseUrl: string
  model: string
  credential: string
  request: typeof globalThis.fetch
  signal: AbortSignal
}

/**
 * One real call through the payload adapter with a fixed, provider-specific question: an
 * answer or a rate limit proves reachability, a rejected key is told apart, and everything else —
 * a contract mismatch, a transport failure, a timeout — is just "not reachable". The fixed body
 * carries no user data, and no reply content leaves the adapter.
 */
async function probePayloadOnlyRoute(
  api: typeof JEV_WIRE_API | typeof AGNES_SYS1_WIRE_API,
  args: PayloadProbeArgs,
): Promise<PayloadProbeOutcome> {
  let adapter: JevAdapter | AgnesSys1Adapter
  const Adapter = api === AGNES_SYS1_WIRE_API ? AgnesSys1Adapter : JevAdapter
  try {
    adapter = new Adapter({
      routes: [{ route: 'probe', api, baseUrl: args.baseUrl, models: [] }],
      network: () => ({ fetch: args.request, close: () => Promise.resolve() }),
    })
  } catch {
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  }
  try {
    adapter.bindCredential('probe', args.credential)
    const request: RequestBody = {
      kind: 'inference',
      sessionKey: 'agnes:config:probe',
      slot: 'primary',
      route: 'probe',
      model: args.model,
      contractId: null,
      derivedHash: '0'.repeat(64),
      system: '',
      messages: [],
      tools: [],
      payload:
        api === AGNES_SYS1_WIRE_API
          ? {
              state: 'The system is ready.',
              questions: { ping: { type: 'noul', instructions: 'Is it ready?' } },
            }
          : { state: {}, questions: { ping: 'ping' } },
    }
    let terminal: WireEvent | undefined
    for await (const event of adapter.stream('probe', request, {
      signal: args.signal,
      sessionKey: request.sessionKey,
      toolNames: [],
      timeoutMs: { firstToken: PROBE_TIMEOUT_MS, total: PROBE_TIMEOUT_MS },
    }))
      terminal = event
    if (terminal?.type === 'done') return 'ok'
    if (terminal?.type !== 'error') return 'failed'
    return terminal.code === 'RATE_LIMIT' ? 'throttled' : terminal.code === 'AUTH' ? 'auth' : 'failed'
  } finally {
    await adapter.dispose()
  }
}

/**
 * The connection probe of a payload-only account, chosen by its wire api. Jev and Sys1 answer fixed
 * questions. The voice adapter lists the endpoint's models without an inference request.
 */
export async function probePayloadRoute(api: string, args: PayloadProbeArgs): Promise<PayloadProbeOutcome> {
  if (api === JEV_WIRE_API || api === AGNES_SYS1_WIRE_API) return probePayloadOnlyRoute(api, args)
  if (api !== OPENAI_AUDIO_WIRE_API && api !== MEDIA_IMAGE_WIRE_API)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  // The caller's signal may never abort, so the voice probe carries its own deadline like Jev's.
  const limit = new AbortController()
  const abort = () => limit.abort()
  const timer = setTimeout(abort, PROBE_TIMEOUT_MS)
  if (args.signal.aborted) abort()
  else args.signal.addEventListener('abort', abort, { once: true })
  try {
    return await probeOpenAiAudioEndpoint({
      baseUrl: args.baseUrl,
      credential: args.credential,
      request: args.request,
      signal: limit.signal,
    })
  } finally {
    clearTimeout(timer)
    args.signal.removeEventListener('abort', abort)
  }
}

/**
 * The payload-only branch of a configuration test: the account's declared models come back as they
 * are stored, and the probe runs only when a model and a resolvable generic credential are known.
 * A rejected key is the existing credential refusal; anything else unreachable stays a saveable,
 * unverified entry.
 */
export async function testPayloadOnlyAccount(
  args: {
    api: string
    baseUrl: string
    model: string | undefined
    apiKey?: string | undefined
    credentialRef: string | undefined
    row: Readonly<{ model: string; models: ConfigModel[]; credentialRef: string }> | undefined
  },
  deps: {
    request: typeof globalThis.fetch
    signal: AbortSignal
    readCredential: (ref: string) => Promise<{ kind: string; provider: string; value?: string } | null>
    list?: (
      api: string,
      baseUrl: string,
      credential: string | undefined,
    ) => Promise<
      | Readonly<{ ids: readonly string[] }>
      | Readonly<{ failure: NonNullable<ConfigTestResult['catalogueError']> }>
    >
  },
): Promise<ConfigTestResult> {
  const models = args.row?.models.map((model) => structuredClone(model)) ?? []
  let key: string | undefined
  if (args.api === MEDIA_IMAGE_WIRE_API && args.apiKey !== undefined) {
    key = /\P{C}/u.test(args.apiKey.trim()) ? args.apiKey : undefined
  } else {
    const ref = args.credentialRef ?? args.row?.credentialRef
    const stored = ref === undefined ? null : await deps.readCredential(ref)
    key =
      stored?.kind === 'api-key' &&
      (args.api === MEDIA_IMAGE_WIRE_API || stored.provider === 'generic') &&
      typeof stored.value === 'string' &&
      /\P{C}/u.test(stored.value.trim())
        ? stored.value
        : undefined
  }
  if (args.api === MEDIA_IMAGE_WIRE_API && deps.list) {
    if (key === undefined) return { models, verified: false }
    const listing = await deps.list(args.api, args.baseUrl, key)
    if ('failure' in listing) return { models, verified: false, catalogueError: listing.failure }
    const savedById = new Map(models.map((model) => [model.id, model]))
    return {
      models: listing.ids.map(
        (id) =>
          savedById.get(id) ?? {
            id,
            name: id,
            contextWindow: 128_000,
            maxTokens: 8_192,
          },
      ),
      verified: true,
    }
  }
  const model = args.model ?? args.row?.model
  if (key === undefined || model === undefined) return { models, verified: false }
  const outcome = await probePayloadRoute(args.api, {
    baseUrl: args.baseUrl,
    model,
    credential: key,
    request: deps.request,
    signal: deps.signal,
  })
  if (outcome === 'auth') throw new ConfigurationError('CONFIG_CREDENTIAL_REJECTED')
  return { models, verified: outcome !== 'failed' }
}
