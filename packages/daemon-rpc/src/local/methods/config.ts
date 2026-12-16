import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type {
  ChildEnginesConfigurationService,
  ChildEnginesSnapshot,
  ConfigurationService,
} from '@agnes/host'
import { CONFIGURATION_ERROR_CODES } from '@agnes/host'
import {
  type ConfigAccountInput,
  type ConfigOAuthInput,
  type ConfigProvidersParams,
  type ConfigSaveInput,
  type ConfigSnapshot,
  type ConfigTestInput,
  ModelSlotsSnapshot,
  rpcError,
  validateAgainst,
} from '@agnes/protocol'

function mediaSlotsChanged(
  before: ModelSlotsSnapshot['slots'] | undefined,
  after: ModelSlotsSnapshot['slots'],
) {
  return (['image', 'video'] as const).some((kind) => {
    const previous = before?.[kind]
    const next = after[kind]
    // Removing a slot restores automatic selection. An explicit null disables that default.
    if (!previous || !next) return previous !== next
    return previous.route !== next.route || previous.model !== next.model
  })
}

function supportsModelRemovals(service: ConfigurationService): boolean {
  return service.modelEditor === true && service.explicitModelRemovals === true
}

export type PublishChildEngines = (
  engines: ChildEnginesSnapshot['engines'],
) => Promise<'new-sessions' | 'restart-required'>

function childEngineConfiguration(
  service: ConfigurationService,
): ChildEnginesConfigurationService | undefined {
  if (!('childEngines' in service) || !('saveChildEngines' in service)) return undefined
  const candidate = service as ChildEnginesConfigurationService
  if (typeof candidate.childEngines !== 'function' || typeof candidate.saveChildEngines !== 'function')
    return undefined
  return candidate
}

/** Configuration is deployment-local authority, not a capability granted by an RPC parameter. */
export function registerConfiguration(
  endpoint: LocalEndpoint,
  service?: ConfigurationService,
  applied?: (snapshot: ConfigSnapshot) => Promise<ConfigSnapshot>,
  present?: (snapshot: ConfigSnapshot) => ConfigSnapshot,
  publishChildEngines?: PublishChildEngines,
  modelSlotCatalog?: () => Promise<readonly { route?: string; id: string }[]>,
): void {
  let restartRevision: number | undefined
  const status = (snapshot: ConfigSnapshot): ConfigSnapshot =>
    present
      ? present(snapshot)
      : restartRevision === snapshot.revision
        ? { ...snapshot, effect: 'restart-required' }
        : snapshot
  const invoke = async <T>(
    context: CallContext,
    action: (configuration: ConfigurationService) => Promise<T>,
  ): Promise<T> => {
    if (context.conn.authKind !== 'local' || context.conn.credentialKind !== 'local')
      throw rpcError('CAPABILITY_DENIED', { method: 'config', reason: 'local configuration only' })
    if (!service)
      throw rpcError('CAPABILITY_DENIED', { method: 'config', reason: 'configuration unavailable' })
    try {
      return await action(service)
    } catch (error) {
      // Never forward an upstream body, URL, path or credential through a setup failure.
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      const reason =
        typeof code === 'string' &&
        [
          ...CONFIGURATION_ERROR_CODES,
          'CONFIG_AUTH_UNAVAILABLE',
          'CONFIG_AUTH_BUSY',
          'CONFIG_AUTH_CANCELLED',
          'CONFIG_AUTH_EXPIRED',
          'CONFIG_AUTH_FAILED',
          'CONFIG_FAILED',
        ].includes(code)
          ? code
          : 'CONFIG_FAILED'
      const detail =
        error && typeof error === 'object' && 'credential' in error
          ? (error.credential as
              | { part?: unknown; check?: unknown; mode?: unknown; expectedMode?: unknown }
              | undefined)
          : undefined
      const checks = [
        'bad-ref',
        'enforcement-unavailable',
        'io',
        'symlink',
        'not-directory',
        'not-file',
        'mode',
        'owner',
        'link-count',
        'changed',
        'too-large',
        'invalid-json',
        'schema',
        'kind-conflict',
      ]
      const credential =
        reason.startsWith('CONFIG_CREDENTIAL_') &&
        detail &&
        typeof detail.part === 'string' &&
        ['home', 'secrets', 'auth', 'locks', 'store'].includes(detail.part) &&
        typeof detail.check === 'string' &&
        checks.includes(detail.check)
          ? {
              ...(detail.expectedMode === '0600' || detail.expectedMode === '0700'
                ? { expectedMode: detail.expectedMode }
                : {}),
              part: detail.part,
              check: detail.check,
              ...(typeof detail.mode === 'string' && /^[0-7]{4}$/.test(detail.mode)
                ? { mode: detail.mode }
                : {}),
            }
          : {}
      const field = error && typeof error === 'object' && 'field' in error ? error.field : undefined
      const located =
        (reason === 'CONFIG_INVALID_INPUT' && field === 'baseUrl') ||
        (reason === 'CONFIG_CREDENTIAL_REQUIRED' && (field === 'apiKey' || field === 'credentialRef'))
          ? { field }
          : {}
      throw rpcError('SEMANTIC_REJECTED', { reason, ...credential, ...located })
    }
  }
  endpoint.register('_agnes/v1/config.get', (_params, context) =>
    invoke(context, async (s) => status(await s.get())),
  )
  endpoint.register('_agnes/v1/config.modelSlots.get', (_params, context) =>
    invoke(context, async (s) => {
      if (!s.modelSlots) throw new Error('model slots unavailable')
      return s.modelSlots()
    }),
  )
  endpoint.register('_agnes/v1/config.modelSlots.save', (params, context) =>
    invoke(context, async (s) => {
      if (!s.saveModelSlots) throw new Error('model slots unavailable')
      if (!validateAgainst(ModelSlotsSnapshot, params).ok)
        throw Object.assign(new Error('invalid model slots'), { code: 'CONFIG_INVALID_INPUT' })
      const input = params as ModelSlotsSnapshot
      const entries = Object.entries(input.slots).filter(
        (
          entry,
        ): entry is [string, NonNullable<ModelSlotsSnapshot['slots'][keyof ModelSlotsSnapshot['slots']]>] =>
          entry[1] != null,
      )
      const catalog = entries.length ? await modelSlotCatalog?.() : []
      const hasMediaTarget = entries.some(([slot]) => slot === 'image' || slot === 'video')
      const dedicatedMedia = hasMediaTarget
        ? ((await s.get()).accounts ?? [])
            .filter(
              (account) =>
                account.providerId === 'agnes-media-image' && account.enabled && account.credentialConfigured,
            )
            .flatMap((account) => account.models.map((model) => ({ route: account.route, id: model.id })))
        : []
      const currentSlots =
        (hasMediaTarget || applied) && s.modelSlots ? (await s.modelSlots()).slots : undefined
      const sanitizedSlots = { ...input.slots }
      for (const [slot, target] of entries) {
        if (catalog?.some((model) => model.route === target.route && model.id === target.model)) continue
        if (slot === 'image' || slot === 'video') {
          if (dedicatedMedia.some((model) => model.route === target.route && model.id === target.model)) {
            continue
          }
          const prev = currentSlots?.[slot]
          if (prev && prev.route === target.route && prev.model === target.model) {
            delete sanitizedSlots[slot]
            continue
          }
        }
        throw Object.assign(new Error('model unavailable'), { code: 'CONFIG_MODEL_UNAVAILABLE' })
      }
      const saved = await s.saveModelSlots({ ...input, slots: sanitizedSlots })
      if (applied && mediaSlotsChanged(currentSlots, saved.slots)) await apply(await s.get())
      return saved
    }),
  )
  endpoint.register('_agnes/v1/config.providers', (params, context) =>
    invoke(context, async (service) => {
      const options = params as ConfigProvidersParams
      const { providers } = await service.providers()
      const editor = options.modelEditor && service.modelEditor
      const removals = editor && options.explicitModelRemovals && supportsModelRemovals(service)
      return {
        providers: providers.map(({ modelEditor: _editor, explicitModelRemovals: _removals, ...row }) => ({
          ...row,
          ...(editor ? { modelEditor: true } : {}),
          ...(removals ? { explicitModelRemovals: true } : {}),
        })),
      }
    }),
  )
  endpoint.register('_agnes/v1/config.test', (params, context) =>
    invoke(context, async (s) => {
      let catalogueEffect: 'new-sessions' | 'restart-required' | undefined
      const input = params as ConfigTestInput
      if (input.includeRetainedModels && !supportsModelRemovals(s))
        throw Object.assign(new Error('Retained models unavailable'), { code: 'CONFIG_INVALID_INPUT' })
      const { retainedModels, ...result } = await s.test(input, context.signal, async () => {
        const state = await apply(await s.get())
        catalogueEffect = state.effect === 'restart-required' ? 'restart-required' : 'new-sessions'
        if (catalogueEffect === 'restart-required')
          throw Object.assign(new Error('Configuration activation pending'), {
            code: 'CONFIG_APPLY_PENDING',
          })
      })
      return {
        ...result,
        ...(input.includeRetainedModels && retainedModels ? { retainedModels } : {}),
        ...(catalogueEffect ? { catalogueEffect } : {}),
      }
    }),
  )
  const apply = async (snapshot: ConfigSnapshot): Promise<ConfigSnapshot> => {
    let result: ConfigSnapshot
    try {
      result = applied ? await applied(snapshot) : { ...snapshot, effect: 'restart-required' }
    } catch {
      result = { ...snapshot, effect: 'restart-required' }
    }
    restartRevision = result.effect === 'restart-required' ? result.revision : undefined
    return result
  }
  endpoint.register('_agnes/v1/config.save', (params, context) =>
    invoke(context, async (s) => {
      const input = params as ConfigSaveInput
      if (input.removedModelIds !== undefined && !supportsModelRemovals(s))
        throw Object.assign(new Error('Explicit removals unavailable'), { code: 'CONFIG_INVALID_INPUT' })
      const saved = await s.save(input)
      const result = await apply(saved)
      if (result.effect !== 'restart-required') s.savedCatalogueApplied?.(saved)
      return result
    }),
  )
  endpoint.register('_agnes/v1/config.account', (params, context) =>
    invoke(context, async (s) => apply(await s.account(params as ConfigAccountInput))),
  )
  endpoint.register('_agnes/v1/config.oauth', (params, context) =>
    invoke(context, async (service) => {
      if (!service.oauth)
        throw Object.assign(new Error('CONFIG_AUTH_UNAVAILABLE'), { code: 'CONFIG_AUTH_UNAVAILABLE' })
      const result = await service.oauth(params as ConfigOAuthInput, context.conn, context.signal)
      return result.snapshot ? { ...result, snapshot: await apply(result.snapshot) } : result
    }),
  )
  const requireChildEngines = (configuration: ConfigurationService): ChildEnginesConfigurationService => {
    const child = childEngineConfiguration(configuration)
    if (!child) throw Object.assign(new Error('CONFIG_FAILED'), { code: 'CONFIG_FAILED' })
    return child
  }
  endpoint.register('_agnes/v1/config.childEngines.get', (_params, context) =>
    invoke(context, async (configuration) => requireChildEngines(configuration).childEngines()),
  )
  endpoint.register('_agnes/v1/config.childEngines.save', (params, context) =>
    invoke(context, async (configuration) => {
      const saved = await requireChildEngines(configuration).saveChildEngines(params as ChildEnginesSnapshot)
      let effect: 'new-sessions' | 'restart-required' = 'restart-required'
      if (publishChildEngines) {
        try {
          effect = await publishChildEngines(saved.engines)
        } catch {
          effect = 'restart-required'
        }
      }
      return { ...saved, effect }
    }),
  )
}
