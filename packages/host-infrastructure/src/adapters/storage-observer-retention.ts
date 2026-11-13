import type { DatabaseSync } from 'node:sqlite'
import { CoreError } from '@agnes/core'
import type { PersistenceObserverReadPort } from '@agnes/extension-api'

export type SourceRange = { key: string; fromSeq: number; throughSeq: number }
type Pin = Parameters<PersistenceObserverReadPort['pin']>[0]

// Mutation triggers poison the header before any changed binding can become visible. Only the
// validated owning transaction clears it; an unexpected write is never silently adopted.
const invalidState = `
  NOT EXISTS (SELECT 1 FROM observer_pin_meta_v1 WHERE singleton = 1 AND version = 1 AND poisoned = 0)
  OR EXISTS (SELECT 1 FROM observer_pin_meta_v1 WHERE singleton != 1 OR version != 1 OR poisoned != 0)`

/** Persistent triggers also protect pins when a previous format-compatible binary performs cleanup. */
export const OBSERVER_RETENTION_DDL = [
  `CREATE TABLE observer_pin_meta_v1 (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL CHECK (version = 1), poisoned INTEGER NOT NULL CHECK (poisoned IN (0, 1))) STRICT`,
  `CREATE TABLE observer_pins_v1 (reason_id TEXT PRIMARY KEY, session_key TEXT NOT NULL,
    from_seq INTEGER NOT NULL CHECK (from_seq >= 1), to_seq INTEGER NOT NULL CHECK (to_seq >= from_seq),
    parts INTEGER NOT NULL CHECK (parts BETWEEN 1 AND 64)) STRICT`,
  `CREATE TABLE observer_pin_sources_v1 (reason_id TEXT NOT NULL REFERENCES observer_pins_v1(reason_id),
    source_key TEXT NOT NULL, from_seq INTEGER NOT NULL CHECK (from_seq >= 1),
    to_seq INTEGER NOT NULL CHECK (to_seq >= from_seq), PRIMARY KEY(reason_id, source_key)) STRICT`,
  `CREATE INDEX observer_pins_session_v1 ON observer_pins_v1(session_key)`,
  ...['observer_pins_v1', 'observer_pin_sources_v1'].flatMap((table) =>
    ['INSERT', 'UPDATE', 'DELETE'].map(
      (operation) =>
        `CREATE TRIGGER observer_pin_mark_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table} BEGIN
        UPDATE observer_pin_meta_v1 SET poisoned = 1 WHERE singleton = 1;
      END`,
    ),
  ),
  `CREATE INDEX observer_pin_sources_key_v1 ON observer_pin_sources_v1(source_key, from_seq, to_seq)`,
  `CREATE TRIGGER observer_pin_events_v1 BEFORE DELETE ON events BEGIN
    SELECT CASE WHEN ${invalidState} THEN RAISE(ABORT, 'observer pin state unavailable') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM observer_pin_sources_v1 WHERE source_key = OLD.session_key
      AND OLD.seq BETWEEN from_seq AND to_seq) THEN RAISE(ABORT, 'observer source pinned') END;
  END`,
  `CREATE TRIGGER observer_pin_sessions_v1 BEFORE DELETE ON sessions BEGIN
    SELECT CASE WHEN ${invalidState} THEN RAISE(ABORT, 'observer pin state unavailable') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM observer_pins_v1 WHERE session_key = OLD.session_key)
      OR EXISTS (SELECT 1 FROM observer_pin_sources_v1 WHERE source_key = OLD.session_key)
      THEN RAISE(ABORT, 'observer source pinned') END;
  END`,
]
const names = OBSERVER_RETENTION_DDL.map((sql) => sql.split(/\s+/)[2] as string)
const maxSqlLength = Math.max(...OBSERVER_RETENTION_DDL.map((sql) => sql.length))
const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()

export function assertObserverPinState(db: DatabaseSync): void {
  const objects = db
    .prepare(
      "SELECT name, substr(sql, 1, ?) AS sql FROM sqlite_master WHERE sql IS NOT NULL AND (name GLOB 'observer_pin*' OR tbl_name IN ('observer_pin_meta_v1', 'observer_pins_v1', 'observer_pin_sources_v1')) LIMIT ?",
    )
    .all(maxSqlLength + 1, names.length + 1) as {
    name: string
    sql: string
  }[]
  if (
    objects.length !== names.length ||
    objects.some((row) => {
      const index = names.indexOf(row.name)
      return (
        index < 0 ||
        typeof row.sql !== 'string' ||
        normalize(row.sql) !== normalize(OBSERVER_RETENTION_DDL[index] as string)
      )
    })
  )
    throw new CoreError('E_STORAGE_FAULT', 'observer pin schema unavailable')
  if ((db.prepare(`SELECT (${invalidState}) AS invalid`).get() as { invalid: number }).invalid)
    throw new CoreError('E_STORAGE_FAULT', 'observer pin state unavailable')
}

/** Only a wholly absent extension is initialized. Partial/unknown state is never repaired to empty. */
export function initializeObserverPins(db: DatabaseSync, tx: <T>(fn: () => T) => T): void {
  tx(() => {
    const found = db.prepare("SELECT 1 FROM sqlite_master WHERE name GLOB 'observer_pin*' LIMIT 1").get()
    if (found) return
    for (const sql of OBSERVER_RETENTION_DDL) db.exec(sql)
    db.prepare('INSERT INTO observer_pin_meta_v1 VALUES (1, 1, 0)').run()
  })
}

export function observerRetention(
  db: DatabaseSync,
  tx: <T>(fn: () => T) => T,
  sources: (key: string, toSeq: number) => SourceRange[],
): Pick<PersistenceObserverReadPort, 'pin' | 'release'> {
  // FULL WAL commits sync pin authority before callers may publish dependent pending work.
  const durable = <T>(fn: () => T): T => {
    const previous = (db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    const fullfsync = (db.prepare('PRAGMA fullfsync').get() as { fullfsync: number }).fullfsync
    db.exec('PRAGMA fullfsync = ON')
    db.exec('PRAGMA synchronous = FULL')
    try {
      return tx(fn)
    } finally {
      db.exec(`PRAGMA synchronous = ${previous}`)
      db.exec(`PRAGMA fullfsync = ${fullfsync}`)
    }
  }
  return {
    async pin(input: Pin, signal) {
      signal.throwIfAborted()
      if (
        typeof input.reasonId !== 'string' ||
        !input.reasonId ||
        typeof input.sessionId !== 'string' ||
        !input.sessionId ||
        !Number.isSafeInteger(input.fromSeq) ||
        input.fromSeq < 1 ||
        !Number.isSafeInteger(input.toSeq) ||
        input.toSeq < input.fromSeq
      )
        throw new RangeError('invalid observer pin range')
      durable(() => {
        assertObserverPinState(db)
        const ranges = sources(input.sessionId, input.toSeq)
          .filter((row) => row.throughSeq >= input.fromSeq)
          .map((row) => ({ ...row, fromSeq: Math.max(input.fromSeq, row.fromSeq) }))
        const existing = db
          .prepare('SELECT session_key, from_seq, to_seq FROM observer_pins_v1 WHERE reason_id = ?')
          .get(input.reasonId) as { session_key: string; from_seq: number; to_seq: number } | undefined
        if (existing) {
          if (
            existing.session_key !== input.sessionId ||
            existing.from_seq !== input.fromSeq ||
            existing.to_seq !== input.toSeq
          )
            throw new CoreError('E_STORAGE_FAULT', 'observer pin reason is already bound')
          const stored = db
            .prepare(
              'SELECT source_key AS key, from_seq AS fromSeq, to_seq AS throughSeq FROM observer_pin_sources_v1 WHERE reason_id = ? ORDER BY from_seq LIMIT 65',
            )
            .all(input.reasonId)
          if (JSON.stringify(stored) !== JSON.stringify(ranges))
            throw new CoreError('E_STORAGE_FAULT', 'observer pin ancestry changed')
          return
        }
        for (const range of ranges) {
          const edges = db
            .prepare('SELECT seq FROM events WHERE session_key = ? AND seq IN (?, ?)')
            .all(range.key, range.fromSeq, range.throughSeq)
          if (edges.length !== (range.fromSeq === range.throughSeq ? 1 : 2))
            throw new CoreError('E_LEDGER_INTEGRITY', 'observer pin source sequence missing')
        }
        db.prepare('INSERT INTO observer_pins_v1 VALUES (?, ?, ?, ?, ?)').run(
          input.reasonId,
          input.sessionId,
          input.fromSeq,
          input.toSeq,
          ranges.length,
        )
        for (const range of ranges)
          db.prepare('INSERT INTO observer_pin_sources_v1 VALUES (?, ?, ?, ?)').run(
            input.reasonId,
            range.key,
            range.fromSeq,
            range.throughSeq,
          )
        // Read back only this reason's bounded binding before clearing the mutation poison.
        const stored = db
          .prepare(
            'SELECT source_key AS key, from_seq AS fromSeq, to_seq AS throughSeq FROM observer_pin_sources_v1 WHERE reason_id = ? ORDER BY from_seq LIMIT 65',
          )
          .all(input.reasonId)
        if (JSON.stringify(stored) !== JSON.stringify(ranges))
          throw new CoreError('E_STORAGE_FAULT', 'observer pin binding verification failed')
        db.prepare('UPDATE observer_pin_meta_v1 SET poisoned = 0 WHERE singleton = 1').run()
      })
    },
    async release(reasonId, signal) {
      signal.throwIfAborted()
      durable(() => {
        assertObserverPinState(db)
        db.prepare('DELETE FROM observer_pin_sources_v1 WHERE reason_id = ?').run(reasonId)
        db.prepare('DELETE FROM observer_pins_v1 WHERE reason_id = ?').run(reasonId)
        if (
          db.prepare('SELECT 1 FROM observer_pin_sources_v1 WHERE reason_id = ? LIMIT 1').get(reasonId) ||
          db.prepare('SELECT 1 FROM observer_pins_v1 WHERE reason_id = ?').get(reasonId)
        )
          throw new CoreError('E_STORAGE_FAULT', 'observer pin release verification failed')
        db.prepare('UPDATE observer_pin_meta_v1 SET poisoned = 0 WHERE singleton = 1').run()
      })
    },
  }
}
