import type { ConfigAccount, ConfigModel, ConfigSnapshot, ConfigTestResult } from '@agnes/protocol'
import { COMPATIBLE_PROVIDER } from './account-tiles.js'

const ZERO_WIDTH_OR_EDGE_SPACE =
  /(?:^[\s\u200B-\u200D\uFEFF\u2060]+|[\s\u200B-\u200D\uFEFF\u2060]+$|[\r\n\t\u200B-\u200D\uFEFF\u2060]+)/g
const DIRECT_DEEPSEEK_KEY = /^sk-[0-9a-f]{32}$/
const GATEWAY_PROVIDERS = new Set(['agnes-ai', COMPATIBLE_PROVIDER, 'openrouter'])
const NON_CHAT_MODEL = /(?:embed|rerank|whisper|tts|audio|speech|dall-e|image-gen|moderation|transcribe)/i
const VERIFIED_COMPATIBLE_STORAGE_KEY = 'agnes:verified-compatible-accounts'

/** Normalize an endpoint URL for origin and verification stamp comparisons. */
export function normalizeBaseUrl(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '')
}

export type PreservedAccountDraft = Readonly<{
  key: string
  originProviderId: string
  originPresetKey: string
  originBaseUrl: string
  customBaseUrl: string
}>

/** Stable key identifying a gateway preset tile so presets never bleed into plain custom endpoints. */
export function presetKeyFor(providerId: string, preset?: { baseUrl: string } | undefined): string {
  return preset ? `${providerId}:${normalizeBaseUrl(preset.baseUrl)}` : ''
}

/** Whether returning to `(providerId, presetKey, baseUrl)` targets the exact same origin where the draft key was entered. */
export function isSameDraftOrigin(
  draft: PreservedAccountDraft | undefined,
  providerId: string,
  baseUrl: string,
  presetKey = '',
): boolean {
  if (!draft?.originProviderId) return false
  return (
    draft.originProviderId === providerId &&
    draft.originPresetKey === presetKey &&
    draft.originBaseUrl === normalizeBaseUrl(baseUrl)
  )
}

export type KeyTargetAuthState = Readonly<{
  carriedCrossOrigin: boolean
  keyOriginTarget: string
  explicitlyAuthorizedTarget: string
}>

/** Canonical `(providerId, presetKey, normalizedBaseUrl)` tuple binding credential auto-probe authorization. */
export function targetKeyFor(providerId: string, presetKey: string, baseUrl: string): string {
  return `${providerId}|${presetKey}|${normalizeBaseUrl(baseUrl)}`
}

/** Clean initial key-authorization state when no key has been entered or carried yet. */
export function initialKeyAuthState(): KeyTargetAuthState {
  return { carriedCrossOrigin: false, keyOriginTarget: '', explicitlyAuthorizedTarget: '' }
}

/** Record direct user key entry (or explicit one-click relay switch) bound to its current target tuple. */
export function authorizeDirectKeyEntry(
  providerId: string,
  presetKey: string,
  baseUrl: string,
): KeyTargetAuthState {
  const target = targetKeyFor(providerId, presetKey, baseUrl)
  return { carriedCrossOrigin: false, keyOriginTarget: target, explicitlyAuthorizedTarget: target }
}

/** Record a draft key carried across provider switches; only an exact same-origin return stays auto-probe authorized. */
export function markKeyCarriedCrossOrigin(
  sameOrigin: boolean,
  providerId: string,
  presetKey: string,
  baseUrl: string,
): KeyTargetAuthState {
  if (sameOrigin) return authorizeDirectKeyEntry(providerId, presetKey, baseUrl)
  return { carriedCrossOrigin: true, keyOriginTarget: '', explicitlyAuthorizedTarget: '' }
}

/** Authorize ONLY the exact current `(providerId, presetKey, normalizedBaseUrl)` after an explicit Test/Fetch/Save click. */
export function authorizeExplicitTarget(
  current: KeyTargetAuthState,
  providerId: string,
  presetKey: string,
  baseUrl: string,
): KeyTargetAuthState {
  const target = targetKeyFor(providerId, presetKey, baseUrl)
  return {
    ...current,
    keyOriginTarget:
      !current.carriedCrossOrigin &&
      current.keyOriginTarget === targetKeyFor(providerId, '', '') &&
      normalizeBaseUrl(baseUrl)
        ? target
        : current.keyOriginTarget,
    explicitlyAuthorizedTarget: target,
  }
}

/** Lock an initially URL-less direct custom-compatible key to the first valid endpoint that gets probed. */
export function bindTestedTarget(
  current: KeyTargetAuthState,
  providerId: string,
  presetKey: string,
  baseUrl: string,
): KeyTargetAuthState {
  const normalized = normalizeBaseUrl(baseUrl)
  if (!normalized || current.carriedCrossOrigin) return current
  if (current.keyOriginTarget !== targetKeyFor(providerId, '', '')) return current
  const target = targetKeyFor(providerId, presetKey, normalized)
  return { ...current, keyOriginTarget: target, explicitlyAuthorizedTarget: target }
}

/** Whether automatic probing is authorized to send the current key to `(providerId, presetKey, normalizedBaseUrl)`. */
export function isKeyAuthorizedForTarget(
  state: KeyTargetAuthState,
  providerId: string,
  presetKey: string,
  baseUrl: string,
  isCompatible: boolean,
  rawKey: string,
): boolean {
  if (!cleanApiKey(rawKey)) return true
  const current = targetKeyFor(providerId, presetKey, baseUrl)
  if (state.explicitlyAuthorizedTarget === current) return true
  if (state.carriedCrossOrigin) return false
  if (!state.keyOriginTarget) return true
  if (state.keyOriginTarget === current) return true
  if (isCompatible && !presetKey && state.keyOriginTarget === targetKeyFor(providerId, '', '')) return true
  return false
}

/** Stateful wrapper over `KeyTargetAuthState` bound to the active settings draft target tuple. */
export function createKeyTargetAuth(
  providerId: () => string,
  presetKey: () => string,
  fields: { baseUrl: { value: string }; apiKey: { value: string } },
  isCompatible: () => boolean,
) {
  let state = initialKeyAuthState()
  return {
    reset: () => {
      state = initialKeyAuthState()
    },
    allowed: () =>
      isKeyAuthorizedForTarget(
        state,
        providerId(),
        presetKey(),
        fields.baseUrl.value,
        isCompatible(),
        fields.apiKey.value,
      ),
    authorizeDirect: (id?: string, preset?: string, url?: string) => {
      state = authorizeDirectKeyEntry(id ?? providerId(), preset ?? presetKey(), url ?? fields.baseUrl.value)
    },
    authorizeExplicit: () => {
      state = authorizeExplicitTarget(state, providerId(), presetKey(), fields.baseUrl.value)
    },
    bindTested: () => {
      state = bindTestedTarget(state, providerId(), presetKey(), fields.baseUrl.value)
    },
    markCarried: (sameOrigin: boolean, hasKey: boolean) => {
      state = hasKey
        ? markKeyCarriedCrossOrigin(sameOrigin, providerId(), presetKey(), fields.baseUrl.value)
        : initialKeyAuthState()
    },
    onDirectKeyEdit: () => {
      state = cleanApiKey(fields.apiKey.value)
        ? authorizeDirectKeyEntry(providerId(), presetKey(), fields.baseUrl.value)
        : initialKeyAuthState()
    },
    onSelectReset: (authorized: boolean | undefined) => {
      if (authorized === undefined) return
      state = authorized
        ? initialKeyAuthState()
        : markKeyCarriedCrossOrigin(false, providerId(), presetKey(), fields.baseUrl.value)
    },
  }
}

/** Capture an unsaved draft key and origin when returning to the provider picker without losing an earlier key. */
export function capturePreservedDraft(params: {
  hasSelectedAccount: boolean
  rawKey: string
  providerId: string
  presetKey?: string | undefined
  baseUrl: string
  isCompatible: boolean
  keyAuthorized?: boolean | undefined
  previous: PreservedAccountDraft | undefined
}): PreservedAccountDraft | undefined {
  if (params.hasSelectedAccount) return undefined
  const key = cleanApiKey(params.rawKey)
  if (!key) return params.previous
  const authorized = params.keyAuthorized !== false
  const presetKey = params.presetKey ?? ''
  const plainCustom = authorized && params.isCompatible && !presetKey
  return {
    key,
    originProviderId: authorized ? params.providerId : '',
    originPresetKey: authorized ? presetKey : '',
    originBaseUrl: authorized ? normalizeBaseUrl(params.baseUrl) : '',
    customBaseUrl: plainCustom
      ? params.baseUrl.trim()
      : authorized
        ? (params.previous?.customBaseUrl ?? '')
        : '',
  }
}

/**
 * Client-side validation for OpenAI-compatible endpoints aligned 1:1 with Host `parseBaseUrl` and
 * `requireAddress`: allows http/https including single-label intranet hostnames (`http://litellm:4000/v1`),
 * and rejects blank, malformed, whitespace, query (`?`), fragment (`#`), templated (`{}`),
 * credential-bearing (`user:pass@`), or placeholder (`endpoint.invalid` / `*.invalid`) URLs.
 */
export function isValidCompatibleEndpoint(raw: string): boolean {
  const value = raw.trim()
  if (!value || /[\s{}]/.test(value)) return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.search !== '' || parsed.hash !== '') return false
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  if (!host || host.includes('{') || host === 'endpoint.invalid' || host.endsWith('.invalid')) return false
  return true
}

const memoryVerifiedCompatible = new Set<string>()

function compatibleVerificationStamp(accountId: string, baseUrl: string | undefined): string {
  return `${accountId}|${normalizeBaseUrl(baseUrl)}`
}

function readVerifiedCompatibleStorage(): Set<string> {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(VERIFIED_COMPATIBLE_STORAGE_KEY)
      const result = new Set<string>()
      if (!raw) return result
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed))
        for (const item of parsed) if (typeof item === 'string' && item) result.add(item)
      return result
    }
  } catch {
    // Storage may be unavailable in restricted contexts; fall back to in-memory set.
  }
  return new Set<string>(memoryVerifiedCompatible)
}

function writeVerifiedCompatibleStorage(stamps: ReadonlySet<string>): void {
  memoryVerifiedCompatible.clear()
  for (const stamp of stamps) memoryVerifiedCompatible.add(stamp)
  try {
    if (typeof localStorage !== 'undefined')
      localStorage.setItem(VERIFIED_COMPATIBLE_STORAGE_KEY, JSON.stringify([...stamps]))
  } catch {
    // Best effort persistence.
  }
}

/**
 * Record a positive verification stamp for OpenAI-compatible accounts that passed a live `/models`
 * probe. Direct vendor accounts require a live probe on Host before saving, whereas compatible
 * accounts may be saved via manual declarations and must remain honestly marked unverified until
 * positively verified for their current endpoint.
 */
export function recordAccountVerification(params: {
  accountId: string | undefined
  providerId: string
  baseUrl?: string | undefined
  verifiedByProbe: boolean
}): void {
  if (!params.accountId || params.providerId !== COMPATIBLE_PROVIDER) return
  const current = readVerifiedCompatibleStorage()
  const prefix = `${params.accountId}|`
  for (const entry of [...current]) if (entry.startsWith(prefix)) current.delete(entry)
  if (params.verifiedByProbe) current.add(compatibleVerificationStamp(params.accountId, params.baseUrl))
  writeVerifiedCompatibleStorage(current)
}

/**
 * Return the set of account IDs that lack a positive live-probe verification stamp for their
 * current compatible endpoint (defaulting honestly to unverified in fresh browser contexts).
 */
export function unverifiedAccountIds(
  accounts: readonly Pick<ConfigAccount, 'accountId' | 'providerId' | 'baseUrl'>[],
): ReadonlySet<string> {
  const verified = readVerifiedCompatibleStorage()
  const unverified = new Set<string>()
  for (const account of accounts) {
    if (account.providerId !== COMPATIBLE_PROVIDER) continue
    if (!verified.has(compatibleVerificationStamp(account.accountId, account.baseUrl)))
      unverified.add(account.accountId)
  }
  return unverified
}

/** Common chat models offered as one-click pills when a compatible gateway does not expose /models. */
export const QUICK_COMPATIBLE_MODELS = [
  'deepseek-chat',
  'deepseek-reasoner',
  'gpt-4o',
  'claude-sonnet-4-5',
] as const

export type RelaySwitchTargetId = 'agnes-cn' | 'agnes-intl' | 'llm-sg' | 'custom'

export type RelaySwitchTarget = Readonly<{
  id: RelaySwitchTargetId
  providerId: string
  baseUrl: string
  labelKey: string
  accountLabelKey: string
  autoTest: boolean
}>

export const RELAY_SWITCH_TARGETS: readonly RelaySwitchTarget[] = [
  {
    id: 'agnes-cn',
    providerId: 'agnes-ai',
    baseUrl: 'https://api.agnes-ai.cn/v1',
    labelKey: 'accounts.relayGuide.agnesCn',
    accountLabelKey: 'accounts.agnesCn',
    autoTest: true,
  },
  {
    id: 'agnes-intl',
    providerId: 'agnes-ai',
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    labelKey: 'accounts.relayGuide.agnesIntl',
    accountLabelKey: 'accounts.agnesInternational',
    autoTest: true,
  },
  {
    id: 'llm-sg',
    providerId: COMPATIBLE_PROVIDER,
    baseUrl: 'https://api.llm.sg/v1',
    labelKey: 'accounts.relayGuide.llmSg',
    accountLabelKey: 'accounts.llmSg',
    autoTest: true,
  },
  {
    id: 'custom',
    providerId: COMPATIBLE_PROVIDER,
    baseUrl: '',
    labelKey: 'accounts.relayGuide.custom',
    accountLabelKey: 'accounts.compatibleName',
    autoTest: false,
  },
]

export type RelayKeyDetection = Readonly<{
  providerId: string
  preferredModelHint: string | undefined
  authFailed: boolean
}>

/** Strip surrounding spaces, stray line breaks and zero-width characters from pasted API keys. */
export function cleanApiKey(raw: string): string {
  return raw.replace(ZERO_WIDTH_OR_EDGE_SPACE, '')
}

/** Map a direct vendor card to the model family the user likely intends to run through a gateway. */
export function modelHintForProvider(providerId: string): string | undefined {
  switch (providerId) {
    case 'deepseek':
      return 'deepseek'
    case 'anthropic':
      return 'claude'
    case 'google':
      return 'gemini'
    case 'openai':
      return 'gpt'
    case 'qwen':
      return 'qwen'
    case 'moonshot':
    case 'kimi-coding':
      return 'kimi'
    case 'zai':
      return 'glm'
    case 'xai':
      return 'grok'
    case 'minimax':
      return 'minimax'
    default:
      return undefined
  }
}

/**
 * Identify when a user enters an aggregator/relay token (such as a standard 51-character OneAPI /
 * Agnes AI / llm.sg `sk-...` key) into a direct vendor card, so we can offer one-click switching
 * without losing the pasted key.
 */
export function detectGatewayKeyMismatch(
  providerId: string,
  rawKey: string,
  authFailed = false,
): RelayKeyDetection | undefined {
  if (!providerId || GATEWAY_PROVIDERS.has(providerId)) return undefined
  const key = cleanApiKey(rawKey)
  if (!key) return undefined
  const hint = modelHintForProvider(providerId)
  if (providerId === 'deepseek') {
    const looksLikeRelay =
      key.startsWith('sk-') && (/[A-Z]/.test(key) || key.length >= 40) && !DIRECT_DEEPSEEK_KEY.test(key)
    const failedNonDirect = authFailed && key.startsWith('sk-') && !DIRECT_DEEPSEEK_KEY.test(key)
    if (looksLikeRelay || failedNonDirect) return { providerId, preferredModelHint: hint, authFailed }
    return undefined
  }
  if (providerId === 'anthropic') {
    const looksLikeRelay = /^sk-(?!ant-)[A-Za-z0-9_-]{36,}$/.test(key)
    const failedNonDirect = authFailed && /^sk-(?!ant-)/.test(key)
    if (looksLikeRelay || failedNonDirect) return { providerId, preferredModelHint: hint, authFailed }
    return undefined
  }
  if (providerId === 'google') {
    const looksLikeRelay = /^sk-[A-Za-z0-9_-]{36,}$/.test(key)
    const failedNonDirect = authFailed && key.startsWith('sk-')
    if (looksLikeRelay || failedNonDirect) return { providerId, preferredModelHint: hint, authFailed }
    return undefined
  }
  if (providerId === 'openai') {
    if (authFailed && /^sk-(?!proj-|svcacct-)[A-Za-z0-9_-]{36,}$/.test(key))
      return { providerId, preferredModelHint: hint, authFailed }
    return undefined
  }
  const looksLikeStandardRelay = /^sk-[A-Za-z0-9]{44,}$/.test(key) && /[A-Z]/.test(key)
  if (looksLikeStandardRelay || (authFailed && key.startsWith('sk-')))
    return { providerId, preferredModelHint: hint, authFailed }
  return undefined
}

/** Detect authentication rejection errors from a provider test so direct cards can offer relay recovery. */
export function isAuthFailureError(error: unknown): boolean {
  if (!error) return false
  const authPattern = /\b(?:401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication\s+failed)\b/i
  if (typeof error === 'object') {
    const data =
      'data' in error && error.data && typeof error.data === 'object'
        ? (error.data as Record<string, unknown>)
        : (error as Record<string, unknown>)
    const reason = typeof data.reason === 'string' ? data.reason : ''
    if (reason === 'CONFIG_CREDENTIAL_REJECTED' || reason === 'CONFIG_AUTH_FAILED') return true
    const code = typeof data.code === 'string' ? data.code : ''
    if (code && authPattern.test(code)) return true
    const status = typeof data.status === 'number' ? data.status : undefined
    if (status === 401 || status === 403) return true
  }
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return authPattern.test(text)
}

function preferredMatchScore(model: ConfigModel, hint: string): number {
  const id = model.id.toLowerCase()
  const name = model.name.toLowerCase()
  const haystack = `${id} ${name}`
  if (NON_CHAT_MODEL.test(haystack)) return 0
  if (!haystack.includes(hint)) return 0
  if (hint === 'deepseek') {
    if (/(?:^|[/:])deepseek-chat$/.test(id)) return 100
    if (id.includes('deepseek-chat') || id.includes('deepseek-v3')) return 90
    if (id.includes('deepseek-reasoner') || id.includes('deepseek-r1')) return 80
    return 70
  }
  if (hint === 'claude') {
    if (id.includes('claude-sonnet')) return 100
    if (id.includes('claude-opus')) return 85
    return 70
  }
  if (hint === 'gemini') {
    if (id.includes('gemini-2.5-pro') || id.includes('gemini-2.5-flash')) return 100
    return 70
  }
  if (hint === 'gpt') {
    if (/(?:^|[/:])gpt-4o$/.test(id) || id.includes('gpt-4.1') || id.includes('gpt-5')) return 100
    return 70
  }
  return 75
}

/**
 * Pick the most sensible default chat model whenever a test or manual declaration yields models.
 * Keeps a valid current or saved choice, otherwise honors any vendor hint (e.g. switching from
 * DeepSeek to a gateway prefers `deepseek-chat`), and never leaves the selection blank while
 * models are available.
 */
export function pickDefaultModel(
  models: readonly ConfigModel[],
  options: { previous?: string | undefined; saved?: string | undefined; preferredHint?: string | undefined },
): string {
  if (models.length === 0) return ''
  if (options.previous && models.some((model) => model.id === options.previous)) return options.previous
  if (options.saved && models.some((model) => model.id === options.saved)) return options.saved
  const hint = options.preferredHint?.toLowerCase()
  if (hint) {
    let best: ConfigModel | undefined
    let bestScore = 0
    for (const model of models) {
      const score = preferredMatchScore(model, hint)
      if (score > bestScore) {
        best = model
        bestScore = score
      }
    }
    if (best) return best.id
  }
  const chatCandidate = models.find((model) => !NON_CHAT_MODEL.test(`${model.id} ${model.name}`))
  return (chatCandidate ?? models[0])?.id ?? ''
}

export type SavedProviderSummary = {
  id: string
  model: string
  baseUrl: string
  credentialConfigured: boolean
  authType?: 'api-key' | 'oauth' | undefined
}

/** Resolve the saved provider summary for either multi-account or legacy single-provider snapshots. */
export function savedProviderOf(
  configuration: ConfigSnapshot | undefined,
  selected: ConfigAccount | undefined,
): SavedProviderSummary | undefined {
  if (configuration?.accounts === undefined) return configuration?.provider ?? undefined
  if (!selected) return undefined
  return {
    id: selected.providerId,
    model: selected.model,
    baseUrl: selected.baseUrl,
    credentialConfigured: selected.credentialConfigured,
    authType: selected.authType,
  }
}

/** Whether the edited account still matches its saved connection and can reuse saved models. */
export function canUseSavedModelsOf(params: {
  account: ConfigAccount | undefined
  tested: ConfigTestResult | undefined
  providerId: string
  authMethod: string
  baseUrl: string
  apiKey: string
}): boolean {
  const { account, tested } = params
  return (
    !!account &&
    !!tested?.models.length &&
    account.providerId === params.providerId &&
    account.authType === params.authMethod &&
    account.baseUrl.replace(/\/$/, '') === params.baseUrl.trim().replace(/\/$/, '') &&
    !cleanApiKey(params.apiKey)
  )
}

/** Whether a saved account has edits (model, name or timeouts) that do not require a fresh key test. */
export function hasUnverifiedSavedChangesOf(params: {
  account: ConfigAccount | undefined
  canUseSaved: boolean
  model: string
  accountName: string | undefined
  networkChanged: boolean
}): boolean {
  const { account } = params
  if (!account || !params.canUseSaved) return false
  const name = params.accountName?.trim()
  return params.model !== account.model || (!!name && name !== account.label) || params.networkChanged
}
