import {
  discoverObserverChildHead,
  isObserverOriginChild,
  readObserverOriginGap,
  revalidateObserverBirthParent,
  revalidateObserverOriginHead,
  verifyObserverBirthSource,
  verifyObserverChildBirth,
  verifyObserverOriginSource,
} from '@agnes/observability/observer'
import { jcs, type ObserverPrepared, type ObserverReceipt } from '@agnes/protocol'
import type { createObserverBackendClient } from './observer-backend-client.js'
import type { ObserverRecoveryFrom, ObserverRecoveryTarget } from './observer-continuity.js'
import type { createObserverSourceBudget } from './observer-source-budget.js'
import type { WorkerPool } from './worker-pool.js'

/** Runs only inside the authenticated original parent authority; it never acquires a cold Worker. */
export function createObserverOriginRecovery(options: {
  pool: WorkerPool
  budget: ReturnType<typeof createObserverSourceBudget>
  client: ReturnType<typeof createObserverBackendClient>
  mixed(
    id: string,
    control: ObserverPrepared | ObserverReceipt,
    signal: AbortSignal,
  ): Promise<{ sourceProof: { throughSeq: number; integrityDigest: string }; committed(): void }>
}) {
  return async (
    id: string,
    proof: { from: ObserverRecoveryFrom; target: ObserverRecoveryTarget },
    signal: AbortSignal,
  ) => {
    const owner = options.pool.businessWorker()
    if (!owner) throw Error('observerOwnerChanged')
    const current = () => options.budget.requireNested(id, owner)
    current()
    const source = options.client.readOwned(owner)
    // Private row fields come from the original read, never from the four request scalars.
    const phase = async (
      origin: { seq: number; data: { childSessionId: string; creationId: string } },
      originDigest: string,
    ) => {
      const { childSessionId, creationId } = origin.data
      current()
      const value = await options.client.backend(
        id,
        'origin.child',
        {
          version: 2,
          childSessionId,
          creationId,
          originSeq: origin.seq,
          originDigest: originDigest,
        },
        signal,
        owner,
      )
      current()
      if (
        !isObserverOriginChild(value) ||
        value.version !== 2 ||
        value.originSeq !== origin.seq ||
        value.originDigest !== originDigest ||
        value.parentSessionId !== id ||
        value.childSessionId !== childSessionId ||
        value.creationId !== creationId
      )
        throw Error('observerOriginRepairRequired')
      return value
    }
    const used = new Set<Awaited<ReturnType<typeof options.mixed>>>()
    const mixed = async (event: Readonly<import('@agnes/protocol').EventEnvelope>) => {
      current()
      const metadata = await options.mixed(id, event.data as ObserverPrepared | ObserverReceipt, signal)
      if (!used.has(metadata) && used.size >= 2) throw Error('observerMixedProofUnavailable')
      used.add(metadata)
      current()
    }
    const seal = proof.from.originSeal
    let birthProof: Awaited<ReturnType<typeof verifyObserverBirthSource>> | undefined
    if (!seal) {
      current()
      const original = await options.client.backend(
        id,
        'origin.child',
        { version: 3, kind: 'own-birth' },
        signal,
        owner,
      )
      current()
      if (
        !isObserverOriginChild(original) ||
        original.version !== 3 ||
        original.sessionId !== id ||
        !original.record
      )
        throw Error('observerBirthMismatch')
      birthProof = await verifyObserverBirthSource(source, id, proof.target.seq, original.record, signal)
      current()
      if (birthProof.streamId !== proof.target.streamId) throw Error('observerBirthMismatch')
    }
    const baseline = seal
      ? {
          throughSeq: seal.coveredSeq,
          integrityDigest: seal.integrityDigest,
          policyRevision: seal.policyRevision,
        }
      : birthProof?.prefix
    if (!baseline) throw Error('observerBirthMismatch')
    let after = baseline.throughSeq
    let gap = await readObserverOriginGap(
      source,
      id,
      proof.target.seq,
      proof.from,
      after,
      signal,
      mixed,
      baseline,
    )
    while (gap.origin) {
      current()
      if (
        gap.integrityDigest !== proof.target.integrityDigest ||
        gap.policyRevision !== proof.target.policyRevision
      )
        throw Error('observerSourceMismatch')
      const origin = gap.origin
      const originDigest = await verifyObserverOriginSource(source, id, proof.target.seq, gap, origin, signal)
      const before = await phase(origin, originDigest)
      if (before.record && before.record.boundarySeq >= origin.seq)
        throw Error('observerOriginRepairRequired')
      const childHead = await discoverObserverChildHead(source, origin.data.childSessionId, signal)
      const ownBirth =
        childHead !== undefined &&
        childHead > 0 &&
        (await verifyObserverChildBirth(source, id, origin, childHead, signal, before.record ?? undefined))
      if (ownBirth ? !before.record : before.record?.creationPhase === 'committed')
        throw Error('observerOriginRepairRequired')
      if (jcs(await phase(origin, originDigest)) !== jcs(before)) throw Error('observerOriginRepairRequired')
      await revalidateObserverOriginHead(source, id, proof.target.seq, proof.target.integrityDigest, signal)
      current()
      after = origin.seq
      gap = await readObserverOriginGap(
        source,
        id,
        proof.target.seq,
        proof.from,
        after,
        signal,
        mixed,
        baseline,
      )
    }
    if (
      gap.integrityDigest !== proof.target.integrityDigest ||
      gap.policyRevision !== proof.target.policyRevision
    )
      throw Error('observerSourceMismatch')
    for (const metadata of used) {
      if (metadata.sourceProof.throughSeq > proof.target.seq) throw Error('observerSourceMismatch')
      await revalidateObserverOriginHead(
        source,
        id,
        metadata.sourceProof.throughSeq,
        metadata.sourceProof.integrityDigest,
        signal,
      )
      current()
    }
    if (birthProof) await revalidateObserverBirthParent(source, birthProof, signal)
    let marked = false
    return () => {
      if (marked) return
      marked = true
      for (const metadata of used) metadata.committed()
    }
  }
}

export type ExistingObserverSession = (
  id: string,
  owner: import('./observer-source-budget.js').ObserverWorkerOwner,
  signal: AbortSignal,
) => Promise<import('./remote-session.js').RemoteSession | undefined>
/** Discovery never invokes the ordinary cold resolver or follows a replacement Worker. */
export function createObserverOriginDiscovery(options: {
  pool: WorkerPool
  budget: ReturnType<typeof createObserverSourceBudget>
  signal: AbortSignal
  existingSession?: ExistingObserverSession
  /**
   * A live child operated through its parent has no session of its own to reconcile on; its explicit
   * owner commands already ran through the parent with its exact target. True only while the Host confirms
   * (A1, captured Worker) the same live child the operator entry names; nothing is opened for it.
   */
  operatedChild?(id: string, signal: AbortSignal): Promise<boolean>
}) {
  return async (id: string, _head: number, caller: AbortSignal) => {
    const owner = options.pool.businessWorker(),
      existing = options.existingSession
    if (!owner || !existing) throw Error('observerSourceUnsupported')
    const signal = AbortSignal.any([options.signal, caller])
    const current = () => {
      const live = options.pool.businessWorker()
      if (live?.link !== owner.link || live.generation !== owner.generation)
        throw Error('observerOwnerChanged')
      signal.throwIfAborted()
    }
    return options.budget.authority(
      id,
      signal,
      async () => {
        current()
        const remote = await existing(id, owner, signal)
        current()
        if (!remote && (await options.operatedChild?.(id, signal))) return
        if (!remote || remote.generation !== owner.generation) throw Error('observerSourceUnsupported')
        const exited =
          typeof options.pool.waitForGenerationExit === 'function'
            ? options.pool.waitForGenerationExit('@shared', owner.generation)
            : new Promise<boolean>(() => {})
        let original: { drained: Promise<void> } | undefined,
          replied = false
        try {
          await remote.observerCommand(
            'reconcileLocal',
            {},
            { kind: 'local' },
            signal,
            (_runId, execution) => {
              current()
              if (original) throw Error('observerSourceUnsupported')
              original = execution
              void execution.drained.then(() => {
                replied = true
              })
            },
          )
          if (!original) throw Error('observerSourceUnsupported')
          await original.drained
          current()
        } catch (error) {
          if (original && !replied)
            await Promise.race([
              original.drained,
              exited.then(async (done) => {
                if (done !== true) await new Promise<void>(() => {})
              }),
            ])
          throw error
        } finally {
          if (original && replied) await original.drained
        }
      },
      owner,
    )
  }
}
