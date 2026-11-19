import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Event } from '@agnes/core'
import { prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { syncCommittedWal } from '../../src/adapters/sqlite-durability.js'
import { initializeObserverPins, observerRetention } from '../../src/adapters/storage-observer-retention.js'
import { observerSources } from '../../src/adapters/storage-observer-scan.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

const state = vi.hoisted(() => ({
  opened: [] as string[],
  synced: [] as string[],
  executed: [] as string[],
}))
// Records which files the commit sync opens and flushes; the real file operations still run.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      state.opened.push(String(args[0]))
      const handle = await actual.open(...args)
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        state.synced.push(String(args[0]))
        return sync()
      }
      return handle
    },
  }
})
// Records every statement executed directly on a connection, such as PRAGMA changes.
vi.mock('node:sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:sqlite')>()
  class TrackedDatabase extends actual.DatabaseSync {
    override exec(sql: string) {
      state.executed.push(sql)
      return super.exec(sql)
    }
  }
  return { ...actual, DatabaseSync: TrackedDatabase }
})

const signal = new AbortController().signal
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agnes-observer-retention-'))
  state.opened.length = 0
  state.synced.length = 0
  state.executed.length = 0
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

async function seeded(file: string) {
  const storage = createSqliteStorage({ file })
  await storage.open('one', { writerRunId: 'writer', ttlMs: 60_000 })
  const inputs = [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })]
  const integrity = prepareIntegrity(
    'one',
    inputs.map((e, i) => ({ ...e, seq: i + 1 }) as Event),
    { lastSeq: 0, legacyThroughSeq: 0, headDigest: null },
  )
  await storage.commit('one', { expectedWriterRunId: 'writer', events: inputs, integrity: integrity.entries })
  return storage
}

describe('Observer pin durability', () => {
  it('acknowledges a pin or release only after its committed binding is synced', async () => {
    const file = join(dir, 'sessions.db')
    const db = new DatabaseSync(file)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(
      'CREATE TABLE sessions (session_key TEXT PRIMARY KEY, format_version INTEGER NOT NULL DEFAULT 1, parent_key TEXT, boundary_seq INTEGER)',
    )
    db.exec(
      'CREATE TABLE events (session_key TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (session_key, seq))',
    )
    db.exec("INSERT INTO sessions (session_key) VALUES ('one')")
    db.exec("INSERT INTO events VALUES ('one', 1), ('one', 2)")
    const tx = <T>(fn: () => T): T => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const value = fn()
        db.exec('COMMIT')
        return value
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    initializeObserverPins(db, tx)
    let gate = deferred()
    const retention = observerRetention(
      db,
      tx,
      () => [{ key: 'one', fromSeq: 1, throughSeq: 2 }],
      () => gate.promise,
    )
    const reader = new DatabaseSync(file, { readOnly: true })
    const bound = () => reader.prepare('SELECT count(*) AS n FROM observer_pins_v1').get() as { n: number }
    try {
      let settled = false
      const pin = retention.pin({ sessionId: 'one', fromSeq: 1, toSeq: 2, reasonId: 'keep' }, signal)
      void pin.then(() => {
        settled = true
      })
      // Committed and already protecting the source, but not acknowledged until the sync completes.
      expect(bound().n).toBe(1)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      let drained = false
      const drain = retention.drain().then(() => {
        drained = true
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(drained).toBe(false)
      gate.resolve()
      await pin
      await drain
      gate = deferred()
      settled = false
      const release = retention.release('keep', signal)
      void release.then(() => {
        settled = true
      })
      expect(bound().n).toBe(0)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      gate.resolve()
      await release
      // A failed sync is never acknowledged; the committed binding conservatively stays.
      const failing = observerRetention(
        db,
        tx,
        () => [{ key: 'one', fromSeq: 1, throughSeq: 2 }],
        () => Promise.reject(Error('sync failed')),
      )
      await expect(
        failing.pin({ sessionId: 'one', fromSeq: 1, toSeq: 2, reasonId: 'kept' }, signal),
      ).rejects.toThrow(/sync failed/)
      expect(bound().n).toBe(1)
    } finally {
      reader.close()
      db.close()
    }
  })

  it('syncs the WAL of the actual ledger and never changes connection settings', async () => {
    const file = join(dir, 'sessions.db')
    const storage = await seeded(file)
    try {
      state.executed.length = 0
      state.synced.length = 0
      await storage.observer.pin({ sessionId: 'one', fromSeq: 1, toSeq: 2, reasonId: 'keep' }, signal)
      await storage.observer.release('keep', signal)
      expect(state.synced).toEqual([`${file}-wal`, `${file}-wal`])
      // A flag PRAGMA would expire every prepared statement of the session writer.
      expect(state.executed.filter((sql) => /PRAGMA/i.test(sql))).toEqual([])
      const reader = new DatabaseSync(file, { readOnly: true })
      try {
        expect(observerSources(reader, 'one', 2)).toEqual([{ key: 'one', fromSeq: 1, throughSeq: 2 }])
      } finally {
        reader.close()
      }
    } finally {
      await storage.close()
    }
  })

  it('syncs the database itself when no WAL remains and refuses a missing database', async () => {
    const file = join(dir, 'sessions.db')
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE t (x)')
    db.close()
    await syncCommittedWal(file)
    expect(state.synced).toEqual([file])
    await expect(syncCommittedWal(join(dir, 'missing.db'))).rejects.toThrow(/ENOENT/)
  })
})
