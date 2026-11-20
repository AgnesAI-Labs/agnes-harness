import { randomBytes } from 'node:crypto'
import type { ObserverBackendCommand } from '@agnes/observability/contract'
import {
  createIngestTransport,
  createUsageHomeScheduler,
  createUsageSender,
  type UsageDeliveryOwner,
  type UsageDeliveryState,
  type UsageManifest,
  type UsageReceipt,
  type UsageRecovery,
  validateIngestAck,
} from '@agnes/observability/observer'
import { jcs, type ObserverGrant } from '@agnes/protocol'
import type { TelemetryDestination, TelemetryNetworkOptions } from '@agnes/system-node/telemetry-network'
import type { AssemblyBase, StartSupervisorOptions } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import { createObserverDeliveryClient } from './observer-delivery-capabilities.js'
import type { createObserverRequestGate } from './observer-request-gate.js'
import type { UsageDeliveryView } from './observer-usage-delivery-view.js'
import type { WorkerPool } from './worker-pool.js'

/** Trusted executable approval, never client JSON or discovery. verify attests actual service-owner
 * contract, endpoint/auth ownership, restart/conflict/180-day dedup and maintained-platform evidence. */
export type ObserverUsageReceiver = {
  destination: TelemetryDestination
  contractVersion: 'agh-observer-ingest/1'
  /** Authoritative route/auth/secret-version generation, including changes under the same secretRef.
   * verify/current must refuse if that version evidence is unavailable or stale. */
  generation: string
  verify(id: string, grant: ObserverGrant, signal: AbortSignal): Promise<boolean>
  /** Strict synchronous current route/proof/owner fence, retained through network setup. */
  current(id: string, grant: ObserverGrant): boolean
  resolveSecret: TelemetryNetworkOptions['resolveSecret']
}
type LedgerRecovery = {
  manifest?: UsageManifest
  receipt?: UsageReceipt
  cursor?: number
  sourceProof: { throughSeq: number; integrityDigest: string }
}
type Options = {
  view: UsageDeliveryView
  pool: WorkerPool
  daemonGeneration: string
  authority?: StartSupervisorOptions['observerRequestAuthority']
  receiver?: ObserverUsageReceiver
  gate: ReturnType<typeof createObserverRequestGate>
  signal: AbortSignal
  withSourceBudget<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T>
  recovery(
    id: string,
    grant: ObserverGrant,
    afterSeq: number | undefined,
    signal: AbortSignal,
  ): Promise<LedgerRecovery>
}
type ActiveDelivery = {
  sender: ReturnType<typeof createUsageSender> | undefined
  pending: Promise<void>
  again: boolean
  fenced: boolean
}
export function createObserverUsageDelivery(options: Options) {
  const receiver = options.receiver,
    authority = options.authority,
    route = receiver ? structuredClone(receiver.destination) : undefined,
    routeGeneration = receiver?.generation,
    transport =
      receiver && route
        ? createIngestTransport({ destination: route, resolveSecret: receiver.resolveSecret })
        : undefined,
    client = createObserverDeliveryClient(options.pool, options.daemonGeneration),
    scheduler = createUsageHomeScheduler(),
    lifetime = new AbortController(),
    signal = AbortSignal.any([lifetime.signal, options.signal]),
    active = new Map<string, ActiveDelivery>(),
    states = new Map<string, UsageDeliveryState>()
  const state = (id: string, value: UsageDeliveryState) => {
    const oldest = states.keys().next().value
    if (!states.has(id) && states.size >= 1024 && oldest !== undefined) states.delete(oldest)
    states.set(id, value)
  }
  const current = (id: string, grant: ObserverGrant) =>
    !!receiver &&
    !!route &&
    receiver.contractVersion === 'agh-observer-ingest/1' &&
    receiver.generation === routeGeneration &&
    jcs(receiver.destination) === jcs(route) &&
    receiver.current(id, grant) === true &&
    jcs(authority?.current(id, 'usage')) === jcs(grant)
  const ready = async (id: string, grant: ObserverGrant, caller: AbortSignal) => {
    if (
      !receiver ||
      !transport ||
      !authority ||
      !current(id, grant) ||
      (await receiver.verify(id, grant, caller)) !== true
    )
      throw Error('receiverUnverified')
    await options.view.ready(id, grant, caller)
    if (!current(id, grant)) throw Error('observerRequestFenced')
  }
  const ownerFor = (id: string): UsageDeliveryOwner => ({
    ready: (grant, caller) => ready(id, grant, caller),
    recover: (grant, caller) => recoverUsageDelivery(options, id, grant, caller),
    async prepared(grant, manifest, bodyDigest, caller) {
      await ready(id, grant, caller)
      if (!authority || !route || !routeGeneration) throw Error('receiverUnverified')
      await options.withSourceBudget(id, caller, async (abort) => {
        if (!current(id, grant)) throw Error('observerRequestFenced')
        const credential = await authority.credential(id, abort)
        await options.view.withRecoveryProof(
          id,
          grant,
          manifest,
          bodyDigest,
          undefined,
          abort,
          client,
          (checkpointDigest) =>
            client.executeOwned(
              {
                id,
                operation: 'prepare',
                grant,
                manifest,
                bodyDigest,
                checkpointDigest,
                nonce: randomBytes(32).toString('hex'),
                origin: route.origin,
                routeGeneration,
                credential,
              },
              abort,
            ),
        )
      })
    },
    async deliver(grant, manifest, body, caller) {
      await ready(id, grant, caller)
      if (!authority || !route || !routeGeneration || !transport) throw Error('receiverUnverified')
      const response = await options.gate.admit(id, grant, caller, (abort, finalFence) =>
        transport.request(manifest, body, abort, () => current(id, grant) && finalFence()),
      )
      if (response.kind !== 'receipt') return response
      if (!response.receipt.accepted.length) return { kind: 'retry' }
      await options.withSourceBudget(id, caller, async (abort) => {
        if (!current(id, grant)) throw Error('observerRequestFenced')
        const credential = await authority.credential(id, abort)
        await options.view.withRecoveryProof(
          id,
          grant,
          manifest,
          response.bodyDigest,
          response.receipt,
          abort,
          client,
          (checkpointDigest) =>
            client.executeOwned(
              {
                id,
                operation: 'acknowledge',
                grant,
                manifest,
                receipt: response.receipt,
                bodyDigest: response.bodyDigest,
                checkpointDigest,
                nonce: response.nonce,
                origin: route.origin,
                routeGeneration,
                credential,
              },
              abort,
            ),
        )
      })
      return { kind: 'committed', receipt: response.receipt }
    },
  })
  const drain = (id: string, caller = signal): Promise<void> => {
    const existing = active.get(id)
    if (existing) return existing.pending
    if (signal.aborted || active.size >= 1024) return Promise.reject(Error('usageDeliveryBusy'))
    const joined = AbortSignal.any([signal, caller]),
      entry: ActiveDelivery = {
        sender: undefined,
        pending: Promise.resolve(),
        again: false,
        fenced: false,
      }
    const run = async () => {
      do {
        entry.again = false
        // A retained wake starts a fresh iteration only after the original sender has drained.
        // Capture the current whole grant anew; the preceding sender keeps its original binding.
        const grant = authority?.current(id, 'usage')
        if (!grant || !receiver) {
          state(id, 'receiverUnverified')
          return
        }
        if (joined.aborted || entry.fenced) return
        const sender = createUsageSender({
          sessionId: id,
          store: options.view.store(id, () => grant, joined),
          owner: ownerFor(id),
          scheduler,
          state: (value) => state(id, value),
        })
        entry.sender = sender
        await sender.drain(grant, joined)
        entry.sender = undefined
      } while (entry.again && !entry.fenced && !joined.aborted)
    }
    entry.pending = run().finally(() => active.delete(id))
    active.set(id, entry)
    return entry.pending
  }
  return {
    drain,
    /** The single accepted issuer and network of this generation, shared with channel 3. */
    issuer: () => (transport ? { client, transport } : undefined),
    /** No session delivery is running: every fenced sender has settled. */
    idle: () => active.size === 0,
    status: (id: string) => states.get(id) ?? 'receiverUnverified',
    wake(id: string) {
      if (signal.aborted) return
      const entry = active.get(id)
      if (entry) {
        if (!entry.fenced) entry.again = true
        return
      }
      void drain(id).catch(() => undefined)
    },
    fenceAll() {
      for (const entry of active.values()) fenceDelivery(entry)
    },
    fence(id: string) {
      const entry = active.get(id)
      if (entry) fenceDelivery(entry)
    },
    async close() {
      lifetime.abort()
      await Promise.all(
        [...active.values()].map(async (entry) => {
          entry.fenced = true
          await entry.sender?.stop()
          await entry.pending
        }),
      )
      await client.close()
      // This owner currently owns the transport; future channels share its outer lifetime.
      await transport?.close()
    },
  }
}

/** Original ledger receipts precede journal-only recovery and newly materialized pending rows. */
async function recoverUsageDelivery(
  options: Options,
  id: string,
  grant: ObserverGrant,
  caller: AbortSignal,
): Promise<UsageRecovery> {
  const resources = await options.view.ready(id, grant, caller)
  // Ledger receipts win over disposable acceptance cache loss; every page proves source+witness.
  let afterSeq: number | undefined
  for (;;) {
    const ledger = await options.withSourceBudget(id, caller, (abort) =>
      options.recovery(id, grant, afterSeq, abort),
    )
    if (!ledger.manifest) break
    const page = await options.view.selection(id, grant, ledger.manifest, caller),
      selection = page.selection
    if (!selection) throw Error('replayWindowUnknown')
    if (ledger.receipt) {
      const receipt = validateIngestAck(ledger.manifest, ledger.receipt) as UsageReceipt
      if (
        receipt.accepted.some(
          (pair) =>
            !selection.accepted.some(
              (accepted) => accepted.recordId === pair.recordId && accepted.digest === pair.recordDigest,
            ),
        )
      )
        return { kind: 'receipt', manifest: ledger.manifest, receipt }
    } else return { kind: 'prepared', manifest: ledger.manifest }
    if (!ledger.cursor || ledger.cursor <= (afterSeq ?? 0)) throw Error('replayWindowUnknown')
    afterSeq = ledger.cursor
  }
  // Original journal-only selections precede any newly materialized pending rows.
  let cursor: string | undefined
  for (;;) {
    const page = await resources.store.preparationPage(grant, cursor)
    const selection = page.selection
    if (!selection) return { kind: 'empty' }
    cursor = page.cursor
    const pending = selection.pairs.filter(
      (pair) => !selection.accepted.some((accepted) => accepted.recordId === pair.recordId),
    )
    if (pending.length)
      return {
        kind: 'selection',
        pairs: pending,
        firstPreparedAt: page.remainingFirstPreparedAt ?? selection.firstPreparedAt,
      }
  }
}

/** Capture the current physical producer's view when the home lifetime is assembled. */
export function createHomeUsageDelivery(
  options: Omit<Options, 'daemonGeneration' | 'authority' | 'receiver' | 'recovery'> & {
    state: AssemblyBase & StoresState
    backend: ObserverBackendCommand
  },
) {
  const { state, backend, ...base } = options
  return createObserverUsageDelivery({
    ...base,
    daemonGeneration: String(state.lock.owner.generation),
    ...(state.o.observerRequestAuthority ? { authority: state.o.observerRequestAuthority } : {}),
    ...(state.o.observerUsageReceiver ? { receiver: state.o.observerUsageReceiver } : {}),
    recovery: (id, grant, afterSeq, caller) =>
      backend(
        id,
        'usage.delivery-recovery',
        { grant, ...(afterSeq === undefined ? {} : { afterSeq }) },
        caller,
      ) as ReturnType<Options['recovery']>,
  })
}

function fenceDelivery(entry: ActiveDelivery) {
  entry.fenced = true
  entry.again = false
  void entry.sender?.stop().catch(() => undefined)
}
