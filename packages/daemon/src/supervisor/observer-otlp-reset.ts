import { jcs, sha256Hex } from '@agnes/protocol'
import type { createOtlpControl } from './observer-otlp-control.js'
import { createOtlpProgress, type createOtlpRecordBudget } from './observer-otlp-progress.js'
import type { OtlpRootProof, OtlpSession } from './observer-otlp-state.js'
import type { createObserverPolicyRuntime } from './observer-policy-runtime.js'
import type { createObserverUsageOwner } from './observer-usage.js'

function refuse(): never {
  throw Error('observerOtlpResetUnproved')
}
/** A receipt belongs to the captured old open index and obligations, never merely a remembered grant. */
export function createOtlpReset(options: {
  ownerGeneration: string
  sessions: Map<string, OtlpSession>
  budget: ReturnType<typeof createOtlpRecordBudget>
  controls: ReturnType<typeof createOtlpControl>
  policy(): ReturnType<typeof createObserverPolicyRuntime>
  usage(): ReturnType<typeof createObserverUsageOwner>
  epoch(): number
  generation(): string | undefined
  root(id: string, input?: unknown): Promise<OtlpRootProof>
  /** Ends a child's OTLP session for good once its original work drains (I-1); no root call. */
  drop(id: string): Promise<void>
}) {
  return {
    async prepare() {
      for (const session of options.sessions.values()) {
        if (!session.resetOriginals) continue
        const receipt = {
          fromEpoch: session.epoch,
          fromGeneration: session.generation,
          verified: false,
          closed: false,
          consumed: false,
          originals: session.resetOriginals,
        }
        session.reset = receipt
        try {
          await session.progress.verify()
          receipt.verified = true
        } catch {
          /* Unknown old index retains all old charges. */
        }
      }
    },
    closed() {
      for (const session of options.sessions.values()) {
        const receipt = session.reset
        if (
          receipt?.verified &&
          receipt.fromGeneration === options.generation() &&
          receipt.fromEpoch === session.epoch
        )
          receipt.closed = true
      }
    },
    async recover(id: string) {
      const old = options.sessions.get(id),
        receipt = old?.reset,
        epoch = options.epoch(),
        generation = options.generation()
      // M3: a child's OTLP session never takes the recovery path; after an owner change it is dropped for
      // good once its originals drain. Every other call (each tick's sourceReady) leaves it alone.
      if (old?.child) return old.resetOriginals ? options.drop(id) : undefined
      if (
        !old ||
        !receipt?.verified ||
        !receipt.closed ||
        receipt.consumed ||
        !old.fenced ||
        receipt.fromEpoch !== old.epoch ||
        receipt.fromGeneration !== old.generation ||
        epoch !== old.epoch + 1 ||
        !generation ||
        generation === old.generation
      )
        return
      // Capture these exact old handles before awaiting; no later producer/tail lookup.
      await Promise.all(receipt.originals)
      const oldHead = old.progress.snapshot()
      if (!oldHead) refuse()
      const first = await options.root(id, {
        sourceProof: { throughSeq: oldHead.proofThrough, integrityDigest: oldHead.digest },
      })
      if (
        !first.sourceBinding ||
        !first.grantActorDigest ||
        first.sourceBinding !== old.root.sourceBinding ||
        first.startDigest !== old.root.startDigest ||
        jcs(first.grant) !== jcs(old.grant)
      )
        refuse()
      await options.policy().recoverOtlp(id, old.grant, first.grantActorDigest)
      const last = await options.root(id),
        candidate = options.policy().otlpCandidate(id)
      if (
        !candidate ||
        options.epoch() !== epoch ||
        options.generation() !== generation ||
        jcs(candidate.grant) !== jcs(old.grant) ||
        jcs(last.grant) !== jcs(old.grant) ||
        last.sourceBinding !== first.sourceBinding ||
        last.grantActorDigest !== first.grantActorDigest ||
        last.startDigest !== first.startDigest
      )
        refuse()
      receipt.consumed = true
      await old.progress.retire(last)
      const resources = await options.usage().otlpIndex()
      if (resources.generation !== generation || options.epoch() !== epoch) refuse()
      const progress = createOtlpProgress({
        index: resources.index,
        budget: options.budget,
        key: sha256Hex(id),
        sourceBinding: last.sourceBinding!,
        projectionGeneration: generation,
        frontier: {
          sessionId: id,
          root: last,
          grant: old.grant,
          captureEpoch: epoch,
          ownerGeneration: options.ownerGeneration,
          workerGeneration: candidate.worker.generation,
          hostIncarnation: candidate.host,
        },
      })
      const control = options.controls.capture(candidate.worker, candidate.host)
      const next: OtlpSession = {
        root: last,
        grant: structuredClone(old.grant),
        progress,
        scopes: new Map(),
        epoch,
        generation,
        control,
        fenced: true,
      }
      options.sessions.set(id, next)
      old.progress.releaseFrontier()
      await progress.baseline(last.throughSeq, last)
      const current = options.policy().otlpCandidate(id)
      if (
        !control.current() ||
        options.epoch() !== epoch ||
        options.generation() !== generation ||
        !current ||
        current.worker.link !== candidate.worker.link ||
        current.host !== candidate.host ||
        jcs(current.grant) !== jcs(old.grant)
      )
        refuse()
      next.fenced = false
    },
  }
}
