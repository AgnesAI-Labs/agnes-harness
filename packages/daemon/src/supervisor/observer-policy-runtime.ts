import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import {
  administerObservability,
  observabilityDestinationKey,
  validateObservability,
} from '@agnes/observability'
import type { ObserverReadPort } from '@agnes/observability/contract'
import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import type { createObserverContinuity } from './observer-continuity.js'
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
import {
  createObserverPolicySourceRecovery,
  type ObserverPolicyRecoveryHead,
  observerUsageRouteDigest,
} from './observer-policy-recovery.js'
import { createPolicySessions } from './observer-policy-runtime-sessions.js'
import type { RemoteSession } from './remote-session.js'
import type { WorkerPool } from './worker-pool.js'

type Authorize = (context: unknown, write: boolean, sessionId?: string) => Promise<{ readOnly: boolean }>
type Active = {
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
export type RuntimeActive = Map<string, Active>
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
    active = new Map<string, Active>()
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
  const refresh = async () => {
    try {
      const metadata = await storage.metadata(),
        stored = await storage.store.read()
      if (stored.head?.phase === 'settled' && stored.policy?.bindingId === metadata.bindingId) {
        live.policy = stored.policy
        live.policyHead = stored.head
      } else if (
        !live.policy ||
        metadata.bindingId !== live.policy.bindingId ||
        !storage.isCurrent(live.policy, 'usage', live.policyHead)
      ) {
        live.policy = undefined
        live.policyHead = undefined
      }
    } catch {
      live.policy = undefined
    }
  }
  const approved = (id: string) =>
    !!receiver &&
    receiver.contractVersion === 'agh-observer-ingest/1' &&
    receiver.generation === routeGeneration &&
    jcs(receiver.destination) === route &&
    receiver.destination.id === id &&
    receiver.destination.channels.includes('usage') &&
    new URL(receiver.destination.origin).protocol === 'https:'
  const current = (id: string, channel: ObserverPolicyChannel) => {
    const value = active.get(id),
      selected = live.policy?.channels[channel]
    if (
      !value ||
      channel !== 'usage' ||
      !live.policy ||
      !storage.isCurrent(live.policy, 'usage', live.policyHead) ||
      !selected?.enabled ||
      disabled ||
      invalidOverride ||
      live.policy.policyNamespaceId !== value.namespace ||
      value.grant.policyRevision > live.policy.revision ||
      value.grant.policyRevision < live.policy.minimumGrantRevisionByChannel[channel] ||
      selected.destinationId !== value.grant.destinationId ||
      selected.configurationDigest !== observerUsageRouteDigest(receiver) ||
      live.ack?.host !== value.hostIncarnation ||
      !approved(value.grant.destinationId) ||
      receiver?.current(id, value.grant) !== true ||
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
    if (affected.includes('usage')) for (const key of active.keys()) if (!id || key === id) active.delete(key)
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
    destination: (channel, id) => {
      const digest = observerUsageRouteDigest(receiver)
      return channel === 'usage' && receiver && approved(id) && digest
        ? {
            endpointHost: new URL(receiver.destination.origin).host,
            approved: true,
            configurationDigest: digest,
          }
        : undefined
    },
    session: createPolicySessions({
      options,
      live,
      active,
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
    save: (settings) => administerObservability({ settings }, state.ownerHome),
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
      const result = (await worker.link.command('observer.policy', {
        version: 1,
        ownerGeneration: String(state.lock.owner.generation),
        workerGeneration: worker.generation,
        nonce,
        sequence: next,
        policyNamespaceId: live.policy?.policyNamespaceId ?? null,
        policyRevision: live.policy?.revision ?? null,
        channels: [...affected],
        ...(id ? { sessionId: id } : {}),
      })) as Record<string, unknown>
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
  source: RuntimeSource
  disabled: boolean
  invalidOverride: boolean
  approved(id: string): boolean
  current(id: string, channel: ObserverPolicyChannel): ObserverGrant | undefined
  authorize: Authorize
  refresh(): Promise<void>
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
    command: ownerCommand,
  } = ctx
  const { state, signal, storage } = options
  const pending = new Set<Promise<unknown>>()
  const run = <T>(guard: Authorize, work: () => Promise<T>) => {
    const operation = access.run(guard, async () => {
      await refresh()
      try {
        return await work()
      } finally {
        await refresh()
      }
    })
    pending.add(operation)
    void operation.finally(() => pending.delete(operation)).catch(() => undefined)
    return operation
  }
  let readOnly: (() => Promise<boolean>) | undefined,
    overrideSettled = !disabled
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
      await refresh()
      if (overrideSettled) return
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
      } catch {
        /* Immediate denial remains; unknown/read-only/quota never becomes success. */
      }
    },
    revision() {
      if (!live.policy) throw Error('observerPolicyUnavailable')
      return live.policy.revision
    },
    authority: {
      current,
      credential: async (id: string) => {
        const value = active.get(id)
        if (!value || !current(id, 'usage')) throw Error('observerRequestFenced')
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
      policy: async (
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
          destinations:
            (owned || !denied(id, 'usage')) &&
            !disabled &&
            !invalidOverride &&
            live.policy.channels.usage.enabled &&
            live.policy.channels.usage.destinationId &&
            live.policy.channels.usage.configurationDigest ===
              observerUsageRouteDigest(options.state.o.observerUsageReceiver) &&
            approved(live.policy.channels.usage.destinationId)
              ? [{ channel: 'usage' as const, destinationId: live.policy.channels.usage.destinationId }]
              : [],
        }
      },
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
                (input as { channel?: string }).channel !== 'usage'
              )
                throw Error('observerSourceUnsupported')
              const result = await owner[name as keyof ObserverOwnerAdminPort](input, context)
              if (!overrideSettled && name === 'get')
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
            if (input.settings?.enabled || input.test) throw Error('observerPolicyUnavailable')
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
    sourceReady: createObserverPolicySourceRecovery({
      options,
      live,
      active,
      source,
      disabled,
      invalidOverride,
      denied,
      fenceAcknowledged,
    }),
    ownerChanged() {
      live.overrideEpoch++
      active.clear()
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
