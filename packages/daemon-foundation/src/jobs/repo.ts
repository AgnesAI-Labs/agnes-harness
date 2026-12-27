import { isDeepStrictEqual } from 'node:util'
import { JOBS_DDL, JOBS_INDEXES, type ScheduleJobs } from '@agnes/base/schedule'
import { type JobSpec, rpcError, type Schedule } from '@agnes/protocol'
import { ensure, type TableHandle } from '../storage/table.js'

export type JobStatusName = 'waiting' | 'delayed' | 'active' | 'completed' | 'failed' | 'dead' | 'cancelled'
export type JobPayload = JobSpec['payload']
export type JobSchedule = Schedule

export type JobRow = {
  idempotencyKey: string
  sessionKey: string
  profileHash: string
  payload: JobPayload
  schedule: JobSchedule
  status: JobStatusName
  attempts: number
  maxAttempts: number
  backoffMs: number
  delayUntil: number
  leaseOwner?: string
  leaseUntil?: number
  heartbeat?: number
  stalledCounter: number
  budget?: number
  protected: boolean
  result?: unknown
  error?: string
  createdAt: number
  updatedAt: number
}

type RawJobRow = {
  idempotency_key: string
  session_key: string
  profile_hash: string
  payload: string
  schedule: string
  status: JobStatusName
  attempts: number
  max_attempts: number
  backoff_ms: number
  delay_until: number
  lease_owner: string | null
  lease_until: number | null
  heartbeat: number | null
  stalled_counter: number
  budget: number | null
  protected: number
  result: string | null
  error: string | null
  created_at: number
  updated_at: number
}

const TERMINAL = new Set<JobStatusName>(['completed', 'failed', 'dead', 'cancelled'])

/**
 * The durable mark an attempt leaves before its first side effect (opening a new session or
 * enqueueing a prompt). It lives in `result` while the row is active, so an interrupted row tells
 * "never started" apart from "may have run" without a schema change.
 */
export type DispatchMark = { at: number; sessionKey?: string; runId?: string }

export function dispatchMarkOf(job: JobRow): DispatchMark | undefined {
  const mark = (job.result as { dispatched?: unknown } | undefined)?.dispatched
  return typeof mark === 'object' && mark !== null ? (mark as DispatchMark) : undefined
}

/** `result` without a dispatch mark: an attempt that settles or is requeued leaves no stale mark. */
const UNMARKED_RESULT = "CASE WHEN json_extract(result, '$.dispatched') IS NOT NULL THEN NULL ELSE result END"

function toRow(raw: RawJobRow): JobRow {
  return {
    idempotencyKey: raw.idempotency_key,
    sessionKey: raw.session_key,
    profileHash: raw.profile_hash,
    payload: JSON.parse(raw.payload) as JobPayload,
    schedule: JSON.parse(raw.schedule) as JobSchedule,
    status: raw.status,
    attempts: raw.attempts,
    maxAttempts: raw.max_attempts,
    backoffMs: raw.backoff_ms,
    delayUntil: raw.delay_until,
    ...(raw.lease_owner !== null ? { leaseOwner: raw.lease_owner } : {}),
    ...(raw.lease_until !== null ? { leaseUntil: raw.lease_until } : {}),
    ...(raw.heartbeat !== null ? { heartbeat: raw.heartbeat } : {}),
    stalledCounter: raw.stalled_counter,
    ...(raw.budget !== null ? { budget: raw.budget } : {}),
    protected: raw.protected === 1,
    ...(raw.result !== null ? { result: JSON.parse(raw.result) as unknown } : {}),
    ...(raw.error !== null ? { error: raw.error } : {}),
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  }
}

export class JobsRepo {
  constructor(
    private readonly table: TableHandle,
    private readonly clock: () => number,
  ) {
    for (const ddl of [JOBS_DDL, ...JOBS_INDEXES]) ensure(table, ddl)
  }

  insert(job: JobRow): boolean {
    return this.table.transaction(() => this.insertRow(job))
  }

  /** Both writes use the daemon owner's same database transaction. */
  insertHandoffWake(job: JobRow, transition: () => void): void {
    this.table.transaction(() => {
      this.insertRow(job)
      transition()
    })
  }

  /** Inserts a job, or checks it against the stored one. Runs in the caller's transaction. */
  private insertRow(job: JobRow): boolean {
    const existing = this.get(job.idempotencyKey)
    if (existing) {
      const request = (row: JobRow) => ({
        sessionKey: row.sessionKey,
        profileHash: row.profileHash,
        payload: row.payload,
        schedule: row.schedule,
        maxAttempts: row.maxAttempts,
        budget: row.budget,
        protected: row.protected,
      })
      if (!isDeepStrictEqual(request(existing), request(job)))
        throw rpcError('SEMANTIC_REJECTED', { reason: 'JOB_IDENTITY_CONFLICT' })
      return false
    }
    this.table.exec(
      `INSERT INTO jobs (
        idempotency_key, session_key, profile_hash, payload, schedule, status,
        attempts, max_attempts, backoff_ms, delay_until, lease_owner, lease_until,
        heartbeat, stalled_counter, budget, protected, result, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        job.idempotencyKey,
        job.sessionKey,
        job.profileHash,
        JSON.stringify(job.payload),
        JSON.stringify(job.schedule),
        job.status,
        job.attempts,
        job.maxAttempts,
        job.backoffMs,
        job.delayUntil,
        job.leaseOwner ?? null,
        job.leaseUntil ?? null,
        job.heartbeat ?? null,
        job.stalledCounter,
        job.budget ?? null,
        job.protected ? 1 : 0,
        job.result === undefined ? null : JSON.stringify(job.result),
        job.error ?? null,
        job.createdAt,
        job.updatedAt,
      ],
    )
    return true
  }

  /** The jobs operations the schedule catalog needs. They run in the catalog's transaction, on its connection. */
  scheduleJobs(): ScheduleJobs {
    return {
      add: ({ key, sessionKey, prompt, schedule, delayUntil, now }) => {
        this.insertRow({
          idempotencyKey: key,
          sessionKey,
          profileHash: 'schedule',
          payload: { prompt },
          schedule,
          status: 'waiting',
          attempts: 0,
          maxAttempts: 3,
          backoffMs: 1000,
          delayUntil,
          stalledCounter: 0,
          protected: false,
          createdAt: now,
          updatedAt: now,
        })
      },
      cancelQueued: (key, now) => {
        this.table.exec(
          `UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_until = NULL, heartbeat = NULL, updated_at = ?
           WHERE idempotency_key = ? AND status IN ('waiting', 'delayed')`,
          [now, key],
        )
      },
      status: (key) => this.get(key)?.status,
      setPrompt: (key, prompt, now) => {
        this.table.exec(
          `UPDATE jobs SET payload = ?, updated_at = ? WHERE idempotency_key = ? AND status IN ('waiting', 'delayed')`,
          [JSON.stringify({ prompt }), now, key],
        )
      },
      runNow: (key, now) => {
        this.table.exec(
          `UPDATE jobs SET status = 'waiting', delay_until = ?, updated_at = ? WHERE idempotency_key = ? AND status IN ('waiting', 'delayed')`,
          [now, now, key],
        )
      },
    }
  }

  get(key: string): JobRow | undefined {
    const raw = this.table.get<RawJobRow>('SELECT * FROM jobs WHERE idempotency_key = ?', [key])
    return raw ? toRow(raw) : undefined
  }

  /** Requeue the original bound job after its handoff owner confirms the first slot is empty. */
  retryBoundWake(key: string, sessionKey: string, transition: () => void): boolean {
    return this.table.transaction(() => {
      const wake = this.get(key)
      if (
        !wake?.protected ||
        !('pluginNotification' in wake.payload) ||
        wake.sessionKey !== sessionKey ||
        !['failed', 'dead', 'cancelled'].includes(wake.status)
      )
        return false
      const now = this.clock()
      this.table.exec(
        `UPDATE jobs SET status = 'waiting', attempts = 0, stalled_counter = 0,
         lease_owner = NULL, lease_until = NULL, heartbeat = NULL, error = NULL, result = NULL,
         delay_until = ?, updated_at = ? WHERE idempotency_key = ?`,
        [now, now, key],
      )
      transition()
      return true
    })
  }

  claimDue(now: number, owner: string, lockMs: number, max: number): JobRow[] {
    if (max <= 0) return []
    const due = this.table.all<{ idempotency_key: string }>(
      `SELECT idempotency_key FROM jobs
       WHERE status = 'waiting' AND delay_until <= ?
       ORDER BY created_at, idempotency_key LIMIT ?`,
      [now, max],
    )
    const claimed: JobRow[] = []
    for (const candidate of due) {
      const job = this.table.transaction(() => {
        const before = this.get(candidate.idempotency_key)
        if (before?.status !== 'waiting' || before.delayUntil > now) return undefined
        this.table.exec(
          `UPDATE jobs SET status = 'active', lease_owner = ?, lease_until = ?, heartbeat = ?, updated_at = ?
           WHERE idempotency_key = ? AND status = 'waiting' AND delay_until <= ?`,
          [owner, now + lockMs, now, now, candidate.idempotency_key, now],
        )
        const current = this.get(candidate.idempotency_key)
        return current?.status === 'active' && current.leaseOwner === owner && current.heartbeat === now
          ? current
          : undefined
      })
      if (job) claimed.push(job)
    }
    return claimed
  }

  heartbeat(key: string, owner: string, now: number): void {
    this.table.exec(
      `UPDATE jobs
       SET lease_until = ? + MAX(0, lease_until - heartbeat), heartbeat = ?, updated_at = ?
       WHERE idempotency_key = ? AND lease_owner = ? AND status = 'active'`,
      [now, now, now, key, owner],
    )
  }

  /** Records that this owner's attempt is about to cause a side effect. */
  markDispatched(key: string, owner: string, mark: DispatchMark): void {
    this.table.transaction(() => {
      const job = this.get(key)
      if (job?.status !== 'active' || job.leaseOwner !== owner || (job.leaseUntil ?? 0) < mark.at)
        throw new Error('scheduled run lease unavailable')
      const previous = dispatchMarkOf(job)
      if (
        (previous?.sessionKey && mark.sessionKey && previous.sessionKey !== mark.sessionKey) ||
        (previous?.runId && mark.runId && previous.runId !== mark.runId)
      )
        throw new Error('scheduled run identity conflict')
      this.table.exec(
        `UPDATE jobs SET result = ?, updated_at = ?
         WHERE idempotency_key = ? AND lease_owner = ? AND status = 'active' AND lease_until >= ?`,
        [JSON.stringify({ dispatched: { ...previous, ...mark } }), mark.at, key, owner, mark.at],
      )
    })
  }

  settle(
    key: string,
    update: {
      status: 'completed' | 'failed' | 'dead' | 'waiting' | 'delayed'
      result?: unknown
      error?: string
      delayUntil?: number
      attempts?: number
    },
  ): void {
    this.table.exec(
      `UPDATE jobs SET status = ?, result = COALESCE(?, ${UNMARKED_RESULT}), error = ?,
       delay_until = COALESCE(?, delay_until), attempts = COALESCE(?, attempts),
       lease_owner = NULL, lease_until = NULL, heartbeat = NULL, updated_at = ?
       WHERE idempotency_key = ? AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')`,
      [
        update.status,
        update.result === undefined ? null : JSON.stringify(update.result),
        update.error ?? null,
        update.delayUntil ?? null,
        update.attempts ?? null,
        this.clock(),
        key,
      ],
    )
  }

  promoteDelayed(now: number): number {
    const due =
      this.table.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM jobs WHERE status = 'delayed' AND delay_until <= ?",
        [now],
      )?.count ?? 0
    if (due === 0) return 0
    this.table.exec(
      "UPDATE jobs SET status = 'waiting', updated_at = ? WHERE status = 'delayed' AND delay_until <= ?",
      [now, now],
    )
    return due
  }

  /**
   * Returns expired active leases to the queue. With `interrupt`, a row that may already have run
   * (it carries a dispatch mark) and must not be retried is not requeued: it is leased to the
   * reclaiming owner and returned in `interrupted`, for the caller to settle as a final failure.
   */
  reclaimStalled(
    now: number,
    maxStalled: number,
    live?: ReadonlySet<string>,
    interrupt?: { retryable(job: JobRow): boolean; owner: string; lockMs: number },
  ): { requeued: string[]; dead: string[]; interrupted: JobRow[] } {
    const rows = this.table.all<{ idempotency_key: string; stalled_counter: number }>(
      "SELECT idempotency_key, stalled_counter FROM jobs WHERE status = 'active' AND lease_until < ? ORDER BY idempotency_key",
      [now],
    )
    const requeued: string[] = []
    const dead: string[] = []
    const interrupted: JobRow[] = []
    for (const row of rows) {
      // A local execution still has a live owner even if its heartbeat was delayed (e.g. OS sleep).
      if (live?.has(row.idempotency_key)) continue
      const stalledCounter = row.stalled_counter + 1
      const job = this.get(row.idempotency_key)
      if (
        interrupt &&
        job &&
        dispatchMarkOf(job) &&
        (dispatchMarkOf(job)?.runId !== undefined || !interrupt.retryable(job))
      ) {
        this.table.exec(
          `UPDATE jobs SET stalled_counter = ?, lease_owner = ?, lease_until = ?, heartbeat = ?, updated_at = ?
           WHERE idempotency_key = ? AND status = 'active' AND lease_until < ?`,
          [stalledCounter, interrupt.owner, now + interrupt.lockMs, now, now, row.idempotency_key, now],
        )
        const leased = this.get(row.idempotency_key)
        if (leased?.status === 'active' && leased.leaseOwner === interrupt.owner && leased.heartbeat === now)
          interrupted.push(leased)
        continue
      }
      if (stalledCounter > maxStalled) {
        this.table.exec(
          `UPDATE jobs SET status = 'dead', stalled_counter = ?, error = 'stalled',
           lease_owner = NULL, lease_until = NULL, heartbeat = NULL, updated_at = ?
           WHERE idempotency_key = ? AND status = 'active' AND lease_until < ?`,
          [stalledCounter, now, row.idempotency_key, now],
        )
        if (this.get(row.idempotency_key)?.status === 'dead') dead.push(row.idempotency_key)
        continue
      }
      this.table.exec(
        `UPDATE jobs SET status = 'waiting', stalled_counter = ?, error = NULL, result = ${UNMARKED_RESULT},
         lease_owner = NULL, lease_until = NULL, heartbeat = NULL, updated_at = ?
         WHERE idempotency_key = ? AND status = 'active' AND lease_until < ?`,
        [stalledCounter, now, row.idempotency_key, now],
      )
      if (this.get(row.idempotency_key)?.status === 'waiting') requeued.push(row.idempotency_key)
    }
    return { requeued, dead, interrupted }
  }

  cancel(key: string): 'cancelled' | 'not-found' | 'terminal' {
    const job = this.get(key)
    if (!job) return 'not-found'
    if (TERMINAL.has(job.status)) return 'terminal'
    this.table.exec(
      `UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_until = NULL,
       heartbeat = NULL, updated_at = ? WHERE idempotency_key = ? AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')`,
      [this.clock(), key],
    )
    return this.get(key)?.status === 'cancelled' ? 'cancelled' : 'terminal'
  }

  countWaiting(sessionKey: string): number {
    return (
      this.table.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM jobs WHERE session_key = ? AND status IN ('waiting', 'delayed')",
        [sessionKey],
      )?.count ?? 0
    )
  }

  waitingDepth(over: number): Array<{ sessionKey: string; depth: number }> {
    return this.table
      .all<{ session_key: string; depth: number }>(
        `SELECT session_key, COUNT(*) AS depth FROM jobs
         WHERE status IN ('waiting', 'delayed') GROUP BY session_key HAVING COUNT(*) > ?
         ORDER BY session_key`,
        [over],
      )
      .map((row) => ({ sessionKey: row.session_key, depth: row.depth }))
  }

  oldestActive(now: number): number | undefined {
    const row = this.table.get<{ updated_at: number | null }>(
      "SELECT MIN(updated_at) AS updated_at FROM jobs WHERE status = 'active'",
    )
    return row?.updated_at === null || row?.updated_at === undefined ? undefined : now - row.updated_at
  }

  activeSince(): Array<{ key: string; since: number }> {
    return this.table
      .all<{ idempotency_key: string; updated_at: number }>(
        "SELECT idempotency_key, updated_at FROM jobs WHERE status = 'active' ORDER BY idempotency_key",
      )
      .map((row) => ({ key: row.idempotency_key, since: row.updated_at }))
  }
}
