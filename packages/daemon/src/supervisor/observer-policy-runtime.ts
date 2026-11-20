import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import {
  administerObservability,
  observabilityDestinationKey,
  validateObservability,
} from '@agnes/observability'
import type { ObserverReadPort } from '@agnes/observability/contract'
import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import { observerPolicyObserving } from '@agnes/system-node/observer-policy-current'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import type { createObserverContinuity } from './observer-continuity.js'
import { recoverOtlpPolicy } from './observer-otlp-recovery.js'
import {
  createObserverPolicyLegacyAdapter,
  createObserverPolicyOwner,
  reconcileObserverTelemetryOverride,
} from './observer-policy.js'
import type { createObserverPolicyPhysicalStorage } from './observer-policy-checkpoint.js'
import type {
  ObserverOwnerAdminPort,
  ObserverPolicyChannel,
  ObserverPolicyDocument,
  ObserverPolicyHead,
} from './observer-policy-contract.js'
import { createObserverPolicyInventory } from './observer-policy-inventory.js'
import { telemetryOverrideRetries } from './observer-policy-overrides.js'
import { type ObserverPolicyRecoveryHead, observerUsageRouteDigest } from './observer-policy-recovery.js'
import { createPolicySessions } from './observer-policy-runtime-sessions.js'
import * as trajectory from './observer-trajectory-policy.js'
import type { RemoteSession } from './remote-session.js'
import type { WorkerPool } from './worker-pool.js'

type Authorize = (context: unknown, write: boolean, sessionId?: string) => Promise<{ readOnly: boolean }>
export type RuntimeGrantActive = {
  grant: ObserverGrant
  hostIncarnation: string
  namespace: string
  route: string
  generation: string
  credential: unknown
  principal: string
}
const channels = ['otlp', 'usage', 'trajectory'] as const
/** Actual home owner. Endpoint guards and live Host actor authorization remain their owning ports. */
export type RuntimeOptions = {
  state: AssemblyBase & StoresState
  otlp?: import('./observer-otlp-policy.js').ObserverOtlpPolicyPort
  trajectory?: trajectory.ObserverTrajectoryPort
  pool: WorkerPool
  signal: AbortSignal
  read: ObserverReadPort
  storage: ReturnType<typeof createObserverPolicyPhysicalStorage>
  continuity: ReturnType<typeof createObserverContinuity>
  inspectContinuity(
    id: string,
    signal: AbortSignal,
  ): ReturnType<ReturnType<typeof createObserverContinuity>['inspect']>
  head(
    id: string,
    signal: AbortSignal,
    owner: NonNullable<ReturnType<WorkerPool['businessWorker']>>,
  ): Promise<ObserverPolicyRecoveryHead>
  session(id: string, signal: AbortSignal): Promise<RemoteSession>
  withSourceBudget<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T>
  fence(channels: readonly ObserverPolicyChannel[], sessionId?: string): void
  notify(id: string): void
  /** After every owner policy operation settles, so the home owner can start or drain its tick. */
  changed?(): void
}
export type RuntimeLive = {
  policy?: ObserverPolicyDocument | undefined
  policyHead?: ObserverPolicyHead | undefined
  sequence: number
  overrideEpoch: number
  ack?:
    | { worker: NonNullable<ReturnType<WorkerPool['businessWorker']>>; host: string; sequence: number }
    | undefined
  exitOwner?: NonNullable<ReturnType<WorkerPool['businessWorker']>> | undefined
  exitProof?: Promise<boolean> | undefined
  ownerCommand?:
    | {
        kind: 'policy' | 'localRebuild'
        recheck: () => Promise<{ readOnly: boolean }>
        id: string
        operation: string
        runId: string
        inputDigest: string
        namespace: string | undefined
        revision: number | undefined
        credential: string
        generation: number
        link: object
        host: string
        epoch: number
      }
    | undefined
}
export type RuntimeActive = Map<string, RuntimeGrantActive>
export type RuntimeSource = Map<string, { generation: number; state: string }>
export function createObserverPolicyRuntime(options: RuntimeOptions) {
  const { state, pool, signal, storage } = options
  const globalDenied = new Set<ObserverPolicyChannel>(),
    localDenied = new Map<string, Set<ObserverPolicyChannel>>()
  const live: RuntimeLive = { sequence: 0, overrideEpoch: 0 }
  const denied = (id: string, channel: ObserverPolicyChannel) =>
    globalDenied.has(channel) || localDenied.get(id)?.has(channel) === true
  const unfence = (affected: readonly ObserverPolicyChannel[], id?: string) => {
    const scope = id ? localDenied.get(id) : globalDenied
    for (const channel of affected) scope?.delete(channel)
    if (id && !scope?.size) localDenied.delete(id)
  }
  const access = new AsyncLocalStorage<Authorize>(),
    active = new Map<string, RuntimeGrantActive>(),
    otlpActive = new Map<string, RuntimeGrantActive>(),
    trajectoryActive = new Map<string, RuntimeGrantActive>()
  const source = new Map<string, { generation: number; state: string }>()
  const receiver = state.o.observerUsageReceiver,
    route = receiver ? jcs(receiver.destination) : '',
    routeGeneration = receiver?.generation
  const override = process.env.AGH_TELEMETRY_DISABLED
  const disabled = override === '1' || override === 'true',
    invalidOverride = !!override && !disabled
  if (invalidOverride) throw Error('AGH_TELEMETRY_DISABLED must be 1, true, or empty')
  const authorize: Authorize = (context, write, id) => {
    const guard = access.getStore()
    if (!guard) throw Error('observerAuthorityDenied')
    return guard(context, write, id)
  }
  /** Resolves to the stored policy's identity while no settled policy of this binding exists. */
  const refresh = async (): Promise<string | undefined> => {
    try {
      const metadata = await storage.metadata(),
        stored = await storage.store.read()
      if (stored.head?.phase === 'settled' && stored.policy?.bindingId === metadata.bindingId) {
        live.policy = stored.policy
        live.policyHead = stored.head
        return undefined
      }
      if (
        !live.policy ||
        metadata.bindingId !== live.policy.bindingId ||
        !storage.isCurrent(live.policy, 'usage', live.policyHead)
      ) {
        live.policy = undefined
        live.policyHead = undefined
      }
      return JSON.stringify([metadata, stored.head ?? null, stored.policy?.bindingId ?? null])
    } catch {
      live.policy = undefined
      return undefined
    }
  }
  const approved = (id: string, channel: 'usage' | 'trajectory' = 'usage') =>
    !!receiver &&
    receiver.contractVersion === 'agh-observer-ingest/1' &&
    receiver.generation === routeGeneration &&
    jcs(receiver.destination) === route &&
    receiver.destination.id === id &&
    receiver.destination.channels.includes(channel) &&
    new URL(receiver.destination.origin).protocol === 'https:'
  const current = (id: string, channel: ObserverPolicyChannel, ready = true) => {
    const value = (channel === 'otlp' ? otlpActive : channel === 'usage' ? active : trajectoryActive).get(id),
      selected = live.policy?.channels[channel],
      configuration = options.otlp?.configuration()
    if (
      !value ||
      !live.policy ||
      !storage.isCurrent(live.policy, channel, live.policyHead) ||
      !selected?.enabled ||
      (channel !== 'otlp' && disabled) ||
      invalidOverride ||
      live.policy.policyNamespaceId !== value.namespace ||
      value.grant.policyRevision > live.policy.revision ||
      value.grant.policyRevision < live.policy.minimumGrantRevisionByChannel[channel] ||
      selected.destinationId !== value.grant.destinationId ||
      selected.configurationDigest !==
        (channel === 'otlp' ? configuration?.configurationDigest : observerUsageRouteDigest(receiver)) ||
      live.ack?.host !== value.hostIncarnation ||
      (channel === 'otlp'
        ? !configuration ||
          configuration.destinationId !== value.grant.destinationId ||
          (ready && options.otlp?.current(id, value.grant) !== true)
        : !approved(value.grant.destinationId, channel) || receiver?.current(id, value.grant) !== true) ||
      value.generation !==
        `${state.lock.owner.generation}:${pool.businessWorker()?.generation ?? 'closed'}` ||
      state.sessionOwnership.resolve(id)?.principalId !== value.principal
    )
      return undefined
    return structuredClone(value.grant)
  }
  const credential = (context: unknown) => {
    const conn = (context as { conn?: { credential?: unknown; principalId?: string } })?.conn
    if (!conn?.credential || typeof conn.principalId !== 'string') throw Error('observerAuthorityDenied')
    return { credential: conn.credential, principal: conn.principalId }
  }
  const fence = (affected: readonly ObserverPolicyChannel[], id?: string) => {
    options.fence(affected, id)
    if (live.ownerCommand && (!id || live.ownerCommand.id === id)) live.overrideEpoch++
    if (id && !localDenied.has(id) && localDenied.size >= 1024) throw Error('observerFenceUnavailable')
    const scope = id ? (localDenied.get(id) ?? new Set<ObserverPolicyChannel>()) : globalDenied
    for (const channel of affected) scope.add(channel)
    if (id) localDenied.set(id, scope)
    if (affected.includes('otlp')) {
      options.otlp?.fence(id)
      for (const key of otlpActive.keys()) if (!id || key === id) otlpActive.delete(key)
    }
    if (affected.includes('usage')) for (const key of active.keys()) if (!id || key === id) active.delete(key)
    for (const key of trajectoryActive.keys())
      if (affected.includes('trajectory') && (!id || key === id)) trajectoryActive.delete(key)
  }
  if (disabled) fence(['usage', 'trajectory'])
  const fenceAcknowledged = createPolicyFenceAcknowledger(options, live)
  const barrier = async () => {
    const worker = pool.businessWorker()
    if (
      !live.ack ||
      !worker ||
      worker.link !== live.ack.worker.link ||
      worker.generation !== live.ack.worker.generation
    )
      throw Error('observerInventoryIncomplete')
    return `${state.lock.owner.generation}:${worker.generation}:${live.ack.host}:${live.ack.sequence}`
  }
  const inventory = createObserverPolicyInventory({
    read: options.read,
    signal,
    admit: async () => {
      await storage.admit()
    },
    binding: async () => (await storage.metadata()).bindingId,
    barrier,
  })
  const command = createPolicyCommand(options, live, credential, fence, access)
  const owner = createObserverPolicyOwner({
    store: storage.store,
    metadata: storage.metadata,
    inventory: inventory.port,
    authorize,
    fence,
    fenceAcknowledged,
    telemetryDisabled: disabled || invalidOverride,
    destination: trajectory.observerPolicyDestination(options, receiver, approved),
    offered: trajectory.observerTrajectoryOffer(receiver, approved),
    ...(options.trajectory ? { trajectoryEnrollment: options.trajectory.enroll } : {}),
    session: createPolicySessions({
      options,
      live,
      active,
      otlpActive,
      trajectoryActive,
      source,
      receiver,
      route,
      approved,
      current,
      credential,
      command,
      commandGuard: (context, id) => authorize(context, true, id),
    }),
  })
  const legacy = createObserverPolicyLegacyAdapter(owner, {
    read: () => administerObservability({}, state.ownerHome),
    save: async (settings) => {
      const result = await administerObservability({ settings }, state.ownerHome)
      if (settings.enabled) await options.otlp?.prepareConfiguration()
      return result
    },
    probe: async () => {
      throw Error('observerPolicyUnavailable')
    },
    describe: async (settings) => {
      const normalized = validateObservability(settings)
      return {
        configurationDigest: sha256Hex(jcs(normalized)),
        destinationId: observabilityDestinationKey(normalized),
      }
    },
  })
  return createPolicyRuntimePorts({
    options,
    live,
    active,
    otlpActive,
    trajectoryActive,
    source,
    disabled,
    invalidOverride,
    approved,
    current,
    authorize,
    refresh,
    access,
    legacy,
    owner,
    inventory,
    denied,
    unfence,
    fence,
    fenceAcknowledged,
    command,
  })
}

function createPolicyCommand(
  options: RuntimeOptions,
  live: RuntimeLive,
  credential: (context: unknown) => { credential: unknown; principal: string },
  fence: (channels: readonly ObserverPolicyChannel[], id?: string) => void,
  access: AsyncLocalStorage<Authorize>,
) {
  const { pool, signal } = options
  return async (
    id: string,
    operation: Parameters<RemoteSession['observerCommand']>[0],
    input: unknown,
    context: unknown,
    local = false,
  ) => {
    if (local && operation !== 'rebuildLocal') throw Error('observerAuthorityDenied')
    const guard = access.getStore()
    if (!guard) throw Error('observerAuthorityDenied')
    const recheck = () => guard(context, true, id)
    if ((await recheck()).readOnly) throw Error('E_ADMIN_READ_ONLY')
    const value = credential(context)
    return options.withSourceBudget(id, signal, async (caller) => {
      if (live.ownerCommand !== undefined || (!local && !live.policy) || !live.ack)
        throw Error('observerAuthorityDenied')
      const selected = live.policy,
        acknowledged = live.ack
      let originalDrain: Promise<void> | undefined, originalExit: Promise<boolean> | undefined
      try {
        return await (await options.session(id, caller)).observerCommand(
          operation,
          input,
          value.credential,
          caller,
          (runId, execution) => {
            const worker = pool.businessWorker()
            if (
              !worker ||
              worker.link !== acknowledged.worker.link ||
              worker.generation !== acknowledged.worker.generation
            )
              throw Error('observerOwnerChanged')
            originalDrain = execution.drained
            if (live.exitOwner?.link !== worker.link || live.exitOwner.generation !== worker.generation) {
              live.exitOwner = worker
              live.exitProof = pool.waitForGenerationExit('@shared', worker.generation)
            }
            originalExit = live.exitProof
            live.ownerCommand = {
              kind: local ? 'localRebuild' : 'policy',
              recheck,
              id,
              operation,
              runId,
              inputDigest: sha256Hex(jcs(input)),
              namespace: selected?.policyNamespaceId,
              revision: selected?.revision,
              credential: jcs(value.credential),
              generation: worker.generation,
              link: worker.link,
              host: acknowledged.host,
              epoch: live.overrideEpoch,
            }
          },
        )
      } catch (error) {
        // Unknown outward completion removes permission immediately; it grants no drain credit.
        fence(channels, id)
        throw error
      } finally {
        if (originalDrain && originalExit) {
          await Promise.race([
            originalDrain,
            originalExit.then((proven) => (proven ? undefined : new Promise<void>(() => {}))),
          ])
        }
        live.ownerCommand = undefined
      }
    })
  }
}

function createPolicyFenceAcknowledger(options: RuntimeOptions, live: RuntimeLive) {
  const { state, pool } = options
  return async (affected: readonly ObserverPolicyChannel[], id?: string) => {
    try {
      await pool.acquireSharedWorker()
      const worker = pool.businessWorker()
      if (!worker || !Number.isSafeInteger(live.sequence + 1)) throw Error('observerFenceUnavailable')
      const nonce = randomBytes(32).toString('hex'),
        next = ++live.sequence
      const command = () =>
        worker.link.command('observer.policy', {
          version: 1,
          ownerGeneration: String(state.lock.owner.generation),
          workerGeneration: worker.generation,
          nonce,
          sequence: next,
          policyNamespaceId: live.policy?.policyNamespaceId ?? null,
          policyRevision: live.policy?.revision ?? null,
          channels: [...affected],
          ...(id ? { sessionId: id } : {}),
        })
      const result = (await (options.otlp ? options.otlp.priority(command) : command())) as Record<
        string,
        unknown
      >
      const actual = pool.businessWorker()
      if (
        actual?.link !== worker.link ||
        actual.generation !== worker.generation ||
        result.nonce !== nonce ||
        result.sequence !== next ||
        result.workerGeneration !== worker.generation ||
        result.ownerGeneration !== String(state.lock.owner.generation) ||
        typeof result.hostIncarnation !== 'string' ||
        !/^[a-f0-9]{64}$/.test(result.hostIncarnation) ||
        (live.ack?.worker.link === worker.link &&
          live.ack.worker.generation === worker.generation &&
          live.ack.host !== result.hostIncarnation)
      )
        throw Error('observerFenceUnavailable')
      live.ack = { worker, host: result.hostIncarnation, sequence: next }
    } catch {
      throw Error('observerFenceUnavailable')
    }
  }
}

type PortsContext = {
  command: ReturnType<typeof createPolicyCommand>
  options: RuntimeOptions
  live: RuntimeLive
  active: RuntimeActive
  otlpActive: RuntimeActive
  trajectoryActive: RuntimeActive
  source: RuntimeSource
  disabled: boolean
  invalidOverride: boolean
  approved(id: string, channel?: 'usage' | 'trajectory'): boolean
  current(id: string, channel: ObserverPolicyChannel, ready?: boolean): ObserverGrant | undefined
  authorize: Authorize
  refresh(): Promise<string | undefined>
  access: AsyncLocalStorage<Authorize>
  legacy: ReturnType<typeof createObserverPolicyLegacyAdapter>
  owner: ObserverOwnerAdminPort
  inventory: ReturnType<typeof createObserverPolicyInventory>
  denied(id: string, channel: ObserverPolicyChannel): boolean
  fence: (channels: readonly ObserverPolicyChannel[], id?: string) => void
  fenceAcknowledged: ReturnType<typeof createPolicyFenceAcknowledger>
  unfence(channels: readonly ObserverPolicyChannel[], id?: string): void
}
function createPolicyRuntimePorts(ctx: PortsContext) {
  const {
    options,
    live,
    active,
    trajectoryActive,
    source,
    disabled,
    invalidOverride,
    current,
    authorize,
    refresh,
    access,
    legacy,
    owner,
    inventory,
    unfence,
    fence,
    fenceAcknowledged,
    denied,
    command: ownerCommand,
  } = ctx
  const { state, signal, storage } = options
  const pending = new Set<Promise<unknown>>()
  const run = createPolicyAdminRun(access, refresh, pending, () => options.changed?.())
  let readOnly: (() => Promise<boolean>) | undefined,
    overrideSettled = !disabled
  const retries = telemetryOverrideRetries()
  const backgroundContext = Object.freeze({ ownerGeneration: state.lock.owner.generation })
  const backgroundGuard: Authorize = async (context) => {
    signal.throwIfAborted()
    if (context !== backgroundContext || !readOnly) throw Error('observerAuthorityDenied')
    return { readOnly: await readOnly() }
  }
  return {
    installConfigurationReadOnly(port: () => Promise<boolean>) {
      if (readOnly) throw Error('observerAuthorityDenied')
      readOnly = port
    },
    async prepare() {
      const unsettled = await refresh()
      // A repeat refused for the same unknown policy would only re-read the package list.
      if (overrideSettled || !retries.due(unsettled)) return
      try {
        await run(backgroundGuard, () =>
          reconcileObserverTelemetryOverride(owner, backgroundContext, async () => {
            await refresh()
            if (!live.policy || !storage.isCurrent(live.policy, 'usage', live.policyHead))
              throw Error('observerPolicyUnknown')
            await fenceAcknowledged(['usage', 'trajectory'])
          }),
        )
        overrideSettled = true
      } catch (error) {
        // Immediate denial remains; unknown/read-only/quota never becomes success.
        retries.refused(unsettled, error)
      }
    },
    ...createOtlpRuntimePolicy(ctx, async () => {
      if (!readOnly) throw Error('observerAuthorityDenied')
      return readOnly()
    }),
    acknowledgeCaptureFence: () => fenceAcknowledged(['otlp']),
    /** Cold policy read: true while any channel is enabled, false off, undefined unknown. */
    async observing() {
      await refresh()
      if (live.policy) return observerPolicyObserving(live.policy)
      return (await storage.store.read().catch(() => ({ head: true }))).head ? undefined : false
    },
    revision() {
      if (!live.policy) throw Error('observerPolicyUnavailable')
      return live.policy.revision
    },
    authority: {
      current,
      credential: async (id: string) => {
        const value = current(id, 'usage')
          ? active.get(id)
          : current(id, 'trajectory') && trajectoryActive.get(id)
        if (!value) throw Error('observerRequestFenced')
        return value.credential
      },
      authorizeLocalRebuild: async (
        id: string,
        raw: unknown,
        caller: AbortSignal,
        command: PrivateCommand,
      ) => {
        caller.throwIfAborted()
        const owned = exactOwnerCommand(options, live, 'localRebuild', id, raw, command)
        if (owned?.operation !== 'rebuildLocal' || !state.sessionOwnership.resolve(id)?.active)
          throw Error('observerAuthorityDenied')
        if ((await owned.recheck()).readOnly) throw Error('E_ADMIN_READ_ONLY')
      },
      policy: createRuntimePolicyAuthority(ctx),
    },
    admin(guard: Authorize) {
      const observer = Object.fromEntries(
        Object.keys(owner).map((name) => [
          name,
          (input: never, context: unknown) =>
            run(guard, async () => {
              await authorize(context, name !== 'get', (input as { sessionId?: string }).sessionId)
              if (
                ((name === 'configure' && (input as { enabled?: boolean }).enabled) || name === 'activate') &&
                !['usage', 'trajectory', ...(options.otlp ? ['otlp'] : [])].includes(
                  (input as { channel?: string }).channel ?? '',
                )
              )
                throw Error('observerSourceUnsupported')
              const result = await owner[name as keyof ObserverOwnerAdminPort](input, context)
              // With usage and trajectory both off (a default-off home) the override has nothing to deny.
              const moot = !live.policy?.channels.usage.enabled && !live.policy?.channels.trajectory.enabled
              if (!overrideSettled && !moot && name === 'get')
                return {
                  state: 'unknown' as const,
                  reason: 'observerPolicyUnknown' as const,
                  readOnly: result.readOnly,
                  telemetryDisabled: true,
                  restartRequired: false,
                }

              if (name === 'enrollPolicy') unfence(channels)
              else if (name !== 'get')
                unfence(
                  name === 'enrollContinuation'
                    ? channels
                    : [(input as { channel: ObserverPolicyChannel }).channel],
                  (input as { sessionId?: string }).sessionId,
                )
              return result
            }),
        ]),
      ) as unknown as ObserverOwnerAdminPort
      return {
        observer,
        rebuildLocal: (id: string, context: unknown) =>
          run(guard, async () => {
            if ((await authorize(context, true, id)).readOnly) throw Error('E_ADMIN_READ_ONLY')
            fence(channels, id)
            await fenceAcknowledged(channels, id)
            await ownerCommand(id, 'rebuildLocal', {}, context, true)
            unfence(channels, id)
          }),
        observability: (input: Parameters<typeof legacy>[0], context: unknown) =>
          run(guard, async () => {
            await authorize(context, !!(input.settings || input.test))
            if ((input.settings?.enabled || input.test) && !options.otlp)
              throw Error('observerPolicyUnavailable')
            if (input.settings) {
              try {
                await storage.metadata()
              } catch {
                fence(['otlp'])
                await fenceAcknowledged(['otlp'])
                throw Error('observerBindingUnsafe')
              }
            }
            const result = await legacy(input, context)
            if (input.settings) unfence(['otlp'])
            return result
          }),
      }
    },
    sourceReady: trajectory.createObserverSourceRecovery({
      options,
      live,
      active,
      trajectoryActive,
      source,
      disabled,
      invalidOverride,
      denied,
      fenceAcknowledged,
    }),
    ownerChanged() {
      live.overrideEpoch++
      active.clear()
      trajectoryActive.clear()
      // Retained metadata is generation-stale and cannot publish until the manager proves its old reset receipt.
      options.otlp?.ownerChanged()
      source.clear()
      live.ack = undefined
    },
    async close() {
      await Promise.allSettled([...pending])
      await inventory.close()
    },
  }
}

type PrivateCommand = { operation: string; inputDigest: string; runId?: string; hostIncarnation?: string }
function exactOwnerCommand(
  options: RuntimeOptions,
  live: RuntimeLive,
  kind: 'policy' | 'localRebuild',
  id: string,
  raw: unknown,
  command?: PrivateCommand,
) {
  const owned = live.ownerCommand,
    worker = options.pool.businessWorker()
  if (
    !owned ||
    owned.kind !== kind ||
    owned.id !== id ||
    owned.operation !== command?.operation ||
    owned.runId !== command.runId ||
    owned.inputDigest !== command.inputDigest ||
    owned.credential !== jcs(raw) ||
    owned.generation !== worker?.generation ||
    owned.link !== worker?.link ||
    owned.host !== command.hostIncarnation ||
    owned.epoch !== live.overrideEpoch ||
    (kind === 'policy' &&
      (owned.namespace !== live.policy?.policyNamespaceId || owned.revision !== live.policy?.revision))
  )
    return undefined
  return owned
}

export type RuntimeCommand = ReturnType<typeof createPolicyCommand>

function createOtlpRuntimePolicy(ctx: PortsContext, readOnly: () => Promise<boolean>) {
  const { options, live, otlpActive, current, invalidOverride, denied, fenceAcknowledged } = ctx
  const { signal } = options
  return {
    recoverOtlp: (id: string, grant: ObserverGrant, actorDigest: string) =>
      recoverOtlpPolicy(
        {
          options,
          live,
          active: otlpActive,
          readOnly,
          denied: (id) => invalidOverride || denied(id, 'otlp'),
          acknowledge: () => fenceAcknowledged(['otlp']),
        },
        id,
        grant,
        actorDigest,
      ),
    otlpCandidate(id: string) {
      const grant = current(id, 'otlp', false),
        value = otlpActive.get(id)
      if (!grant || !value || !live.policy || !live.ack) return
      return {
        grant,
        policy: structuredClone(live.policy),
        worker: live.ack.worker,
        host: live.ack.host,
        credential: value.credential,
        principal: value.principal,
      }
    },
    async authorizeOtlp(id: string, descriptor: import('@agnes/worker-runtime').OtlpScopeDescriptor) {
      signal.throwIfAborted()
      const grant = current(id, 'otlp'),
        value = otlpActive.get(id),
        policy = live.policy
      const configuration = options.otlp?.configuration()
      if (
        !grant ||
        !value ||
        !policy ||
        !configuration ||
        jcs(grant) !== jcs(descriptor.grant) ||
        descriptor.sessionId !== id ||
        descriptor.policyNamespaceId !== policy.policyNamespaceId ||
        descriptor.routeGeneration !== policy.channels.otlp.routeGeneration ||
        descriptor.destinationKey !== configuration.destinationId ||
        descriptor.configurationDigest !== configuration.configurationDigest ||
        descriptor.contentDigest !== configuration.contentDigest
      )
        throw Error('observerRequestFenced')
      return value.credential
    },
  }
}

function createPolicyAdminRun(
  access: AsyncLocalStorage<Authorize>,
  refresh: () => Promise<unknown>,
  pending: Set<Promise<unknown>>,
  changed: () => void,
) {
  return <T>(guard: Authorize, work: () => Promise<T>) => {
    const operation = access.run(guard, async () => {
      await refresh()
      try {
        return await work()
      } finally {
        await refresh()
        changed()
      }
    })
    pending.add(operation)
    void operation.finally(() => pending.delete(operation)).catch(() => undefined)
    return operation
  }
}

function createRuntimePolicyAuthority(ctx: PortsContext) {
  const { options, live, denied, disabled, invalidOverride, approved } = ctx
  const { state, storage } = options
  return async (
    id: string,
    raw: unknown,
    caller: AbortSignal,
    command?: { operation: string; inputDigest: string; runId?: string; hostIncarnation?: string },
  ) => {
    caller.throwIfAborted()
    const owned = exactOwnerCommand(options, live, 'policy', id, raw, command)
    if (owned && (await owned.recheck()).readOnly) throw Error('E_ADMIN_READ_ONLY')
    if (
      (live.ownerCommand && !owned) ||
      !live.policy ||
      (!owned && channels.every((channel) => denied(id, channel))) ||
      !storage.isCurrent(live.policy, 'usage', live.policyHead) ||
      !(raw as { kind?: string })?.kind ||
      !state.sessionOwnership.resolve(id)?.active
    )
      throw Error('observerPolicyUnavailable')
    return {
      revision: live.policy.revision,
      policyNamespaceId: live.policy.policyNamespaceId,
      minimumGrantRevisionByChannel: { ...live.policy.minimumGrantRevisionByChannel },
      telemetryDisabled: disabled || invalidOverride,
      destinations: [
        ...((owned || !denied(id, 'otlp')) &&
        live.policy.channels.otlp.enabled &&
        options.otlp?.configuration()?.destinationId === live.policy.channels.otlp.destinationId &&
        options.otlp?.configuration()?.configurationDigest === live.policy.channels.otlp.configurationDigest
          ? [{ channel: 'otlp' as const, destinationId: live.policy.channels.otlp.destinationId! }]
          : []),
        ...(['usage', 'trajectory'] as const).flatMap((channel) => {
          const selected = live.policy!.channels[channel]
          return (owned || !denied(id, channel)) &&
            !disabled &&
            !invalidOverride &&
            selected.enabled &&
            selected.destinationId &&
            selected.configurationDigest ===
              observerUsageRouteDigest(options.state.o.observerUsageReceiver) &&
            approved(selected.destinationId, channel)
            ? [{ channel, destinationId: selected.destinationId }]
            : []
        }),
      ],
    }
  }
}
