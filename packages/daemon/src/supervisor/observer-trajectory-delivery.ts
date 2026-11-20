import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { observerEnvironmentSecrets } from '@agnes/error-sanitization/observer'
import { jcs, type ObserverGrant } from '@agnes/protocol'
import {
  deliverTrajectoryBatch,
  stageTrajectoryBatch,
  type TrajectoryContext,
  type TrajectoryDeliveryOptions,
  type TrajectoryJob,
  type TrajectorySessionStatus,
} from './observer-trajectory-batch.js'
import { createTrajectorySpoolOwner } from './observer-trajectory-owner.js'
import { createTrajectoryWalk, scanRows, trajectoryContextDigest } from './observer-trajectory-walk.js'

export type {
  TrajectoryDeliveryOptions,
  TrajectoryHeadProgress,
  TrajectorySessionStatus,
} from './observer-trajectory-batch.js'

/** One restart scan: verified progress, the single in-flight selection and coverage snapshots. */
async function initializeTrajectoryJob(ctx: TrajectoryContext, job: TrajectoryJob) {
  const { options } = ctx,
    signal = job.abort.signal
  const progress = await options.withSourceBudget(job.id, signal, (abort) => options.head(job.id, abort))
  if (jcs(progress.trajectoryGrant ?? null) !== jcs(job.grant)) throw Error('observerGrantInactive')
  job.privacy = await options.privacy(job.id, signal)
  job.head = Math.max(job.head, progress.seq)
  if (progress.trajectoryLast) job.last = progress.trajectoryLast
  const spool = await ctx.spools.spool()
  const { draft } = await spool.recover(signal)
  if (draft && draft.sessionId === job.id && jcs(draft.grant) === jcs(job.grant)) {
    const { sessionId, grant, fromSeq, target, policyContextDigest, retentionReason } = draft
    job.inflight = { admission: { sessionId, grant, fromSeq, target, policyContextDigest, retentionReason } }
  } else {
    // Sequential delivery retains at most one staged batch per grant: its q key carries its start.
    const page = await spool.find(job.grant, undefined, 1, signal)
    const after =
      page.items.length && page.cursor ? (JSON.parse(page.cursor) as { after: string }).after : undefined
    const fromSeq = after ? Number(after.split('|')[2]) : undefined
    if (fromSeq) job.inflight = { fromSeq }
  }
  const accepted = progress.trajectoryAcceptedThrough
  const from = job.inflight?.admission?.fromSeq ?? job.inflight?.fromSeq
  job.walk = createTrajectoryWalk({
    grant: job.grant,
    privacy: job.privacy,
    secrets: job.secrets,
    retain: [accepted, from === undefined ? undefined : from - 1].filter((s): s is number => s !== undefined),
  })
  await job.walk.advance(options.read, job.id, job.head, signal)
  if (accepted !== undefined) {
    const state = job.walk.retained(accepted)
    if (!state) throw Error('trajectorySourceProofUnavailable')
    job.coverage = { seq: accepted, state }
  }
}

/** Advance the walk, then stage and deliver the next batch, if a new eligible execution exists. */
async function stepTrajectoryJob(ctx: TrajectoryContext, job: TrajectoryJob): Promise<boolean> {
  const walk = job.walk
  if (!walk) throw Error('trajectorySourceProofUnavailable')
  await walk.advance(ctx.options.read, job.id, job.head, job.abort.signal)
  let staged: Awaited<ReturnType<typeof stageTrajectoryBatch>>
  const inflight = job.inflight
  if (inflight) {
    const from = inflight.admission?.fromSeq ?? inflight.fromSeq ?? 0
    const start =
      walk.retained(from - 1) ??
      (walk.first?.seq === from
        ? walk.first.before
        : job.coverage?.seq === from - 1
          ? job.coverage.state
          : undefined)
    if (!start) throw Error('trajectorySourceProofUnavailable')
    staged = await stageTrajectoryBatch(ctx, job, from, start, inflight.admission)
    delete job.inflight
  } else if (job.coverage)
    staged = await stageTrajectoryBatch(ctx, job, job.coverage.seq + 1, job.coverage.state)
  else if (walk.first) staged = await stageTrajectoryBatch(ctx, job, walk.first.seq, walk.first.before)
  if (!staged) return false
  await deliverTrajectoryBatch(ctx, job, staged.batch)
  job.coverage = staged.next
  ctx.status(job.id, { state: 'active' })
  return true
}

/**
 * Grants of this session that a later ledger fact ended: a revoke of that grant, or a newer grant
 * epoch of the same stream. That row is the abandonment proof for its unsent bytes.
 */
async function endedTrajectoryGrants(ctx: TrajectoryContext, id: string, signal: AbortSignal) {
  const { options } = ctx
  const grants: { grant: ObserverGrant; ended?: number }[] = []
  const head = (await options.withSourceBudget(id, signal, (abort) => options.head(id, abort))).seq
  if (!options.read.snapshot || head < 1) return grants
  const lease = await options.read.snapshot(id, head, signal)
  try {
    await scanRows(lease, 1, head, signal, (event) => {
      const data = event.data as Record<string, unknown>
      if (event.origin !== 'system' || event.trust !== 'trusted' || event.lane !== 'main') return
      if (data.channel !== 'trajectory' || typeof data.epoch !== 'number') return
      if (event.type !== 'x/observer/grant' && event.type !== 'x/observer/revoke') return
      for (const entry of grants)
        if (
          entry.ended === undefined &&
          entry.grant.streamId === data.streamId &&
          data.epoch > entry.grant.epoch &&
          (event.type === 'x/observer/grant' || entry.grant.destinationId === data.destinationId)
        )
          entry.ended = event.seq
      if (event.type === 'x/observer/grant') {
        if (grants.length >= 64) grants.shift()
        grants.push({ grant: event.data as ObserverGrant })
      }
    })
  } finally {
    await lease.close()
  }
  return grants
}

const storageReason = /trajectorySpool|replayWindow|storage|quota|usageInventory/i
/** Channel 3 sender of one home: sequential per session, sharing the accepted issuer and network. */
export function createObserverTrajectoryDelivery(options: TrajectoryDeliveryOptions) {
  const lifetime = new AbortController(),
    signal = AbortSignal.any([lifetime.signal, options.signal])
  const jobs = new Map<string, TrajectoryJob>(),
    fenced = new Set<Promise<void>>(),
    // Sessions granted in this lifetime (latest destination), kept across fences for disable.
    granted = new Map<string, string>(),
    states = new Map<string, TrajectorySessionStatus>()
  const ctx: TrajectoryContext = {
    options,
    spools: undefined as unknown as TrajectoryContext['spools'],
    status(id, value) {
      if (!states.has(id) && states.size >= 1024) states.delete(states.keys().next().value as string)
      states.set(id, value)
    },
    receiverCurrent(id, grant) {
      const receiver = options.receiver
      return (
        !!receiver &&
        receiver.contractVersion === 'agh-observer-ingest/1' &&
        receiver.destination.channels.includes('trajectory') &&
        receiver.destination.id === grant.destinationId &&
        receiver.current(id, grant) === true &&
        jcs(options.authority?.current(id, 'trajectory')) === jcs(grant)
      )
    },
    context: (job, cut, tainted = job.walk?.tainted(cut) ?? true) =>
      trajectoryContextDigest({
        rulesDigest: job.grant.rulesDigest,
        privacy: job.privacy ?? { memory: true, privateRoots: [] },
        tainted,
        secrets: job.secrets,
      }),
  }
  ctx.spools = createTrajectorySpoolOwner({
    ...options,
    current: ctx.receiverCurrent,
    context(id, grant, digest, cut, stored) {
      const job = jobs.get(id)
      if (!job?.walk || !job.privacy || jcs(job.grant) !== jcs(grant) || job.walk.through < cut) return false
      // A stored batch's original target may precede a later taint: either context is safe then.
      return (
        digest === ctx.context(job, cut) ||
        (stored && !job.walk.tainted(cut) && digest === ctx.context(job, cut, true))
      )
    },
  })
  const run = async (job: TrajectoryJob) => {
    do {
      job.again = false
      if (!ctx.receiverCurrent(job.id, job.grant)) {
        ctx.status(job.id, { state: 'blocked', reason: 'receiverUnverified' })
        return
      }
      if (!job.walk) await initializeTrajectoryJob(ctx, job)
      while (!job.abort.signal.aborted && (await stepTrajectoryJob(ctx, job))) job.again = false
    } while (job.again && !job.abort.signal.aborted)
    if (states.get(job.id)?.state !== 'blocked') ctx.status(job.id, { state: 'active' })
  }
  const fence = (id?: string) => {
    for (const [key, job] of jobs) {
      if (id && key !== id) continue
      job.abort.abort()
      jobs.delete(key)
      fenced.add(job.pending)
      void job.pending.finally(() => fenced.delete(job.pending))
    }
  }
  const start = (id: string) => {
    if (signal.aborted) return
    const grant = options.authority?.current(id, 'trajectory')
    const existing = jobs.get(id)
    if (existing && grant && jcs(existing.grant) === jcs(grant)) {
      existing.again = true
      return existing
    }
    if (existing) fence(id)
    if (!grant || jobs.size >= 1024) return
    if (!granted.has(id) && granted.size >= 1024) granted.delete(granted.keys().next().value as string)
    granted.set(id, grant.destinationId)
    const job: TrajectoryJob = {
      id,
      grant,
      head: grant.grantCut,
      secrets: observerEnvironmentSecrets(process.env),
      abort: new AbortController(),
      pending: Promise.resolve(),
      again: false,
      retries: 0,
    }
    AbortSignal.any([signal, job.abort.signal]).addEventListener('abort', () => job.abort.abort(), {
      once: true,
    })
    job.pending = run(job).catch((error: unknown) => {
      if (job.abort.signal.aborted || (error as { blocked?: boolean }).blocked) return
      const reason = error instanceof Error ? error.message : ''
      ctx.status(id, {
        state: 'blocked',
        reason:
          reason === 'receiverUnverified'
            ? 'receiverUnverified'
            : storageReason.test(reason)
              ? 'storageBlocked'
              : 'blocked',
      })
    })
    jobs.set(id, job)
    void job.pending.finally(() => {
      if (jobs.get(id) === job) jobs.delete(id)
    })
    return job
  }
  return {
    /** Off by default: nothing opens until the owner enables channel 3. */
    enroll: () => ctx.spools.enroll(),
    ready: async () => {
      await ctx.spools.spool()
    },
    wake(id: string, head?: number) {
      const job = start(id)
      if (job && head !== undefined) job.head = Math.max(job.head, head)
    },
    /** Explicit owner drain: the current head, then the session's sender until it settles. */
    async drain(id: string) {
      const head = (await options.withSourceBudget(id, signal, (abort) => options.head(id, abort))).seq
      const job = start(id)
      if (job) job.head = Math.max(job.head, head)
      await job?.pending
    },
    status: (id: string) => states.get(id),
    fence,
    fenceAll: () => fence(),
    idle: () => jobs.size === 0 && fenced.size === 0,
    /**
     * Revocation purges unsent bytes: every grant of this session that a later ledger revoke ended is
     * abandoned in the spool with that revoke as proof. Bytes already accepted remotely stay accepted.
     */
    async revoked(id: string) {
      fence(id)
      states.delete(id)
      // A fenced sender settles before abandonment, so no later stage can recreate its bytes.
      await Promise.allSettled([...fenced])
      const grants = await endedTrajectoryGrants(ctx, id, signal)
      if (!grants.some((entry) => entry.ended !== undefined)) return
      const spool = await ctx.spools.spool()
      for (const entry of grants)
        if (entry.ended !== undefined)
          await spool.abandon(entry.grant, { seq: entry.ended, sessionId: id }, signal)
    },
    /**
     * Channel 3 was turned off (after its fence and policy commit): settle every grant that may hold
     * unsent bytes or pins as revoked, through the owner's ordinary revoke and its purge.
     */
    async disabled(revoke: (id: string, destinationId: string) => Promise<void>) {
      fence()
      await Promise.allSettled([...fenced])
      if (!existsSync(join(options.home, 'observability', 'trajectory'))) return
      const targets = new Map<string, Set<string>>()
      const add = (id: string, destinationId: string) =>
        targets.set(id, (targets.get(id) ?? new Set<string>()).add(destinationId))
      for (const [id, destinationId] of granted) add(id, destinationId)
      const spool = await ctx.spools.spool()
      for (let cursor: string | undefined, more = true; more; ) {
        const page = await spool.retained(cursor, 64, signal)
        for (const item of page.items) add(item.sessionId, item.grant.destinationId)
        cursor = page.cursor
        more = cursor !== undefined
      }
      for (const [id, destinations] of targets)
        for (const destinationId of destinations) await revoke(id, destinationId)
      if ((await spool.retained(undefined, 1, signal)).items.length) throw Error('storageBlocked')
      granted.clear()
    },
    async close() {
      lifetime.abort()
      fence()
      await Promise.allSettled([...fenced])
      await ctx.spools.close()
    },
  }
}
export type ObserverTrajectoryDelivery = ReturnType<typeof createObserverTrajectoryDelivery>
