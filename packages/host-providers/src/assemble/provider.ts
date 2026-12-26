import { basename, dirname, join } from 'node:path'
import type { ContractStore, ManualRoute, Registry } from '@agnes/ai'
import {
  AiSetupError,
  API_KEY_CREDENTIAL_REFS,
  createApiKeyProviderConfigs,
  createProvider,
  getApiKeyProvider,
  getSubscriptionProvider,
  isChatModelId,
  loadContractStore,
  NullContractStore,
  openAiAudioUnits,
  PARSER_VERSION,
  reportsPhysicalDispatch,
  subscriptionAuth,
  wavHeader,
} from '@agnes/ai'
import { Context } from '@agnes/cordis'
// Provider is protocol-owned and reaches this file through core's re-export.
import type { Provider } from '@agnes/core'
import type {
  AvailableSessionModel,
  Logger,
  ModelAdapterCatalogEntry,
  ModelAdapterConfig,
  ModelRequestTrace,
} from '@agnes/extension-api'
import { HostError } from '@agnes/host-common/errors'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import { subscriptionCredentials } from '@agnes/host-infrastructure/adapters/codex-credentials'
import {
  createCredentialStore,
  isSubscriptionCredential,
} from '@agnes/host-infrastructure/adapters/credential-store'
import { payloadOnlyRoutes } from '@agnes/host-infrastructure/admin-session-selection'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import type { ProviderAudioFacts, RouteDecl, RouteTable, ThinkingLevel } from '@agnes/protocol'
import {
  builtinModelAdaptersPlugin,
  installModelAdapters,
  type ModelAdapterRegistry,
} from './model-adapters.js'
import { verifyRoutes } from './routes.js'

export { reportsPhysicalDispatch }

/**
 * The profile limit that says what one credit is worth. `limits` is the deployment's own numeric
 * map - the same place `shutdown.grace_ms` and `lease.ttl_ms` are read from - so this is a key in an
 * existing field rather than a new one.
 */
export const CREDITS_PER_USD_LIMIT = 'cost.credits_per_usd'

/**
 * The deployment's credit rate, or `undefined` when it declared none. Absence is not an error: a
 * deployment that keeps no books does not have to price anything, and @agnes/ai says so on the log
 * once. A rate that is present but unusable is refused, because a zero or a NaN silently prices
 * every turn at nothing and a budget cap compared against it can never trip.
 */
export function readCreditsPerUsd(profile: ResolvedProfile, snapshot?: unknown): number | undefined {
  const raw = typeof snapshot === 'number' ? snapshot : profile.limits[CREDITS_PER_USD_LIMIT]
  if (raw === undefined) return undefined
  if (!Number.isFinite(raw) || raw <= 0)
    throw new HostError('E_API_RANGE', `limits.${CREDITS_PER_USD_LIMIT} must be a finite number above zero`, {
      detail: { limit: CREDITS_PER_USD_LIMIT, value: String(raw) },
    })
  return raw
}

/** Inference refuses until the profile declares provider.routes. Host assembly still proceeds so plugin apply can boot. */
export function unresolvedProviderAssembly(): ProviderAssembly {
  return {
    provider: {
      // biome-ignore lint/correctness/useYield: fail-closed inference has no events
      async *infer() {
        throw new HostError(
          'E_PRESET_UNRESOLVED',
          'no-routes: Configure a model account in Settings → Models (请在设置 → 模型中配置模型账号).',
          {
            detail: { reason: 'no-routes' },
          },
        )
      },
      models: () => [],
    },
    contractStore: new NullContractStore(),
    preconfiguredRoutes: [],
    uncredentialedRoutes: [],
    sessionModelCatalog: () => [],
    dispose: async () => undefined,
  }
}

/**
 * What host resolved for the model layer: the sink @agnes/ai's warnings go to, and the rate it
 * prices a turn at. A replacement provider is handed the same pair the built one gets, so a test
 * host and `AGNES_TEST_PROVIDER=faux` price the way a delivery does instead of defaulting on their
 * own - a double that is laxer than the delivered path passes cases the delivered path fails.
 */
export type ProviderBuildOptions = {
  log: Logger
  contractStore: ContractStore
  pricing?: { creditsPerUsd: number | undefined }
}

function withSetupErrors<T>(create: () => T): T {
  try {
    return create()
  } catch (error) {
    if (error instanceof AiSetupError && error.code === 'SECRET_UNRESOLVED')
      throw new HostError('E_SECRET_UNRESOLVED', 'A configured model credential is unavailable.')
    throw error
  }
}

/** The voice payload facts the host reads through the provider instead of importing the AI package. */
export const PROVIDER_AUDIO_FACTS: ProviderAudioFacts = Object.freeze({
  wav: wavHeader,
  units: openAiAudioUnits,
})

type ProviderAssembly = {
  provider: Provider & { registry?: Registry }
  contractStore: ContractStore
  /** Built-in API-key and provider-owned runtime routes fitted during this assembly. */
  preconfiguredRoutes: readonly string[]
  /**
   * The routes fitted here whose credential reference did not resolve: built-in API-key routes, and
   * a profile route that reuses one of their references. They stay published so a client can
   * configure them, and answer AUTH if selected. A route that works without a bound key is never
   * named: a keyless one declares no reference, and an OAuth one authenticates per request.
   */
  uncredentialedRoutes: readonly string[]
  sessionModelCatalog(): readonly AvailableSessionModel[]
  dispose(): Promise<void>
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Project the same verified route snapshot for every reader, without passing any provider request data. */
function conversationCatalog(
  provider: Provider,
  adapters: readonly ModelAdapterCatalogEntry[],
  configured: readonly RouteDecl[],
  readRoutes: () => readonly RouteDecl[],
  uncredentialed: readonly string[],
  oauthRoutes?: ReadonlySet<string>,
): () => readonly AvailableSessionModel[] {
  let projected: readonly AvailableSessionModel[] | undefined
  return () => {
    if (projected) return projected
    const routes = readRoutes()
    const payloadOnly = payloadOnlyRoutes(adapters, routes)
    const usable = new Map(
      routes
        .filter((route) => !payloadOnly.has(route.route) && !uncredentialed.includes(route.route))
        .map((route) => [route.route, route]),
    )
    // Account configuration emits its selected route first, and its selected model first on it.
    // Neither another wire transport nor a payload route sharing the credential is account-primary.
    const primaryByCredential = new Map<string, RouteDecl>()
    for (const route of configured) {
      if (
        usable.has(route.route) &&
        route.credentialRef &&
        route.models?.length &&
        !primaryByCredential.has(route.credentialRef)
      )
        primaryByCredential.set(route.credentialRef, route)
    }
    const catalogue: AvailableSessionModel[] = []
    for (const model of provider.models()) {
      const route = usable.get(model.route)
      if (!route || !model.toolCallFormats.length || !isChatModelId(model.id)) continue
      const ref = route.credentialRef
      const namespace = ref?.split('/', 4)[2]
      const providerId =
        namespace && (getApiKeyProvider(namespace)?.id ?? getSubscriptionProvider(namespace)?.id)
      const primary = ref ? primaryByCredential.get(ref) : undefined
      const authType = oauthRoutes?.has(route.route)
        ? 'oauth'
        : route.keyless === true
          ? 'keyless'
          : ref
            ? 'api-key'
            : undefined
      const map: Record<string, string> | undefined = model.thinkingLevelMap
      const thinkingLevels =
        model.reasoning && map
          ? THINKING_LEVELS.filter((level) => Object.hasOwn(map, level) && map[level]?.trim())
          : []
      const thinking = model.defaultSettings?.thinking
      const { input, output, cacheRead, cacheWrite } = model.cost
      catalogue.push(
        Object.freeze({
          route: model.route,
          id: model.id,
          name: model.name,
          ...(providerId ? { provider: providerId } : {}),
          ...(authType ? { authType } : {}),
          ...(primary
            ? { isAccountPrimary: primary.route === model.route && primary.models?.[0]?.id === model.id }
            : {}),
          reasoning: model.reasoning,
          input: Object.freeze([...model.input]),
          thinkingLevels: Object.freeze(thinkingLevels),
          ...(thinking === undefined ? {} : { defaultThinking: thinking }),
          contextWindow: model.contextWindow,
          cost: Object.freeze({ input, output, cacheRead, cacheWrite }),
          ...(model.pricingUnknown ? { pricingUnknown: true } : {}),
        }),
      )
    }
    projected = Object.freeze(catalogue)
    return projected
  }
}

export async function buildProvider(
  profile: ResolvedProfile,
  routes: RouteTable | undefined,
  deps: {
    secrets: (ref: string) => string
    clock: () => number
    log: Logger
    providerFactory?: (p: ResolvedProfile, opts: ProviderBuildOptions) => Provider
    creditsSnapshot?: () => unknown
    trace?: ModelRequestTrace
    modelAdapters?: ModelAdapterRegistry
  },
): Promise<ProviderAssembly> {
  // Read before the test-provider escape below, so an unusable rate is refused whatever serves the
  // model seam. A profile is configuration; it is wrong in the same way against either provider.
  const creditsPerUsd = () => readCreditsPerUsd(profile, deps.creditsSnapshot?.())
  const initialCredits = creditsPerUsd()
  // Both halves of the same wiring, resolved once and handed to whichever provider is built below.
  // Without `log` the warning ai raises when no rate is declared has no sink at all, and without
  // `pricing` the rate the deployment did declare never arrives - which leaves the ledger's credits
  // column denominated in dollars in every delivered assembly. A live getter lets the next pricing
  // invocation read a later business-limits snapshot without reassembling the provider.
  const built: ProviderBuildOptions = {
    log: deps.log,
    contractStore: profile.provider.contract
      ? loadContractStore(profile.provider.contract)
      : new NullContractStore(),
    ...(initialCredits !== undefined || deps.creditsSnapshot
      ? {
          pricing: {
            get creditsPerUsd() {
              return creditsPerUsd()
            },
          },
        }
      : {}),
  }
  // A test host, and AGNES_TEST_PROVIDER=faux, replace the whole model seam. Such a
  // provider has no registry, which is why the field is optional on the way out - and why the
  // caller cannot treat a missing registry as "verification passed".
  const factory = deps.providerFactory
  const configured = profile.provider.routes ?? []
  if (factory) {
    const provider = withSetupErrors(() => factory(profile, built))
    return {
      provider,
      contractStore: built.contractStore,
      preconfiguredRoutes: [],
      uncredentialedRoutes: [],
      sessionModelCatalog: conversationCatalog(
        provider,
        deps.modelAdapters?.catalog() ?? [],
        configured,
        () => configured,
        [],
      ),
      dispose: async () => undefined,
    }
  }
  const ownedRoot = deps.modelAdapters ? undefined : new Context()
  const modelAdapters = deps.modelAdapters ?? installModelAdapters(ownedRoot as Context)
  if (ownedRoot) {
    // This standalone assembly has no plugin row; Host attributes its bundled suppliers explicitly.
    const providers = ownedRoot.providers
    builtinModelAdaptersPlugin.apply({
      providers: {
        register: (kind, provider) =>
          providers.registerHost(kind, RELEASE_DEFAULTS.modelAdapterPackage, provider),
        catalog: () => providers.catalog(),
        resolve: (kind, selection) => providers.resolve(kind, selection),
        bindOwn: (kind) => providers.bindOwn(kind),
      },
    })
  }
  const instances: Array<{ adapter: import('@agnes/ai').WireAdapter; dispose(): Promise<void> }> = []
  let disposal: Promise<void> | undefined
  const dispose = () => {
    disposal ??= (async () => {
      const results = await Promise.allSettled(instances.map((instance) => instance.dispose()))
      await ownedRoot?.fiber.dispose()
      const failures = results.filter((result) => result.status === 'rejected')
      if (failures.length)
        throw new AggregateError(
          failures.map((result) => result.reason),
          'provider cleanup failed',
        )
    })()
    return disposal
  }
  try {
    const catalog = modelAdapters.catalog()
    const contributions = await modelAdapters.contributedRoutes()
    const adapterChoice = profile.composition?.providers?.['model-adapter']?.provider
    const selectedApis = typeof adapterChoice === 'string' ? [adapterChoice] : adapterChoice
    const allowsApi = (api: string) => !selectedApis?.length || selectedApis.includes(api)
    for (const id of profile.provider.adapters)
      if (!catalog.some((entry) => entry.id === id || entry.sourcePackage === id))
        throw new HostError('E_DEP_MISSING', `model adapter or package is not registered: ${id}`, {
          detail: { reason: 'adapter-missing', id },
        })
    const manualRoutes: ManualRoute[] = configured.map((r) => ({
      ...r,
      models: r.models ?? [],
    }))
    const contributedNames = new Set<string>()
    for (const group of contributions)
      for (const route of group.routes) {
        if (
          manualRoutes.some((existing) => existing.route === route.route) ||
          contributedNames.has(route.route)
        )
          throw new HostError(
            'E_PRESET_UNRESOLVED',
            'contributed model route conflicts with an existing route',
          )
        contributedNames.add(route.route)
        manualRoutes.push({ ...route, models: [...route.models] })
      }
    // The first-run client has to be able to choose any reviewed API-key provider before it owns a
    // key for one.  Those routes are therefore fitted once, at Host assembly, and their credentials
    // may remain unbound until selected.  A profile-owned route keeps precedence if it deliberately
    // uses one of the same names: do not replace a deployment's endpoint/catalogue with the bundled
    // provider merely because their route labels happen to agree.
    const claimed = new Set(manualRoutes.map((route) => route.route))
    const oauthCandidates = manualRoutes.filter((route) => {
      const provider = route.credentialRef?.split('/')[2]
      return !!provider && !!getSubscriptionProvider(provider) && route.credentialRef?.includes('/account-')
    })
    // API-key accounts use the same reference names as subscription accounts.
    // Resolve the persisted credential kind instead of guessing from the provider ID.
    const secretPath = profile.adapters.secrets.path
    const managedStore =
      profile.adapters.secrets.kind === 'file' && secretPath && basename(secretPath) === 'secrets'
        ? createCredentialStore({ root: dirname(secretPath) })
        : undefined
    const oauthRoutes: ManualRoute[] = []
    for (const route of oauthCandidates) {
      const ref = route.credentialRef as string
      if (managedStore && isSubscriptionCredential(await managedStore.read(ref), ref.split('/')[2]))
        oauthRoutes.push(route)
    }
    const oauthNames = new Set(oauthRoutes.map((route) => route.route))
    const oauthConfigs: ModelAdapterConfig[] = oauthRoutes.map((route) => {
      const providerId = route.credentialRef?.split('/')[2] ?? ''
      const entry = getSubscriptionProvider(providerId)
      const path = profile.adapters.secrets.path
      if (
        !entry ||
        route.baseUrl !== entry.baseUrl ||
        !entry.models().some((model) => model.api === route.api) ||
        !path ||
        profile.adapters.secrets.kind !== 'file' ||
        basename(path) !== 'secrets'
      )
        throw new HostError(
          'E_API_RANGE',
          'Subscription OAuth requires the managed store and official endpoint',
        )
      const auth = subscriptionAuth(
        entry.id,
        subscriptionCredentials(dirname(path), route.credentialRef as string, entry.id),
      )
      return {
        id: `oauth-${route.route}`,
        providerId: entry.id,
        routes: [route],
        credentials: {
          resolve: (_route, signal) => auth.resolve(signal),
          recoverRejected: (_route, rejected, signal) => auth.recoverRejected(rejected, signal),
        },
      }
    })
    const apiKeyConfigs = (await createApiKeyProviderConfigs()).filter((config) =>
      config.routes.every(
        (route) =>
          allowsApi(route.api) &&
          !claimed.has(route.route) &&
          (profile.provider.catalog === undefined || profile.provider.catalog.include.includes(route.route)),
      ),
    )
    // Do not make a custom route optional just because it reused an API-key credential spelling.
    // `optionalCredentialRefs` is calculated from the adapters actually installed above, not from
    // the broader built-in set.
    const optionalCredentialRefs = new Set(
      [...API_KEY_CREDENTIAL_REFS].filter((ref) =>
        apiKeyConfigs.some((config) => config.routes.some((route) => route.credentialRef === ref)),
      ),
    )
    for (const route of oauthRoutes) optionalCredentialRefs.add(route.credentialRef as string)
    // createProvider seals the registry itself, after it binds credentials. Everything the seal
    // publishes - routes(), models(), fingerprint() - is readable only through the registry it
    // returns, so the returned object is passed on whole rather than narrowed to Provider.
    const manualByAdapter = new Map<string, ManualRoute[]>()
    for (const route of manualRoutes.filter((route) => !oauthNames.has(route.route))) {
      const group = manualByAdapter.get(route.api) ?? []
      group.push(route)
      manualByAdapter.set(route.api, group)
    }
    const retryDirectory =
      basename(profile.dataDir) === 'data'
        ? join(dirname(profile.dataDir), 'model-retry')
        : join(profile.dataDir, 'model-retry')
    const withRetryDirectory = (config: ModelAdapterConfig): ModelAdapterConfig =>
      Object.assign({}, config, { retryDirectory })
    for (const [id, selectedRoutes] of manualByAdapter) {
      const entry = catalog.find((candidate) => candidate.id === id)
      if (
        !entry ||
        (!contributions.some((group) => group.adapter === id) &&
          !profile.provider.adapters.some((selected) => selected === id || selected === entry.sourcePackage))
      )
        throw new HostError('E_DEP_MISSING', `route selects an unavailable model adapter: ${id}`, {
          detail: { reason: 'adapter-unselected', id },
        })
      instances.push(await modelAdapters.create(id, withRetryDirectory({ routes: selectedRoutes })))
    }
    for (const config of [...apiKeyConfigs, ...oauthConfigs]) {
      const id = config.routes[0]?.api
      if (!id) throw new HostError('E_API_RANGE', 'builtin adapter declares no API')
      instances.push(await modelAdapters.create(id, withRetryDirectory(config)))
    }
    const provider = withSetupErrors(() =>
      createProvider({
        ...(deps.trace ? { trace: deps.trace } : {}),
        adapters: instances.map((instance) => instance.adapter),
        // An unconfigured local profile stays unresolved until a caller explicitly selects a model.
        routes: routes ?? { primary: { route: 'default', model: 'default' } },
        secrets: deps.secrets,
        clock: deps.clock,
        parserVersion: PARSER_VERSION,
        log: built.log,
        ...(built.pricing ? { pricing: built.pricing } : {}),
        contract: built.contractStore,
        optionalCredentialRefs,
      }),
    )
    if (routes) verifyRoutes(routes, provider.registry)
    const preconfiguredRoutes = Object.freeze([
      ...apiKeyConfigs.flatMap((config) => config.routes.map((route) => route.route)),
      ...contributedNames,
    ])
    const uncredentialedRoutes = Object.freeze(
      provider.unboundRoutes.filter((route) => !oauthNames.has(route)),
    )
    return {
      provider: Object.assign(provider, { audio: PROVIDER_AUDIO_FACTS }),
      contractStore: built.contractStore,
      dispose,
      preconfiguredRoutes,
      uncredentialedRoutes,
      sessionModelCatalog: conversationCatalog(
        provider,
        catalog,
        configured,
        () => [...manualRoutes, ...apiKeyConfigs.flatMap((item) => item.routes)],
        uncredentialedRoutes,
        oauthNames,
      ),
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
