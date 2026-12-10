import { type Context, Service } from '@agnes/cordis'
import {
  ProviderError,
  type SandboxCapabilities,
  type SandboxExecutionPolicy,
  type SandboxProvider,
  type SandboxProviderCatalogEntry,
  type SandboxProviderConfig,
  type SandboxProviderInstance,
  SHELL_STDIN_SENTINEL,
  sandboxKind,
  sandboxUnavailable,
  validSandboxCapabilities,
} from '@agnes/extension-api'
import { ProviderLifetime } from '@agnes/host-common/assemble/provider-lifetime'
import {
  installProviderRegistry,
  type ProviderRegistry,
  providerSource,
} from '@agnes/host-common/assemble/provider-registry'
import { PROVIDER_ID, sandboxProviderIdFrom } from '@agnes/host-common/profile/sandbox-startup'
import type { ExecAdapter, SandboxExecBinding } from '@agnes/host-infrastructure/adapters/exec'
import { honoursWindowsBoundary } from '@agnes/host-infrastructure/windows-acl/policy'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import type { RowOriginLookup } from '@agnes/plugin-runtime/host'

export { LOCAL_SANDBOX_PROVIDER_ID } from '@agnes/extension-api'
export { readSandboxStartupConfig, sandboxProviderIdFrom } from '@agnes/host-common/profile/sandbox-startup'

declare module '@agnes/cordis' {
  interface Context {
    sandboxProviders: SandboxProviderRegistry
  }
}

type Registration = {
  id: string
  version: string
  provider: SandboxProvider
  entry: SandboxProviderCatalogEntry
  lifetime: ProviderLifetime
}

export type SandboxProviderSlot = {
  registry?: SandboxProviderRegistry
  /** Chosen once. Later config edits do not move running commands. */
  selected?: SandboxProviderInstance
  options?: Readonly<Record<string, string>>
}

function freezeCapabilities(capabilities: SandboxCapabilities): SandboxCapabilities {
  return Object.freeze({
    network: capabilities.network,
    ...(capabilities.programmatic === undefined ? {} : { programmatic: capabilities.programmatic }),
    ...(capabilities.shellStdin === undefined ? {} : { shellStdin: capabilities.shellStdin }),
    fsWrite: Object.freeze(capabilities.fsWrite.map((scope) => Object.freeze({ path: scope.path }))),
    platform: Object.freeze([...capabilities.platform]),
    available: capabilities.available,
    ...(capabilities.l1Implementation ? { l1Implementation: capabilities.l1Implementation } : {}),
    ...(capabilities.enforcement
      ? {
          enforcement: Object.freeze({
            level: capabilities.enforcement.level,
            scope: Object.freeze([...capabilities.enforcement.scope]),
            ...(capabilities.enforcement.boundary
              ? { boundary: Object.freeze({ ...capabilities.enforcement.boundary }) }
              : {}),
          }),
        }
      : {}),
    ...(capabilities.unavailableReason === undefined
      ? {}
      : { unavailableReason: capabilities.unavailableReason }),
  })
}

/** Per-Cordis-root catalog. The selected id is fixed until the process starts again. */
export class SandboxProviderRegistry extends Service {
  private readonly registrations: ProviderRegistry<SandboxProvider>
  private readonly records = new WeakMap<SandboxProvider, Registration>()
  private selection: { id: string; instance: SandboxProviderInstance } | undefined
  private selectedId: string | undefined
  private readonly workspaceInstances = new Map<string, Promise<SandboxProviderInstance>>()
  /** The instance key of each execution lease that has an instance. */
  private readonly leaseInstances = new Map<string, string>()

  constructor(
    ctx: Context,
    private readonly origins?: RowOriginLookup,
  ) {
    super(ctx, 'sandboxProviders')
    this.registrations = installProviderRegistry(ctx, sandboxKind, (owner, source, provider) =>
      this.registerOwned(owner, provider, source),
    )
  }

  private registerOwned(
    owner: Context,
    provider: SandboxProvider,
    sourcePackage?: string,
  ): () => Promise<void> {
    this.registrations.validate(sourcePackage ?? '@agnes/host', provider)
    const record: Registration = {
      id: provider.id,
      version: provider.version,
      provider,
      entry: Object.freeze({
        id: provider.id,
        version: provider.version,
        sourcePackage: providerSource(owner, this.origins, sourcePackage, '@agnes/host'),
        capabilities: freezeCapabilities(provider.capabilities),
        restartRequired: true,
      }),
      lifetime: new ProviderLifetime('sandbox', provider.id),
    }
    const wrapped: SandboxProvider = {
      ...provider,
      probe: (signal) =>
        record.lifetime.run((joined) => provider.probe?.(joined) ?? provider.capabilities, signal),
      create: (config, signal) =>
        record.lifetime.run(
          async (joined) => this.ownInstance(record, await provider.create(config, joined), joined),
          signal,
        ),
    }
    const unregister = this.registrations.register(record.entry.sourcePackage, wrapped, owner, () =>
      record.lifetime.close(() => provider.cleanup?.()),
    )
    this.records.set(wrapped, record)
    return unregister
  }

  catalog(): readonly SandboxProviderCatalogEntry[] {
    return Object.freeze(
      this.registrations
        .catalog()
        .map((record) => this.records.get(this.registrations.resolve(record.id))!.entry)
        .sort((a, b) => a.id.localeCompare(b.id)),
    )
  }

  selected(): SandboxProviderInstance | undefined {
    return this.selection?.instance
  }

  /**
   * Bind the startup id. Equal workspace/configuration keys share an instance.
   * Different workspaces or options create independent instances of that id.
   * A different id is refused until the process restarts.
   */
  async select(
    id: string,
    config: SandboxProviderConfig = {},
    signal?: AbortSignal,
  ): Promise<SandboxProviderInstance> {
    signal?.throwIfAborted()
    if (!PROVIDER_ID.test(id))
      throw new ProviderError('E_PROVIDER_INVALID', 'providers.sandbox.provider must be a provider id', {
        kind: 'sandbox',
        provider: id,
        operation: 'select',
      })
    if (this.selectedId) {
      if (this.selectedId !== id)
        throw new ProviderError(
          'E_PROVIDER_INCOMPATIBLE',
          `sandbox provider ${this.selectedId} is already selected; choosing ${id} requires a restart`,
          {
            kind: 'sandbox',
            provider: id,
            operation: 'select',
            hint: 'Restart the process to change providers',
          },
        )
    }
    this.registrations.resolve(id)
    this.selectedId = id
    const lease = config.executionLease
    // A leased instance belongs to one session's lease: its id, root object, digest and contract.
    const key = JSON.stringify([
      id,
      config.workspaceRoot ?? null,
      Object.entries(config.options ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      ...(lease
        ? [
            [
              lease.id,
              lease.rootIdentity.volumeId,
              lease.rootIdentity.fileId,
              lease.policyDigest,
              lease.contract,
              lease.mode,
              lease.tempRoot ?? null,
            ],
          ]
        : []),
    ])
    const existing = this.workspaceInstances.get(key)
    if (existing) {
      const instance = await existing
      signal?.throwIfAborted()
      return instance
    }
    const pending = this.createInstance(id, config, signal)
    this.workspaceInstances.set(key, pending)
    if (lease) this.leaseInstances.set(lease.id, key)
    try {
      return await pending
    } catch (error) {
      this.workspaceInstances.delete(key)
      if (lease && this.leaseInstances.get(lease.id) === key) this.leaseInstances.delete(lease.id)
      throw error
    }
  }

  /**
   * Disposes the instance created for one execution lease, which stops the processes it launched
   * and then releases the lease. False when the lease has no instance (or it was released already).
   */
  async releaseLease(leaseId: string): Promise<boolean> {
    const key = this.leaseInstances.get(leaseId)
    const pending = key === undefined ? undefined : this.workspaceInstances.get(key)
    this.leaseInstances.delete(leaseId)
    if (key === undefined || !pending) return false
    this.workspaceInstances.delete(key)
    let instance: SandboxProviderInstance
    try {
      instance = await pending
    } catch {
      return false
    }
    await instance.dispose()
    return true
  }

  private async createInstance(
    id: string,
    config: SandboxProviderConfig,
    signal?: AbortSignal,
  ): Promise<SandboxProviderInstance> {
    const provider = this.registrations.resolve(id)
    const record = this.records.get(provider)!
    this.registrations.select('process', id)
    const probed = (await provider.probe?.(signal)) ?? provider.capabilities
    if (!validSandboxCapabilities(probed))
      throw new ProviderError('E_PROVIDER_INVALID', `sandbox provider returned invalid capabilities: ${id}`, {
        kind: 'sandbox',
        provider: id,
        operation: 'probe',
      })
    record.entry = Object.freeze({
      ...record.entry,
      capabilities: freezeCapabilities(probed),
    })
    const instance = await provider.create(config, signal)
    this.selection = { id, instance }
    return instance
  }

  private async ownInstance(
    record: Registration,
    instance: SandboxProviderInstance,
    signal: AbortSignal,
  ): Promise<SandboxProviderInstance> {
    const id = record.id
    const valid =
      instance &&
      instance.id === id &&
      typeof instance.exec === 'function' &&
      typeof instance.dispose === 'function' &&
      validSandboxCapabilities(instance.capabilities)
    const lifetime = new ProviderLifetime('sandbox', id)
    const opened = new Set<import('@agnes/extension-api').SandboxProcess>()
    const opening = new Set<Promise<import('@agnes/extension-api').SandboxProcess>>()
    const dispose = record.lifetime.own(() =>
      lifetime.close(
        () => {
          if (typeof instance?.dispose === 'function') return instance.dispose()
        },
        async () => {
          await Promise.allSettled([...opening])
          const results = await Promise.allSettled([...opened].map((handle) => handle.close()))
          const errors = results
            .filter((result) => result.status === 'rejected')
            .map((result) => result.reason)
          if (errors.length) throw new AggregateError(errors, 'interactive provider cleanup failed')
        },
      ),
    )
    if (!valid || signal.aborted) {
      await dispose()
      signal.throwIfAborted()
      throw new ProviderError('E_PROVIDER_INVALID', `sandbox provider returned an invalid instance: ${id}`, {
        kind: 'sandbox',
        provider: id,
        operation: 'create',
      })
    }
    const bound = Object.freeze({
      id: instance.id,
      capabilities: freezeCapabilities(instance.capabilities),
      exec: async (request: Parameters<SandboxProviderInstance['exec']>[0]) => {
        if (record.lifetime.signal.aborted || lifetime.signal.aborted)
          throw sandboxUnavailable('the workspace sandbox instance is disposed')
        const joined = AbortSignal.any([
          request.signal ?? lifetime.signal,
          lifetime.signal,
          record.lifetime.signal,
        ])
        return lifetime.track(Promise.resolve().then(() => instance.exec({ ...request, signal: joined })))
      },
      ...(instance.openProcess
        ? {
            openProcess: async (
              request: Parameters<NonNullable<SandboxProviderInstance['openProcess']>>[0],
            ) => {
              if (record.lifetime.signal.aborted || lifetime.signal.aborted)
                throw sandboxUnavailable('the workspace sandbox instance is disposed')
              const joined = AbortSignal.any([
                request.signal ?? lifetime.signal,
                lifetime.signal,
                record.lifetime.signal,
              ])
              const pending = instance.openProcess!({ ...request, signal: joined }).then(async (handle) => {
                if (joined.aborted) {
                  await handle.close()
                  if (record.lifetime.signal.aborted || lifetime.signal.aborted)
                    throw sandboxUnavailable('provider was disposed during interactive launch')
                  joined.throwIfAborted()
                }
                opened.add(handle)
                void handle.exited.then((result) => {
                  if (!result.error) opened.delete(handle)
                })
                return handle
              })
              opening.add(pending)
              void pending.then(
                () => opening.delete(pending),
                () => opening.delete(pending),
              )
              return pending
            },
          }
        : {}),
      dispose,
    })
    return bound
  }
}

export function installSandboxProviders(root: Context, origins?: RowOriginLookup): SandboxProviderRegistry {
  return new SandboxProviderRegistry(root, origins)
}

/** Read-only admin view. It does not contain factories or credentials. */
export function sandboxProviderCatalog(root: Context): readonly SandboxProviderCatalogEntry[] {
  return root.sandboxProviders.catalog()
}

/**
 * Select the profile's provider the first time a workspace is fitted.
 * `remoteProvider` is the provider whose channel the Host opened, when the deployment is remote:
 * the Host's own remote runner carries the commands, so no instance is created and any other
 * provider is refused. A missing provider is not replaced with the local one.
 */
export async function bindStartupSandboxProvider(
  slot: SandboxProviderSlot,
  config: { sandbox?: { provider?: string; options?: Readonly<Record<string, string>> } } | undefined,
  workspaceRoot: string,
  remoteProvider: string | undefined,
): Promise<string> {
  const id = sandboxProviderIdFrom(config)
  if (remoteProvider !== undefined) {
    if (id !== remoteProvider)
      throw new ProviderError(
        'E_PROVIDER_INCOMPATIBLE',
        'a remote workspace cannot select another sandbox provider',
        { kind: 'sandbox', provider: id, operation: 'select' },
      )
    return id
  }
  if (!slot.registry) {
    if (id !== RELEASE_DEFAULTS.sandboxProvider)
      throw new ProviderError('E_PROVIDER_UNKNOWN', `sandbox provider is not registered: ${id}`, {
        kind: 'sandbox',
        provider: id,
        operation: 'select',
      })
    return RELEASE_DEFAULTS.sandboxProvider
  }
  if (slot.selected) {
    if (slot.selected.id !== id)
      throw new ProviderError(
        'E_PROVIDER_INCOMPATIBLE',
        `sandbox provider ${slot.selected.id} is already selected; choosing ${id} requires a restart`,
        { kind: 'sandbox', provider: id, operation: 'select' },
      )
  }
  const instance = await slot.registry.select(id, {
    workspaceRoot,
    ...(config?.sandbox?.options ? { options: config.sandbox.options } : {}),
  })
  slot.selected = instance
  if (config?.sandbox?.options) slot.options = config.sandbox.options
  return instance.id
}

/** External providers cannot attest the Host's inherited local listener. */
function externalEnforcement(
  selected: NonNullable<SandboxProviderSlot['selected']>,
  policy: SandboxExecutionPolicy,
) {
  if (policy.network.mode === 'loopback-serve')
    throw sandboxUnavailable('loopback serving requires the local macOS L1 provider')
  return selected.capabilities.enforcement
}

/**
 * The instance one authorized call runs on. A Windows write-restricted call runs only on the Host's
 * own local provider, on the instance of the lease the gate bound it to; anything else is refused.
 */
async function instanceFor(
  slot: SandboxProviderSlot,
  selected: NonNullable<SandboxProviderSlot['selected']>,
  sandbox: SandboxExecBinding | undefined,
): Promise<NonNullable<SandboxProviderSlot['selected']>> {
  const windows = sandbox?.backend === 'windows-acl'
  if (
    windows &&
    (selected.id !== RELEASE_DEFAULTS.sandboxProvider ||
      sandbox.provider !== undefined ||
      !sandbox.lease ||
      !sandbox.policy ||
      !slot.registry)
  )
    throw sandboxUnavailable('Windows write-restricted execution runs only under its Host lease')
  if (!slot.registry || !sandbox?.policy) return selected
  return slot.registry.select(selected.id, {
    workspaceRoot: sandbox.policy.workspaceRoot,
    ...(slot.options ? { options: slot.options } : {}),
    ...(windows && sandbox.lease ? { executionLease: sandbox.lease } : {}),
  })
}

/**
 * Every local and third-party execution uses the selected public instance after
 * the policy gate. Resolve by the authorized workspace, never the last fitted cwd.
 * Missing policy or unavailable enforcement refuses execution.
 */
export function createSandboxDispatchExec(local: ExecAdapter, slot: SandboxProviderSlot): ExecAdapter {
  return {
    async openProcess(argv, opts) {
      const policy = opts.sandbox?.policy
      let selected = slot.selected
      if (!selected || !policy)
        throw sandboxUnavailable('interactive execution requires a bound provider policy')
      selected = await instanceFor(slot, selected, opts.sandbox)
      if (!selected.capabilities.available || !selected.openProcess)
        throw sandboxUnavailable('the selected provider does not support interactive execution')
      if (
        argv[0] === SHELL_STDIN_SENTINEL &&
        (argv.length !== 1 || opts.pty || selected.capabilities.shellStdin !== true)
      )
        throw sandboxUnavailable('the selected provider does not support configured stdin shells')
      if (opts.sandbox?.provider && opts.sandbox.provider !== selected.id)
        throw sandboxUnavailable('interactive provider binding differs')
      const actual =
        selected.id === RELEASE_DEFAULTS.sandboxProvider
          ? opts.sandbox?.enforcement
          : externalEnforcement(selected, policy)
      if (
        !actual ||
        (policy.requiredEnforcement.level === 'full' && actual.level !== 'full') ||
        policy.requiredEnforcement.scope.some((scope) => !actual.scope.includes(scope)) ||
        !honoursWindowsBoundary(policy.requiredEnforcement, actual)
      )
        throw sandboxUnavailable('interactive provider cannot enforce this policy')
      const handle = await selected.openProcess({
        argv,
        cwd: opts.cwd,
        ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
        policy,
        enforcement: actual,
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.pty ? { pty: opts.pty } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
      if (
        (policy.requiredEnforcement.level === 'full' && handle.enforcement.level !== 'full') ||
        policy.requiredEnforcement.scope.some((scope) => !handle.enforcement.scope.includes(scope)) ||
        !honoursWindowsBoundary(policy.requiredEnforcement, handle.enforcement)
      ) {
        await handle.close()
        throw sandboxUnavailable('interactive provider did not supply required enforcement')
      }
      return handle
    },
    async run(argv, opts) {
      let selected = slot.selected
      if (!selected) throw sandboxUnavailable('no sandbox provider is bound to this workspace')
      selected = await instanceFor(slot, selected, opts.sandbox)
      if (!selected.capabilities.available)
        throw sandboxUnavailable(selected.capabilities.unavailableReason ?? 'sandbox provider is unavailable')
      const named = opts.sandbox?.provider
      if (named !== undefined && named !== selected.id)
        throw sandboxUnavailable('the request names a different sandbox provider')
      const policy = opts.sandbox?.policy
      if (!policy) throw sandboxUnavailable('the request carries no authorized execution policy')
      opts.signal?.throwIfAborted()
      const required = policy.requiredEnforcement
      const offered =
        selected.id === RELEASE_DEFAULTS.sandboxProvider
          ? opts.sandbox?.enforcement
          : externalEnforcement(selected, policy)
      if (
        (required.level === 'full' &&
          (offered?.level !== 'full' || required.scope.some((scope) => !offered.scope.includes(scope)))) ||
        !honoursWindowsBoundary(required, offered)
      )
        throw sandboxUnavailable('the provider cannot supply the required enforcement')
      if (opts.bridge && selected.capabilities.programmatic !== true)
        throw sandboxUnavailable('the selected provider does not support programmatic transport')
      const result = await selected.exec({
        argv,
        cwd: opts.cwd,
        policy,
        ...(opts.sandbox?.enforcement ? { enforcement: opts.sandbox.enforcement } : {}),
        ...(opts.env === undefined ? {} : { env: opts.env }),
        ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
        ...(opts.bridge ? { bridge: opts.bridge } : {}),
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        limits: {
          ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
          ...(opts.maxOutputBytes === undefined ? {} : { maxOutputBytes: opts.maxOutputBytes }),
        },
        fsWrite: Object.freeze(policy.fsWrite.allow.map((path) => Object.freeze({ path }))),
        network: policy.network.mode === 'allow' || policy.network.mode === 'hosts',
      })
      const actual = result.enforcement
      if (
        !actual ||
        (required.level === 'full' && actual.level !== 'full') ||
        required.scope.some((scope) => !actual.scope.includes(scope)) ||
        !honoursWindowsBoundary(required, actual)
      )
        throw sandboxUnavailable('the provider did not report the required enforcement')
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
        timedOut: result.timedOut,
        ...(result.sandboxDenial ? { sandboxDenial: result.sandboxDenial } : {}),
        ...(result.stoppedProcesses === undefined ? {} : { stoppedProcesses: result.stoppedProcesses }),
        ...(result.signal === undefined ? {} : { signal: result.signal }),
      }
    },
    async killAll() {
      await slot.selected?.dispose()
      await local.killAll()
    },
  }
}
