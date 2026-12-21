import { createHash } from 'node:crypto'
import type { ConfigModel, ConfigSaveInput, ConfigTestResult, ModelRecord } from '@agnes/protocol'
import type { ProviderListing as Listing } from './configuration.js'
import type { KnownModels } from './configuration-compatible.js'
import { ConfigurationError } from './configuration-error.js'
import {
  applyModelConfiguration,
  configModel,
  normalizeConfigModel,
  revalidateDefaults,
  supportsModelSettings,
} from './configuration-models.js'

type Endpoint = { id: string; api: string; baseUrl: string }
export const dynamicChat = (entry: Endpoint, auth: string) =>
  auth === 'api-key' && (entry.id === 'agnes-ai' || entry.id === 'deepseek')

const own = <T>(table: Readonly<Record<string, T>> | undefined, id: string): T | undefined =>
  table && Object.hasOwn(table, id) ? table[id] : undefined

function discoveredModels(
  listing: Extract<Listing, { ids: readonly string[] }>,
  reviewed: ModelRecord[],
  saved: ConfigModel[],
  isChatModelId: (id: string) => boolean,
  endpoint: string,
  knownModel: KnownModels,
) {
  const address = endpoint.replace(/\/$/, '')
  const known = new Map(reviewed.map((row) => [row.id, row]))
  const preferences = new Map(saved.map((row) => [row.id, row]))
  return listing.ids.filter(isChatModelId).map((id): ConfigModel => {
    const record = known.get(id)
    const defaults = knownModel(id)
    const pref = preferences.get(id)
    const offered = own(listing.inputs, id)
    const exactEndpoint = record?.baseUrl.replace(/\/$/, '') === address
    const override =
      pref?.inputUserOverride ||
      (pref?.input?.length === 1 && pref.input[0] === 'text' && pref.maxTokens === undefined)
    const input = override
      ? pref?.input
      : record
        ? record.input.filter((type) => (offered ? offered.includes(type) : exactEndpoint || type === 'text'))
        : (offered ?? defaults?.input ?? ['text' as const])
    const contextWindow = Math.min(
      pref?.limitsUserOverride ? (pref.contextWindow ?? Infinity) : Infinity,
      record?.contextWindow ?? Infinity,
      own(listing.contextWindows, id) ?? record?.contextWindow ?? defaults?.contextWindow ?? 128_000,
    )
    const maxTokens = Math.min(
      contextWindow,
      pref?.limitsUserOverride ? (pref.maxTokens ?? Infinity) : Infinity,
      record?.maxTokens ?? Infinity,
      own(listing.maxTokens, id) ?? record?.maxTokens ?? defaults?.maxTokens ?? 8192,
    )
    const mapping = own(listing.thinkingLevelMaps, id)
    const model: ConfigModel = {
      ...(record ? configModel(record, pref) : { id, name: id, reasoning: false }),
      ...(mapping && pref?.thinkingEfforts === undefined
        ? { reasoning: true, thinkingLevelMap: mapping }
        : {}),
      ...(pref?.thinkingEfforts !== undefined ? { thinkingEfforts: pref.thinkingEfforts } : {}),
      ...(pref?.mediaCapabilities ? { mediaCapabilities: [...pref.mediaCapabilities] } : {}),
      ...(pref?.mediaWire ? { mediaWire: pref.mediaWire } : {}),
      ...(override ? { inputUserOverride: true } : {}),
      ...(pref?.limitsUserOverride ||
      (contextWindow === 128_000 && maxTokens === 8192 && own(listing.maxTokens, id) !== undefined)
        ? { limitsUserOverride: true }
        : {}),
      input: [...(input ?? ['text'])],
      contextWindow,
      maxTokens,
    }
    const checked = normalizeConfigModel(revalidateDefaults(model, pref?.defaultSettings))
    if (!checked) throw new ConfigurationError('CONFIG_TEST_FAILED')
    return checked
  })
}

type Identity = { provider: string; account: string; endpoint: string; key: string; revision: number }
const identity = (scope: Identity) =>
  createHash('sha256')
    .update(JSON.stringify([scope.provider, scope.account, scope.endpoint, scope.key]))
    .digest('hex')

// Check the complete membership for one configuration revision. Combining IDs
// from unrelated refreshes would accept drafts that were never displayed.
const selectionDigest = (revision: number, ids: readonly string[]) =>
  createHash('sha256')
    .update(JSON.stringify([revision, [...ids].sort()]))
    .digest('hex')

/** Only the digest of the credential is retained. Draft probes and installed accounts use
 * separate bindings; an earlier response cannot replace a newer probe of the same account.
 */
export function dynamicCatalogues(isChatModelId: (id: string) => boolean, knownModel: KnownModels) {
  const published = new Map<string, ConfigModel[]>()
  const snapshots = new Map<string, string[]>()
  const latest = new Map<string, symbol>()
  const loading = new Map<string, Promise<unknown>>()
  const dirty = new Map<string, symbol>()
  const winners = new Map<string, Promise<void>>()
  let changes = 0
  const publish = (scope: Identity, models: ConfigModel[]) => {
    const id = identity(scope)
    if (!published.has(id) && published.size >= 128) {
      const evicted = published.keys().next().value!
      published.delete(evicted)
      snapshots.delete(evicted)
      dirty.delete(evicted)
    }
    published.set(id, structuredClone(models))
  }
  return {
    publishedIds(scope: Identity, unchanged?: readonly string[]) {
      const id = identity(scope)
      if (
        unchanged &&
        unchanged.length <= 4096 &&
        unchanged.every((value) => typeof value === 'string') &&
        snapshots.get(id)?.includes(selectionDigest(scope.revision, unchanged))
      )
        return new Set(unchanged)
      const rows = published.get(id)
      return rows && new Set(rows.map((row) => row.id))
    },
    saved(scope: Identity, models: ConfigModel[]) {
      publish(scope, models)
      const id = identity(scope),
        marker = Symbol()
      snapshots.delete(id)
      dirty.set(id, marker)
      return () => {
        if (dirty.get(id) === marker) dirty.delete(id)
      }
    },
    executionRevision: (revision: number) => revision + changes,
    async installed(scope: Identity, load: () => Promise<unknown>, automaticDefault?: string) {
      const id = identity(scope)
      if (!published.has(id)) {
        let pending = loading.get(id)
        if (!pending) {
          pending = load().finally(() => loading.delete(id))
          loading.set(id, pending)
        }
        try {
          await pending
        } catch (error) {
          if (!(error instanceof ConfigurationError) || error.code !== 'CONFIG_REVISION_CONFLICT') throw error
          while (winners.has(id)) await winners.get(id)
        }
      }
      // A concurrent reconfiguration may have refreshed another identity or revision.
      const rows = published.get(id)
      if (!rows) return []
      if (automaticDefault) {
        // Editors include the saved default even when the live catalogue omits it.
        const ids = rows.map((m) => m.id)
        if (!ids.includes(automaticDefault)) ids.push(automaticDefault)
        const digest = selectionDigest(scope.revision, ids)
        const recent = snapshots.get(id) ?? []
        if (recent[0] !== digest)
          snapshots.set(id, [digest, ...recent.filter((v) => v !== digest)].slice(0, 32))
      }
      return structuredClone(rows)
    },
    async refresh(
      scope: Identity,
      list: () => Promise<Listing>,
      current: () => Promise<boolean>,
      reviewed: ModelRecord[],
      saved: ConfigModel[],
      install: boolean,
      changed?: () => Promise<void>,
    ): Promise<ConfigTestResult> {
      const token = Symbol()
      const id = identity(scope)
      const stream = install ? id : `draft/${id}`
      let settled!: () => void
      winners.set(
        stream,
        new Promise<void>((resolve) => {
          settled = resolve
        }),
      )
      latest.set(stream, token)
      const commit = async (models: ConfigModel[]) => {
        if (!install) return
        const previous = published.get(id)
        publish(scope, models)
        if (JSON.stringify(previous) !== JSON.stringify(models)) {
          changes++
          dirty.set(id, token)
        }
        const marker = dirty.get(id)
        if (changed && marker) {
          try {
            await changed()
          } catch (error) {
            if ((error as { code?: string }).code === 'CONFIG_APPLY_PENDING') return
            throw error
          }
          if (dirty.get(id) === marker) dirty.delete(id)
        }
      }
      try {
        const result = await list().catch(async (error: unknown) => {
          if (
            error instanceof ConfigurationError &&
            error.code === 'CONFIG_CREDENTIAL_REJECTED' &&
            (await current()) &&
            latest.get(stream) === token
          ) {
            snapshots.delete(id)
            await commit([])
          }
          throw error
        })
        if (!(await current()) || latest.get(stream) !== token)
          throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
        if ('failure' in result && result.failure.reason === 'empty') {
          await commit([])
          return { models: [], verified: true }
        }
        if ('failure' in result)
          return {
            models: structuredClone(published.get(identity(scope)) ?? []),
            verified: false,
            catalogueError: result.failure,
          }
        const models = discoveredModels(result, reviewed, saved, isChatModelId, scope.endpoint, knownModel)
        await commit(models)
        return { models, verified: true }
      } finally {
        settled()
        if (latest.get(stream) === token) {
          latest.delete(stream)
          winners.delete(stream)
        }
      }
    },
  }
}

/** Explicit model tests validate selection. Listing-only probes always return the verified choices. */
export async function testDynamicAccount(
  cache: ReturnType<typeof dynamicCatalogues>,
  input: {
    scope: Identity
    row:
      | {
          baseUrl: string
          credentialRef: string
          models: ConfigModel[]
          modelSelection?: string[]
          modelOverrides?: ConfigModel[]
        }
      | undefined
    model: string | undefined
    mode: 'read' | 'test' | 'save' | 'editor' | 'preview'
    changed: (() => Promise<void>) | undefined
    reviewed: ModelRecord[]
    readCredential: (ref: string) => Promise<{ kind: string; provider: string; value?: string } | null>
    revision: () => Promise<number>
    list: () => Promise<Listing>
  },
) {
  const { row, scope } = input
  const installedKey = async () => {
    const credential = row && (await input.readCredential(row.credentialRef))
    return credential?.kind === 'api-key' && credential.provider === scope.provider
      ? credential.value
      : undefined
  }
  const same = row?.baseUrl === scope.endpoint && (await installedKey().catch(() => undefined)) === scope.key
  // Editor accounts store each explicit ceiling in modelOverrides. The materialized
  // 128K/8192 marker guards legacy decoding, but must not cap the next discovery.
  const saved = same ? row.models : []
  const editor =
    input.mode === 'editor' || row?.modelSelection !== undefined || row?.modelOverrides !== undefined
  const result = await cache.refresh(
    scope,
    input.list,
    async () =>
      (await input.revision()) === scope.revision && (!same || (await installedKey()) === scope.key),
    input.reviewed,
    editor ? saved.map(({ limitsUserOverride: _legacy, ...model }) => model) : saved,
    same && (input.mode === 'test' || input.mode === 'read'),
    input.mode === 'test' ? input.changed : undefined,
  )
  if (input.model && result.verified && !result.models.some((m) => m.id === input.model))
    throw new ConfigurationError('CONFIG_MODEL_UNAVAILABLE')
  return result
}

export function catalogueRecords(
  entry: Endpoint,
  auth: string,
  saved: ConfigModel[],
  reviewed: ModelRecord[],
  knownModel: KnownModels,
) {
  const known = new Map(reviewed.map((record) => [record.id, record]))
  return saved.flatMap((model) => {
    const base = known.get(model.id)
    if (!dynamicChat(entry, auth) && !base) return []
    const defaults = knownModel(model.id)
    const record: ModelRecord = base ?? {
      id: model.id,
      name: model.name,
      api: entry.api,
      route: entry.id,
      baseUrl: entry.baseUrl,
      reasoning: false,
      input: [...(defaults?.input ?? ['text'])],
      pricingUnknown: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: defaults?.contextWindow ?? 128_000,
      maxTokens: defaults?.maxTokens ?? 8192,
      toolCallFormats: ['native'],
      thinkingReplay: defaults?.thinkingReplay ?? 'drop',
      contract_id: null,
    }
    return [
      {
        record: {
          ...record,
          ...(record.api !== entry.api ||
          record.baseUrl.replace(/\/$/, '') !== entry.baseUrl.replace(/\/$/, '')
            ? { pricingUnknown: true as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
            : {}),
          name: model.name,
          ...(model.reasoning && model.thinkingLevelMap
            ? { reasoning: true, thinkingLevelMap: model.thinkingLevelMap }
            : {}),
          input: model.input ?? record.input,
          contextWindow: model.contextWindow ?? record.contextWindow,
          maxTokens: model.maxTokens ?? record.maxTokens,
        },
        model,
      },
    ]
  })
}

export function configuredRoutes(
  row: {
    model: string
    route: string
    authType: string
    baseUrl: string
    label: string
    credentialRef: string
    networkTimeouts?: ConfigSaveInput['networkTimeouts']
  },
  entryApi: string,
  records: { record: ModelRecord; model: ConfigModel }[],
) {
  const selected = records.find(({ model }) => model.id === row.model)
  if (!selected) return []
  const selectedApi =
    row.authType === 'oauth' && 'api' in selected.record ? String(selected.record.api) : entryApi
  const apis = [
    selectedApi,
    ...new Set(
      records
        .map(({ record }) => (row.authType === 'oauth' && 'api' in record ? String(record.api) : entryApi))
        .filter((api) => api !== selectedApi),
    ),
  ]
  return apis.map((api, index) => {
    const route =
      index === 0 ? row.route : `${row.route}-${createHash('sha256').update(api).digest('hex').slice(0, 6)}`
    const models = records
      .filter(({ record }) =>
        row.authType === 'oauth' && 'api' in record ? record.api === api : entryApi === api,
      )
      .map(({ record, model }) => {
        const effective = applyModelConfiguration(
          { ...structuredClone(record), baseUrl: row.baseUrl, route },
          model,
        )
        if (effective.defaultSettings && !supportsModelSettings(effective, effective.defaultSettings))
          throw new ConfigurationError('CONFIG_MODEL_UNAVAILABLE')
        return effective
      })
    models.sort((a, b) => (a.id === row.model ? -1 : b.id === row.model ? 1 : 0))
    return {
      route,
      api,
      baseUrl: row.baseUrl,
      ...(row.networkTimeouts === undefined ? {} : { networkTimeouts: row.networkTimeouts }),
      credentialRef: row.credentialRef,
      displayName: index === 0 ? row.label : `${row.label} · ${api}`,
      models,
    }
  })
}

/** Reviewed routes accept a narrower verified listing within the same billing connection. */
export function staticListing(
  probed: Extract<Listing, { ids: readonly string[] }>,
  models: ConfigModel[],
  official: boolean,
): ConfigTestResult {
  const offered = new Set(probed.ids)
  const supported = models
    .filter((model) => offered.has(model.id))
    .map((model) => {
      if (model.inputUserOverride) return model
      const declared = probed.inputs && Object.hasOwn(probed.inputs, model.id) && probed.inputs[model.id]
      const allowed = model.input?.filter((type) =>
        declared ? declared.includes(type) : official || type === 'text',
      )
      return { ...model, input: allowed?.length ? allowed : ['text' as const] }
    })

  if (supported.length || probed.excludedModelIds?.length) return { models: supported, verified: true }
  return { models, verified: false }
}

export async function installedDynamicModels(
  cache: ReturnType<typeof dynamicCatalogues>,
  row: {
    id: string
    accountId: string
    baseUrl: string
    credentialRef: string
    model: string
    modelSelection?: string[]
  },
  revision: number,
  read: (ref: string) => Promise<{ kind: string; provider: string; value?: string } | null>,
  refresh: () => Promise<unknown>,
) {
  const credential = await read(row.credentialRef)
  if (credential?.kind !== 'api-key' || credential.provider !== row.id || !credential.value) return []
  return cache.installed(
    { provider: row.id, account: row.accountId, endpoint: row.baseUrl, key: credential.value, revision },
    () =>
      refresh().catch((error: unknown) => {
        if (!(error instanceof ConfigurationError) || error.code !== 'CONFIG_CREDENTIAL_REJECTED') throw error
      }),
    row.modelSelection ? undefined : row.model,
  )
}
