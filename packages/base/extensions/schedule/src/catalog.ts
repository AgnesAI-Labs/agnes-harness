import { randomUUID } from 'node:crypto'
import type {
  EventEnvelope,
  SchedulesHistoryParams,
  SchedulesHistoryResult,
  SchedulesListParams,
  SchedulesReceiptParams,
} from '@agnes/protocol'
import type { JobSchedule } from '../../../src/schedule-cron.js'
import {
  compile,
  compileTarget,
  delayFor,
  forcedRunError,
  MAX_PROMPT,
  type NewSessionTarget,
  reject,
  type ScheduleCode,
  ScheduleRejected,
  type ScheduleRunOutcome,
  type ScheduleSelector,
  type ScheduleStatus,
  type ScheduleTarget,
  type ScheduleView,
  type ScheduleWrite,
  textField,
} from './rules.js'
import { previousApprovalExpired, recentRuns, saveRunProgress } from './run-history.js'
import {
  expireProgress,
  observeProgress,
  RUN_PROGRESS_EVENT_TYPES,
  type RunProgress,
  startProgress,
} from './run-progress.js'
import { openRunReceipts } from './run-receipts.js'
import { createRunWriter } from './run-writer.js'
import { ensureScheduleSchema, scheduleSearchText } from './schema.js'

export {
  compileTarget,
  type NewSessionTarget,
  type ScheduleCode,
  ScheduleRejected,
  type ScheduleRun,
  type ScheduleRunOutcome,
  type ScheduleSelector,
  type ScheduleStatus,
  type ScheduleTarget,
  type ScheduleView,
  type ScheduleWrite,
} from './rules.js'

export type ScheduleDb = {
  exec(sql: string, params?: readonly unknown[]): void
  get<T>(sql: string, params?: readonly unknown[]): T | undefined
  all<T>(sql: string, params?: readonly unknown[]): T[]
  transaction<T>(fn: () => T): T
}

/** Jobs-table operations the schedule catalog needs. Each runs inside the caller's ScheduleDb
 *  transaction on the same connection; none opens its own. */
export type ScheduleJobs = {
  /** Queues a waiting job. Same key and same request: no-op. Same key, different request: throws JOB_IDENTITY_CONFLICT. */
  add(job: {
    key: string
    sessionKey: string
    prompt: string
    schedule: JobSchedule
    delayUntil: number
    now: number
  }): void
  /** Cancels the job only while it is waiting or delayed; a running job finishes. */
  cancelQueued(key: string, now: number): void
  status(key: string): string | undefined
  /** Replaces the prompt of a waiting or delayed job. */
  setPrompt(key: string, prompt: string, now: number): void
  /** Makes a waiting or delayed job due now. */
  runNow(key: string, now: number): void
}

type DaemonTable = {
  exec(sql: string, params?: unknown[]): void
  get<T>(sql: string, params?: unknown[]): T | undefined
  all<T>(sql: string, params?: unknown[]): T[]
  transaction<T>(fn: () => T): T
}

const SCHEDULE_KEY = /^schedule:(sched_[a-f0-9]{16}):(\d+)$/

// Shared database schema for the daemon's job and schedule catalog.
export const JOBS_DDL = `CREATE TABLE IF NOT EXISTS jobs (
  idempotency_key TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  profile_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  schedule TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  backoff_ms INTEGER NOT NULL DEFAULT 1000,
  delay_until INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  heartbeat INTEGER,
  stalled_counter INTEGER NOT NULL DEFAULT 0,
  budget REAL,
  protected INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`

export const JOBS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS jobs_due ON jobs (status, delay_until)',
  'CREATE INDEX IF NOT EXISTS jobs_session ON jobs (session_key, status)',
] as const

function bind(params?: readonly unknown[]): unknown[] | undefined {
  return params ? [...params] : undefined
}

export function openDaemonScheduleDb(table: DaemonTable): ScheduleDb {
  return {
    exec(sql, params) {
      table.exec(sql, bind(params))
    },
    get(sql, params) {
      return table.get(sql, bind(params))
    },
    all(sql, params) {
      return table.all(sql, bind(params))
    },
    transaction(fn) {
      return table.transaction(fn)
    },
  }
}

type ScheduleRow = {
  id: string
  session_key: string
  title: string
  prompt: string
  selector: string
  status: ScheduleStatus
  job_key: string | null
  revision: number
  next_run_at: number | null
  created_at: number
  updated_at: number
  target: string | null
  origin: string | null
}

function scheduleId(): string {
  return `sched_${randomUUID().replaceAll('-', '').slice(0, 16)}`
}

function jobKey(id: string, revision: number): string {
  return `schedule:${id}:${revision}`
}

type Compiled = {
  target: ScheduleTarget
  origin: string | undefined
  /** `schedules.session_key`: the bound session, or the session that created a new-session task. */
  owner: string
  title: string
  prompt: string
  stored: ScheduleSelector
  schedule: JobSchedule
}

function compileWrite(input: ScheduleWrite, mode: 'create' | 'update', now: number): Compiled {
  const given = typeof input.origin === 'string' && input.origin.length > 0 ? input.origin : undefined
  const target = compileTarget(input.target, given)
  // A task bound to a session belongs to it even when nothing named a creator.
  const origin = given ?? (target.kind === 'session' ? target.sessionKey : undefined)
  return {
    target,
    origin,
    owner: target.kind === 'session' ? target.sessionKey : (origin ?? ''),
    title: textField(input.title, 120),
    prompt: textField(input.prompt, MAX_PROMPT),
    ...compile(input.selector, mode, now),
  }
}

/** The job's session: the bound one, or a placeholder the daemon replaces with a fresh session per run. */
function jobSession(id: string, target: ScheduleTarget): string {
  return target.kind === 'session' ? target.sessionKey : `schedule:${id}`
}

const clipDetail = (value: string | undefined) => (value ? value.slice(0, 500) : undefined)

export type ScheduleCatalog = {
  create(input: ScheduleWrite): ScheduleView
  update(input: ScheduleWrite & { id: string }): ScheduleView | { updated: false; code: ScheduleCode }
  archive(id: string): { deleted: boolean }
  /** Run now, pause, or resume. A refusal names a code and changes nothing. */
  control(
    id: string,
    action: 'run' | 'pause' | 'resume',
  ): ScheduleView | { updated: false; code: ScheduleCode }
  activity(): { nextRunAt: number | null; hasOpenRuns: boolean }
  boundSessionKeys(): string[]
  history(query: SchedulesHistoryParams): SchedulesHistoryResult
  receipt(query: SchedulesReceiptParams): { updated: boolean }
  list(query: {
    sessionKey?: string
    includeArchived?: boolean
    limit?: number
    targetKind?: 'session' | 'new-session'
    search?: string
    workspace?: string
    workspaceSessionKeys?: readonly string[]
    status?: SchedulesListParams['status']
  }): ScheduleView[]
  read(id: string): ScheduleView | undefined
  /** The task behind a job key, for the daemon to resolve a new-session target before running. */
  targetOf(
    jobKey: string,
  ): { id: string; title: string; target: ScheduleTarget; revision: number; jobKey: string } | undefined
  recordDispatch(
    jobKey: string,
    info: { at: number; seq?: number; reason?: string; sessionKey?: string; runId?: string },
  ): void
  noteSettlement(jobKey: string, info: { nextRunAt: number | null; at?: number; reason?: string }): void
  recordFailure(
    jobKey: string,
    info: { at: number; reason: string; detail?: string; sessionKey?: string; runId?: string },
  ): void
  observeSession(sessionKey: string, event: EventEnvelope): boolean
  notificationSession(runSession: string): string | undefined
  hasWaiting(jobKey: string): boolean
  stillWaiting(jobKey: string): boolean
  recentDelivery(sessionKey: string, since: number): { title: string; prompt: string } | undefined
}

export type ScheduleTargetPolicy = {
  allow(taskId: string | undefined, target: ScheduleTarget): boolean
  revoke(taskId: string): void
  sameTargetIdentity?(before: ScheduleTarget, after: ScheduleTarget): boolean
}

export function openScheduleCatalog(
  db: ScheduleDb,
  jobs: ScheduleJobs,
  clock: () => number = () => Date.now(),
  policy?: ScheduleTargetPolicy,
): ScheduleCatalog {
  ensureScheduleSchema(db)
  const receipts = openRunReceipts(db)
  const load = (id: string): ScheduleRow | undefined =>
    db.get<ScheduleRow>('SELECT * FROM schedules WHERE id = ?', [id])
  const targetFor = (row: ScheduleRow): { target: ScheduleTarget; origin?: string } => {
    if (row.target) {
      try {
        return {
          target: compileTarget(JSON.parse(row.target)),
          ...(row.origin ? { origin: row.origin } : {}),
        }
      } catch {
        // An unreadable target falls back to the session the row names, like a row with no stored target.
      }
    }
    return { target: { kind: 'session', sessionKey: row.session_key }, origin: row.session_key }
  }
  const progressRows = () =>
    db.all<{ rid: number; state: string; session_key: string | null; seq: number | null }>(
      'SELECT rowid AS rid, progress AS state, session_key, seq FROM schedule_runs WHERE progress IS NOT NULL AND ended_at IS NULL',
    )
  const saveProgress = (rid: number, state: RunProgress) => saveRunProgress(db, clock(), rid, state)
  const expireRuns = () => {
    for (const row of progressRows()) {
      const state = JSON.parse(row.state) as RunProgress
      const next = expireProgress(state, clock())
      if (next !== state) saveProgress(row.rid, next)
    }
  }
  const viewOf = (row: ScheduleRow): ScheduleView => {
    const { target, origin } = targetFor(row)
    return {
      id: row.id,
      title: row.title,
      prompt: row.prompt,
      selector: JSON.parse(row.selector) as ScheduleSelector,
      target,
      ...(origin ? { origin } : {}),
      status: row.status,
      nextRunAt: row.next_run_at,
      revision: row.revision,
      runs: recentRuns(db, row.id),
    }
  }
  const read = (id: string): ScheduleView | undefined => {
    expireRuns()
    const row = load(id)
    return row ? viewOf(row) : undefined
  }
  const idOf = (key: string) => SCHEDULE_KEY.exec(key)?.[1]
  /** The run a job started and has not closed: the one its settlement or failure finishes. */
  const openRun = (id: string, key: string) =>
    db.get<{ rid: number; outcome: ScheduleRunOutcome }>(
      `SELECT rowid AS rid, outcome FROM schedule_runs INDEXED BY schedule_runs_open_job WHERE schedule_id = ? AND job_key = ? AND outcome IN ('running', 'waiting_approval', 'needs_attention')
       ORDER BY at DESC, rowid DESC LIMIT 1`,
      [id, key],
    )
  const insertRun = createRunWriter(db, receipts, (id) => {
    const task = load(id)
    return task
      ? {
          title: task.title,
          prompt: task.prompt,
          selector: JSON.parse(task.selector) as ScheduleSelector,
          target: targetFor(task).target,
        }
      : undefined
  })
  /** A new job for the stored rule, counted from now; used by resume. */
  const restart = (row: ScheduleRow, now: number) => {
    const { target } = targetFor(row)
    const stored = JSON.parse(row.selector) as ScheduleSelector
    const { schedule } = compile(stored, 'create', now)
    const next = delayFor(schedule, now)
    const revision = row.revision + 1
    const key = jobKey(row.id, revision)
    jobs.add({
      key,
      sessionKey: jobSession(row.id, target),
      prompt: row.prompt,
      schedule,
      delayUntil: next,
      now,
    })
    return { key, revision, next }
  }
  return {
    create(input) {
      const now = clock()
      const compiled = compileWrite(input, 'create', now)
      if (policy && !policy.allow(undefined, compiled.target)) reject('workspace_missing')
      const id = scheduleId()
      const key = jobKey(id, 1)
      const delay = delayFor(compiled.schedule, now)
      db.transaction(() => {
        jobs.add({
          key,
          sessionKey: jobSession(id, compiled.target),
          prompt: compiled.prompt,
          schedule: compiled.schedule,
          delayUntil: delay,
          now,
        })
        db.exec(
          `INSERT INTO schedules (
             id, session_key, title, prompt, selector, status, job_key, revision, next_run_at, created_at, updated_at,
             target, origin, search_text
           ) VALUES (?, ?, ?, ?, ?, 'active', ?, 1, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            compiled.owner,
            compiled.title,
            compiled.prompt,
            JSON.stringify(compiled.stored),
            key,
            delay,
            now,
            now,
            JSON.stringify(compiled.target),
            compiled.origin ?? null,
            scheduleSearchText(compiled.title, compiled.prompt),
          ],
        )
      })
      const created = read(id)
      if (!created) reject('internal_error')
      return created
    },
    update(input) {
      const now = clock()
      const row = load(input.id)
      if (!row || (input.owner !== undefined && row.session_key !== input.owner))
        return { updated: false, code: 'schedule_not_found' }
      if (row.status !== 'active' && row.status !== 'paused')
        return { updated: false, code: 'schedule_ended' }
      const before = targetFor(row)
      const compiled = compileWrite(
        { ...input, target: input.target ?? before.target, origin: before.origin ?? input.origin },
        'update',
        now,
      )
      if (policy && !policy.allow(row.id, compiled.target))
        return { updated: false, code: 'workspace_missing' }
      const stored = JSON.stringify(compiled.stored)
      const promptChanged = compiled.prompt !== row.prompt
      const selectorChanged = stored !== row.selector
      const targetChanged = JSON.stringify(compiled.target) !== JSON.stringify(before.target)
      const status = row.job_key ? jobs.status(row.job_key) : undefined
      if (status === 'active' && (promptChanged || selectorChanged || targetChanged))
        return { updated: false, code: 'schedule_conflict' }
      const paused = row.status === 'paused'
      db.transaction(() => {
        if (
          !(
            policy?.sameTargetIdentity?.(before.target, compiled.target) ??
            (before.target.kind === compiled.target.kind &&
              (before.target.kind !== 'new-session' ||
                compiled.target.kind !== 'new-session' ||
                before.target.cwd === compiled.target.cwd))
          )
        )
          policy?.revoke(row.id)
        let key = row.job_key
        let revision = row.revision
        let next = row.next_run_at
        if (status === 'active') {
          db.exec('UPDATE schedules SET title = ?, search_text = ?, updated_at = ? WHERE id = ?', [
            compiled.title,
            scheduleSearchText(compiled.title, compiled.prompt),
            now,
            row.id,
          ])
          return
        }
        if (paused) {
          // A paused task has no queued job; the new rule takes effect when it is resumed.
        } else if (
          selectorChanged ||
          targetChanged ||
          (promptChanged && status !== 'waiting' && status !== 'delayed')
        ) {
          if (key) jobs.cancelQueued(key, now)
          revision += 1
          key = jobKey(row.id, revision)
          next = delayFor(compiled.schedule, now)
          jobs.add({
            key,
            sessionKey: jobSession(row.id, compiled.target),
            prompt: compiled.prompt,
            schedule: compiled.schedule,
            delayUntil: next,
            now,
          })
        } else if (promptChanged && key) {
          jobs.setPrompt(key, compiled.prompt, now)
        }
        db.exec(
          `UPDATE schedules
           SET session_key = ?, title = ?, prompt = ?, selector = ?, job_key = ?, revision = ?, next_run_at = ?, updated_at = ?,
               target = ?, origin = ?, search_text = ?
           WHERE id = ? AND status IN ('active', 'paused')`,
          [
            compiled.owner,
            compiled.title,
            compiled.prompt,
            stored,
            key,
            revision,
            next,
            now,
            JSON.stringify(compiled.target),
            compiled.origin ?? null,
            scheduleSearchText(compiled.title, compiled.prompt),
            row.id,
          ],
        )
      })
      const updated = read(input.id)
      if (updated?.status !== 'active' && updated?.status !== 'paused')
        return { updated: false, code: 'schedule_ended' }
      return updated
    },
    archive(id) {
      const row = load(id)
      if (row?.status !== 'active' && row?.status !== 'paused') return { deleted: false }
      const now = clock()
      const status = row.job_key ? jobs.status(row.job_key) : undefined
      db.transaction(() => {
        policy?.revoke(id)
        if ((status === 'waiting' || status === 'delayed') && row.job_key) jobs.cancelQueued(row.job_key, now)
        db.exec(
          `UPDATE schedules SET status = 'archived', updated_at = ? WHERE id = ? AND status IN ('active', 'paused')`,
          [now, id],
        )
      })
      return { deleted: true }
    },
    control(id, action) {
      const row = load(id)
      if (!row) return { updated: false, code: 'schedule_not_found' }
      const now = clock()
      const status = row.job_key ? jobs.status(row.job_key) : undefined
      if (action === 'pause') {
        if (row.status === 'paused') return viewOf(row)
        if (row.status !== 'active') return { updated: false, code: 'schedule_ended' }
        db.transaction(() => {
          // A run already in progress finishes; it just does not schedule another.
          if (row.job_key) jobs.cancelQueued(row.job_key, now)
          db.exec(
            `UPDATE schedules SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE id = ? AND status = 'active'`,
            [now, id],
          )
        })
      } else if (action === 'resume') {
        if (row.status === 'active') return viewOf(row)
        if (row.status !== 'paused') return { updated: false, code: 'schedule_ended' }
        if (status === 'active') return { updated: false, code: 'schedule_running' }
        try {
          db.transaction(() => {
            const restarted = restart(row, now)
            db.exec(
              `UPDATE schedules SET status = 'active', job_key = ?, revision = ?, next_run_at = ?, updated_at = ?
               WHERE id = ? AND status = 'paused'`,
              [restarted.key, restarted.revision, restarted.next, now, id],
            )
          })
        } catch (error) {
          // A one-time task whose moment has passed cannot resume; it says so instead of running late.
          if (error instanceof ScheduleRejected) return { updated: false, code: error.code }
          throw error
        }
      } else {
        if (row.status === 'paused') return { updated: false, code: 'schedule_paused' }
        if (row.status !== 'active') return { updated: false, code: 'schedule_ended' }
        if (status === 'active') return { updated: false, code: 'schedule_running' }
        if (status !== 'waiting' && status !== 'delayed') return { updated: false, code: 'schedule_ended' }
        const code = forcedRunError(JSON.parse(row.selector) as ScheduleSelector, now)
        if (code) return { updated: false, code }
        // The next scheduler tick claims it. A repeating rule continues from this run as usual.
        db.transaction(() => {
          if (row.job_key) jobs.runNow(row.job_key, now)
          db.exec('UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE id = ?', [now, now, id])
        })
      }
      const value = read(id)
      if (!value) return { updated: false, code: 'internal_error' }
      return value
    },
    list(query) {
      expireRuns()
      const limit = Math.min(query.limit ?? 500, 500)
      const search = query.search?.trim().toLowerCase() ?? ''
      const status = query.status
      const stateFilter =
        status === 'failed'
          ? " AND (SELECT outcome FROM schedule_runs r WHERE r.schedule_id = schedules.id ORDER BY r.rowid DESC LIMIT 1) = 'failed'"
          : status === 'needs_attention'
            ? " AND EXISTS (SELECT 1 FROM schedule_runs r INDEXED BY schedule_runs_open_job WHERE r.schedule_id = schedules.id AND r.outcome IN ('running', 'waiting_approval', 'needs_attention') AND r.outcome != 'running')"
            : status
              ? ' AND status = ?'
              : ''
      return db
        .all<ScheduleRow>(
          `SELECT * FROM schedules
           WHERE (? IS NULL OR session_key = ?) AND (? = 1 OR status IN ('active', 'paused')
             OR (status = 'ended' AND EXISTS (
               SELECT 1 FROM schedule_runs r INDEXED BY schedule_runs_open_job WHERE r.schedule_id = schedules.id
               AND r.outcome IN ('running', 'waiting_approval', 'needs_attention')
             )))
           AND (? = '' OR instr(search_text, ?) > 0)
           AND (? IS NULL OR COALESCE(CASE WHEN json_valid(target) THEN json_extract(target, '$.kind') END, 'session') = ?)
           AND (? IS NULL OR CASE WHEN (CASE WHEN json_valid(target) THEN json_extract(target, '$.kind') END) = 'new-session'
             THEN json_extract(target, '$.cwd') = ? ELSE session_key IN (SELECT value FROM json_each(?)) END)
           ${stateFilter}
           ORDER BY COALESCE(next_run_at, 9223372036854775807), id LIMIT ?`,
          [
            query.sessionKey ?? null,
            query.sessionKey ?? null,
            query.includeArchived || status ? 1 : 0,
            search,
            search,
            query.targetKind ?? null,
            query.targetKind ?? null,
            query.workspace ?? null,
            query.workspace ?? null,
            JSON.stringify(query.workspaceSessionKeys ?? []),
            ...(status && !['failed', 'needs_attention'].includes(status) ? [status] : []),
            limit,
          ],
        )
        .map(viewOf)
    },
    activity() {
      return {
        nextRunAt:
          db.get<{ at: number | null }>(
            "SELECT min(next_run_at) AS at FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL",
          )?.at ?? null,
        hasOpenRuns: !!db.get(
          "SELECT 1 FROM schedule_runs INDEXED BY schedule_runs_open_job WHERE outcome IN ('running', 'waiting_approval', 'needs_attention') LIMIT 1",
        ),
      }
    },
    boundSessionKeys() {
      return db
        .all<{ session_key: string }>(`SELECT DISTINCT session_key FROM schedules
        WHERE session_key != '' AND COALESCE(CASE WHEN json_valid(target) THEN json_extract(target, '$.kind') END, 'session') != 'new-session'`)
        .map((row) => row.session_key)
    },
    history(query) {
      expireRuns()
      return receipts.page(query)
    },
    receipt(query) {
      expireRuns()
      return receipts.mark(query.id, query.runId, query.read)
    },
    read,
    targetOf(key) {
      const id = idOf(key)
      const row = id ? load(id) : undefined
      return row && row.job_key === key
        ? { id: row.id, title: row.title, target: targetFor(row).target, revision: row.revision, jobKey: key }
        : undefined
    },
    recordDispatch(key, info) {
      const id = idOf(key)
      if (!id || !load(id)) return
      // `prompt`: an idle session started a turn, which settles later. `resumed`: a resume command.
      // No reason: the prompt joined a turn that was already running.
      const outcome: ScheduleRunOutcome =
        info.reason === 'prompt' ? 'running' : info.reason === 'resumed' ? 'ran' : 'delivered'
      insertRun(
        id,
        key,
        {
          at: info.at,
          outcome,
          ...(previousApprovalExpired(db, id) ? { reason: 'previous_approval_expired' } : {}),
          ...(info.sessionKey ? { sessionKey: info.sessionKey } : {}),
          ...(info.seq === undefined ? {} : { seq: info.seq }),
        },
        info.runId,
      )
      const open = openRun(id, key)
      if (open && outcome === 'running') saveProgress(open.rid, startProgress())
    },
    observeSession(sessionKey, event) {
      if (event.type !== 'assistant/message' && !RUN_PROGRESS_EVENT_TYPES.includes(event.type)) return false
      let attention = false
      for (const row of progressRows()) {
        if (row.session_key !== sessionKey || (row.seq !== null && event.seq <= row.seq)) continue
        if (event.type === 'assistant/message') {
          receipts.summary(row.rid, event)
          continue
        }
        const before = JSON.parse(row.state) as RunProgress
        const next = observeProgress(before, event, clock())
        saveProgress(row.rid, next)
        attention ||= next.needsAttention && !before.needsAttention
      }
      return attention
    },
    notificationSession(sessionKey) {
      return db.get<{ session_key: string }>(
        `SELECT s.session_key FROM schedule_runs r
        JOIN schedules s ON s.id = r.schedule_id WHERE r.session_key = ? ORDER BY r.at DESC LIMIT 1`,
        [sessionKey],
      )?.session_key
    },
    hasWaiting(key) {
      expireRuns()
      const id = idOf(key)
      return !!db.get(
        `SELECT rowid FROM schedule_runs INDEXED BY schedule_runs_open_job WHERE schedule_id = ? AND outcome IN ('running', 'waiting_approval', 'needs_attention') AND outcome != 'running' LIMIT 1`,
        [id],
      )
    },
    noteSettlement(key, info) {
      const id = idOf(key)
      if (!id) return
      const now = clock()
      if (info.reason === 'invalid_rule' && info.nextRunAt === null) {
        db.exec(
          `UPDATE schedules SET status = 'paused', next_run_at = NULL, updated_at = ?
           WHERE id = ? AND job_key = ? AND status = 'active'`,
          [now, id, key],
        )
        return
      }
      const open = openRun(id, key)
      if (open) {
        const stored = db.get<{ state: string | null }>(
          'SELECT progress AS state FROM schedule_runs WHERE rowid = ?',
          [open.rid],
        )
        let progress = stored?.state ? (JSON.parse(stored.state) as RunProgress) : startProgress()
        if (info.reason === 'parked')
          progress = {
            ...progress,
            outcome: Object.keys(progress.pending).length ? 'waiting_approval' : 'needs_attention',
            needsAttention: true,
          }
        else if (progress.outcome === 'running') progress = { ...progress, outcome: 'ran' }
        saveProgress(open.rid, expireProgress(progress, now))
      }
      if (info.nextRunAt === null) {
        db.exec(
          `UPDATE schedules SET status = 'ended', next_run_at = NULL, updated_at = ? WHERE id = ? AND status = 'active'`,
          [now, id],
        )
        return
      }
      db.exec(`UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE id = ? AND status = 'active'`, [
        info.nextRunAt,
        now,
        id,
      ])
    },
    recordFailure(key, info) {
      const id = idOf(key)
      if (!id || !load(id)) return
      const reason = info.reason.slice(0, 64)
      const detail = clipDetail(info.detail)
      // An identified interruption belongs to its receipt, not another open run of the same job.
      const open =
        reason === 'approval_pending_previous_run' ||
        reason === 'invalid_rule' ||
        (reason === 'interrupted' && info.runId)
          ? undefined
          : openRun(id, key)
      if (open && (reason !== 'interrupted' || open.outcome === 'running')) {
        db.exec(
          `UPDATE schedule_runs SET outcome = 'failed', ended_at = ?, reason = ?, detail = ? WHERE rowid = ?`,
          [info.at, reason, detail ?? null, open.rid],
        )
        return
      }
      insertRun(
        id,
        key,
        {
          at: info.at,
          outcome: 'failed',
          endedAt: info.at,
          reason,
          ...(detail ? { detail } : {}),
          ...(info.sessionKey ? { sessionKey: info.sessionKey } : {}),
        },
        info.runId,
      )
    },
    stillWaiting(key) {
      const id = idOf(key)
      if (!id) return true
      return load(id)?.status === 'active'
    },
    recentDelivery(sessionKey, since) {
      return db.get<{ title: string; prompt: string }>(
        `SELECT s.title AS title, s.prompt AS prompt FROM schedule_runs r
         JOIN schedules s ON s.id = r.schedule_id
         WHERE r.session_key = ? AND r.at >= ? AND r.outcome != 'failed' ORDER BY r.at DESC LIMIT 1`,
        [sessionKey, since],
      )
    },
  }
}

/** Checks a new-session target against this computer: the workspace, loop, bundles, preset and model. */
export type ScheduleTargetCheck = (target: NewSessionTarget) => Promise<ScheduleCode | undefined>

export function createSchedulesPort(
  db: ScheduleDb,
  jobs: ScheduleJobs,
  clock: () => number = () => Date.now(),
  check?: ScheduleTargetCheck,
  policy?: ScheduleTargetPolicy,
) {
  const catalog = openScheduleCatalog(db, jobs, clock, policy)
  const verify = async (target: unknown) => {
    const compiled = compileTarget(target)
    if (compiled.kind === 'new-session' && check) {
      const code = await check(compiled)
      if (code) reject(code)
    }
  }
  return {
    catalog,
    list(params: SchedulesListParams & { workspaceSessionKeys?: readonly string[] }) {
      return Promise.resolve({
        schedules: catalog.list({
          ...(params.scope === 'session' ? { sessionKey: params.sessionKey } : {}),
          includeArchived: params.includeArchived === true,
          ...(params.search ? { search: params.search } : {}),
          ...(params.targetKind ? { targetKind: params.targetKind } : {}),
          ...(params.workspace
            ? { workspace: params.workspace, workspaceSessionKeys: params.workspaceSessionKeys ?? [] }
            : {}),
          ...(params.status ? { status: params.status } : {}),
        }),
        ...(params.scope === 'all' ? { activity: catalog.activity() } : {}),
      })
    },
    async upsert(params: unknown, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const body = params as ScheduleWrite
      if (body.id) {
        if (body.target !== undefined) await verify(body.target)
        signal?.throwIfAborted()
        return catalog.update({ ...body, id: body.id })
      }
      await verify(body.target)
      signal?.throwIfAborted()
      return catalog.create(body)
    },
    archive(params: { id: string }) {
      return Promise.resolve(catalog.archive(params.id))
    },
    control(params: { id: string; action: 'run' | 'pause' | 'resume' }) {
      return Promise.resolve(catalog.control(params.id, params.action))
    },
    read(id: string) {
      const row = catalog.read(id)
      if (!row) return Promise.resolve(undefined)
      const sessionKey = row.target.kind === 'session' ? row.target.sessionKey : row.origin
      return Promise.resolve({ ...(sessionKey ? { sessionKey } : {}), target: row.target })
    },
    boundSessionKeys() {
      return Promise.resolve(catalog.boundSessionKeys())
    },
    history(params: SchedulesHistoryParams) {
      return Promise.resolve(catalog.history(params))
    },
    receipt(params: SchedulesReceiptParams) {
      return Promise.resolve(catalog.receipt(params))
    },
    targetOf: catalog.targetOf,
    recordDispatch: catalog.recordDispatch,
    noteSettlement: catalog.noteSettlement,
    recordFailure: catalog.recordFailure,
    stillWaiting: catalog.stillWaiting,
    observeSession: catalog.observeSession,
    hasWaiting: catalog.hasWaiting,
    notificationSession: catalog.notificationSession,
  }
}
