import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import {
  API_KEY_PROVIDER_REGISTRY,
  ApiKeyProviderError,
  type ApiKeyProviderRegistryEntry,
  CODEX_ID,
  type CodexCredentialStore,
  type CodexInteraction,
  fetchProviderModels,
  getApiKeyProvider,
  getSubscriptionProvider,
  isChatModelId,
  knownModel,
  MEDIA_IMAGE_WIRE_API,
  readModelCatalogueFacts,
  SUBSCRIPTION_PROVIDER_REGISTRY,
  type SubscriptionProviderEntry,
  subscriptionAuth,
  subscriptionCredentialAuth,
  subscriptionModels,
  type testCodexCredential,
  testSubscriptionCredential,
} from '@agnes/ai'
import { withConfigurationLock } from '@agnes/host-common/configuration-lock'
import { isHostError } from '@agnes/host-common/errors'
import { fileSecretsDir } from '@agnes/host-common/paths'
import type { RuntimeProfileManifest } from '@agnes/host-common/profile/types'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import {
  type ApplicationConfigSnapshot,
  ApplicationSelection,
  AuxiliaryModelSlots,
  type ChildEngineSettings,
  type ConfigAccount,
  type ConfigAccountInput,
  type ConfigModel,
  type ConfigOAuthInput,
  type ConfigOAuthResult,
  type ConfigProvidersResult,
  type ConfigSaveInput,
  type ConfigSnapshot,
  type ConfigTestInput,
  type ConfigTestResult,
  childEngineSettingsError,
  DISABLED_CHILD_ENGINES,
  isSessionDefaults,
  isSessionDefaultsSnapshot,
  type ModelRecord,
  ModelSlotsSnapshot,
  PresentationRoleSelections,
  readChildEngineSettings,
  type SessionDefaults,
  type SessionDefaultsSnapshot,
  type SkinStoredSnapshot,
  validateAgainst,
} from '@agnes/protocol'
import { deploymentFetch, ensureDeploymentProxy } from '@agnes/system-node/deployment-network'
import { subscriptionCredentials } from './adapters/codex-credentials.js'
import { createCredentialStore, isSubscriptionCredential } from './adapters/credential-store.js'
import { type CodexLoginDependencies, createCodexLogin } from './codex-login.js'
import { automaticFastModel } from './configuration-auto-slots.js'
import * as compatible from './configuration-compatible.js'
import {
  accountRef,
  catalogueConnection,
  commitAccountCredential,
  configurationCredentialAvailability,
  configurationCredentialReader,
  credentialRef,
  effectiveDefaultAccount,
  isConfiguredCredential,
  isUsableCredential,
  telemetryCredentialValues,
} from './configuration-credential-availability.js'
import { configurationCredentialFailure } from './configuration-credential-failure.js'
import {
  catalogueRecords,
  configuredRoutes,
  dynamicCatalogues,
  dynamicChat,
  installedDynamicModels,
  staticListing,
  testDynamicAccount,
} from './configuration-dynamic.js'
import {
  checkedNetworkTimeouts,
  parseBaseUrl,
  requireEndpointCredential,
  validateEndpoint,
} from './configuration-endpoint.js'
import { ConfigurationError, type ConfigurationErrorCode } from './configuration-error.js'
import {
  copyPreferences,
  prepareModels,
  previewRetained,
  requireBoundModels,
  selectedModels,
  withBoundChoices,
} from './configuration-model-preferences.js'
import {
  MAX_MODELS,
  type ModelRole,
  readModelConfiguration,
  writeModelConfiguration,
} from './configuration-model-storage.js'
import {
  checkedConfigModel,
  checkedDefaults,
  configModel,
  configModels,
  explicitModelInputs,
  factsInputs,
  filterRetiredMediaAccount,
  normalizeConfigModel,
  projectConfigAccount,
  resetInputOverrides,
  retiredQwenPreview,
  staticAccountModels,
} from './configuration-models.js'
import {
  ACCOUNT_CREDENTIAL_REF,
  GENERIC_CREDENTIAL_REF,
  isPayloadOnlyEntry,
  parsePayloadOnlyCredentialRef,
  payloadOnlyAccountRow,
  payloadOnlyApiCapabilities,
  payloadOnlyRoute,
  pruneRemovedAccountSlots,
  resolveLinkedCredentialRef,
  testPayloadOnlyAccount,
} from './configuration-payload-only.js'
import { presentationSnapshot, updatePresentation } from './configuration-presentation.js'
import { configurationRegistry } from './configuration-providers.js'
import { inputObject, parseModel, parseSaveInput, stringField, testRequest } from './configuration-request.js'
import {
  retainedConfiguration,
  type StoredAccount,
  type StoredConfiguration,
  type StoredConfigurationV1,
} from './configuration-state.js'
import {
  CONFIGURATION_FILE,
  createSkinConfiguration,
  ensureDirectory,
  MAX_CONFIG_BYTES,
  windowsDirectories,
} from './configuration-storage.js'
import { payloadOnlyRoutes } from './payload-only-routes.js'
import { permissionLevelDefaults } from './session-defaults-permission.js'

export type { ApiKeyProviderRegistryEntry, SubscriptionProviderEntry }
export type ConfigurationProvider = ApiKeyProviderRegistryEntry | SubscriptionProviderEntry
export type ProviderListing = Awaited<ReturnType<typeof fetchProviderModels>>
const { configurationProviders, providerCatalogues, providerFor } = configurationRegistry({
  apiKey: API_KEY_PROVIDER_REGISTRY,
  subscriptions: SUBSCRIPTION_PROVIDER_REGISTRY,
  getApiKeyProvider,
  getSubscriptionProvider,
})

const modelRole: ModelRole = (id) => {
  const entry = providerFor(id)
  if (compatible.isCompatibleEntry(entry)) return 'compatible'
  return isPayloadOnlyEntry(entry) ? 'payload-only' : 'catalogue'
}

export { CONFIGURATION_ERROR_CODES } from './configuration-error.js'
export { ConfigurationError, type ConfigurationErrorCode }

export interface ConfigurationService {
  readonly modelEditor?: true
  readonly explicitModelRemovals?: true
  application?(): Promise<ApplicationConfigSnapshot>
  saveApplication?(input: ApplicationConfigSnapshot): Promise<ApplicationConfigSnapshot>
  skin?(): Promise<SkinStoredSnapshot>
  saveSkin?(
    input: SkinStoredSnapshot,
    isCurrent?: () => boolean | Promise<boolean>,
  ): Promise<SkinStoredSnapshot>
  modelSlots?(): Promise<ModelSlotsSnapshot>
  saveModelSlots?(input: ModelSlotsSnapshot): Promise<ModelSlotsSnapshot>
  /** Backend-only credential lookup for a configured route; never exposed over RPC. */
  resolveRouteCredential?(
    route: string,
  ): Promise<Readonly<{ baseUrl: string; apiKey: string; providerId: string }> | undefined>
  oauth?(input: ConfigOAuthInput, owner: object, signal: AbortSignal): Promise<ConfigOAuthResult>
  /** Local uploader only. Values are used to mask credentials in a transient trace copy. */
  telemetrySecrets?(): Promise<readonly string[]>
  mediaAccounts?(): Promise<readonly ConfigAccount[]>
  get(): Promise<ConfigSnapshot>
  providers(): Promise<ConfigProvidersResult>
  test(
    input: ConfigTestInput,
    signal?: AbortSignal,
    installedChanged?: () => Promise<void>,
  ): Promise<ConfigTestResult>
  savedCatalogueApplied?(snapshot: ConfigSnapshot): void
  save(input: ConfigSaveInput): Promise<ConfigSnapshot>
  account(input: ConfigAccountInput): Promise<ConfigSnapshot>
  profileInput(): Promise<Partial<RuntimeProfileManifest>>
}

export interface SessionDefaultsConfigurationService {
  sessionDefaults(): Promise<SessionDefaultsSnapshot>
  saveSessionDefaults(input: SessionDefaultsSnapshot): Promise<SessionDefaultsSnapshot>
}

export type ChildEnginesSnapshot = {
  revision: number
  engines: ChildEngineSettings
}

export interface ChildEnginesConfigurationService {
  childEngines(): Promise<ChildEnginesSnapshot>
  saveChildEngines(input: ChildEnginesSnapshot): Promise<ChildEnginesSnapshot>
}

export type ConfigurationServiceOptions = {
  subscriptionLogin?: CodexLoginDependencies['login']
  subscriptionTest?: typeof testSubscriptionCredential
  /** Compatibility injection retained for the original Codex-focused tests. */
  codexLogin?: (store: CodexCredentialStore, interaction: CodexInteraction) => Promise<void>
  codexTest?: typeof testCodexCredential
  home: string
  profile: string
  /** Trusted Host profile directory override; defaults to home/profiles/profile. */
  profileDir?: string
  /** Injectable transport for focused tests; production uses the platform fetch implementation. */
  request?: typeof globalThis.fetch
}

const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,47}$/
function accountId(value: unknown): string {
  if (typeof value !== 'string' || !ACCOUNT.test(value)) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return value
}
function legacyAccount(id: string): string {
  return `legacy-${id}`
}

const LOCK_FILE = 'configuration-lock.sqlite'
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MODEL = /^[^\p{Cc}\p{Z}\s]{1,256}$/u
const SAFE_TEXT = /^[^\p{Cc}]*$/u
const COMPATIBLE_APIS = new Set(['openai-completions', 'openai-responses'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
  const actual = Object.keys(value).sort()
  const keys = [...expected].sort()
  return actual.length === keys.length && actual.every((key, i) => key === keys[i])
}

/** A corrupt child-engine field is omitted so accounts and session defaults still load. */
function acceptedChildEngines(value: unknown): ChildEngineSettings | undefined {
  const engines = readChildEngineSettings(value)
  if (!engines || childEngineSettingsError(engines)) return undefined
  return engines
}

function parseApiKey(value: unknown): string {
  const key = stringField(value, 65_536)
  if (!isUsableCredential(key)) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return key.trim()
}

function providerEndpoint(entry: ConfigurationProvider, value: unknown): string {
  const baseUrl = value === undefined ? entry.baseUrl : parseBaseUrl(stringField(value, 2048))
  const defaultUrl = entry.baseUrl.endsWith('/') ? entry.baseUrl.slice(0, -1) : entry.baseUrl
  const requestedUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  if (requestedUrl !== defaultUrl && !COMPATIBLE_APIS.has(entry.api) && !isPayloadOnlyEntry(entry))
    throw new ConfigurationError('CONFIG_ENDPOINT_OVERRIDE_UNSUPPORTED')
  return getSubscriptionProvider(entry.id) === entry ? entry.baseUrl : baseUrl
}

function parseTestInput(value: unknown): {
  entry: ConfigurationProvider
  baseUrl: string
  apiKey?: string
  credentialRef?: string
  model?: string
} {
  const input = testRequest(value)
  const entry = providerFor(input.providerId)
  const baseUrl = providerEndpoint(entry, input.baseUrl)
  if (entry.id === CODEX_ID && input.apiKey !== undefined)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  // Each credential spelling belongs to one side: a raw key for chat, a reference for payload-only.
  // Dedicated media accounts may test with either a raw key (before saving) or a stored/reused reference.
  if (entry.api === MEDIA_IMAGE_WIRE_API) {
    if (input.apiKey !== undefined && input.credentialRef !== undefined)
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
  } else if (isPayloadOnlyEntry(entry) ? input.apiKey !== undefined : input.credentialRef !== undefined) {
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  }
  const apiKey = input.apiKey === undefined ? undefined : parseApiKey(input.apiKey)
  return {
    entry,
    baseUrl,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(input.credentialRef === undefined
      ? {}
      : { credentialRef: parsePayloadOnlyCredentialRef(input.credentialRef, entry.api) }),
    ...(input.model === undefined ? {} : { model: parseModel(input.model) }),
  }
}

function decodeConfiguration(value: unknown, profile: string): StoredConfigurationV1 | undefined {
  if (!isRecord(value) || !exactKeys(value, ['version', 'profile', 'revision', 'provider'])) return undefined
  if (value.version !== 1 || value.profile !== profile || !PROFILE.test(profile)) return undefined
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) return undefined
  const provider = value.provider
  if (
    !isRecord(provider) ||
    (!exactKeys(provider, ['id', 'baseUrl', 'model', 'models']) &&
      !exactKeys(provider, ['id', 'baseUrl', 'model', 'credentialRef', 'models']))
  )
    return undefined
  let entry: ConfigurationProvider
  try {
    entry = providerFor(provider.id)
    providerEndpoint(entry, provider.baseUrl)
  } catch {
    return undefined
  }
  if (typeof provider.baseUrl !== 'string' || typeof provider.model !== 'string') return undefined
  if (
    !MODEL.test(provider.model) ||
    !Array.isArray(provider.models) ||
    provider.models.length === 0 ||
    provider.models.length > MAX_MODELS
  )
    return undefined
  const models = provider.models.map(normalizeConfigModel)
  if (models.some((model) => model === undefined)) return undefined
  const normalized = models as ConfigModel[]
  if (new Set(normalized.map((model) => model.id)).size !== normalized.length) return undefined
  if (!normalized.some((model) => model.id === provider.model)) return undefined
  const ref =
    typeof provider.credentialRef === 'string'
      ? provider.credentialRef
      : credentialRef(entry, profile, value.revision as number)
  if (typeof ref !== 'string' || ref !== credentialRef(entry, profile, value.revision as number))
    return undefined
  return {
    version: 1,
    profile,
    revision: value.revision as number,
    provider: {
      id: entry.id,
      // A row at the provider's former default reads at the current one; the next save writes it.
      baseUrl: entry.retiredBaseUrls?.includes(provider.baseUrl) ? entry.baseUrl : provider.baseUrl,
      model: provider.model,
      credentialRef: ref,
      models: normalized,
    },
  }
}

function decodeState(value: unknown, profile: string): StoredConfiguration | undefined {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'version',
      'profile',
      'revision',
      'accounts',
      'defaultAccountId',
      ...(value.sessionDefaults === undefined ? [] : ['sessionDefaults']),
      ...(value.inheritProvider === undefined ? [] : ['inheritProvider']),
      ...(value.childEngines === undefined ? [] : ['childEngines']),
      ...(value.modelSlots === undefined ? [] : ['modelSlots']),
      ...(value.roleSelections === undefined ? [] : ['roleSelections']),
      ...(value.application === undefined ? [] : ['application']),
      ...(value.executionRevision === undefined ? [] : ['executionRevision']),
    ]) ||
    (value.executionRevision !== undefined &&
      (!Number.isSafeInteger(value.executionRevision) ||
        (value.executionRevision as number) < 0 ||
        (value.executionRevision as number) > (value.revision as number))) ||
    (value.roleSelections !== undefined &&
      !validateAgainst(PresentationRoleSelections, value.roleSelections).ok) ||
    (value.application !== undefined && !validateAgainst(ApplicationSelection, value.application).ok) ||
    (value.sessionDefaults !== undefined && !isSessionDefaults(value.sessionDefaults)) ||
    (value.modelSlots !== undefined && !validateAgainst(AuxiliaryModelSlots, value.modelSlots).ok) ||
    (value.inheritProvider !== undefined &&
      (value.inheritProvider !== true || !Array.isArray(value.accounts) || value.accounts.length !== 0)) ||
    value.version !== 2 ||
    value.profile !== profile ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 1 ||
    !Array.isArray(value.accounts) ||
    value.accounts.length > 64
  )
    return undefined
  const accounts: StoredAccount[] = []
  for (const row of value.accounts) {
    if (
      !isRecord(row) ||
      ![9, 10, 11].includes(
        Object.keys(row).filter((key) => key !== 'modelSelection' && key !== 'modelOverrides').length,
      ) ||
      !Object.keys(row).every((key) =>
        [
          'id',
          'baseUrl',
          'model',
          'models',
          'credentialRef',
          'accountId',
          'label',
          'route',
          'enabled',
          'authType',
          'networkTimeouts',
          'modelSelection',
          'modelOverrides',
        ].includes(key),
      ) ||
      typeof row.accountId !== 'string' ||
      !ACCOUNT.test(row.accountId) ||
      typeof row.label !== 'string' ||
      !row.label.trim() ||
      row.label.length > 128 ||
      !SAFE_TEXT.test(row.label) ||
      typeof row.enabled !== 'boolean'
    )
      return undefined
    const decoded = decodeConfiguration(
      {
        version: 1,
        profile,
        revision: value.revision,
        provider: { id: row.id, baseUrl: row.baseUrl, model: row.model, models: row.models },
      },
      profile,
    )
    if (!decoded) return undefined
    const authType =
      row.authType === 'api-key' || row.authType === 'oauth'
        ? row.authType
        : decoded.provider.id === CODEX_ID
          ? 'oauth'
          : 'api-key'
    const entry = providerFor(decoded.provider.id, authType)
    if (compatible.isCompatibleEntry(entry) || dynamicChat(entry, authType))
      decoded.provider.models = decoded.provider.models.map((model) =>
        compatible.upgradeLegacyLimits(model, knownModel),
      )
    const route = row.route
    if (typeof route !== 'string') return undefined
    if (
      route !== `account-${row.accountId}` &&
      !(row.accountId === legacyAccount(entry.id) && route === entry.route)
    )
      return undefined
    const ref = row.credentialRef
    if (typeof ref !== 'string') return undefined
    const genericRef =
      isPayloadOnlyEntry(entry) &&
      (GENERIC_CREDENTIAL_REF.test(ref) ||
        (entry.api === MEDIA_IMAGE_WIRE_API && ACCOUNT_CREDENTIAL_REF.test(ref)))
    const prefix = accountRef(entry, profile, row.accountId, 1).replace(/1$/, '')
    const suffix = ref.startsWith(prefix) ? ref.slice(prefix.length) : ''
    const grantSuffix =
      authType === 'oauth'
        ? /^([1-9][0-9]*)(?:-g[a-f0-9]{32})?$/.exec(suffix)
        : /^([1-9][0-9]*)$/.exec(suffix)
    const revision = Number(grantSuffix?.[1])
    const validRef =
      grantSuffix !== null && Number.isSafeInteger(revision) && revision <= (value.revision as number)
    const oldPrefix = credentialRef(entry, profile, 1).replace(/1$/, '')
    const oldRevision = ref.startsWith(oldPrefix) ? Number(ref.slice(oldPrefix.length)) : NaN
    const legacyRef =
      row.accountId === legacyAccount(entry.id) &&
      (ref === entry.credentialRef ||
        (Number.isSafeInteger(oldRevision) && oldRevision > 0 && oldRevision <= (value.revision as number)))
    if (!validRef && !legacyRef && !genericRef) return undefined
    accounts.push({
      ...decoded.provider,
      ...(row.modelSelection === undefined ? {} : { modelSelection: row.modelSelection as string[] }),
      ...(row.modelOverrides === undefined ? {} : { modelOverrides: row.modelOverrides as ConfigModel[] }),
      accountId: row.accountId,
      label: row.label,
      route,
      enabled: row.enabled,
      authType,
      credentialRef: ref,
      ...(row.networkTimeouts === undefined
        ? {}
        : { networkTimeouts: checkedNetworkTimeouts(row.networkTimeouts) }),
    })
  }
  if (
    new Set(accounts.map((row) => row.accountId)).size !== accounts.length ||
    new Set(accounts.map((row) => row.route)).size !== accounts.length
  )
    return undefined
  if (
    value.defaultAccountId !== null &&
    !accounts.some((row) => row.accountId === value.defaultAccountId && row.enabled)
  )
    return undefined
  if (
    value.defaultAccountId === null &&
    accounts.some((row) => row.enabled && !isPayloadOnlyEntry(providerFor(row.id, row.authType)))
  )
    return undefined
  const childEngines = acceptedChildEngines(value.childEngines)
  return {
    version: 2,
    profile,
    revision: value.revision as number,
    accounts,
    defaultAccountId: value.defaultAccountId as string | null,
    ...(value.inheritProvider === true ? { inheritProvider: true as const } : {}),
    ...(value.sessionDefaults === undefined
      ? {}
      : { sessionDefaults: value.sessionDefaults as SessionDefaults }),
    ...(childEngines === undefined ? {} : { childEngines }),
    ...(value.executionRevision === undefined
      ? {}
      : { executionRevision: value.executionRevision as number }),
    ...(value.roleSelections === undefined
      ? {}
      : { roleSelections: value.roleSelections as PresentationRoleSelections }),
    ...(value.application === undefined ? {} : { application: value.application as ApplicationSelection }),
    ...(value.modelSlots === undefined ? {} : { modelSlots: value.modelSlots as AuxiliaryModelSlots }),
  }
}

export function createConfigurationService(
  options: ConfigurationServiceOptions,
): ConfigurationService &
  SessionDefaultsConfigurationService &
  ChildEnginesConfigurationService &
  Required<Pick<ConfigurationService, 'mediaAccounts' | 'modelSlots' | 'saveModelSlots'>> &
  Required<Pick<ConfigurationService, 'application' | 'saveApplication' | 'skin' | 'saveSkin'>> {
  const chatModels = compatible.chatModelPolicy(isChatModelId, knownModel)
  const home = resolve(options.home)
  if (!PROFILE.test(options.profile)) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const profile = options.profile
  const profileDir =
    options.profileDir === undefined ? join(home, 'profiles', profile) : resolve(options.profileDir)
  const configPath = join(profileDir, CONFIGURATION_FILE)
  const lockPath = join(profileDir, LOCK_FILE)
  ensureDeploymentProxy()
  const request = options.request ?? deploymentFetch
  const credentialStore = createCredentialStore({ root: home })
  let loading: Promise<StoredConfiguration | undefined> | undefined
  const dynamic = dynamicCatalogues(isChatModelId, knownModel)
  const savedApplications = new WeakMap<ConfigSnapshot, () => void>()
  const staticCatalogue = providerCatalogues()
  let saveTail: Promise<unknown> = Promise.resolve({
    profile,
    revision: 0,
    configured: false,
    provider: null,
    effect: 'new-sessions',
  })

  const qwenRecords = (row: StoredAccount) =>
    staticCatalogue(providerFor(row.id, row.authType)).then((c) => c.records)
  const retiredQwen = (row: StoredAccount) => retiredQwenPreview(row, () => qwenRecords(row))
  const catalogFacts = (api: string, address: string, byId = true) =>
    readModelCatalogueFacts(API_KEY_PROVIDER_REGISTRY, staticCatalogue, api, address, byId)
  const catalogInputs = (api: string, address: string) => catalogFacts(api, address, false).then(factsInputs)

  const rawReadCredential = configurationCredentialReader(home, credentialStore)
  const readCredential = async (ref: string) => {
    const target = ref.startsWith('account://')
      ? resolveLinkedCredentialRef(ref, (await loadState())?.accounts)
      : ref
    return target ? rawReadCredential(target) : null
  }

  const credentialFailure = (error: unknown, operation: 'read' | 'write') =>
    configurationCredentialFailure(home, error, operation)

  const loadState = async (): Promise<StoredConfiguration | undefined> => {
    if (loading) return loading
    loading = (async () => {
      const stored = await readModelConfiguration(configPath, modelRole)
      if (stored !== undefined) {
        const state = decodeState(stored, profile)
        if (!state) throw new ConfigurationError('CONFIG_INVALID_STATE', configPath)
        return state
      }
      return undefined
    })()
    try {
      return await loading
    } finally {
      loading = undefined
    }
  }

  const configuredCredential = async (
    ref: string,
    entry: ConfigurationProvider,
    authType: 'api-key' | 'oauth',
  ) => isConfiguredCredential(await readCredential(ref), entry.id, authType, isPayloadOnlyEntry(entry))

  const credentialAvailability = (row: StoredAccount) =>
    configurationCredentialAvailability(() =>
      configuredCredential(row.credentialRef, providerFor(row.id, row.authType), row.authType),
    )

  // Some older editors expanded subscriptions to the static catalogue. Restrict
  // those rows at read time as well, without rewriting the user's configuration.
  const entitledModels = async (row: StoredAccount) => {
    if (row.authType !== 'oauth') return row.models
    const credential = await readCredential(row.credentialRef)
    if (!isSubscriptionCredential(credential, row.id)) return []
    if (!credential.availableModelIds) return row.models
    const allowed = new Set(credential.availableModelIds)
    return row.models.filter((model) => allowed.has(model.id))
  }

  const accountSnapshot = async (
    row: StoredAccount,
    revision: number,
    unavailable?: Set<string>,
  ): Promise<ConfigAccount> => {
    const entry = providerFor(row.id, row.authType)
    const availability = await credentialAvailability(row)
    const inputs = await catalogInputs(entry.api, row.baseUrl)
    const models = dynamicChat(entry, row.authType)
      ? availability.credentialConfigured && row.enabled
        ? await installedModels(row, revision)
        : []
      : compatible.declaresModels(entry)
        ? chatModels.models(row.models, isPayloadOnlyEntry(entry), inputs)
        : await staticAccountModels(
            staticCatalogue(entry),
            availability.credentialConfigured ? { ...row, models: await entitledModels(row) } : row,
            unavailable ?? new Set(),
          )
    return projectConfigAccount(row, selectedModels(models, row), availability)
  }

  const snapshot = async (state: StoredConfiguration | undefined): Promise<ConfigSnapshot> => {
    if (!state)
      return {
        profile,
        revision: 0,
        configured: false,
        provider: null,
        accounts: [],
        defaultAccountId: null,
        effect: 'new-sessions',
      }
    const unavailable = new Set<string>()
    const accounts: ConfigAccount[] = await Promise.all(
      state.accounts.map((row) => accountSnapshot(row, state.revision, unavailable)),
    )
    const selected = effectiveDefaultAccount(
      accounts,
      state.defaultAccountId,
      (row) =>
        !unavailable.has(row.accountId) &&
        isChatModelId(row.model) &&
        row.models.some((m) => m.id === row.model) &&
        !isPayloadOnlyEntry(providerFor(row.providerId, row.authType ?? 'api-key')),
    )
    return {
      profile,
      revision: state.revision,
      executionRevision: dynamic.executionRevision(state.executionRevision ?? state.revision),
      configured: selected?.credentialConfigured ?? false,
      accounts,
      defaultAccountId: selected?.accountId ?? null,
      effect: 'new-sessions',
      provider: selected
        ? {
            id: selected.providerId,
            route: selected.route,
            baseUrl: selected.baseUrl,
            model: selected.model,
            credentialConfigured: selected.credentialConfigured,
          }
        : null,
    }
  }
  const get = async (): Promise<ConfigSnapshot> => snapshot(await loadState())
  /** An unset fast slot follows the default account; an explicit choice or `null` is left alone. */
  const slotsSnapshot = async (state: StoredConfiguration | undefined): Promise<ModelSlotsSnapshot> => {
    const slots = structuredClone(state?.modelSlots ?? {})
    for (const key of ['fast', 'verifier'] as const)
      if (slots[key] && !isChatModelId(slots[key].model)) delete slots[key]
    const effectiveDefault = (await snapshot(state)).defaultAccountId
    const row = state?.accounts.find((account) => account.accountId === effectiveDefault)
    const result = { revision: state?.revision ?? 0, slots }
    if (slots.fast !== undefined || !row?.enabled) return result
    try {
      const entry = providerFor(row.id, row.authType)
      const capabilities = payloadOnlyApiCapabilities()
      // A payload-only route answers payloads, not conversations: no automatic fast choice.
      if (payloadOnlyRoutes(capabilities, [{ route: row.route, api: entry.api }]).has(row.route))
        return result
      const saved = dynamicChat(entry, row.authType)
        ? await installedModels(row, state!.revision)
        : await entitledModels(row)
      const records = new Map(
        catalogueRecords(
          { ...entry, baseUrl: row.baseUrl },
          row.authType,
          saved,
          (await staticCatalogue(entry)).records,
          knownModel,
        ).map(({ record }) => [record.id, record]),
      )
      const api = (record: ModelRecord) =>
        row.authType === 'oauth' && 'api' in record ? String(record.api) : entry.api
      const primary = records.get(row.model)
      // Only models served on the account's own route: its other transports are separate routes.
      const candidates = saved.flatMap(({ id }) => {
        const record = records.get(id)
        return record && primary && api(record) === api(primary) ? [record] : []
      })
      const fast = automaticFastModel(
        candidates,
        payloadOnlyRoutes(
          capabilities,
          candidates.map((record) => ({ route: record.id, api: api(record) })),
        ),
      )
      return fast
        ? { ...result, auto: { fast: { accountId: row.accountId, route: row.route, model: fast.id } } }
        : result
    } catch {
      // An unavailable provider catalogue leaves the slot unset; it never blocks reading the slots.
      return result
    }
  }
  const selectedAccount = (
    state: StoredConfiguration | undefined,
    input: ConfigTestInput,
  ): StoredAccount | undefined => {
    const id = input.accountId === undefined ? legacyAccount(input.providerId) : accountId(input.accountId)
    const row = state?.accounts.find((entry) => entry.accountId === id)
    if (row && row.id !== input.providerId) throw new ConfigurationError('CONFIG_INVALID_INPUT')
    return row
  }

  const subscriptionProbe = async (row: StoredAccount, reset: Set<string>, callerSignal?: AbortSignal) => {
    const provider = getSubscriptionProvider(row.id)
    if (!provider) throw new ConfigurationError('CONFIG_CREDENTIAL_REQUIRED')
    const timeout = AbortSignal.timeout(45_000)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
    const store = subscriptionCredentials(home, row.credentialRef, provider.id)
    try {
      const runtime = subscriptionAuth(provider.id, store)
      const auth = await runtime.resolve(signal)
      const saved = reset.size ? explicitModelInputs(row.models, reset) : row.models
      const models = configModels(await runtime.available(signal), saved)
      return { models, verify: (model: string) => verifySubscriptionAuth(provider.id, auth, model, signal) }
    } catch (error) {
      if (error instanceof ConfigurationError) throw error
      throw new ConfigurationError('CONFIG_SUBSCRIPTION_AUTH')
    }
  }

  const test = async (
    input: ConfigTestInput,
    callerSignal?: AbortSignal,
    reset = new Set<string>(),
    mode: 'read' | 'test' | 'save' | 'editor' | 'preview' = 'test',
    changed?: () => Promise<void>,
  ): Promise<ConfigTestResult> => {
    callerSignal?.throwIfAborted()
    const parsed = parseTestInput(input)
    if (input.previewOnly) mode = 'preview'
    const state = await loadState()
    const accountRow = selectedAccount(state, input)
    const row =
      accountRow && !isPayloadOnlyEntry(parsed.entry) && accountRow.authType !== 'oauth'
        ? {
            ...accountRow,
            models: explicitModelInputs(accountRow.models, reset, true),
          }
        : accountRow
    const baseUrl = input.baseUrl === undefined ? (row?.baseUrl ?? parsed.baseUrl) : parsed.baseUrl
    validateEndpoint(parsed.entry, baseUrl)
    await requireEndpointCredential(baseUrl, row, parsed, readCredential)
    const list = (api: string, url: string, credential: string | undefined) =>
      fetchProviderModels({
        api,
        baseUrl: url,
        request,
        ...(credential ? { credential } : {}),
        ...(callerSignal ? { signal: callerSignal } : {}),
      }).catch((error: unknown) => {
        if (error instanceof ApiKeyProviderError && (error.status === 401 || error.status === 403))
          throw new ConfigurationError('CONFIG_CREDENTIAL_REJECTED')
        throw error
      })
    if (isPayloadOnlyEntry(parsed.entry))
      return testPayloadOnlyAccount(
        {
          api: parsed.entry.api,
          baseUrl,
          model: parsed.model,
          apiKey: parsed.apiKey,
          credentialRef: parsed.credentialRef,
          row,
        },
        { request, signal: callerSignal ?? new AbortController().signal, readCredential, list },
      )
    const { storedCredential, sameConnection } = await catalogueConnection(
      row,
      baseUrl,
      parsed.apiKey,
      readCredential,
    )
    const savedKey =
      storedCredential?.kind === 'api-key' && storedCredential.provider === parsed.entry.id
        ? storedCredential.value
        : undefined
    // All API-key listings confirm the same saved connection in the same way.
    const matched = sameConnection && savedKey !== undefined ? accountRow : undefined
    const preview = (result: ConfigTestResult, published?: () => Set<string> | undefined) =>
      input.includeRetainedModels && matched
        ? previewRetained(
            result,
            published ? withBoundChoices(matched, state?.modelSlots) : matched,
            published?.(),
          )
        : result
    if (compatible.isCompatibleEntry(parsed.entry))
      return preview(
        await chatModels.testCompatibleAccount(
          {
            entry: parsed.entry,
            baseUrl,
            apiKey: parsed.apiKey ?? (savedKey === compatible.KEYLESS_CREDENTIAL ? undefined : savedKey),
            saved: matched ? row?.models : undefined,
            preview: mode === 'preview',
          },
          { list, catalogFacts },
        ),
      )
    if (row?.authType === 'oauth' && parsed.apiKey === undefined) {
      if (!isSubscriptionCredential(storedCredential, row.id)) return { models: [], verified: false }
      const probe = await subscriptionProbe(row, reset, callerSignal)
      const model = parsed.model ?? row.model
      if (!probe.models.some((entry) => entry.id === model))
        throw new ConfigurationError('CONFIG_SUBSCRIPTION_MODEL')
      await probe.verify(model)
      return { models: probe.models, verified: true }
    }
    const models = configModels(
      (await staticCatalogue(parsed.entry)).records,
      sameConnection ? row?.models : undefined,
    )
    const key = parsed.apiKey ?? savedKey
    if (key === undefined || (parsed.apiKey === undefined && !isUsableCredential(key)))
      return { models: dynamicChat(parsed.entry, 'api-key') ? [] : models, verified: false }
    if (dynamicChat(parsed.entry, 'api-key')) {
      const scope = {
        provider: parsed.entry.id,
        account: row?.accountId ?? input.accountId ?? legacyAccount(parsed.entry.id),
        endpoint: baseUrl,
        key,
        revision: state?.revision ?? 0,
      }
      const result = await testDynamicAccount(dynamic, {
        scope,
        row,
        model: input.model,
        mode,
        changed,
        reviewed: (await staticCatalogue(parsed.entry)).records,
        readCredential,
        revision: async () => (await loadState())?.revision ?? 0,
        list: () => list(parsed.entry.api, baseUrl, key),
      })
      return preview(result, () => dynamic.publishedIds(scope))
    }
    const probed = await list(parsed.entry.api, baseUrl, key)
    if (!('ids' in probed)) return { models, verified: false, catalogueError: probed.failure }
    return preview(staticListing(probed, models, baseUrl === parsed.entry.baseUrl))
  }

  const installedModels = (row: StoredAccount, revision: number) =>
    installedDynamicModels(dynamic, row, revision, readCredential, () =>
      test({ accountId: row.accountId, providerId: row.id }, undefined, new Set(), 'read'),
    ).then((models) => selectedModels(models, row))

  const persistState = async (state: StoredConfiguration, presentationOnly = false): Promise<void> => {
    if (!presentationOnly) state.executionRevision = state.revision
    await ensureDirectory(home)
    await ensureDirectory(join(home, 'profiles'))
    await ensureDirectory(profileDir)
    await writeModelConfiguration(configPath, state, modelRole)
  }

  // Use the same transport split as profileInput, including the default-dependent primary route.
  const bindingRoutes = (row: StoredAccount) => {
    if (row.authType !== 'oauth') return [row]
    const provider = getSubscriptionProvider(row.id)
    if (!provider) throw new ConfigurationError('CONFIG_UNKNOWN_PROVIDER')
    const records = catalogueRecords(provider, row.authType, row.models, provider.models(), knownModel)
    return configuredRoutes(row, provider.api, records)
  }

  const saveInternal = async (input: ConfigSaveInput): Promise<ConfigSnapshot> => {
    const parsed = parseSaveInput(input, parseTestInput)
    chatModels.requireModel(parsed.model, isPayloadOnlyEntry(parsed.entry))
    const current = await loadState()
    const revision = current?.revision ?? 0
    if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== revision)
      throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
    const existing = selectedAccount(current, input)
    const id = input.accountId === undefined ? legacyAccount(parsed.entry.id) : accountId(input.accountId)
    const label =
      input.label === undefined
        ? (existing?.label ?? parsed.entry.displayName)
        : stringField(input.label, 128)
    if (
      !label.trim() ||
      (input.enabled !== undefined && typeof input.enabled !== 'boolean') ||
      (input.makeDefault !== undefined && typeof input.makeDefault !== 'boolean')
    )
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    if (!existing && (current?.accounts.length ?? 0) >= 64)
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    // Supplying a new API key is an explicit OAuth -> API-key conversion for dual-auth providers.
    // An omitted key retains the existing OAuth grant; connection/model changes still revalidate it.
    const oauthEntry = existing?.authType === 'oauth' && parsed.apiKey === undefined
    const entry = oauthEntry ? providerFor(parsed.entry.id, 'oauth') : parsed.entry
    const baseUrl =
      input.baseUrl === undefined
        ? (existing?.baseUrl ?? providerEndpoint(entry, undefined))
        : providerEndpoint(entry, input.baseUrl)
    validateEndpoint(entry, baseUrl)
    await requireEndpointCredential(baseUrl, existing, parsed, readCredential)
    if (isPayloadOnlyEntry(entry)) {
      const row = payloadOnlyAccountRow({
        input,
        parsed,
        entryId: entry.id,
        existing,
        accountId: id,
        label,
        baseUrl,
      })
      if (existing) requireBoundModels([existing], [row], current?.modelSlots)
      if (!(await configuredCredential(row.credentialRef, entry, 'api-key')))
        throw new ConfigurationError('CONFIG_CREDENTIAL_REQUIRED')
      const next: StoredConfiguration = {
        version: 2,
        profile,
        revision: revision + 1,
        accounts: [...(current?.accounts ?? []).filter((account) => account.accountId !== id), row],
        defaultAccountId: current?.defaultAccountId ?? null,
        ...retainedConfiguration(current),
      }
      await persistState(next)
      return snapshot(next)
    }
    const labelOnlyUpdate =
      !!existing &&
      parsed.apiKey === undefined &&
      input.enabled === undefined &&
      input.makeDefault === undefined &&
      existing.id === parsed.entry.id &&
      existing.baseUrl === baseUrl &&
      existing.model === parsed.model &&
      existing.label !== label &&
      input.modelSelection === undefined &&
      parsed.models === undefined
    const probe = {
      providerId: entry.id,
      accountId: id,
      baseUrl,
      ...(parsed.apiKey === undefined ? {} : { apiKey: parsed.apiKey }),
    }
    const { sameConnection, storedCredential } = await catalogueConnection(
      existing,
      baseUrl,
      parsed.apiKey,
      readCredential,
    )
    const prior = sameConnection ? existing : undefined
    const isDynamic = dynamicChat(entry, oauthEntry ? 'oauth' : 'api-key')
    const visibleIds =
      input.modelSelection &&
      prior &&
      (input.preserveModelSelection || (input.removedModelIds === undefined && prior.modelSelection)) &&
      storedCredential?.kind === 'api-key' &&
      dynamicChat(entry, prior.authType)
        ? dynamic.publishedIds(
            { provider: entry.id, account: id, endpoint: baseUrl, key: storedCredential.value, revision },
            input.preserveModelSelection ? input.modelSelection : undefined,
          )
        : undefined
    const reset = resetInputOverrides(parsed.models)
    const subscription = oauthEntry && !labelOnlyUpdate ? await subscriptionProbe(existing, reset) : undefined
    const result = labelOnlyUpdate
      ? {
          models:
            existing.enabled && dynamicChat(entry, existing.authType)
              ? await installedModels(existing, revision)
              : structuredClone(existing.models),
          verified: true,
        }
      : compatible.isCompatibleEntry(entry) && parsed.models !== undefined
        ? {
            models: chatModels.compatibleModels(entry, baseUrl, parsed.models, input, prior?.models),
            verified: true,
          }
        : subscription
          ? { models: subscription.models, verified: true }
          : await test(
              isDynamic && prior?.model === parsed.model ? probe : { ...probe, model: parsed.model },
              undefined,
              reset,
              input.modelSelection ? 'editor' : 'save',
            )
    if (compatible.isCompatibleEntry(entry) && parsed.models !== undefined)
      result.models = await compatible.reconcileDeclaredInputs(result.models, reset, () =>
        test(probe, undefined, reset, 'save'),
      )
    // A transient listing failure must not block an account-only edit. A failed
    // probe returns the last installed models, never an unverified new listing.
    const metadataOnly =
      isDynamic &&
      prior?.model === parsed.model &&
      input.preserveModelSelection &&
      Array.isArray(input.models) &&
      !input.models.length &&
      !input.modelLimitResets &&
      !parsed.apiKey &&
      input.enabled === undefined &&
      input.makeDefault === undefined
    if (!result.verified && !metadataOnly) throw new ConfigurationError('CONFIG_TEST_FAILED')
    const liveIds = new Set(result.models.map((m) => m.id))
    const prepared = prepareModels(
      input,
      result.models,
      compatible.declaresModels(entry),
      isDynamic && prior ? withBoundChoices(prior, current?.modelSlots) : prior,
      visibleIds,
      isDynamic,
    )
    result.models = prepared.models
    if (existing && current?.modelSlots)
      requireBoundModels(
        bindingRoutes(existing),
        bindingRoutes({
          ...existing,
          model: parsed.model,
          models: result.models,
          authType: oauthEntry ? 'oauth' : 'api-key',
        }),
        current.modelSlots,
      )
    if (!result.models.some((model) => model.id === parsed.model))
      throw new ConfigurationError('CONFIG_MODEL_UNAVAILABLE')
    await subscription?.verify(parsed.model)
    const before =
      existing && parsed.apiKey === undefined ? await readCredential(existing.credentialRef) : null
    const key =
      parsed.apiKey ??
      (before?.kind === 'api-key' && before.provider === entry.id ? before.value : undefined) ??
      (compatible.isCompatibleEntry(entry) ? compatible.KEYLESS_CREDENTIAL : undefined)
    const oauth = oauthEntry
    if (oauth ? !isSubscriptionCredential(before, entry.id) : !key)
      throw new ConfigurationError('CONFIG_CREDENTIAL_REQUIRED')
    const nextRevision = revision + 1
    const ref = oauth && existing ? existing.credentialRef : accountRef(entry, profile, id, nextRevision)
    const enabled = input.enabled ?? existing?.enabled ?? true
    const row: StoredAccount = {
      accountId: id,
      label,
      id: entry.id,
      route: existing?.route ?? (input.accountId === undefined ? entry.route : `account-${id}`),
      baseUrl,
      model: parsed.model,
      ...(input.networkTimeouts === undefined
        ? existing?.networkTimeouts
          ? { networkTimeouts: existing.networkTimeouts }
          : {}
        : { networkTimeouts: checkedNetworkTimeouts(input.networkTimeouts) }),
      ...copyPreferences(prepared),
      models: result.models.map((model) => {
        const defaults =
          model.id === parsed.model && input.defaultSettings !== undefined
            ? input.defaultSettings
            : model.defaultSettings
        return checkedConfigModel({
          ...model,
          ...(defaults === undefined ? {} : { defaultSettings: checkedDefaults(model, defaults) }),
        })
      }),
      credentialRef: ref,
      enabled,
      authType: oauth ? 'oauth' : 'api-key',
    }
    const accounts = [...(current?.accounts ?? []).filter((entry) => entry.accountId !== id), row]
    let defaultAccountId = current?.defaultAccountId ?? null
    if (input.makeDefault || (input.accountId === undefined && enabled) || (!defaultAccountId && enabled))
      defaultAccountId = id
    if (defaultAccountId === id && !enabled) {
      if (accounts.some((entry) => entry.enabled)) throw new ConfigurationError('CONFIG_INVALID_INPUT')
      defaultAccountId = null
    }
    if (input.makeDefault && !enabled) throw new ConfigurationError('CONFIG_INVALID_INPUT')
    const next: StoredConfiguration = {
      version: 2,
      profile,
      revision: nextRevision,
      accounts,
      defaultAccountId,
      ...retainedConfiguration(current),
    }
    next.executionRevision = next.revision
    if (Buffer.byteLength(JSON.stringify(next)) + 1 > MAX_CONFIG_BYTES)
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    await commitAccountCredential({
      store: credentialStore,
      ref,
      key: oauth ? undefined : key,
      referenced: !!current?.accounts.some((account) => account.credentialRef === ref),
      fail: (error) => credentialFailure(error, 'write'),
      publish: () => persistState(next),
    })
    const applied =
      key && row.enabled && dynamicChat(entry, row.authType)
        ? dynamic.saved(
            { provider: entry.id, account: id, endpoint: baseUrl, key, revision: nextRevision },
            row.models.filter((m) => liveIds.has(m.id)),
          )
        : undefined
    const resultSnapshot = await snapshot(next)
    if (applied) savedApplications.set(resultSnapshot, applied)
    return resultSnapshot
  }

  const changeAccount = async (input: ConfigAccountInput): Promise<ConfigSnapshot> => {
    const raw = inputObject(input)
    if (
      !exactKeys(raw, ['accountId', 'action', 'expectedRevision']) ||
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 0 ||
      !['enable', 'disable', 'remove', 'default'].includes(input.action)
    )
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    const id = accountId(input.accountId)
    const state = await loadState()
    if (!state || state.revision !== input.expectedRevision)
      throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
    const row = state.accounts.find((entry) => entry.accountId === id)
    if (!row) throw new ConfigurationError('CONFIG_INVALID_INPUT')
    const payloadOnly = isPayloadOnlyEntry(providerFor(row.id, row.authType))
    if (input.action === 'default' && (!row.enabled || payloadOnly))
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    if (
      (input.action === 'enable' || input.action === 'default') &&
      !(await configuredCredential(row.credentialRef, providerFor(row.id, row.authType), row.authType))
    )
      throw new ConfigurationError('CONFIG_CREDENTIAL_REQUIRED')
    let defaultAccountId = state.defaultAccountId
    if (['disable', 'remove'].includes(input.action) && defaultAccountId === id) {
      if (
        state.accounts.some(
          (entry) =>
            entry.accountId !== id &&
            entry.enabled &&
            !isPayloadOnlyEntry(providerFor(entry.id, entry.authType)),
        )
      )
        throw new ConfigurationError('CONFIG_INVALID_INPUT')
      defaultAccountId = null
    }
    if (input.action === 'default' || (input.action === 'enable' && !defaultAccountId && !payloadOnly))
      defaultAccountId = id
    const accounts = state.accounts
      .filter((entry) => input.action !== 'remove' || entry.accountId !== id)
      .map((entry) =>
        entry.accountId === id && ['enable', 'disable'].includes(input.action)
          ? { ...entry, enabled: input.action === 'enable' }
          : entry,
      )
    const modelSlots = structuredClone(state.modelSlots)
    if (input.action === 'remove' && modelSlots)
      pruneRemovedAccountSlots(
        modelSlots,
        id,
        bindingRoutes(row).map((r) => r.route),
        accounts,
      )
    const next: StoredConfiguration = {
      ...state,
      revision: state.revision + 1,
      accounts,
      defaultAccountId,
      ...(modelSlots === undefined ? {} : { modelSlots }),
    }
    await persistState(next)
    return snapshot(next)
  }
  const serialized = <T>(action: () => Promise<T>): Promise<T> => {
    const run = saveTail.then(
      () => withLock(action),
      () => withLock(action),
    )
    saveTail = run
    return run
  }

  const verifySubscriptionAuth = async (
    providerId: Parameters<typeof subscriptionCredentialAuth>[0],
    auth: Awaited<ReturnType<typeof subscriptionCredentialAuth>>,
    model: string,
    signal: AbortSignal,
  ): Promise<void> => {
    signal.throwIfAborted()
    try {
      const verified =
        providerId === CODEX_ID && options.codexTest && auth.apiKey
          ? await options.codexTest(auth.apiKey, model, signal)
          : await (options.subscriptionTest ?? testSubscriptionCredential)(providerId, auth, model, signal)
      if (!verified) throw new ConfigurationError('CONFIG_SUBSCRIPTION_FAILED')
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      const reasons: Record<string, ConfigurationErrorCode> = {
        AUTH: 'CONFIG_SUBSCRIPTION_AUTH',
        QUOTA: 'CONFIG_SUBSCRIPTION_QUOTA',
        RATE_LIMIT: 'CONFIG_SUBSCRIPTION_RATE_LIMIT',
        TIMEOUT: 'CONFIG_SUBSCRIPTION_TIMEOUT',
        NO_MODEL: 'CONFIG_SUBSCRIPTION_MODEL',
      }
      throw new ConfigurationError(
        typeof code === 'string'
          ? (reasons[code] ?? 'CONFIG_SUBSCRIPTION_FAILED')
          : 'CONFIG_SUBSCRIPTION_FAILED',
      )
    }
  }
  const verifySubscription: NonNullable<CodexLoginDependencies['test']> = async (
    input,
    credential,
    model,
    signal,
  ) => {
    const auth = await subscriptionCredentialAuth(input.providerId, credential)
    await verifySubscriptionAuth(input.providerId, auth, model, signal)
  }
  const oauth = createCodexLogin({
    test: verifySubscription,
    ...(options.subscriptionLogin
      ? { login: options.subscriptionLogin }
      : options.codexLogin
        ? {
            login: (providerId, store, interaction) => {
              if (providerId !== CODEX_ID) throw new Error('CONFIG_AUTH_FAILED')
              return options.codexLogin?.(store, interaction) as Promise<void>
            },
          }
        : {}),
    async commit(input, credential, model, signal, defaultSettings, networkTimeouts) {
      if (networkTimeouts !== undefined) checkedNetworkTimeouts(networkTimeouts)
      if (((await loadState())?.revision ?? 0) !== input.expectedRevision)
        throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
      signal.throwIfAborted()
      // Check the chosen model, not a model-list endpoint Codex does not provide.
      await verifySubscription(input, credential, model, signal)
      return serialized(async () => {
        signal.throwIfAborted()
        const current = await loadState()
        if ((current?.revision ?? 0) !== input.expectedRevision)
          throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
        const existing = selectedAccount(current, {
          providerId: input.providerId,
          accountId: input.accountId,
        })
        if (!existing && (current?.accounts.length ?? 0) >= 64)
          throw new ConfigurationError('CONFIG_INVALID_INPUT')
        const revision = (current?.revision ?? 0) + 1
        const ref =
          accountRef(providerFor(input.providerId, 'oauth'), profile, input.accountId, revision) +
          '-g' +
          randomUUID().replaceAll('-', '')
        const available = subscriptionModels(input.providerId, credential).map((record) => {
          const projected = configModel(
            record,
            existing?.models.find((m) => m.id === record.id),
          )
          const defaults =
            record.id === model && defaultSettings !== undefined ? defaultSettings : projected.defaultSettings
          return {
            ...projected,
            ...(defaults === undefined ? {} : { defaultSettings: checkedDefaults(projected, defaults) }),
          }
        })
        const models = selectedModels(available, existing ?? {})
        if (!models.some((m) => m.id === model)) throw new ConfigurationError('CONFIG_MODEL_UNAVAILABLE')
        const store = subscriptionCredentials(home, ref, input.providerId)
        await store.modify(input.providerId, async () => credential, { signal })
        try {
          signal.throwIfAborted()
          const row: StoredAccount = {
            accountId: input.accountId,
            label: input.label,
            id: input.providerId,
            route: existing?.route ?? `account-${input.accountId}`,
            baseUrl: providerFor(input.providerId, 'oauth').baseUrl,
            credentialRef: ref,
            ...copyPreferences(existing),
            models,
            model,
            enabled: existing?.enabled ?? true,
            authType: 'oauth',
            ...(networkTimeouts === undefined
              ? existing?.networkTimeouts
                ? { networkTimeouts: existing.networkTimeouts }
                : {}
              : { networkTimeouts: checkedNetworkTimeouts(networkTimeouts) }),
          }
          const next: StoredConfiguration = {
            version: 2,
            profile,
            revision,
            accounts: [...(current?.accounts ?? []).filter((a) => a.accountId !== input.accountId), row],
            defaultAccountId: current?.defaultAccountId ?? (row.enabled ? row.accountId : null),
            ...retainedConfiguration(current),
          }
          if (existing && current?.modelSlots)
            requireBoundModels(bindingRoutes(existing), bindingRoutes(row), current.modelSlots)
          await persistState(next)
          return snapshot(next)
        } catch (error) {
          // This grant has never been published. Best-effort removal prevents failed saves and
          // disconnect races from accumulating usable refresh tokens outside configuration state.
          await store.delete(input.providerId).catch(() => {})
          throw error
        }
      })
    },
  })
  return {
    modelEditor: true,
    explicitModelRemovals: true,
    oauth,
    savedCatalogueApplied: (snapshot) => savedApplications.get(snapshot)?.(),
    get,
    providers: configurationProviders,
    test: (input, signal, changed) => test(input, signal, new Set(), 'test', changed),
    save: (input) => serialized(() => saveInternal(input)),
    account: (input) => serialized(() => changeAccount(input)),
    async application() {
      return presentationSnapshot(await loadState())
    },
    saveApplication: (input) =>
      serialized(async () => {
        const current = await loadState()
        const next = updatePresentation<StoredConfiguration>(input, current, {
          version: 2,
          profile,
          accounts: [],
          defaultAccountId: null,
          revision: 0,
          ...(!current ? { inheritProvider: true as const } : {}),
        })
        await persistState(next, true)
        return presentationSnapshot(next)
      }),
    ...createSkinConfiguration(profileDir, serialized),
    async modelSlots() {
      return slotsSnapshot(await loadState())
    },
    async mediaAccounts() {
      const state = await loadState()
      const filtered = await Promise.all(
        (state?.accounts ?? []).map(async (row) => {
          const active = await filterRetiredMediaAccount(row, () => qwenRecords(row))
          return active ? accountSnapshot(active, state?.revision ?? 0) : undefined
        }),
      )
      return filtered.filter((account) => account !== undefined)
    },
    /** Backend-only credential resolver for a configured account route; never exposed over RPC. */
    async resolveRouteCredential(route) {
      const state = await loadState()
      const row = state?.accounts.find((account) => account.route === route && account.enabled)
      if (!row || (await retiredQwen(row)) === 'selected') return undefined
      const cred = await readCredential(row.credentialRef)
      if (cred?.kind !== 'api-key' || !isUsableCredential(cred.value)) return undefined
      return { baseUrl: row.baseUrl, apiKey: cred.value.trim(), providerId: row.id }
    },
    saveModelSlots: (input) =>
      serialized(async () => {
        if (!validateAgainst(ModelSlotsSnapshot, input).ok)
          throw new ConfigurationError('CONFIG_INVALID_INPUT')
        chatModels.requireSlots(input.slots)
        const current = await loadState()
        if (input.revision !== (current?.revision ?? 0))
          throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
        const next: StoredConfiguration = {
          version: 2,
          profile,
          accounts: [],
          defaultAccountId: null,
          ...current,
          ...(!current ? { inheritProvider: true as const } : {}),
          revision: input.revision + 1,
          modelSlots: structuredClone(input.slots),
        }
        await persistState(next)
        return slotsSnapshot(next)
      }),
    async sessionDefaults() {
      const state = await loadState()
      return {
        revision: state?.revision ?? 0,
        defaults: permissionLevelDefaults(chatModels.defaults(state?.sessionDefaults, true)),
      }
    },
    saveSessionDefaults: (input) =>
      serialized(async () => {
        if (!isSessionDefaultsSnapshot(input)) throw new ConfigurationError('CONFIG_INVALID_INPUT')
        const current = await loadState()
        if (input.revision !== (current?.revision ?? 0))
          throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
        const next: StoredConfiguration = {
          version: 2,
          profile,
          accounts: [],
          defaultAccountId: null,
          ...current,
          ...(!current ? { inheritProvider: true as const } : {}),
          revision: input.revision + 1,
          sessionDefaults: permissionLevelDefaults(chatModels.defaults(input.defaults)),
        }
        await persistState(next)
        return { revision: next.revision, defaults: structuredClone(next.sessionDefaults ?? {}) }
      }),
    async childEngines() {
      const state = await loadState()
      return {
        revision: state?.revision ?? 0,
        engines: structuredClone(state?.childEngines ?? DISABLED_CHILD_ENGINES),
      }
    },
    saveChildEngines: (input) =>
      serialized(async () => {
        const raw = inputObject(input)
        const engines = readChildEngineSettings(raw.engines)
        if (
          !exactKeys(raw, ['revision', 'engines']) ||
          !Number.isSafeInteger(raw.revision) ||
          (raw.revision as number) < 0 ||
          !engines ||
          childEngineSettingsError(engines)
        )
          throw new ConfigurationError('CONFIG_INVALID_INPUT')
        const current = await loadState()
        if ((raw.revision as number) !== (current?.revision ?? 0))
          throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
        const next: StoredConfiguration = {
          version: 2,
          profile,
          accounts: [],
          defaultAccountId: null,
          ...current,
          ...(!current ? { inheritProvider: true as const } : {}),
          revision: (raw.revision as number) + 1,
          childEngines: structuredClone(engines),
        }
        await persistState(next)
        return { revision: next.revision, engines: structuredClone(next.childEngines ?? engines) }
      }),
    telemetrySecrets: async () =>
      telemetryCredentialValues((await loadState())?.accounts ?? [], (ref) =>
        ref.startsWith('account://') ? Promise.resolve(null) : credentialStore.read(ref),
      ),
    async profileInput() {
      const state = await loadState()
      const secrets = { kind: 'file' as const, path: fileSecretsDir(home) }
      // An unconfigured service must preserve an existing YAML credential adapter.
      if (!state || state.inheritProvider) return {}
      const enabled = state.accounts.filter((row) => row.enabled)
      enabled.sort((a, b) =>
        a.accountId === state.defaultAccountId ? -1 : b.accountId === state.defaultAccountId ? 1 : 0,
      )
      const routeGroups = await Promise.all(
        enabled.map(async (row) => {
          const entry = providerFor(row.id, row.authType)
          if (!(await credentialAvailability(row)).credentialConfigured) return []
          if ((await retiredQwen(row)) === 'selected') return []
          if (isPayloadOnlyEntry(entry)) {
            const effectiveRef = resolveLinkedCredentialRef(row.credentialRef, state.accounts)
            return effectiveRef ? [payloadOnlyRoute({ ...row, credentialRef: effectiveRef }, entry.api)] : []
          }
          if (compatible.isCompatibleEntry(entry) && !isChatModelId(row.model)) return []
          if (compatible.isCompatibleEntry(entry))
            return [chatModels.compatibleRoute(row, entry.api, await catalogInputs(entry.api, row.baseUrl))]
          const catalogue = await staticCatalogue(entry)
          const saved = dynamicChat(entry, row.authType)
            ? await installedModels(row, state.revision)
            : await entitledModels(row)
          const records = catalogueRecords(
            { ...entry, baseUrl: row.baseUrl },
            row.authType,
            saved,
            catalogue.records,
            knownModel,
          )
          return configuredRoutes(row, entry.api, records)
        }),
      )
      const routes = routeGroups.flat()
      return {
        adapters: { secrets },
        provider: { package: RELEASE_DEFAULTS.modelAdapterPackage, routes, catalog: { include: [] } },
      }
    },
  }

  async function withLock<T>(action: () => Promise<T>): Promise<T> {
    if (windowsDirectories) {
      await ensureDirectory(home)
      await ensureDirectory(join(home, 'profiles'))
    }
    await ensureDirectory(profileDir)
    try {
      return await withConfigurationLock(lockPath, action)
    } catch (error) {
      if (error instanceof ConfigurationError || isHostError(error)) throw error
      throw new ConfigurationError('CONFIG_PERSIST_FAILED')
    }
  }
}
