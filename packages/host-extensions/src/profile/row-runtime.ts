import { type Context, type Fiber, FiberState, symbols } from '@agnes/cordis'
import type {
  ChannelConfiguration,
  PluginProfileRuntimePort,
  PluginServicesPort,
  ProfileManagedDefinition,
} from '@agnes/extension-api'
import { CHANNEL_CONFIG_SCHEMA, channelKind, channelServiceCapabilities } from '@agnes/extension-api'
import { type HostCapabilityGrant, RELEASE_DEFAULTS } from '@agnes/package-manager'
import { grantKey, type RowOrigin, type RowOriginLookup } from '@agnes/plugin-runtime/host'
import type { JsonValue, PluginCapabilities } from '@agnes/protocol'
import { rpcError } from '@agnes/protocol'
import { frozenJson } from '../ext-host/frozen-json.js'
import { pluginRowSource } from '../ext-host/row-extension-host.js'
import type { BundledAppHost } from './bundled-app.js'
import type { ChannelAuthProviderEntry } from './channel-auth.js'
import type { ChannelRuntimeFactory } from './channel-runtime.js'
import type { ChannelTargets } from './channel-targets.js'
import type { ProfileManagedResources } from './managed.js'
import type { CompanionProvision } from './managed-helpers.js'
import { registerManagedServices } from './managed-services.js'
import { ownedStore } from './owned-store.js'
import { markPreSendUnavailable } from './session-channel-hub.js'
import type { ProfileStreams } from './streams.js'

export function installProfileRuntime(
  root: Context,
  origins: RowOriginLookup,
  deps: {
    channelInteractions?: import('./channel-runtime.js').ChannelInteractionsFactory
    channelRuntime?: ChannelRuntimeFactory
    channelStateDirectory?: string
    channelScope?: { home: string; profile: string; dataDir: string; workspace: string }
    resolveSecret?(ref: string): string
    channelLog?: import('@agnes/extension-api').Logger
    channelDirectory?: Map<string, () => import('@agnes/protocol').JsonValue>
    channelAuthProviders?: Map<string, () => ChannelAuthProviderEntry>
    onChannelUnloaded?(extension: string): void
    channelCurrent?(owner: string, integrity: string, revision: string): unknown
    channelRemember?(packageId: string, owner: string): void
    channelTargets?: ChannelTargets
    managed: ProfileManagedResources
    streams: ProfileStreams
    /** Assembly-scoped release grants for verified rows; plugins never supply them. */
    nativeLifecycle?(
      origin: Readonly<RowOrigin>,
    ): import('@agnes/extension-api').ProfileManagedInit['nativeActionLifecycle']
    hostGrants?(origin: Readonly<RowOrigin>): HostCapabilityGrant
    /** Backend inputs for rows whose release grant includes `bundledApp`. */
    bundledApp?: BundledAppHost
    companion?: Omit<CompanionProvision, 'current'>
    namespace(owner: string, name: string): import('@agnes/extension-api').PersistenceMetadataNamespace
    describe(
      packageId: string,
      snapshotId: string,
      exportName?: string,
    ): { integrity?: string; declaredCapabilities?: PluginCapabilities } | undefined
  },
) {
  const recoveries = new WeakMap<
    object,
    (
      config: import('@agnes/protocol').JsonValue,
      store: import('@agnes/extension-api').OwnedStore,
    ) => import('@agnes/protocol').JsonValue
  >()
  const channelMeta = new WeakMap<object, Readonly<{ providerId: string; platformName: string }>>()
  const channelConfigs = new WeakMap<
    object,
    Pick<ReturnType<ProfileManagedResources['register']>, 'configuration' | 'configure' | 'status'>
  >()
  const resolve = (context: Context) => {
    let fiber: Fiber = context.fiber
    while (!origins.lookup(fiber) && fiber !== fiber.parent.fiber) fiber = fiber.parent.fiber
    const origin = origins.lookup(fiber)
    if (!origin || origin.trustTier !== 'third-party' || !origin.rowRevision)
      throw rpcError('CAPABILITY_DENIED')
    const description = deps.describe(origin.packageId, origin.snapshotId, origin.exportName)
    if (!description?.integrity) throw rpcError('CAPABILITY_DENIED')
    const assert = () => {
      if (
        origins.lookup(fiber) !== origin ||
        fiber.state === FiberState.UNLOADING ||
        fiber.state === FiberState.DISPOSED
      )
        throw rpcError('CAPABILITY_DENIED')
    }
    assert()
    return {
      fiber,
      origin,
      owner: pluginRowSource(origin.rowId),
      integrity: description.integrity,
      revision: origin.rowRevision,
      capabilities: description.declaredCapabilities,
      assert,
    }
  }
  const facet: PluginProfileRuntimePort = {
    registerChannel(this: { ctx: Context }, provider, config = { instances: [] }) {
      const row = resolve(this.ctx)
      if (
        !deps.channelRuntime ||
        !deps.channelStateDirectory ||
        !deps.channelScope ||
        !deps.resolveSecret ||
        !deps.channelLog ||
        !row.capabilities?.network?.length
      )
        throw rpcError('CAPABILITY_DENIED')
      channelKind.validate(provider)
      const providers = this.ctx.get('providers')
      if (!providers) throw rpcError('CAPABILITY_DENIED')
      deps.channelRemember?.(row.origin.packageId, row.owner)
      const resolveChannelSecret = (ref: string) => {
        const grants = row.capabilities?.secrets ?? []
        if (
          !grants.some(
            (grant) =>
              grant === ref ||
              (/^secret:\/\/[a-z0-9-]+\/\*$/.test(grant) && ref.startsWith(grant.slice(0, -1))),
          )
        )
          throw rpcError('CAPABILITY_DENIED')
        return deps.resolveSecret!(ref)
      }
      const registered = Object.freeze({
        id: provider.id,
        version: provider.version,
        manifest: frozenJson(structuredClone(provider.manifest)),
        ...(provider.configSchema
          ? { configSchema: frozenJson(structuredClone(provider.configSchema)) }
          : {}),
        create: provider.create.bind(provider),
        ...(typeof provider.startAuth === 'function' ? { startAuth: provider.startAuth.bind(provider) } : {}),
        ...(typeof provider.credentialAccountKey === 'function'
          ? { credentialAccountKey: provider.credentialAccountKey.bind(provider) }
          : {}),
      })
      // Register through the same row-attributed provider port; no plugin can select another owner.
      providers.register(channelKind, registered)
      const definition: ProfileManagedDefinition<import('@agnes/extension-api').ChannelRuntime> = {
        id: 'channel',
        configSchema: CHANNEL_CONFIG_SCHEMA,
        defaultConfig: config as unknown as import('@agnes/protocol').JsonValue,
        start: (init) =>
          deps.channelRuntime!(registered, init, {
            ...deps.channelScope!,
            owner: row.owner,
            stateDirectory: deps.channelStateDirectory!,
            resolveSecret: (ref) => {
              init.assertCurrent()
              return resolveChannelSecret(ref)
            },
            log: deps.channelLog!,
            preSendUnavailable: (message) =>
              markPreSendUnavailable(
                Object.assign(new Error(message), { data: { code: 'CHANNEL_UNAVAILABLE' } }),
              ),
            ...(deps.channelInteractions
              ? {
                  interactions: deps.channelInteractions({
                    owner: row.owner,
                    packageId: row.origin.packageId,
                    integrity: row.integrity,
                    provider: provider.id,
                  }),
                }
              : {}),
            ...(deps.channelTargets
              ? { targets: deps.channelTargets.bridge(grantKey(row.origin.packageId, row.owner)) }
              : {}),
            // Instance and group claims by the bundled app, and the instance links behind its grant's channels.
            ...(deps.bundledApp?.channels
              ? {
                  subscriptions: deps.bundledApp.channels.bridge(
                    grantKey(row.origin.packageId, row.owner),
                    row.origin.rowId,
                  ),
                }
              : {}),
          }),
        async check(value) {
          return value.status()
        },
        async reconfigure(runtime, nextConfig) {
          if (!runtime.reconfigure) throw new Error('Channel runtime does not support reconfigure')
          await runtime.reconfigure(
            nextConfig as unknown as import('@agnes/extension-api').ChannelConfiguration,
          )
        },
      }
      if (deps.channelRuntime.snapshot)
        recoveries.set(definition, (config, store) =>
          deps.channelRuntime!.snapshot!(
            registered,
            config as unknown as import('@agnes/extension-api').ChannelConfiguration,
            store,
            row.owner,
          ),
        )
      const displayName =
        typeof registered.manifest.displayName === 'string' && registered.manifest.displayName.trim()
          ? registered.manifest.displayName.trim()
          : registered.id
      channelMeta.set(definition, Object.freeze({ providerId: registered.id, platformName: displayName }))
      const handle = (this.ctx.get('profileRuntime') as PluginProfileRuntimePort).register(definition)
      const configuration = channelConfigs.get(definition)
      const capabilities = channelServiceCapabilities()
      const bindingAvailable = capabilities.every((cap) =>
        row.capabilities?.services?.some((d) => d.name === cap.name && d.scope === 'session'),
      )
      if (bindingAvailable) {
        const services = this.ctx.get('services') as PluginServicesPort
        for (const capability of capabilities)
          services.register({
            ...capability,
            async handler(input, context) {
              row.assert()
              if (!context.session || context.actor.role === 'agent' || context.actor.role === 'extension')
                throw rpcError('CAPABILITY_DENIED')
              const runtime = await deps.managed.currentValue<import('@agnes/extension-api').ChannelRuntime>(
                row.owner,
                'channel',
                row.integrity,
              )
              const session = { id: context.session.key, workspace: context.session.workspaceRoot }
              if (capability.name === 'channel.session') {
                if (!runtime.session) throw rpcError('CAPABILITY_DENIED')
                return runtime.session(session)
              }
              // Session effects reach handlers only after native command-journal admission.
              if (!runtime.binding) throw rpcError('CAPABILITY_DENIED')
              return runtime.binding(
                capability.name === 'channel.bind' ? 'bind' : 'unbind',
                input as { instanceId: string; targetId?: string; expectedVersion: number },
                session,
              )
            },
          })
      }
      const describe = () => {
        row.assert()
        const activation = deps.channelCurrent?.(row.owner, row.integrity, row.revision)
        return {
          extension: row.owner,
          packageId: row.origin.packageId,
          rowId: row.origin.rowId,
          revision: typeof activation === 'string' ? `${row.revision}:${activation}` : row.revision,
          manifest: registered.manifest,
          configSchema: registered.configSchema ?? { type: 'object', properties: {} },
          bindingAvailable,
        } as unknown as import('@agnes/protocol').JsonValue
      }
      const authProvider = (): ChannelAuthProviderEntry => {
        const canChangeChannelCredentials = (id: string) => {
          const channel = grantKey(row.origin.packageId, row.owner)
          const targets = deps.channelTargets?.bridge(channel)
          return (
            !targets?.pending(id) &&
            !targets?.pairings(id).length &&
            !deps.bundledApp?.channels?.bridge(channel, row.origin.rowId).claimedInstance(id)
          )
        }
        row.assert()
        deps.channelCurrent?.(row.owner, row.integrity, row.revision)
        return {
          extension: row.owner,
          packageId: row.origin.packageId,
          manifest: registered.manifest,
          ...(row.capabilities ? { capabilities: row.capabilities } : {}),
          assertCurrent: () => {
            row.assert()
            deps.channelCurrent?.(row.owner, row.integrity, row.revision)
          },
          ...(registered.startAuth ? { startAuth: registered.startAuth } : {}),
          ...(registered.manifest.auth?.sessionBinding && registered.credentialAccountKey && configuration
            ? {
                sessionBinding: {
                  accountKey: (refs: Record<string, string>) =>
                    registered.credentialAccountKey!(
                      Object.fromEntries(
                        Object.entries(refs).map(([key, ref]) => [key, resolveChannelSecret(ref)]),
                      ),
                    ),
                  configuration: () => configuration.configuration() as unknown as ChannelConfiguration,
                  status: () => configuration.status() as { state?: string; code?: string },
                  canRemoveInstance: canChangeChannelCredentials,
                  canRefreshCredentials: (instance: ChannelConfiguration['instances'][number]) =>
                    canChangeChannelCredentials(instance.id) &&
                    deps.channelRuntime?.canRefreshCredentials?.(
                      instance,
                      ownedStore(deps.namespace(row.owner, 'managed:channel'), row.assert, false),
                      row.owner,
                    ) === true,
                  prepareCredentialRotation: (previous, next, scope) =>
                    canChangeChannelCredentials(previous.id) &&
                    deps.channelRuntime?.prepareCredentialRotation?.(
                      ownedStore(deps.namespace(row.owner, 'managed:channel'), row.assert, true),
                      row.owner,
                      previous,
                      next,
                      scope,
                    ) === true,
                  configure: (next: ChannelConfiguration, revision: string) =>
                    configuration.configure(next as unknown as JsonValue, revision),
                },
              }
            : {}),
        }
      }
      row.fiber.effect(() => {
        deps.channelDirectory?.set(row.owner, describe)
        deps.channelAuthProviders?.set(row.owner, authProvider)
        return () => {
          if (deps.channelDirectory?.get(row.owner) === describe) deps.channelDirectory.delete(row.owner)
          if (deps.channelAuthProviders?.get(row.owner) === authProvider) {
            deps.channelAuthProviders.delete(row.owner)
            deps.onChannelUnloaded?.(row.owner)
          }
        }
      }, 'channel.directory')
      return handle
    },
    register<T>(this: { ctx: Context }, definition: ProfileManagedDefinition<T>) {
      const row = resolve(this.ctx),
        descriptor = row.capabilities?.managedServices?.find(
          (d) => d.id === definition.id && d.scope === 'profile',
        )
      if (!descriptor || descriptor.artifact.kind !== 'in-process' || row.capabilities?.store !== true)
        throw rpcError('CAPABILITY_DENIED')
      const companionHost = descriptor.id === 'skypilot' ? deps.companion : undefined
      const grants = deps.hostGrants?.(row.origin)
      // An installed snapshot can outlive its release grant during an upgrade.
      // Keep it dormant before it can acquire the managed process marker. A
      // failed start without a shutdown handler would fence the replacement.
      const native = row.origin.rowId === RELEASE_DEFAULTS.nativeActionRow
      if (
        native &&
        (grants?.nativeAction !== true || definition.id !== 'aghdesktop' || !deps.nativeLifecycle)
      )
        return {
          async get(): Promise<never> {
            throw rpcError('CAPABILITY_DENIED')
          },
        }
      const bundledApp =
        deps.bundledApp && grants?.bundledApp === true
          ? { host: deps.bundledApp, packageId: row.origin.packageId, service: definition.id }
          : undefined
      const companion =
        companionHost && grants?.companion === 'skypilot'
          ? { ...companionHost, current: () => deps.hostGrants?.(row.origin).companion === 'skypilot' }
          : undefined
      const legacyChannelServices =
        definition.id === 'channel' &&
        channelServiceCapabilities().every((cap) =>
          row.capabilities?.services?.some((d) => d.name === cap.name && d.scope === 'session'),
        )
      const meta = channelMeta.get(definition)
      const handle = deps.managed.register({
        ...row,
        packageId: row.origin.packageId,
        wakesAllowed: row.capabilities?.wake === true,
        ...(row.capabilities?.model === true ? { modelsRow: row.origin.rowId } : {}),
        ...(legacyChannelServices ? { legacyChannelServices: true } : {}),
        ...(meta ? { channelMeta: meta } : {}),
        ...(bundledApp ? { bundledApp } : {}),
        ...(native
          ? {
              nativeLifecycle() {
                row.assert()
                if (deps.hostGrants?.(row.origin).nativeAction !== true) throw rpcError('CAPABILITY_DENIED')
                const lifecycle = deps.nativeLifecycle?.(row.origin)
                if (!lifecycle) throw rpcError('CAPABILITY_DENIED')
                return lifecycle
              },
            }
          : {}),
        ...(companion ? { companion } : {}),
        definition,
        descriptor,
        store: ownedStore(deps.namespace(row.owner, `managed:${definition.id}`), () => {}, true),
      })
      if (meta) channelConfigs.set(definition, handle)
      row.fiber.effect(() => () => handle.release(), `profile.managed(${definition.id})`)
      registerManagedServices(
        definition.id,
        this.ctx.get('services') as PluginServicesPort,
        handle,
        () => deps.managed.settle(),
        definition.configSchema,
        definition.checkSchema,
        recoveries.has(definition)
          ? () =>
              recoveries.get(definition)!(
                handle.configuration(),
                ownedStore(deps.namespace(row.owner, `managed:${definition.id}`), row.assert, false),
              )
          : undefined,
      )
      return handle
    },
    async connectProducer(this: { ctx: Context }, target, input, context) {
      const row = resolve(this.ctx)
      if (
        !row.capabilities?.managedServices?.some(
          (d) =>
            d.scope === 'profile' &&
            d.requires.some(
              (g) => g.extension === target.extension && g.name === target.name && g.range === '*',
            ),
        )
      )
        throw rpcError('CAPABILITY_DENIED')
      await deps.streams.forward(
        { ...row, packageId: row.origin.packageId },
        target.extension,
        target.name,
        input,
        context,
      )
    },
    get streams(): PluginProfileRuntimePort['streams'] {
      throw new Error('unbound profile streams')
    },
  }
  // Cordis tracks `ctx` per access, including nested services. No plugin can select another row.
  Object.defineProperty(facet, 'streams', {
    get(this: { ctx: Context }) {
      const row = resolve(this.ctx)
      return {
        register: (name: string, handler: import('@agnes/extension-api').StreamHandler) =>
          row.fiber.effect(() => {
            const abort = new AbortController()
            const off = deps.streams
              .bind({ ...row, declarations: row.capabilities?.streams ?? [], signal: abort.signal })
              .register(name, handler)
            return () => {
              abort.abort()
              off()
            }
          }, `profile.stream(${name})`),
      }
    },
  })
  Object.defineProperty(facet, symbols.tracker, { value: { property: 'ctx' } })
  root.provide('profileRuntime', facet)
}
