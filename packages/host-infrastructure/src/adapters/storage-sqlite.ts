import {
  isTombstone,
  keyBytes,
  keyText,
  LEAN_COLUMNS,
  ownerFile,
  type Row,
  rowToEvent,
  rowToIntegrity,
  toSqlParams,
} from './sqlite-event-codec.js'

export { daemonOwnershipStamp } from './daemon-ownership-stamp.js'
export { ownerFile } from './sqlite-event-codec.js'
export { sqliteHistoryNode, sqliteHistoryRows } from './sqlite-history-rows.js'

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type ChildControlStore,
  type CommitTx,
  CoreError,
  type Event,
  type IntegrityRow,
  type IntegrityScanQuery,
  type LeaseClaim,
  type OpenResult,
  type RegisterRow,
  registerKey,
  SCAN_PAGE_MAX,
  type ScanQuery,
  type SessionKey,
  type StorageAdapter,
  scanTruncated,
} from '@agnes/core'
import { assertContextFormat, leanEvents, optedIn, privateFields } from '@agnes/core-ledger'
import type { VerifiedHead } from '@agnes/core-ledger/log/verified-head'
import type { PersistenceSqliteSchemaObject } from '@agnes/extension-api'
import { assertSessionTreeTableName } from '@agnes/host-common/session-tree-schema'
import { jcs } from '@agnes/protocol'
import { sqliteChildControl } from './child-control-sqlite.js'
import { bindDaemonOwnershipTable, DAEMON_TABLE_OWNER } from './daemon-ownership-stamp.js'
import { DDL } from './ddl.js'
import { preparedStatement } from './prepared-statements.js'
import { assertOwnedSql, confineToOwnFile } from './sql-guard.js'
import { sqliteContext } from './sqlite-context.js'
import { syncCheckpointsToMedium } from './sqlite-durability.js'
import { guardedTransaction, ownerConnections, recoverableLedger } from './sqlite-guard.js'
import { sqliteHistoryReadMarker } from './sqlite-history-read-stamp.js'
import { bindSqliteHistoryReader } from './sqlite-history-rows.js'
import { preserveLedgerText } from './sqlite-utf16-bindings.js'
import {
  assertDataDirVersion,
  checkDataDirBeforeOpen,
  enableWal,
  prepareDataDir,
} from './storage-sqlite-data-dir.js'
import { assertStoredHead, recordStoredHead } from './storage-sqlite-head.js'
import { verifiedHeadStore } from './storage-sqlite-verified-head.js'
import { writerLeases } from './writer-leases.js'

// Re-exported from the module that uses it: a caller wanting the schema reaches for the storage
// adapter, not for a file whose name it would have to know.
export { DDL } from './ddl.js'
export { DATA_DIR_VERSION } from './storage-sqlite-data-dir.js'

/** The value kinds SQLite can carry in a bound parameter. */
export type SqlParam = null | number | bigint | string | Uint8Array

export type TableHandle = {
  name: string
  exec(sql: string): void
  run(sql: string, params?: readonly unknown[]): { changes: number }
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T[]
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T | undefined
  transaction<T>(fn: () => T): T
  schema(): readonly PersistenceSqliteSchemaObject[]
}
export type TableStore = { table(name: string): TableHandle }
export type CrashReclaimClaim = {
  sessionKey: string
  runId: string
  until: number
  generation: number
}
/**
 * The only core-ledger access the daemon supervisor receives. It deliberately exposes operations,
 * not a SQL handle: package table isolation remains intact while crash recovery can inspect and
 * release an expired writer claim without opening a second unrestricted connection.
 */
export type CrashReclaimStore = {
  listExpired(now: number): CrashReclaimClaim[]
  /**
   * Null unless the claim is still the expired row the listing saw. Otherwise reports the open turn
   * on any lane, and deletes the claim, still conditioned on that row, when there is none. The check,
   * the read and the delete share one transaction, so a writer taking its lease back cannot land
   * between them.
   */
  claimForReclaim(
    sessionKey: string,
    runId: string,
    until: number,
    now: number,
  ): { opState: { seq: number; data: unknown } | undefined; seq: number } | null
}
export interface SqliteStorage extends StorageAdapter, ChildControlStore {
  readonly contextV2: NonNullable<StorageAdapter['contextV2']>
  createDelegatedChild(
    input: Parameters<ChildControlStore['createDelegatedChild']>[0] & {
      contextPipeline?: import('@agnes/protocol/gen/context-pipeline').ContextPipelinePins
    },
  ): ReturnType<ChildControlStore['createDelegatedChild']>

  readIntegrityFailure(key: string): Promise<{ seq?: number } | undefined>
  writeIntegrityFailure(key: string, failure: { seq?: number }): Promise<void>
  scanLean: NonNullable<StorageAdapter['scanLean']>
  /** Always kept here, in `ledger_verified_head_v1`. */
  readVerifiedHead(key: SessionKey): Promise<VerifiedHead | undefined>
  writeVerifiedHead(head: VerifiedHead, opts?: { force?: boolean }): Promise<void>
  deleteVerifiedHead(key: SessionKey): Promise<void>
  integrityDigestAt(key: SessionKey, seq: number): Promise<string | null | undefined>
  readonly file: string
  /**
   * A package's own tables, on its own connection. A separate file is not by itself an isolation
   * story: SQL reaching a handle could name a second file with ATTACH and read the ledger or
   * another package's store, so every statement is refused before it can — textually by the keyword
   * gate in `sql-guard.ts`, and again inside SQLite by an authorizer on the connection. Both layers
   * are present on every runtime this package supports: the authorizer needs Node 24.10, which
   * `engines` requires, and its absence is refused at assembly rather than skipped. What remains
   * reachable is the owner's own file. The file name carries the whole owner id reversibly, so it
   * is one owner per file rather than a name that merely tends not to repeat.
   */
  tables(owner: string): TableStore
  discardNewSession(key: SessionKey, expectedWriterRunId: string, claim?: LeaseClaim): Promise<void>
  readonly crashReclaim: CrashReclaimStore
  coreTableNames(): string[]
  journalMode(): string
}

const TABLE_NAME = /^[a-z][a-z0-9_]{0,63}$/
const MAX_LIMIT = SCAN_PAGE_MAX
const artifactHistoryStamps = new WeakMap<SqliteStorage, (childKey: string) => symbol | undefined>()

/** Observe storage changes for the daemon's existing scan. Authorization stays with the caller. */
export function daemonArtifactHistoryStamp(storage: SqliteStorage, childKey: string): symbol | undefined {
  return artifactHistoryStamps.get(storage)?.(childKey)
}

export function createSqliteStorage(opts: {
  file: string
  clock?: () => number
  tablesDir?: string
}): SqliteStorage {
  checkDataDirBeforeOpen({
    file: opts.file,
    tablesDir: opts.tablesDir ?? join(dirname(opts.file), 'tables'),
  })
  const owned = ownerConnections()
  const grants = { active: new Map<string, string>(), idle: randomUUID() }
  const { storage, artifactHistoryStamp } = recoverableLedger(
    opts.file,
    (db, retire) => ({
      storage: openSqliteStorage(db, opts, owned, retire, grants),
      readHistoryMarker: sqliteHistoryReadMarker(db),
    }),
    owned.close,
  )
  artifactHistoryStamps.set(storage, artifactHistoryStamp)
  const openOnce = storage.open
  storage.open = async (key, claim) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await openOnce(key, claim)
      } catch (error) {
        if (!(error instanceof CoreError) || error.code !== 'E_WRITER_LEASE' || attempt >= 3) throw error
        // Release both the transaction and the adapter's admission queue so a pending release can run.
        await delay(10 * 2 ** attempt * (1 + Math.random()))
      }
    }
  }
  return storage
}

function openSqliteStorage(
  db: DatabaseSync,
  opts: Parameters<typeof createSqliteStorage>[0],
  owned: ReturnType<typeof ownerConnections>,
  retire: (error: unknown) => void,
  grants: Parameters<typeof writerLeases>[2],
): SqliteStorage {
  const tablesDir = opts.tablesDir ?? join(dirname(opts.file), 'tables')
  let closed = false
  const clock = opts.clock ?? (() => Date.now())
  // Another process (the artifact GC, a second daemon) may hold the write lock briefly: wait for it
  // instead of failing the commit. The wait is synchronous and blocks this thread for up to 5 s.
  db.exec('PRAGMA busy_timeout = 5000')
  const checkSessionKey = preserveLedgerText(db)
  // Recheck after opening and again under the initialization lock before creating tables.
  assertDataDirVersion(db, { file: opts.file, tablesDir })
  enableWal(db)
  db.exec('PRAGMA synchronous = NORMAL')
  syncCheckpointsToMedium(db)
  db.exec('PRAGMA foreign_keys = ON')
  prepareDataDir(db, { file: opts.file, tablesDir }, DDL, retire)
  const leases = writerLeases(db, clock, grants)
  const q = {
    lease: db.prepare('SELECT run_id, until FROM writer_claims WHERE session_key = ?'),
    session: db.prepare(
      'SELECT format_version, parent_key, boundary_seq FROM sessions WHERE session_key = ?',
    ),
    insertSession: db.prepare(
      'INSERT OR IGNORE INTO sessions (session_key, format_version, parent_key, boundary_seq, created_at) VALUES (?, ?, ?, ?, ?)',
    ),
    insertChildSession: db.prepare(
      'INSERT INTO sessions (session_key, format_version, parent_key, boundary_seq, created_at) VALUES (?, ?, ?, ?, ?)',
    ),
    lastSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE session_key = ?'),
    ledgerStats: db.prepare(
      'SELECT COALESCE(SUM(octet_length(data)), 0) AS total, COALESCE(MAX(octet_length(data)), 0) AS max FROM events WHERE session_key = ?',
    ),
    insertContextRow: db.prepare(
      'INSERT INTO ledger_context_rows_v2 (session_key, seq, fields) VALUES (?, ?, ?)',
    ),
    insertEvent: db.prepare(
      'INSERT INTO events (session_key, seq, ts, id, type, lane, v, actor, origin, trust, register, ignorable, surface_op, source_event_seqs, data, integrity_mode, integrity_prev, integrity_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    registerSeq: db.prepare('SELECT seq FROM registers WHERE session_key = ? AND register = ? AND key = ?'),
    upsertRegister: db.prepare(
      'INSERT INTO registers (session_key, register, key, seq, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_key, register, key) DO UPDATE SET seq = excluded.seq, data = excluded.data',
    ),
    deleteRegister: db.prepare('DELETE FROM registers WHERE session_key = ? AND register = ? AND key = ?'),
    registers: db.prepare(
      'SELECT register, key, seq, data FROM registers WHERE session_key = ? ORDER BY register, key',
    ),
    expiredClaims: db.prepare(
      'SELECT session_key, run_id, until, generation FROM writer_claims WHERE until < ? ORDER BY until',
    ),
    opStates: db.prepare(
      'SELECT seq, data FROM registers WHERE session_key = ? AND register = ? ORDER BY seq DESC',
    ),
    releaseExpired: db.prepare(
      'DELETE FROM writer_claims WHERE session_key = ? AND run_id = ? AND until = ? AND until < ?',
    ),
    deleteEvents: db.prepare('DELETE FROM events WHERE session_key = ?'),
    deleteRegisters: db.prepare('DELETE FROM registers WHERE session_key = ?'),
    deleteLease: db.prepare('DELETE FROM writer_claims WHERE session_key = ? AND run_id = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE session_key = ?'),
    deleteVerifiedHead: db.prepare('DELETE FROM ledger_verified_head_v1 WHERE session_key = ?'),
  }
  const tx = <T>(fn: () => T, mode: 'read' | 'write' = 'write'): T => guardedTransaction(db, fn, retire, mode)

  function parentOf(key: SessionKey): { key: SessionKey; boundarySeq: number } | undefined {
    checkSessionKey?.(key)
    const s = q.session.get(key) as { parent_key: string | null; boundary_seq: number | null } | undefined
    return s?.parent_key ? { key: s.parent_key, boundarySeq: s.boundary_seq as number } : undefined
  }
  function lastSeq(key: SessionKey): number {
    const own = (q.lastSeq.get(key) as { s: number }).s
    if (own > 0) return own
    return parentOf(key)?.boundarySeq ?? 0
  }
  function effectiveRegisterSeq(key: SessionKey, register: string, rk: string): number | null {
    const own = q.registerSeq.get(key, register, keyBytes(rk)) as { seq: number } | undefined
    if (own || register === 'op.state' || !parentOf(key)) return own?.seq ?? null
    // A missing local cell can also mean a local deletion. Walk register events newest
    // first through each fork point; never consult the parent's current materialized row.
    const rows = preparedStatement(
      db,
      'SELECT * FROM events WHERE session_key = ? AND register = ? AND seq <= ? ORDER BY seq DESC',
    )
    const seen = new Set<string>()
    let upper = Number.MAX_SAFE_INTEGER
    for (;;) {
      if (seen.has(key) || seen.size >= 64)
        throw new CoreError('E_LEDGER_INTEGRITY', 'invalid session ancestry')
      seen.add(key)
      for (const raw of rows.iterate(key, register, upper)) {
        const event = rowToEvent(raw as unknown as Row)
        if (registerKey(event) === rk) return isTombstone(register, event.data) ? null : event.seq
      }
      const parent = parentOf(key)
      if (!parent) return null
      key = parent.key
      upper = Math.min(upper, parent.boundarySeq)
    }
  }

  /** Up to `take` matching rows, the parent prefix included; the caller decides what `take` means. */
  function scanRows(
    key: SessionKey,
    qy: ScanQuery,
    take: number,
    lean = false,
    seen = new Set<string>(),
  ): Event[] {
    if (seen.has(key) || seen.size >= 64)
      throw new CoreError('E_LEDGER_INTEGRITY', 'invalid session ancestry')
    seen.add(key)
    const parent = parentOf(key)
    const where: string[] = ['session_key = ?']
    const params: SqlParam[] = [key]
    if (qy.fromSeq !== undefined) {
      where.push('seq >= ?')
      params.push(qy.fromSeq)
    }
    if (qy.toSeq !== undefined) {
      where.push('seq <= ?')
      params.push(qy.toSeq)
    }
    if (qy.lane) {
      where.push('lane = ?')
      params.push(keyBytes(qy.lane))
    }
    if (qy.type) {
      const types = Array.isArray(qy.type) ? qy.type : [qy.type]
      where.push(`type IN (${types.map(() => '?').join(',')})`)
      params.push(...types)
    }
    const order = qy.order === 'desc' ? 'DESC' : 'ASC'
    const { fromSeq, toSeq } = qy
    // Keep walking ancestry even when a layer cannot contribute rows. Keep list filters on
    // the SQL path because the added upper bound can exceed SQLite's parameter limit.
    const emptyInheritedRange =
      seen.size > 1 &&
      fromSeq !== undefined &&
      toSeq !== undefined &&
      Number.isSafeInteger(fromSeq) &&
      Number.isSafeInteger(toSeq) &&
      fromSeq > toSeq &&
      typeof key === 'string' &&
      (qy.lane === undefined || typeof qy.lane === 'string') &&
      (qy.type === undefined || typeof qy.type === 'string') &&
      (qy.order === undefined || qy.order === 'asc' || qy.order === 'desc')
    const own = emptyInheritedRange
      ? []
      : (preparedStatement(
          db,
          `SELECT ${lean ? LEAN_COLUMNS : '*'} FROM events WHERE ${where.join(' AND ')} ORDER BY seq ${order} LIMIT ?`,
        ).all(...params, take) as unknown as Row[])
    let rows = lean ? leanEvents(own.map(rowToEvent)) : own.map(rowToEvent)
    if (parent) {
      const upper = qy.toSeq === undefined ? parent.boundarySeq : Math.min(qy.toSeq, parent.boundarySeq)
      const prefix = scanRows(parent.key, { ...qy, toSeq: upper }, take, lean, seen)
      rows = order === 'ASC' ? [...prefix, ...rows] : [...rows, ...prefix]
      rows = rows.slice(0, take)
    }
    return rows
  }

  function scanIntegrityRows(
    key: SessionKey,
    qy: IntegrityScanQuery,
    seen = new Set<string>(),
  ): IntegrityRow[] {
    if (seen.has(key) || seen.size >= 64)
      throw new CoreError('E_LEDGER_INTEGRITY', 'invalid session ancestry')
    seen.add(key)
    const take = Math.min(qy.limit, MAX_LIMIT)
    const parent = parentOf(key)
    const prefix =
      parent && qy.fromSeq <= parent.boundarySeq
        ? scanIntegrityRows(
            parent.key,
            { ...qy, toSeq: Math.min(qy.toSeq, parent.boundarySeq), limit: take },
            seen,
          )
        : []
    if (
      prefix.length >= take ||
      (parent &&
        qy.fromSeq <= parent.boundarySeq &&
        (prefix.at(-1)?.event.seq ?? 0) < Math.min(qy.toSeq, parent.boundarySeq))
    )
      return prefix
    const from = Math.max(qy.fromSeq, parent ? parent.boundarySeq + 1 : 1)
    const sizes = preparedStatement(
      db,
      'SELECT seq, octet_length(data) AS size FROM events WHERE session_key = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?',
    ).all(key, from, qy.toSeq, take - prefix.length) as Array<{ seq: number; size: number }>
    let end = from - 1
    let bytes = 0
    for (const row of sizes) {
      if (end >= from && bytes + row.size > 8 * 1024 * 1024) break
      end = row.seq
      bytes += row.size
    }
    const own = preparedStatement(
      db,
      'SELECT e.*, c.fields FROM events e LEFT JOIN ledger_context_rows_v2 c USING(session_key, seq) WHERE e.session_key = ? AND e.seq >= ? AND e.seq <= ? ORDER BY e.seq ASC LIMIT ?',
    ).all(key, from, end, take - prefix.length) as unknown as Row[]
    return [...prefix, ...own.map(rowToIntegrity)]
  }

  const context = sqliteContext(
    db,
    (key, seq) => scanIntegrityRows(key, { fromSeq: seq, toSeq: seq, limit: 1 })[0],
  )
  const childControl = sqliteChildControl(db, tx, clock, context)

  return {
    file: opts.file,
    contextV2: bindSqliteHistoryReader(db, {
      inspect: async (key) => tx(() => context.inspect(key), 'read'),
      boundary: async (key, seq) => tx(() => context.boundary(key, seq), 'read'),
    }),
    ...childControl,
    ...verifiedHeadStore(db, parentOf),
    async clearWriterLease(key) {
      tx(() => {
        db.prepare('DELETE FROM writer_claims WHERE session_key = ?').run(key)
      })
    },
    async open(key, claim): Promise<OpenResult> {
      const probe = await leases.probe(key)
      const opened = tx(() => {
        checkSessionKey?.(key)
        const created =
          Number(
            q.insertSession.run(
              key,
              optedIn(claim.contextPipeline) ? 2 : 1,
              null,
              null,
              new Date(clock()).toISOString(),
            ).changes,
          ) === 1
        const token = leases.acquire(key, claim.writerRunId, claim.ttlMs, probe)
        const version = (q.session.get(key) as { format_version: number }).format_version
        assertContextFormat(version, key, opts.file)
        if (created && version === 2)
          context.save(key, { formatVersion: 2, contextPipeline: claim.contextPipeline! })
        const metadata = version === 2 ? context.metadata(key) : undefined
        if (
          claim.contextPipeline &&
          (metadata
            ? jcs(claim.contextPipeline) !== jcs(metadata.contextPipeline)
            : optedIn(claim.contextPipeline))
        )
          throw new CoreError('E_FORMAT', 'context pipeline pins differ from session creation')
        context.inspect(key, undefined, claim.initializeContext === true && !!claim.contextPipeline)

        if (created) recordStoredHead(db, key, 0, null)
        // New-product histories are never salvaged into an executable prefix after damage.
        assertStoredHead(db, key)
        const parent = parentOf(key)
        return {
          token,
          lastSeq: lastSeq(key),
          formatVersion: version,
          ...(metadata ? { contextMetadata: metadata } : {}),
          ...(created ? { created: true } : {}),
          ...(parent ? { parent } : {}),
        }
      })
      const { token, ...result } = opened
      grants.active.set(key, token)
      return result
    },
    async commit(key, c: CommitTx) {
      if (c.opState && c.events.length === 0)
        throw new CoreError('E_STORAGE_FAULT', 'an op write needs at least one row in its batch')
      return tx(() => {
        leases.hold(key, c.expectedWriterRunId, c.claim, lastSeq)
        if (c.contextIncarnation !== undefined) {
          const actual = context.inspect(key, undefined, c.contextIncarnation === null)
          if ((actual?.incarnation ?? null) !== c.contextIncarnation)
            throw new CoreError('E_CAS', 'physical context writer changed')
        }
        if (c.expectedRegisterSeq) {
          const cur = effectiveRegisterSeq(key, c.expectedRegisterSeq.register, c.expectedRegisterSeq.key)
          if (cur !== c.expectedRegisterSeq.seq)
            throw new CoreError('E_CAS', 'register seq mismatch', {
              register: c.expectedRegisterSeq.register,
              key: c.expectedRegisterSeq.key,
              expected: c.expectedRegisterSeq.seq,
              actual: cur,
            })
        }
        let seq = lastSeq(key)
        const seqs: number[] = []
        const expectedSeqs = c.events.map((_, index) => seq + index + 1)
        if (
          c.integrity &&
          (c.integrity.length !== c.events.length ||
            c.integrity.some((entry, index) => entry.seq !== expectedSeqs[index]))
        )
          throw new CoreError('E_STORAGE_FAULT', 'integrity metadata does not match assigned sequences')
        for (const [index, e] of c.events.entries()) {
          seq++
          const integrity = c.integrity?.[index]
          q.insertEvent.run(
            key,
            seq,
            e.ts,
            e.id,
            e.type,
            keyBytes(e.lane ?? 'main'),
            e.v ?? 1,
            JSON.stringify(e.actor),
            e.origin,
            e.trust,
            e.register ?? null,
            e.ignorable ? 1 : null,
            e.surfaceOp ? JSON.stringify(e.surfaceOp) : null,
            e.sourceEventSeqs ? JSON.stringify(e.sourceEventSeqs) : null,
            JSON.stringify(e.data),
            integrity?.mode ?? null,
            integrity?.previousDigest ?? null,
            integrity?.digest ?? null,
          )
          const fields = privateFields(e)
          if (fields) q.insertContextRow.run(key, seq, JSON.stringify(fields))
          if (e.register) {
            const rk = registerKey({ ...e, seq })
            if (isTombstone(e.register, e.data)) q.deleteRegister.run(key, e.register, keyBytes(rk))
            else q.upsertRegister.run(key, e.register, keyBytes(rk), seq, JSON.stringify(e.data))
          }
          seqs.push(seq)
        }
        if (seqs.length > 0) recordStoredHead(db, key, seq, c.integrity?.at(-1)?.digest ?? null)
        if (c.opState) {
          const lane = keyBytes(c.opState.lane)
          if (c.opState.data === null) q.deleteRegister.run(key, 'op.state', lane)
          else q.upsertRegister.run(key, 'op.state', lane, seq, JSON.stringify(c.opState.data))
        }
        return { firstSeq: seqs[0] as number, seqs, ...(c.opState ? { opState: { seq } } : {}) }
      })
    },
    // The old body computed `clock() + Math.max(l.until - clock(), 1)`, which is `l.until` — renew
    // never moved the deadline. The ttl the writer opened with is stored on the claim so a renewal
    // can extend by it without the caller having to repeat it (StorageAdapter.renew takes no ttl).
    async renew(key, runId, claim) {
      tx(() => leases.hold(key, runId, claim, lastSeq, true))
    },
    async release(key, runId) {
      if (tx(() => leases.release(key, runId))) grants.active.delete(key)
    },
    async discardNewSession(key, runId, claim) {
      tx(() => {
        leases.hold(key, runId, claim, lastSeq)
        q.deleteEvents.run(key)
        q.deleteRegisters.run(key)
        q.deleteLease.run(key, runId)
        q.deleteSession.run(key)
        q.deleteVerifiedHead.run(key)
      })
      grants.active.delete(key)
    },
    async scan(key, qy) {
      if (qy.toSeq === undefined && qy.limit === undefined)
        throw new CoreError('E_SCAN_UNBOUNDED', 'scan needs toSeq or limit', {})
      if (qy.limit !== undefined && (!Number.isSafeInteger(qy.limit) || qy.limit <= 0))
        throw new CoreError('E_SCAN_UNBOUNDED', 'scan limit must be a positive integer', {})
      // A page is read as asked. A request for everything reads one row past the page, and that
      // row's presence is the whole test for "there was more than fits".
      if (qy.limit !== undefined && qy.limit <= SCAN_PAGE_MAX) return scanRows(key, qy, qy.limit)
      const rows = scanRows(key, qy, SCAN_PAGE_MAX + 1)
      if (rows.length > SCAN_PAGE_MAX) throw scanTruncated(qy)
      return rows
    },
    async scanLean(key, qy) {
      if (!Number.isSafeInteger(qy.limit) || !qy.limit || qy.limit < 1 || qy.limit > SCAN_PAGE_MAX)
        throw new CoreError('E_SCAN_UNBOUNDED', 'lean scan needs a bounded page')
      return scanRows(key, qy, qy.limit, true)
    },
    async scanIntegrity(key, qy) {
      if (!Number.isSafeInteger(qy.limit) || qy.limit <= 0)
        throw new CoreError('E_SCAN_UNBOUNDED', 'integrity scan needs a positive limit')
      return scanIntegrityRows(key, qy)
    },
    async registers(key): Promise<RegisterRow[]> {
      return (
        q.registers.all(key) as unknown as Array<{
          register: string
          key: Uint8Array
          seq: number
          data: string
        }>
      ).map((r) => ({ register: r.register, key: keyText(r.key), seq: r.seq, data: JSON.parse(r.data) }))
    },
    async ledgerStats(key) {
      const row = q.ledgerStats.get(key) as { total: number; max: number }
      return { storedBytes: row.total, maxRowBytes: row.max }
    },
    async createChild(parentKey, boundarySeq, childKey, options) {
      tx(() => {
        checkSessionKey?.(parentKey)
        checkSessionKey?.(childKey)
        if (!q.session.get(parentKey) || boundarySeq > lastSeq(parentKey))
          throw new CoreError('E_STORAGE_FAULT', 'boundary beyond parent', { boundarySeq })
        const meta = context.child(
          parentKey,
          boundarySeq,
          options?.delegationKind ?? 'fork',
          options?.contextPipeline,
        )
        if (
          (options?.expectedParentIncarnation &&
            options.expectedParentIncarnation !== meta?.parentAnchor?.parentIncarnation) ||
          (options?.expectedBoundaryEventId &&
            options.expectedBoundaryEventId !== meta?.parentAnchor?.boundaryEventId)
        )
          throw new CoreError('E_CAS', 'fork context parent changed before creation')
        const existing = q.session.get(childKey) as
          | { parent_key: string | null; boundary_seq: number | null }
          | undefined
        if (existing) {
          if (existing.parent_key === parentKey && existing.boundary_seq === boundarySeq)
            return context.match(childKey, meta)
          throw new CoreError('E_STORAGE_FAULT', 'child key exists', { childKey })
        }
        try {
          q.insertChildSession.run(
            childKey,
            meta ? 2 : 1,
            parentKey,
            boundarySeq,
            new Date(clock()).toISOString(),
          )
          context.save(childKey, meta)
          recordStoredHead(db, childKey, 0, null)
        } catch {
          throw new CoreError('E_STORAGE_FAULT', 'child key exists', { childKey })
        }
      })
    },
    // Idempotent. Two owners legitimately close this handle: core's Kernel.close() closes the storage
    // it was given, and the adapter bundle that opened it closes it on the way down. DatabaseSync
    // throws on an already-closed handle, so without this the second one turns an orderly shutdown
    // into a reported teardown failure - and, on the forced path, into a race between the two.
    async close() {
      if (closed) return
      closed = true
      db.close()
    },
    coreTableNames: () =>
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
          .all() as unknown as Array<{
          name: string
        }>
      ).map((r) => r.name),
    journalMode: () => (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode,
    crashReclaim: {
      listExpired(now) {
        return (
          q.expiredClaims.all(now) as unknown as Array<{
            session_key: string
            run_id: string
            until: number
            generation: number
          }>
        ).map((row) => ({
          sessionKey: row.session_key,
          runId: row.run_id,
          until: row.until,
          generation: row.generation,
        }))
      },
      claimForReclaim(sessionKey, runId, until, now) {
        return tx(() => {
          const l = q.lease.get(sessionKey) as { run_id: string; until: number } | undefined
          if (l?.run_id !== runId || l.until !== until || l.until >= now) return null
          const turns = q.opStates.all(sessionKey, 'op.state') as Array<{ seq: number; data: string }>
          const open = turns.find((turn) => turn.data !== 'null')
          const seq = lastSeq(sessionKey)
          if (open) return { opState: { seq: open.seq, data: JSON.parse(open.data) }, seq }
          q.releaseExpired.run(sessionKey, runId, until, now)
          return { opState: undefined, seq }
        })
      },
    },
    tables(owner: string): TableStore {
      const observeDaemon = owner === DAEMON_TABLE_OWNER
      const file = join(tablesDir, `${ownerFile(owner)}.db`)
      mkdirSync(tablesDir, { recursive: true })
      const db = owned.open(
        file,
        (odb) => {
          // Jobs/schedules are shared by daemon and worker, just like the ledger.
          // Bound lock acquisition before installing the authorizer that refuses PRAGMA.
          odb.exec('PRAGMA busy_timeout = 5000')
          odb.exec('PRAGMA journal_mode = WAL')
          syncCheckpointsToMedium(odb)
          for (const row of odb.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table') as {
            name: string
          }[]) {
            assertSessionTreeTableName(row.name)
          }
          // After the journal pragma, not before: the authorizer refuses PRAGMA to everyone.
          confineToOwnFile(odb)
        },
        observeDaemon,
      )
      const use = <T>(fn: (db: DatabaseSync) => T) => owned.use(file, db, fn)
      const otx = <T>(fn: () => T): T => {
        return use(() => guardedTransaction(db, fn, (error) => owned.retire(file, db, error)))
      }
      const store: TableStore = {
        table(name: string): TableHandle {
          assertSessionTreeTableName(name)
          if (!TABLE_NAME.test(name)) throw new Error(`table name must match ${TABLE_NAME}: ${name}`)
          const table: TableHandle = {
            name,
            schema: () =>
              use(
                (db) =>
                  db
                    .prepare(
                      'SELECT type, name, tbl_name AS "table", sql FROM sqlite_master ORDER BY type, name',
                    )
                    .all() as unknown as PersistenceSqliteSchemaObject[],
              ),
            exec: (sql) => {
              assertOwnedSql(sql)
              use((db) => db.exec(sql))
            },
            run: (sql, params = []) => {
              assertOwnedSql(sql)
              return {
                changes: use((db) => Number(preparedStatement(db, sql).run(...toSqlParams(params)).changes)),
              }
            },
            all: <T>(sql: string, params: readonly unknown[] = []) => {
              assertOwnedSql(sql)
              return use((db) => preparedStatement(db, sql).all(...toSqlParams(params))) as unknown as T[]
            },
            get: <T>(sql: string, params: readonly unknown[] = []) => {
              assertOwnedSql(sql)
              return use((db) => preparedStatement(db, sql).get(...toSqlParams(params))) as unknown as
                | T
                | undefined
            },
            transaction: otx,
          }
          if (observeDaemon) bindDaemonOwnershipTable(store, table)
          return table
        },
      }
      if (observeDaemon) owned.bindDaemonStore(db, store)
      return store
    },
  }
}
