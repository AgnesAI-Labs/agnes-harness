import { randomUUID } from 'node:crypto'
import type {
  BoundWakes,
  OwnedStore,
  PreparedServiceEffect,
  ProfileManagedDefinition,
  ProfileManagedInit,
  ServiceContext,
} from '@agnes/extension-api'
import { grantKey } from '@agnes/plugin-runtime/host'
import type { JsonValue, ManagedServiceDescriptor } from '@agnes/protocol'
import { configurationRevision, rpcError } from '@agnes/protocol'
import { compileExtensionSchema } from '../ext-host/json-schema.js'
import { pluginRowSource } from '../ext-host/row-extension-host.js'
import { SupersededProfileResourceError } from './activation.js'
import { type BundledAppProvision, openBundledApp } from './bundled-app.js'
import { type ChannelTargets, deniedChannelTargets } from './channel-targets.js'
import { writeManagedConfiguration } from './managed-configuration.js'
import {
  type ActiveManagedResource,
  type ActiveResourceRow,
  allocateListeners,
  automaticReconciliation,
  bundledAppFence,
  type CompanionProvision,
  createActiveResourceHandle,
  deadline,
  managedRevision,
  openCompanion,
  startupErrorCode,
} from './managed-helpers.js'
import {
  confirmManagedShutdown,
  handoverManagedMarker,
  hasManagedShutdownConfirmation,
  type ManagedPredecessor,
  managedMarkerBinding,
  markShutdown,
} from './managed-marker.js'
import { type ManagedModelsFactory, managedModels } from './managed-models.js'
import {
  managedProcessGone,
  managedProcessOwner,
  managedProcessState,
  type ProcessQuery,
} from './managed-owner.js'
import { deniedManagedSessions, type ManagedSessionsFactory } from './managed-sessions.js'
import { managedStore } from './managed-store.js'
import { withOwnerReceipts } from './owner-input-receipts.js'

type Reason = 'disable' | 'upgrade' | 'exit'
type Resource = ManagedPredecessor & {
  incarnation: string
  owner: string
  packageId: string
  revision: string
  id: string
  lifetime: AbortController
  value: Promise<unknown>
  resolvedValue?: unknown
  stop(reason: Reason): Promise<void>
  status: {
    state: 'starting' | 'ready' | 'stopping' | 'failed' | 'stopped'
    code?: string
    endpoints?: Record<string, { host: '127.0.0.1'; port: number }>
  }
  /** A release-granted app stops as soon as its row is dropped (see `retireAbsent`). */
  retireOnDrop?: true
  companionCurrent?(verifyRelease?: boolean): boolean
  /** Channel plugin also declared the 3 legacy session services (channel.session/bind/unbind). */
  legacyChannelServices?: true
  /** Host-recorded channel provider metadata populated only by `registerChannel`. */
  channelMeta?: Readonly<{ providerId: string; platformName: string }>
  /** A publication or a dropped row retired it: never retained, and a retry may not take its slot. */
  retired?: true
  /** The instance a retry or reconcile installed in this slot; a pending publication keeps that one. */
  successor?: Resource
  /** When its own start failed (not a retirement); see `FAILED_RESTART_BACKOFF_MS`. */
  failedAt?: number
  /** Configuration revision this live slot booted with or last reconfigured to. */
  configRevision?: string
  /** Serializes in-place reconfigure calls on this live slot and fences shutdown against them. */
  reconfiguring?: Promise<void>
}
/** A failed service is not started again by a publication within this long of its last failure. */
export const FAILED_RESTART_BACKOFF_MS = 30_000
const follow = (r: Resource): Resource => (r.successor ? follow(r.successor) : r)
const retire = (r: Resource, reason: Reason) => {
  r.retired = true
  r.lifetime.abort(reason)
}
const profiles = new Map<
  string,
  { manager: ProfileManagedResources; stamp: string; resources: Resource[]; draining: Promise<void> }
>()
/** Only the current profile publication may run resources. Staged/pinned trees only register factories. */
export class ProfileManagedResources {
  /** Resolve an already-running current resource from a session composition. Never publishes,
   * starts or revives a factory from that composition; the live resource owns its epoch. */
  async currentValue<T>(owner: string, id: string, integrity: string, incarnation?: string): Promise<T> {
    const resource = profiles
      .get(this.key)
      ?.resources.find((row) => row.owner === owner && row.id === id && row.integrity === integrity)
    const assert = () => {
      if (
        this.closed ||
        !resource ||
        (incarnation !== undefined && resource.incarnation !== incarnation) ||
        profiles.get(this.key)?.resources.includes(resource) !== true ||
        resource.lifetime.signal.aborted ||
        resource.status.state !== 'ready' ||
        resource.companionCurrent?.() === false ||
        (this.current && !this.current(resource.owner, resource.integrity, resource.revision))
      )
        throw rpcError('CAPABILITY_DENIED')
    }
    assert()
    const value = await resource!.value
    assert()
    return value as T
  }
  private isResourceLive(row: ActiveResourceRow, verifyRelease = true): boolean {
    return (
      !this.closed &&
      !row.retired &&
      profiles.get(this.key)?.resources.includes(row as Resource) === true &&
      !row.lifetime.signal.aborted &&
      (row.companionCurrent?.(verifyRelease) ??
        (!this.current || Boolean(this.current(row.owner, row.integrity, row.revision))))
    )
  }
  /** Resolve the current live ready resource for `(owner, id)` in this profile, across generations. */
  activeResource<T>(owner: string, id: string): ActiveManagedResource<T> | undefined {
    const resource = profiles
      .get(this.key)
      ?.resources.find((row) => row.owner === owner && row.id === id && !row.retired)
    return createActiveResourceHandle<T>(resource, (row) => this.isResourceLive(row))
  }
  /** Resolve all live ready resources for `id` in this profile, across generations. */
  activeResources<T>(id: string): readonly ActiveManagedResource<T>[] {
    const out: ActiveManagedResource<T>[] = []
    for (const resource of profiles.get(this.key)?.resources ?? []) {
      if (resource.id !== id || resource.retired) continue
      const handle = createActiveResourceHandle<T>(resource, (row) => this.isResourceLive(row))
      if (handle) out.push(handle)
    }
    return out
  }
  private readonly definitions: Parameters<ProfileManagedResources['register']>[0][] = []
  private closed = false
  constructor(
    private readonly key: string,
    private readonly wakes: (owner: string, integrity: string) => BoundWakes,
    private readonly current?: (owner: string, integrity: string, revision: string) => boolean | string,
    private readonly processIdentity?: ProcessQuery,
    private readonly sessions?: ManagedSessionsFactory,
    private readonly targets?: ChannelTargets,
    private readonly models?: ManagedModelsFactory,
  ) {}
  register<T>(input: {
    owner: string
    packageId: string
    integrity: string
    revision: string
    descriptor: ManagedServiceDescriptor
    definition: ProfileManagedDefinition<T>
    store: OwnedStore
    wakesAllowed?: boolean
    /** The row id to call models for; absent when the reviewed declaration lacks `model: true`. */
    modelsRow?: string
    legacyChannelServices?: boolean
    channelMeta?: Readonly<{ providerId: string; platformName: string }>
    /** Release-assembly grant, decided by the caller from Host grants; never from the definition. */
    bundledApp?: BundledAppProvision
    nativeLifecycle?(): NonNullable<ProfileManagedInit['nativeActionLifecycle']>
    companion?: CompanionProvision
    assert(): void
  }) {
    if (
      this.closed ||
      this.definitions.some((d) => d.owner === input.owner && d.definition.id === input.definition.id)
    )
      throw rpcError('CAPABILITY_DENIED')
    input = {
      ...input,
      descriptor: structuredClone(input.descriptor),
      definition: {
        ...input.definition,
        configSchema: structuredClone(input.definition.configSchema),
        defaultConfig: structuredClone(input.definition.defaultConfig),
      },
    }
    const validate = compileExtensionSchema(input.definition.configSchema, 'E_SERVICE_DEF')
    if (!validate(input.definition.defaultConfig)) throw rpcError('INVALID_PARAMS')
    this.definitions.push(input as (typeof this.definitions)[number])
    const configKey = `managed-config:${input.definition.id}`
    const resource = (reportSuperseded = false) => {
      input.assert()
      const resources = profiles.get(this.key)?.resources
      if (this.current && !this.current(input.owner, input.integrity, input.revision)) {
        const replacement =
          reportSuperseded &&
          resources?.find((r) => !r.retired && r.owner === input.owner && r.id === input.definition.id)
        if (replacement && this.current(replacement.owner, replacement.integrity, replacement.revision))
          throw new SupersededProfileResourceError('The profile resource has a different active binding.')
        throw rpcError('CAPABILITY_DENIED')
      }
      const current = resources?.find(
        (r) =>
          r.owner === input.owner &&
          r.revision === input.revision &&
          r.integrity === input.integrity &&
          r.id === input.definition.id,
      )
      if (!current || current.companionCurrent?.() === false) throw rpcError('CAPABILITY_DENIED')
      return current
    }
    return {
      release: () => {
        const index = this.definitions.indexOf(input as (typeof this.definitions)[number])
        if (index >= 0) this.definitions.splice(index, 1)
      },
      get: async (): Promise<T> => {
        await this.settle()
        const r = resource(true),
          value = await r.value
        if (resource(true) !== r || r.status.state !== 'ready' || r.lifetime.signal.aborted)
          throw rpcError('CAPABILITY_DENIED')
        return value as T
      },
      configuration: () => structuredClone(input.store.get(configKey) ?? input.definition.defaultConfig),
      status: () => structuredClone(resource().status) as unknown as JsonValue,
      reconcile: async (context: ServiceContext) => {
        const prepared = context.admission?.prepared
        if (!prepared) throw rpcError('CAPABILITY_DENIED')
        const r = resource()
        const latest = await this.reconciliation(input.owner, `${r.id}.reconcile`)?.prepare()
        context.signal.throwIfAborted()
        if (
          resource() !== r ||
          !latest ||
          latest.resourceRevision !== prepared.resourceRevision ||
          managedRevision(input.store, r, input.revision, input.integrity) !== prepared.resourceRevision ||
          (!context.admission?.approval && !automaticReconciliation(latest))
        )
          throw rpcError('CAPABILITY_DENIED')
        // No await between the final fence, reservation and durable marker update.
        markShutdown(input.store, r.id, false)
        return this.restartSlot(input, r)
      },
      retry: async () => {
        const r = resource()
        if (
          r.status.state !== 'failed' ||
          (r.status.code === 'shutdown-unconfirmed' &&
            input.store.get(`managed-shutdown:${r.id}`) !== false &&
            !hasManagedShutdownConfirmation(r.shutdownConfirmation, input.store))
        )
          throw rpcError('CAPABILITY_DENIED')
        return this.restartSlot(input, r)
      },
      configure: async (config: JsonValue, expectedRevision?: string) => {
        const r = resource()
        this.assertOwner(input)
        if (!validate(config)) throw rpcError('INVALID_PARAMS')
        // A refused comparison throws before anything is written or published.
        writeManagedConfiguration(
          input.store,
          configKey,
          input.definition.defaultConfig,
          config,
          expectedRevision,
        )
        const writtenRevision = configurationRevision(config)
        if (await this.reconfigureSlot(input, r, config, writtenRevision)) return null
        if (r.retired) await this.settle().catch(() => undefined)
        this.assertOwner(input)
        const latestRevision = configurationRevision(
          input.store.get(configKey) ?? input.definition.defaultConfig,
        )
        const current = profiles
          .get(this.key)
          ?.resources.find(
            (slot) =>
              slot.owner === input.owner &&
              slot.revision === input.revision &&
              slot.integrity === input.integrity &&
              slot.id === input.definition.id,
          )
        if (
          !current ||
          current === r ||
          current.retired ||
          (current.configRevision !== writtenRevision && current.configRevision !== latestRevision)
        )
          await this.publishResource(input.owner, input.definition.id, 'upgrade')
        return null
      },
      check: async (value: JsonValue, signal: AbortSignal) => {
        const r = resource(),
          instance = await r.value
        signal.throwIfAborted()
        return input.definition.check
          ? input.definition.check(instance as T, value, signal)
          : [{ name: 'runtime', state: r.status.state === 'ready' ? 'passed' : 'failed' }]
      },
    }
  }
  /**
   * Starts a replacement for the failed slot `r`, reserved before the first await so two approved retries
   * cannot start twins, and a publication meanwhile keeps the slot rather than starting its own instance.
   * The replacement is installed only if the slot is still in the current publication and nothing retired
   * it; otherwise it is stopped, so a racing publication can neither twin it nor leave it untracked.
   */
  private async restartSlot(input: (typeof this.definitions)[number], r: Resource): Promise<null> {
    const prior = r.status,
      reservation: Resource['status'] = { state: 'starting' }
    if (r.retired) throw rpcError('CAPABILITY_DENIED')
    r.status = reservation
    let next: Resource
    try {
      next = await this.start(input, r)
    } catch (error) {
      if (r.status === reservation) r.status = prior
      throw error
    }
    const profile = profiles.get(this.key)
    const index = profile?.manager === this && !this.closed ? profile.resources.indexOf(r) : -1
    if (!profile || index < 0 || r.retired || r.status !== reservation || reservation.state !== 'starting') {
      if (r.status === reservation) r.status = prior
      await next.stop('disable')
      throw rpcError('CAPABILITY_DENIED')
    }
    profile.resources.splice(index, 1, next)
    r.successor = next
    await next.value
    return null
  }
  private async start(input: (typeof this.definitions)[number], predecessor?: Resource): Promise<Resource> {
    const current = () => this.current?.(input.owner, input.integrity, input.revision)
    const epoch = current()
    input.assert()
    if (this.current && !epoch) throw rpcError('CAPABILITY_DENIED')
    const activation = typeof epoch === 'string' ? epoch : input.revision
    const confirmation = handoverManagedMarker(
      input.store,
      input.definition.id,
      { ...input, activation },
      predecessor,
    )
    const lifetime = new AbortController()
    const approved = input.companion?.current
    const companionCurrent = approved && ((verify = true) => current() === epoch && (!verify || approved()))
    const assertLive = (verifyRelease: boolean) => {
      lifetime.signal.throwIfAborted()
      input.assert()
      if (approved && !this.isResourceLive(r, verifyRelease)) throw rpcError('CAPABILITY_DENIED')
    }
    const assertCurrent = () => assertLive(true)
    let shutdown: Parameters<ProfileManagedInit['onShutdown']>[0] | undefined
    let ready = false
    let started = false
    let startupComplete = false
    let ended = false
    let stopping: Promise<void> | undefined
    let app: ReturnType<typeof openBundledApp> | undefined
    const appFence = bundledAppFence(lifetime.signal, () => {
      input.assert()
      if (this.current && !current()) throw rpcError('CAPABILITY_DENIED')
    })
    const closeApp = async () => {
      appFence.close()
      await app?.close()
    }
    let shutdownResult: Promise<{ state: 'settled' | 'unknown' } | undefined> | undefined
    const stopped = (settled: boolean): Resource['status'] =>
      settled ? { state: 'stopped' } : { state: 'failed', code: 'shutdown-unconfirmed' }
    const shut = (reason: Reason) => {
      if (!shutdownResult) {
        const ownConfirmation = startupComplete ? r.shutdownConfirmation : undefined
        const work = Promise.resolve()
          .then(() => r.reconfiguring?.catch(() => undefined))
          .then(() => appFence.shutdown(() => shutdown?.(reason)))
          .then((result) => {
            if (result?.state === 'settled' && ownConfirmation) confirmManagedShutdown(ownConfirmation)
            return result
          })
        shutdownResult = deadline(work, input.descriptor.shutdownTimeoutMs).catch(() => undefined)
      }
      return shutdownResult
    }
    const r: Resource = {
      incarnation: randomUUID(),
      owner: input.owner,
      packageId: input.packageId,
      integrity: input.integrity,
      activation,
      store: input.store,
      ...(confirmation ? { shutdownConfirmation: confirmation } : {}),
      revision: input.revision,
      id: input.definition.id,
      ...(input.nativeLifecycle || input.companion || input.bundledApp ? { retireOnDrop: true } : {}),
      ...(companionCurrent ? { companionCurrent } : {}),
      ...(input.legacyChannelServices ? { legacyChannelServices: true } : {}),
      ...(input.channelMeta ? { channelMeta: input.channelMeta } : {}),
      lifetime,
      status: { state: 'starting' },
      value: Promise.resolve(undefined),
      stop: (reason) =>
        (stopping ??= (async () => {
          if (r.status.state === 'stopped') return
          r.status.state = 'stopping'
          lifetime.abort(reason)
          await r.value.catch(() => undefined)
          // A blocked definition never acquired a live instance. Retiring its registration must
          // not poison the next publication: leave the durable unknown marker for native recovery.
          if (!started) {
            await closeApp()
            r.status = stopped(input.store.get(`managed-shutdown:${r.id}`) !== true)
            ended = true
            return
          }
          const result = await shut(reason)
          await closeApp()
          const settled =
            result?.state === 'settled' || hasManagedShutdownConfirmation(r.shutdownConfirmation, input.store)
          r.status = stopped(settled)
          ended = true
          markShutdown(input.store, r.id, !settled)
          if (!settled) throw rpcError('CAPABILITY_DENIED')
        })()),
    }
    const run = async () => {
      const shutdownKey = `managed-shutdown:${r.id}`
      const ownerKey = `managed-process:${r.id}`
      if (input.store.get(shutdownKey) === true) {
        if (
          input.descriptor.artifact.kind !== 'in-process' ||
          !(await managedProcessGone(input.store.get(ownerKey), this.processIdentity))
        )
          throw new Error('shutdown-unconfirmed')
        // Only resource liveness is reconciled here. Operation receipts remain unknown.
        markShutdown(input.store, r.id, false)
      }
      const config = input.store.get(`managed-config:${r.id}`) ?? input.definition.defaultConfig
      r.configRevision = configurationRevision(config)
      const listeners = await allocateListeners(input.descriptor, config)
      lifetime.signal.throwIfAborted()
      if (input.bundledApp) app = openBundledApp(input.bundledApp, appFence, input.integrity, r.incarnation)
      const owner = await managedProcessOwner(process.pid, this.processIdentity)
      lifetime.signal.throwIfAborted()
      // Check the live grant after asynchronous setup and before claiming a process.
      const nativeActionLifecycle = input.nativeLifecycle?.()
      const companion = openCompanion(input, assertLive, lifetime.signal)
      input.store.transaction(() => {
        input.store.set(ownerKey, owner)
        input.store.set(`managed-incarnation:${r.id}`, r.incarnation)
        markShutdown(input.store, r.id, true)
      })
      r.shutdownConfirmation = {
        id: r.id,
        incarnation: r.incarnation,
        identity: owner,
        confirmed: false,
        origin: input.store,
        current: input.store,
      }
      started = true
      const value = await input.definition.start({
        signal: lifetime.signal,
        listeners,
        config,
        store: managedStore(input.store, () => {
          if (ended) throw rpcError('CAPABILITY_DENIED')
        }),
        wakes: input.wakesAllowed
          ? this.wakes(input.owner, input.integrity)
          : {
              async enqueue() {
                throw rpcError('CAPABILITY_DENIED')
              },
              async read() {
                throw rpcError('CAPABILITY_DENIED')
              },
            },
        sessions: withOwnerReceipts(
          input.descriptor.sessions === true && this.sessions
            ? this.sessions({
                owner: input.owner,
                packageId: input.packageId,
                integrity: input.integrity,
                service: input.definition.id,
              })
            : deniedManagedSessions,
          input.descriptor.channelTargets === true ? this.targets?.receipts : undefined,
          { owner: grantKey(input.packageId, input.owner), service: input.definition.id },
        ),
        channels:
          input.descriptor.channelTargets === true && this.targets
            ? this.targets.port({
                owner: grantKey(input.packageId, input.owner),
                service: input.definition.id,
                packageId: input.packageId,
                signal: lifetime.signal,
                assertSession: async (sessionId) => {
                  if (input.descriptor.sessions !== true || !this.sessions)
                    throw rpcError('CAPABILITY_DENIED')
                  await this.sessions({
                    owner: input.owner,
                    packageId: input.packageId,
                    integrity: input.integrity,
                    service: input.definition.id,
                  }).status(sessionId)
                },
                assertCurrent,
              })
            : deniedChannelTargets,
        models: managedModels(this.models, input, lifetime.signal, () => this.assertOwner(input)),
        assertCurrent,
        onShutdown: (handler) => {
          if (shutdown) throw new Error('shutdown already registered')
          shutdown = handler
        },
        ...(app ? { bundledApp: app.grant } : {}),
        ...(nativeActionLifecycle ? { nativeActionLifecycle } : {}),
        ...(companion ? { companion } : {}),
        ready: () => {
          if (!shutdown) throw new Error('shutdown required')
          lifetime.signal.throwIfAborted()
          ready = true
        },
      })
      lifetime.signal.throwIfAborted()
      if (!ready) throw new Error('readiness-required')
      r.resolvedValue = value
      r.status = { state: 'ready', endpoints: listeners }
      startupComplete = true
      return value
    }
    r.value = deadline(run(), input.descriptor.startupTimeoutMs).catch(async (error) => {
      let code = startupErrorCode(error, started, input.store, r.id)
      lifetime.abort('failed')
      if (started) {
        const result = await shut('exit')
        markShutdown(input.store, r.id, result?.state !== 'settled')
        if (result?.state !== 'settled') code = 'shutdown-unconfirmed'
      }
      await closeApp()
      ended = true
      r.failedAt = Date.now()
      r.status = { state: 'failed', code }
      throw rpcError('CAPABILITY_DENIED')
    })
    void r.value.catch(() => undefined)
    return r
  }
  private assertOwner(input: (typeof this.definitions)[number]): void {
    if (
      this.closed ||
      profiles.get(this.key)?.manager !== this ||
      (this.current && !this.current(input.owner, input.integrity, input.revision))
    )
      throw rpcError('CAPABILITY_DENIED')
    input.assert()
  }
  private reconfigureSlot(
    input: (typeof this.definitions)[number],
    r: Resource,
    config: JsonValue,
    targetRevision: string,
  ): Promise<boolean> {
    const reconfigure = input.definition.reconfigure
    const ready = () =>
      !this.closed &&
      profiles.get(this.key)?.manager === this &&
      !r.retired &&
      !r.lifetime.signal.aborted &&
      r.status.state === 'ready' &&
      profiles.get(this.key)?.resources.includes(r) === true
    if (!reconfigure || !ready()) return Promise.resolve(false)
    const previous = r.reconfiguring ?? Promise.resolve()
    let releaseActual!: () => void
    const actualDone = new Promise<void>((resolve) => {
      releaseActual = resolve
    })
    const marker = previous.catch(() => undefined).then(() => actualDone)
    r.reconfiguring = marker
    void marker.finally(() => {
      if (r.reconfiguring === marker) delete r.reconfiguring
    })
    return previous
      .catch(() => undefined)
      .then(async () => {
        let launched = false
        try {
          this.assertOwner(input)
          if (!ready()) return false
          const instance = await r.value
          this.assertOwner(input)
          if (!ready()) return false
          const attemptAbort = new AbortController()
          const signal = AbortSignal.any([r.lifetime.signal, attemptAbort.signal])
          const underlying = Promise.resolve().then(() =>
            reconfigure(instance, structuredClone(config), signal),
          )
          launched = true
          void underlying.catch(() => undefined).finally(releaseActual)
          await deadline(underlying, input.descriptor.startupTimeoutMs, () =>
            attemptAbort.abort('reconfigure-timeout'),
          )
          this.assertOwner(input)
          r.configRevision = targetRevision
          return ready()
        } finally {
          if (!launched) releaseActual()
        }
      })
      .catch(() => {
        this.assertOwner(input)
        return false
      })
  }
  publishResource(owner: string, id: string, reason: Reason = 'upgrade'): Promise<void> {
    return this.publish(reason, false, { owner, id })
  }
  publish(reason: Reason = 'upgrade', force = false, target?: { owner: string; id: string }): Promise<void> {
    if (this.closed) return Promise.reject(rpcError('CAPABILITY_DENIED'))
    const previous = profiles.get(this.key)
    const definitions = this.definitions.filter(
      (d) =>
        (!this.current || this.current(d.owner, d.integrity, d.revision)) &&
        (!d.companion || d.companion.current()),
    )
    const stamp = definitions
      .map((d) => `${d.owner}/${d.revision}/${d.integrity}/${d.definition.id}`)
      .sort()
      .join('\0')
    // A retired resource is never retained. One whose own start failed is retained (not started
    // again) for FAILED_RESTART_BACKOFF_MS after that failure; later each publication starts it once. A
    // failed slot that a retry or reconcile reserved is retained: that call installs its instance there.
    const now = Date.now()
    const live = (r: Resource) =>
      !r.retired &&
      r.companionCurrent?.() !== false &&
      (!r.lifetime.signal.aborted ||
        r.status.state === 'starting' ||
        (r.status.state === 'failed' &&
          r.lifetime.signal.reason === 'failed' &&
          now - (r.failedAt ?? 0) < FAILED_RESTART_BACKOFF_MS))
    const targeted = (r: Resource) => target !== undefined && r.owner === target.owner && r.id === target.id
    if (
      previous?.manager === this &&
      previous.stamp === stamp &&
      !force &&
      !target &&
      previous.resources.every(live)
    )
      return previous.draining
    const retained =
      previous?.manager === this && !force
        ? previous.resources.filter(
            (r) =>
              !targeted(r) &&
              (target !== undefined ? !r.retired : live(r)) &&
              definitions.some(
                (d) =>
                  d.owner === r.owner &&
                  d.revision === r.revision &&
                  d.integrity === r.integrity &&
                  d.definition.id === r.id,
              ),
          )
        : []
    let retiring = (previous?.resources ?? []).filter((r) => !retained.includes(r))
    for (const r of retiring) retire(r, reason)
    const next = {
      manager: this,
      stamp,
      resources: [...(previous?.resources ?? [])],
      draining: Promise.resolve(),
    }
    profiles.set(this.key, next)
    next.draining = (async () => {
      await previous?.draining.catch(() => undefined)
      // A predecessor may have entered start() before this publication but installed its slot
      // while we joined its drain. Include that late slot before starting any replacement.
      retiring = (previous?.resources ?? []).filter((r) => !retained.includes(r))
      for (const r of retiring) retire(r, reason)
      const stopped = await Promise.allSettled(retiring.map((r) => r.stop(reason)))
      // An unconfirmed predecessor can be replaced only by a fenced registration of the same
      // package/service. Removed resources still report their shutdown failure to the caller.
      for (const [index, result] of stopped.entries())
        if (
          result.status === 'rejected' &&
          !definitions.some(
            (d) => d.packageId === retiring[index]?.packageId && d.definition.id === retiring[index]?.id,
          )
        )
          throw result.reason
      if (profiles.get(this.key) !== next || this.closed) return
      // A retry that installed its instance in a retained slot meanwhile: keep that instance, tracked.
      next.resources = retained.map(follow)
      for (const definition of definitions)
        if (
          !next.resources.some(
            (r) =>
              r.owner === definition.owner &&
              r.revision === definition.revision &&
              r.id === definition.definition.id,
          )
        )
          next.resources.push(
            await this.start(
              definition,
              retiring.find((r) => r.packageId === definition.packageId && r.id === definition.definition.id),
            ),
          )
    })()
    void next.draining.catch(() => undefined)
    return next.draining
  }
  /**
   * Stops the release-granted apps whose plugin row is not among `owners`, the rows of a runtime target
   * about to be applied, without waiting for that target's generation to be built: a disabled, removed or
   * untrusted app stops its sessions as soon as the change reaches this process. A stopped
   * resource leaves the publication, so a later publication that still defines it starts it again.
   */
  async retireAbsent(owners: ReadonlySet<string>): Promise<void> {
    const profile = profiles.get(this.key)
    if (!profile || profile.manager !== this || this.closed) return
    const retiring = profile.resources.filter((r) => r.retireOnDrop && !owners.has(r.owner))
    if (!retiring.length) return
    profile.resources = profile.resources.filter((r) => !retiring.includes(r))
    profile.stamp = ''
    for (const r of retiring) retire(r, 'disable')
    await Promise.allSettled(retiring.map((r) => r.stop('disable')))
  }
  /** `retireAbsent` for the enabled rows of a runtime target about to be applied. */
  retireDropped(rows: readonly Readonly<{ id: string; disabled?: boolean }>[]): Promise<void> {
    return this.retireAbsent(
      new Set(rows.filter((row) => !row.disabled).map((row) => pluginRowSource(row.id))),
    )
  }
  /** The stored configuration revision behind a Host-registered `<id>.configure` effect, if it is one. */
  configurationRevision(owner: string, service: string): string | undefined {
    const input = this.definitions.find(
      (d) => d.owner === owner && service === `${d.definition.id}.configure`,
    )
    if (!input) return undefined
    const stored = input.store.get(`managed-config:${input.definition.id}`)
    return configurationRevision(stored ?? input.definition.defaultConfig)
  }
  /** Host-owned preparation; plugin presentation can never waive native admission. */
  reconciliation(owner: string, service: string) {
    const input = this.definitions.find(
      (d) => d.owner === owner && service === `${d.definition.id}.reconcile`,
    )
    if (!input) return undefined
    return {
      prepare: async (): Promise<PreparedServiceEffect> => {
        // Preparation runs before the service handler, which normally waits for publication.
        await this.settle()
        input.assert()
        if (this.closed || (this.current && !this.current(input.owner, input.integrity, input.revision)))
          throw rpcError('CAPABILITY_DENIED', { reason: 'MANAGED_ACTIVATION_CHANGED' })
        const profile = profiles.get(this.key)
        const r = profile?.resources.find(
          (r) =>
            r.owner === owner &&
            r.id === input.definition.id &&
            r.revision === input.revision &&
            r.integrity === input.integrity,
        )
        await r?.value.catch(() => undefined)
        input.assert()
        if (
          this.closed ||
          profiles.get(this.key) !== profile ||
          profile?.manager !== this ||
          !r ||
          r.status.state !== 'failed' ||
          r.status.code !== 'shutdown-unconfirmed' ||
          (input.store.get(`managed-shutdown:${r.id}`) !== true &&
            input.store.get(`managed-shutdown:${r.id}`) !== false)
        )
          throw rpcError('CAPABILITY_DENIED', { reason: 'MANAGED_RESOURCE_NOT_RECOVERABLE' })
        const identity = input.store.get(`managed-process:${r.id}`) ?? null
        const resourceRevision = managedRevision(input.store, r, input.revision, input.integrity)
        const cleanupConfirmed =
          input.store.get(`managed-shutdown:${r.id}`) === false ||
          hasManagedShutdownConfirmation(r.shutdownConfirmation, input.store)
        const identityState = await managedProcessState(identity, this.processIdentity)
        input.assert()
        if (
          this.closed ||
          profiles.get(this.key) !== profile ||
          r.status.state !== 'failed' ||
          resourceRevision !== managedRevision(input.store, r, input.revision, input.integrity)
        )
          throw rpcError('CAPABILITY_DENIED')
        if (identityState === 'alive' && !cleanupConfirmed)
          throw rpcError('CAPABILITY_DENIED', { reason: 'MANAGED_PROCESS_ALIVE' })
        return {
          input: {},
          resourceRevision,
          presentation: {
            resource: r.id,
            ownerPackage: input.packageId,
            generation: input.revision,
            lastKnownIdentity: identity,
            ...managedMarkerBinding(input.store, r.id),
            identityState,
            ...(cleanupConfirmed ? { cleanupConfirmed: true } : {}),
            confirmation: cleanupConfirmed
              ? 'Resource cleanup confirmed / 已确认资源清理完成。 Unknown operation outcomes remain unknown; no device motion is replayed.'
              : 'Confirm and recover / 确认并恢复: I confirm the old process is no longer running / 我确认旧进程已不再运行。 Unknown operation outcomes remain unknown; no device motion is replayed.',
          },
        }
      },
      automatic: automaticReconciliation,
    }
  }
  statuses(packageId: string) {
    return (profiles.get(this.key)?.resources ?? [])
      .filter((r) => r.packageId === packageId)
      .map((r) => ({ id: r.id, ...structuredClone(r.status) }))
  }
  async settle() {
    await profiles.get(this.key)?.draining
  }
  async close() {
    this.closed = true
    const current = profiles.get(this.key)
    if (current?.manager !== this) return current?.draining.catch(() => undefined)
    for (const r of current.resources) r.lifetime.abort('exit')
    await current.draining.catch(() => undefined)
    try {
      const results = await Promise.allSettled(current.resources.map((r) => r.stop('exit')))
      const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
      if (errors.length) throw new AggregateError(errors, 'managed shutdown unconfirmed')
    } finally {
      if (profiles.get(this.key) === current) profiles.delete(this.key)
    }
  }
}
