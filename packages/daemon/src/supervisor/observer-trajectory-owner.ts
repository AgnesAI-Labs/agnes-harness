import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ObserverReadPort } from '@agnes/observability/contract'
import {
  createUsageStorageBudget,
  openTrajectorySpool,
  type TrajectorySpool,
  type TrajectorySpoolOwner,
  type TrajectoryStored,
} from '@agnes/observability/observer'
import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import type { openObserverContinuityStore } from '@agnes/system-node'
import { readVerifiedRow } from './observer-trajectory-walk.js'

type ContinuityStore = Awaited<ReturnType<typeof openObserverContinuityStore>>
type Proof = { seq: number }
export type TrajectoryOwnerOptions = {
  home: string
  signal: AbortSignal
  physical: { metadata(): Promise<{ bindingId: string }>; openPrivate(): Promise<ContinuityStore> }
  read: ObserverReadPort
  withSourceBudget<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T>
  pin(
    id: string,
    input: { fromSeq: number; toSeq: number; reasonId: string },
    signal: AbortSignal,
  ): Promise<void>
  release(id: string, reasonId: string, signal: AbortSignal): Promise<void>
  /** The exact current whole grant and approved receiver route; never a JSON claim. */
  current(id: string, grant: ObserverGrant): boolean
  /** The session's current original projection context admits this digest at this cut. */
  context(id: string, grant: ObserverGrant, digest: string, cut: number, stored: boolean): boolean
}
const proofSeq = (value: unknown) => {
  const seq = (value as Proof | undefined)?.seq
  if (!Number.isSafeInteger(seq) || (seq as number) < 1) throw Error('trajectoryProofUnavailable')
  return seq as number
}
const control = (event: { origin?: string; trust?: string; lane?: string }) =>
  event.origin === 'system' && event.trust === 'trusted' && event.lane === 'main'

/**
 * The actual Phase 2C owner of the channel 3 spool: the outside head lives in the SAME SystemNode
 * continuity owner (expected-absent creation and expected-value CAS), and every proof is a fresh
 * verified read of the session ledger. Reconstruction after a lost catalog is not installed: it refuses.
 */
export function createTrajectorySpoolOwner(options: TrajectoryOwnerOptions) {
  const root = join(options.home, 'observability', 'trajectory')
  let opened: Promise<TrajectorySpool> | undefined
  // Fresh source verification of a staged range is retained per batch for this owner lifetime only.
  const verified = new Map<string, string>()
  const owner = (store: ContinuityStore, namespace: string, bindingDigest: string, firstEver: boolean) => {
    const value: TrajectorySpoolOwner = {
      inspect: async () => ({
        namespace,
        continuityId: store.continuityId,
        bindingDigest,
        inventory: 'complete',
        firstEver,
      }),
      read: (signal) => store.read(namespace, signal),
      createExpectedAbsent: (next, signal) => store.writeIfAbsent(namespace, JSON.parse(jcs(next)), signal),
      replaceExpected: (expected, next, signal) =>
        store.write(namespace, JSON.parse(jcs(next)), signal, JSON.parse(jcs(expected))),
      // Every retained entry of one grant starts after its cut: a finite verified lower bound.
      seekStart: async (input) => ({
        state: 'ready',
        position: input.cursor
          ? { kind: 'after', qKey: input.cursor.after }
          : { kind: 'before', fromSeq: input.grant.grantCut + 1 },
      }),
      beginReconstruction: async () => {
        throw Error('replayWindowUnknown')
      },
      async verifyStage(admission, signal) {
        const { sessionId: id, grant, target } = admission
        if (!options.current(id, grant)) throw Error('observerRequestFenced')
        if (!options.context(id, grant, admission.policyContextDigest, target.seq, false))
          throw Error('trajectoryContextChanged')
        const row = await readVerifiedRow(options.read, id, target.seq, signal)
        if (row.digest !== target.integrityDigest || target.fixedSourceDigest !== row.digest)
          throw Error('observerSourceMismatch')
        // The provider pin precedes projection or any quota failure; it is released only after the
        // durable receipt, an exact abandonment, or never.
        await options.pin(id, { fromSeq: 1, toSeq: target.seq, reasonId: admission.retentionReason }, signal)
      },
      async verifyStored(batch, signal) {
        const id = batch.sessionId
        if (!options.current(id, batch.grant)) throw Error('observerRequestFenced')
        if (!options.context(id, batch.grant, batch.policyContextDigest, batch.frame0.toSeq, true))
          throw Error('trajectoryContextChanged')
        if (verified.get(batch.frame0.batchId) === batch.frame0.sourceDigest) return
        const row = await readVerifiedRow(options.read, id, batch.frame0.toSeq, signal)
        if (row.digest !== batch.frame0.sourceDigest) throw Error('observerSourceMismatch')
        if (verified.size >= 64) verified.delete(verified.keys().next().value as string)
        verified.set(batch.frame0.batchId, row.digest)
      },
      async verifyPrepared(batch, proof, signal) {
        const { event } = await readVerifiedRow(options.read, batch.sessionId, proofSeq(proof), signal)
        if (!control(event) || event.type !== 'x/observer/prepared' || jcs(event.data) !== jcs(batch.frame0))
          throw Error('observerPreparedUnverified')
      },
      async verifyReceipt(batch, proof, signal) {
        const { event } = await readVerifiedRow(options.read, batch.sessionId, proofSeq(proof), signal)
        const data = event.data as Record<string, unknown>
        if (
          !control(event) ||
          event.type !== 'x/observer/receipt' ||
          data.channel !== 'trajectory' ||
          data.batchId !== batch.frame0.batchId ||
          data.payloadDigest !== batch.frame0.payloadDigest ||
          data.acceptedThrough !== batch.frame0.toSeq ||
          data.streamId !== batch.grant.streamId ||
          data.epoch !== batch.grant.epoch ||
          data.destinationId !== batch.grant.destinationId
        )
          throw Error('observerReceiptUnverified')
      },
      async verifyAbandonment(grant, proof, signal) {
        const seq = proofSeq(proof)
        const id = (proof as { sessionId?: unknown }).sessionId
        if (typeof id !== 'string' || seq <= grant.grantCut) throw Error('trajectoryAbandonmentUnverified')
        const { event } = await readVerifiedRow(options.read, id, seq, signal)
        const data = event.data as Record<string, unknown>
        // A revoke of this grant, or a newer grant epoch of the same stream, ended it.
        if (
          !control(event) ||
          (event.type !== 'x/observer/revoke' && event.type !== 'x/observer/grant') ||
          data.channel !== 'trajectory' ||
          data.streamId !== grant.streamId ||
          (event.type === 'x/observer/revoke' && data.destinationId !== grant.destinationId) ||
          typeof data.epoch !== 'number' ||
          data.epoch <= grant.epoch
        )
          throw Error('trajectoryAbandonmentUnverified')
      },
      releasePin: (selection, signal) =>
        options.release(selection.sessionId, selection.retentionReason, signal),
    }
    return value
  }
  const open = async (firstEver: boolean) => {
    const store = await options.physical.openPrivate()
    const { bindingId } = await options.physical.metadata()
    if (!/^[a-f0-9]{64}$/.test(bindingId)) throw Error('observerBindingUnsafe')
    const namespace = sha256Hex(jcs(['agh-trajectory-spool/1', bindingId]))
    return openTrajectorySpool({
      directory: root,
      budget: createUsageStorageBudget(),
      outsideFiles: [
        {
          account: 'trajectory-head',
          path: join(store.root, `${namespace}.json`),
          pendingDirectory: store.root,
        },
        { account: 'trajectory-registry', path: join(store.root, 'registry.json') },
      ],
      headAccount: 'trajectory-head',
      registryAccount: 'trajectory-registry',
      owner: owner(store, namespace, bindingId, firstEver),
      now: Date.now,
      signal: options.signal,
    })
  }
  const retain = (pending: Promise<TrajectorySpool>) => {
    opened = pending
    pending.catch(() => {
      if (opened === pending) opened = undefined
    })
    return pending
  }
  return {
    /**
     * First enrollment of the empty catalog, before any local trajectory grant can exist: only the
     * owner's channel-3 enable (which raises the grant floor, so no earlier grant stays valid) calls
     * it, and only a home with no channel-3 storage at all counts as first-ever.
     */
    async enroll() {
      if (opened) return void (await opened)
      await retain(open(!existsSync(root)))
    },
    /** The enrolled spool. A missing enrollment is never bootstrapped silently here. */
    spool: () => opened ?? retain(open(false)),
    async close() {
      const pending = opened
      opened = undefined
      verified.clear()
      await (await pending?.catch(() => undefined))?.close()
    },
  }
}
export type TrajectorySpoolStore = ReturnType<typeof createTrajectorySpoolOwner>
export type { TrajectoryStored }
