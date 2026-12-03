import type { ConfigProvider, ConfigProvidersResult, ModelRecord } from '@agnes/protocol'
import type {
  ApiKeyProviderRegistryEntry,
  ConfigurationProvider,
  SubscriptionProviderEntry,
} from './configuration.js'
import { ConfigurationError } from './configuration-error.js'

const PROVIDER = /^[a-z0-9][a-z0-9-]{0,63}$/

export function configurationRegistry({
  apiKey,
  subscriptions,
  getApiKeyProvider,
  getSubscriptionProvider,
}: {
  apiKey: readonly ApiKeyProviderRegistryEntry[]
  subscriptions: readonly SubscriptionProviderEntry[]
  getApiKeyProvider: (id: string) => ApiKeyProviderRegistryEntry | undefined
  getSubscriptionProvider: (id: string) => SubscriptionProviderEntry | undefined
}) {
  function providerFor(value: unknown, authType?: 'api-key' | 'oauth'): ConfigurationProvider {
    if (typeof value !== 'string' || !PROVIDER.test(value))
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    const entry =
      authType === 'oauth'
        ? getSubscriptionProvider(value)
        : (getApiKeyProvider(value) ?? getSubscriptionProvider(value))
    if (!entry) throw new ConfigurationError('CONFIG_UNKNOWN_PROVIDER')
    return entry
  }

  const configurationProviders = async (): Promise<ConfigProvidersResult> => ({
    providers: [
      ...apiKey
        .filter((entry) => entry.capabilities?.payloadOnly !== true)
        .map((entry): ConfigProvider => {
          const subscription = getSubscriptionProvider(entry.id)
          return {
            id: entry.id,
            label: entry.displayName,
            authMethods: subscription ? ['api-key', 'oauth'] : ['api-key'],
            ...(subscription ? { loginMethods: [...subscription.loginMethods] } : {}),
            api: entry.api,
            baseUrl: entry.baseUrl,
          }
        }),
      ...subscriptions
        .filter((entry) => !getApiKeyProvider(entry.id))
        .map(
          (entry): ConfigProvider => ({
            id: entry.id,
            label: entry.displayName,
            authType: 'oauth',
            authMethods: ['oauth'],
            loginMethods: [...entry.loginMethods],
            api: entry.api,
            baseUrl: entry.baseUrl,
          }),
        ),
    ],
  })

  type StaticCatalogue = {
    entry: ConfigurationProvider
    records: ModelRecord[]
  }

  function providerCatalogues() {
    const catalogueCache = new Map<string, Promise<StaticCatalogue>>()
    return (entry: ConfigurationProvider): Promise<StaticCatalogue> => {
      const cacheKey = `${entry.id}:${getSubscriptionProvider(entry.id) === entry ? 'oauth' : 'api-key'}`
      const prior = catalogueCache.get(cacheKey)
      if (prior) return prior
      const next = Promise.resolve()
        .then(() => {
          const subscription = getSubscriptionProvider(entry.id)
          const records = subscription === entry ? subscription.models() : undefined
          return records
            ? { records }
            : Promise.resolve(entry.createAdapter()).then((adapter) => ({
                records: adapter.models(entry.route),
              }))
        })
        .then(({ records }) => {
          if (records.length === 0) throw new ConfigurationError('CONFIG_PROVIDER_UNAVAILABLE')
          return { entry, records: records.map((record) => structuredClone(record)) }
        })
        .catch((error) => {
          if (error instanceof ConfigurationError) throw error
          throw new ConfigurationError('CONFIG_PROVIDER_UNAVAILABLE')
        })
      catalogueCache.set(cacheKey, next)
      return next
    }
  }
  return { configurationProviders, providerCatalogues, providerFor }
}
