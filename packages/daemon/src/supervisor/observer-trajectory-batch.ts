import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createIngestManifest,
  type ObserverPrivacy,
  type OwnedBatchProjection,
  projectTrajectory,
  type TrajectoryFrameResult,
  type TrajectoryManifest,
  type TrajectoryReceipt,
  type TrajectorySourceRow,
  type TrajectoryStageAdmission,
  type TrajectoryStored,
} from '@agnes/observability/observer'
import { type EventEnvelope, jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import type { createObserverDeliveryClient } from './observer-delivery-capabilities.js'
import type { createObserverRequestGate } from './observer-request-gate.js'
import type { TrajectoryOwnerOptions, TrajectorySpoolStore } from './observer-trajectory-owner.js'
import {
  attributeTrajectoryRow,
  cloneAttribution,
  scanRows,
  type TrajectoryAttribution,
  type TrajectoryTarget,
  type TrajectoryWalk,
  trajectoryExclusion,
} from './observer-trajectory-walk.js'
import type { ObserverUsageReceiver } from './observer-usage-delivery.js'

type Issuer = {
  client: ReturnType<typeof createObserverDeliveryClient>
  transport: {
    requestFrame(
      manifest: TrajectoryManifest,
      frame: Uint8Array,
      signal: AbortSignal,
      beforeSend: () => boolean,
    ): Promise<TrajectoryFrameResult>
  }
}
/** Trajectory progress of the current grant, from the backend's verified ledger head. */
export type TrajectoryHeadProgress = {
  seq: number
  trajectoryGrant?: ObserverGrant
  trajectoryAcceptedThrough?: number
  trajectoryLast?: { batchId: string; preparedSeq: number; receiptSeq: number | null }
}
export type TrajectoryDeliveryOptions = Omit<TrajectoryOwnerOptions, 'current' | 'context'> & {
  gate: ReturnType<typeof createObserverRequestGate>
  authority?: {
    current(id: string, channel: 'trajectory'): ObserverGrant | undefined
    credential(id: string, signal: AbortSignal): Promise<unknown>
  }
  receiver?: ObserverUsageReceiver
  /** The single accepted issuer and restricted network of the current Worker generation. */
  issuer(): Issuer | undefined
  head(id: string, signal: AbortSignal): Promise<TrajectoryHeadProgress>
  privacy(id: string, signal: AbortSignal): Promise<ObserverPrivacy>
}
export type TrajectorySessionStatus = {
  state: 'active' | 'pending' | 'blocked'
  reason?: 'pending' | 'blocked' | 'receiverUnverified' | 'storageBlocked'
}
export type TrajectoryCoverage = { seq: number; state: TrajectoryAttribution }
/** One granted session's sequential sender: one in-flight batch at a time. */
export type TrajectoryJob = {
  id: string
  grant: ObserverGrant
  head: number
  walk?: TrajectoryWalk
  privacy?: ObserverPrivacy
  secrets: readonly string[]
  coverage?: TrajectoryCoverage
  inflight?: { admission?: TrajectoryStageAdmission; fromSeq?: number }
  last?: TrajectoryHeadProgress['trajectoryLast']
  abort: AbortController
  pending: Promise<void>
  again: boolean
  retries: number
}
export type TrajectoryContext = {
  options: TrajectoryDeliveryOptions
  spools: TrajectorySpoolStore
  status(id: string, value: TrajectorySessionStatus): void
  /** Exact current whole grant on the approved receiver route; synchronous and read-only. */
  receiverCurrent(id: string, grant: ObserverGrant): boolean
  /** The job's original projection context at a cut (taint as of that cut unless given). */
  context(job: TrajectoryJob, cut: number, tainted?: boolean): string
}
const PAGE_ROWS = 64

/** Projection rows from a verified lease at the fixed target, attributed from the coverage state. */
async function openTrajectoryBatch(
  ctx: TrajectoryContext,
  job: TrajectoryJob,
  input: { fromSeq: number; start: TrajectoryAttribution; target: TrajectoryTarget },
  captured: TrajectoryCoverage[],
  caller: AbortSignal,
): Promise<OwnedBatchProjection> {
  const { fromSeq, start, target } = input
  const { read } = ctx.options
  if (!read.snapshot || !job.walk || !job.privacy) throw Error('observerSourceUnsupported')
  const lease = await read.snapshot(job.id, target.seq, caller)
  let closed: Promise<void> | undefined
  const close = () => (closed ??= lease.close())
  try {
    if ((await lease.integrityAt(target.seq, caller)) !== target.digest) throw Error('observerSourceMismatch')
  } catch (error) {
    await close()
    throw error
  }
  const state = cloneAttribution(start),
    grant = job.grant
  const rows = (async function* (): AsyncGenerator<TrajectorySourceRow> {
    const page: { event: Readonly<EventEnvelope>; digest: string | null }[] = []
    try {
      for (let seq = fromSeq; seq <= target.seq; ) {
        page.length = 0
        await scanRows(lease, seq, Math.min(target.seq, seq + PAGE_ROWS - 1), caller, (event, digest) => {
          page.push({ event, digest })
        })
        const last = page.at(-1)
        if (!last) throw Error('observerSourceUnsupported')
        for (const { event, digest } of page) {
          const eligible = attributeTrajectoryRow(state, grant, event)
          // The projector reads at most one row past its batch: retain the last two states.
          captured.push({ seq: event.seq, state: cloneAttribution(state) })
          if (captured.length > 2) captured.shift()
          yield {
            event,
            integrityDigest: digest,
            eligibility: eligible ? 'eligible' : 'history',
            exclusion: trajectoryExclusion(event),
          }
        }
        seq = last.event.seq + 1
      }
    } finally {
      await close()
    }
  })()
  const contextDigest = ctx.context(job, target.seq)
  const frames = projectTrajectory({
    range: {
      fromSeq,
      ...(job.coverage ? { acceptedThrough: fromSeq - 1 } : {}),
      target: {
        seq: target.seq,
        integrityDigest: target.digest,
        fixedSourceCut: target.seq,
        fixedSourceDigest: target.digest,
        grantDigest: sha256Hex(jcs(grant)),
        rulesDigest: grant.rulesDigest,
        policyContextDigest: contextDigest,
        ownerGeneration: 1,
      },
    },
    rows,
    policy: {
      implementation: 'observer-mandatory-v1',
      rulesDigest: grant.rulesDigest,
      contextDigest,
      privacy: job.privacy,
      tainted: job.walk.tainted(target.seq),
      secrets: job.secrets,
    },
    signal: caller,
  })
  return {
    frames,
    async close() {
      await frames.return(undefined).catch(() => undefined)
      await rows.return(undefined).catch(() => undefined)
      await close()
    },
  }
}

/**
 * Stage one batch from `fromSeq` toward the deterministic target after coverage (or the original
 * draft's target). The same grant and start select the same retained entry after a restart.
 */
export async function stageTrajectoryBatch(
  ctx: TrajectoryContext,
  job: TrajectoryJob,
  fromSeq: number,
  start: TrajectoryAttribution,
  original?: TrajectoryStageAdmission,
) {
  const walk = job.walk
  if (!walk) throw Error('trajectorySourceProofUnavailable')
  const target: TrajectoryTarget | undefined = original
    ? { seq: original.target.seq, digest: original.target.integrityDigest }
    : walk.target(fromSeq - 1)
  if (!target) return undefined
  const grantDigest = sha256Hex(jcs(job.grant)),
    contextDigest = ctx.context(job, target.seq)
  const admission: TrajectoryStageAdmission = original ?? {
    sessionId: job.id,
    grant: job.grant,
    fromSeq,
    target: {
      seq: target.seq,
      integrityDigest: target.digest,
      fixedSourceCut: target.seq,
      fixedSourceDigest: target.digest,
      grantDigest,
      rulesDigest: job.grant.rulesDigest,
      policyContextDigest: contextDigest,
      ownerGeneration: 1,
    },
    policyContextDigest: contextDigest,
    retentionReason: `trajectory:${sha256Hex(jcs([job.id, grantDigest, fromSeq]))}`,
  }
  const captured: TrajectoryCoverage[] = []
  const spool = await ctx.spools.spool()
  const batch = await spool.stage(
    admission,
    (caller) => openTrajectoryBatch(ctx, job, { fromSeq, start, target }, captured, caller),
    job.abort.signal,
  )
  const toSeq = batch.frame0.toSeq
  let state = captured.find((entry) => entry.seq === toSeq)?.state
  if (!state && ctx.options.read.snapshot) {
    // The payload already existed: attribute its exact rows again from the same starting state.
    const replay = cloneAttribution(start)
    const lease = await ctx.options.read.snapshot(job.id, toSeq, job.abort.signal)
    try {
      await scanRows(lease, fromSeq, toSeq, job.abort.signal, (event) => {
        attributeTrajectoryRow(replay, job.grant, event)
      })
    } finally {
      await lease.close()
    }
    state = replay
  }
  if (!state) throw Error('observerSourceUnsupported')
  return { batch, next: { seq: toSeq, state } }
}

/** The accepted private delivery lane: the sole Host writer appends prepared or receipt facts. */
async function executeTrajectory(
  ctx: TrajectoryContext,
  job: TrajectoryJob,
  operation: 'prepare' | 'acknowledge',
  manifest: TrajectoryStored['frame0'],
  receipt?: TrajectoryReceipt,
) {
  const { options } = ctx
  const issuer = options.issuer(),
    receiver = options.receiver
  if (!issuer || !receiver || !options.authority) throw Error('receiverUnverified')
  const credential = await options.authority.credential(job.id, job.abort.signal)
  return options.withSourceBudget(job.id, job.abort.signal, async (abort) => {
    if (!ctx.receiverCurrent(job.id, job.grant)) throw Error('observerRequestFenced')
    const execution = issuer.client.executeOwned(
      {
        id: job.id,
        operation,
        grant: job.grant,
        manifest,
        ...(receipt ? { receipt } : {}),
        bodyDigest: manifest.payloadDigest,
        checkpointDigest: sha256Hex(jcs([manifest.batchId, manifest.firstPreparedAt])),
        nonce: randomBytes(32).toString('hex'),
        origin: receiver.destination.origin,
        routeGeneration: receiver.generation,
        credential,
      },
      abort,
    )
    try {
      return await execution.result
    } finally {
      await execution.drained
    }
  })
}

/** Every retained frame of one batch, in order, through the shared gate and network. */
async function sendTrajectoryFrames(ctx: TrajectoryContext, job: TrajectoryJob, batch: TrajectoryStored) {
  const issuer = ctx.options.issuer()
  if (!issuer) throw Error('receiverUnverified')
  const spool = await ctx.spools.spool()
  const { batchId: _, ...common } = batch.frame0
  let result: TrajectoryFrameResult = { kind: 'retry' }
  for (const [index, digest] of batch.frameDigests.entries()) {
    const manifest =
      index === 0
        ? batch.frame0
        : (createIngestManifest({ ...common, frameIndex: index, frameDigest: digest }) as TrajectoryManifest)
    if (manifest.batchId !== batch.frame0.batchId) throw Error('trajectorySelectionConflict')
    const frame = await spool.readFrame(batch.frame0.batchId, index, job.abort.signal)
    result = await ctx.options.gate.admit(job.id, job.grant, job.abort.signal, (abort, finalFence) =>
      issuer.transport.requestFrame(
        manifest,
        frame,
        abort,
        () => ctx.receiverCurrent(job.id, job.grant) && finalFence(),
      ),
    )
    if (result.kind !== 'stored') break
  }
  return result
}

/**
 * Prepare (once), send, and acknowledge one staged batch. Only a validated durable acknowledgement
 * becomes a ledger receipt; only that receipt reclaims the bytes and releases the pin.
 */
export async function deliverTrajectoryBatch(
  ctx: TrajectoryContext,
  job: TrajectoryJob,
  batch: TrajectoryStored,
) {
  const spool = await ctx.spools.spool()
  const last = job.last?.batchId === batch.frame0.batchId ? job.last : undefined
  delete job.last
  if (last?.receiptSeq) return spool.reclaim(batch, { seq: last.receiptSeq }, job.abort.signal)
  const prepared = last?.preparedSeq ?? (await executeTrajectory(ctx, job, 'prepare', batch.frame0)).seq
  await spool.markPrepared(batch, { seq: prepared }, job.abort.signal)
  for (;;) {
    const result = await sendTrajectoryFrames(ctx, job, batch)
    if (result.kind === 'receipt') {
      const { seq } = await executeTrajectory(ctx, job, 'acknowledge', batch.frame0, result.receipt)
      await spool.reclaim(batch, { seq }, job.abort.signal)
      job.retries = 0
      return
    }
    if (result.kind === 'blocked') {
      ctx.status(job.id, { state: 'blocked', reason: 'blocked' })
      throw Object.assign(Error(result.reason), { blocked: true })
    }
    // Transport loss, 429 and 5xx retry the same retained bytes with capped jittered backoff.
    ctx.status(job.id, { state: 'pending', reason: 'pending' })
    const base = Math.min(30_000, 1000 * 2 ** Math.min(job.retries++, 5))
    const retryAfter = result.kind === 'retry' ? (result.retryAfterMs ?? 0) : 0
    const wait = Math.min(5 * 60_000, Math.max(retryAfter, base / 2 + Math.random() * (base / 2)))
    await delay(wait, undefined, { signal: job.abort.signal })
  }
}
