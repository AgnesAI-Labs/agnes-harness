import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { defaultIds, openTracked, projectUI, SessionLogImpl } from '@agnes/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pendingDecision } from '../../../core-ledger/testkit/decision.js'
import { ev } from '../../../host/test/adapters/events.js'
import { assertCaptureComplete, retireConnection } from '../../src/adapters/sqlite-guard.js'
import {
  createSqliteStorage,
  DDL,
  daemonArtifactHistoryStamp,
  ownerFile,
  type SqliteStorage,
} from '../../src/adapters/storage-sqlite.js'

describe('storage-sqlite', () => {
  // `now` is reset per test on purpose: as a module-scope `let` mutated by the lease test it made
  // every test after it run at t=3000, so the suite passed or failed depending on its order.
  let dir: string
  let s: SqliteStorage
  let now: number
  beforeEach(() => {
    now = 1_000
    dir = mkdtempSync(join(tmpdir(), 'agnes-sqlite-'))
    s = createSqliteStorage({
      file: join(dir, 'sessions.db'),
      clock: () => now,
      tablesDir: join(dir, 'tables'),
    })
  })
  afterEach(async () => {
    await s.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function ledgerConnection(): DatabaseSync {
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
    try {
      s.journalMode()
      const db = prepare.mock.contexts[0]
      if (!(db instanceof DatabaseSync)) throw new Error('Expected the ledger connection')
      return db
    } finally {
      prepare.mockRestore()
    }
  }

  it('recovers the connection after commit and rollback both fail', async () => {
    const claim = { writerRunId: 'owner', ttlMs: 30_000 }
    await s.open('healthy', claim)
    await s.createChild('healthy', 0, 'child')
    const originalScan = s.scan
    const artifactBefore = daemonArtifactHistoryStamp(s, 'child')
    expect(typeof artifactBefore).toBe('symbol')
    const before = await s.historyReadStamp?.('healthy')
    expect(typeof before).toBe('symbol')
    const table = s.tables('@test/owner').table('local_items')
    table.exec('CREATE TABLE local_items (v INTEGER)')
    const exec = DatabaseSync.prototype.exec
    const fault = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === 'COMMIT' || sql === 'ROLLBACK') throw new Error('injected transaction fault')
      return exec.call(this, sql)
    })
    try {
      await expect(s.open('failed', claim)).rejects.toThrow()
      expect(() => table.transaction(() => table.exec('INSERT INTO local_items VALUES (1)'))).toThrow()
    } finally {
      fault.mockRestore()
    }
    await expect(s.historyReadStamp?.('healthy')).resolves.toBeUndefined()
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
    try {
      expect(daemonArtifactHistoryStamp(s, 'child')).toBeUndefined()
      expect(prepare).not.toHaveBeenCalled()
    } finally {
      prepare.mockRestore()
    }
    await expect(originalScan('child', { limit: 1 })).resolves.toEqual([])
    expect(s.scan).toBe(originalScan)
    const artifactAfter = daemonArtifactHistoryStamp(s, 'child')
    expect(typeof artifactAfter).toBe('symbol')
    expect(artifactAfter).not.toBe(artifactBefore)
    expect(() => table.transaction(() => table.exec('INSERT INTO local_items VALUES (2)'))).toThrowError(
      expect.objectContaining({ code: 'STORAGE_OUTCOME_UNKNOWN' }),
    )
    const reopened = s.tables('@test/owner').table('local_items')
    reopened.transaction(() => reopened.exec('INSERT INTO local_items VALUES (2)'))
    expect(reopened.all('SELECT v FROM local_items')).toEqual([{ v: 2 }])
    await s.open('healthy', claim)
    const after = await s.historyReadStamp?.('healthy')
    expect(typeof after).toBe('symbol')
    expect(after).not.toBe(before)
    await s.open('failed', { ...claim, writerRunId: 'replacement' })
  })

  it('fences a table writer after a committed transaction loses its acknowledgement', async () => {
    const table = s.tables('jobs').table('jobs')
    table.exec('CREATE TABLE jobs (id INTEGER)')
    const exec = DatabaseSync.prototype.exec
    const fault = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      exec.call(this, sql)
      if (sql === 'COMMIT') throw new Error('ack lost')
    })
    const insert = () => table.exec('INSERT INTO jobs VALUES (1)')
    try {
      expect(() => table.transaction(insert)).toThrowError(
        expect.objectContaining({ code: 'STORAGE_OUTCOME_UNKNOWN' }),
      )
    } finally {
      fault.mockRestore()
    }
    expect(insert).toThrowError(expect.objectContaining({ code: 'STORAGE_OUTCOME_UNKNOWN' }))
    await s.open('healthy', { writerRunId: 'healthy', ttlMs: 1000 })
    expect(s.tables('jobs').table('jobs').all('SELECT id FROM jobs')).toEqual([{ id: 1 }])
  })

  it('preserves the ledger, WAL and shared-memory evidence on a corrupt transaction', async () => {
    const exec = DatabaseSync.prototype.exec
    const fault = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === 'COMMIT') throw Object.assign(new Error('corrupt ledger'), { errcode: 11 })
      return exec.call(this, sql)
    })
    try {
      await expect(s.open('failed', { writerRunId: 'writer', ttlMs: 1000 })).rejects.toMatchObject({
        code: 'STORAGE_OUTCOME_UNKNOWN',
        cause: { message: 'corrupt ledger' },
      })
    } finally {
      fault.mockRestore()
    }
    const claim = { writerRunId: 'writer', ttlMs: 1000 }
    expect(() => s.journalMode()).toThrow(/being preserved/)
    expect(() => s.assertWritableFormat()).toThrow(/being preserved/)
    const peer = createSqliteStorage({ file: join(dir, 'peer.db'), tablesDir: join(dir, 'peer-tables') })
    try {
      await peer.open('independent', claim)
      await s.open('healthy', claim)
    } finally {
      await peer.close()
    }
    const evidence = readdirSync(dir).find((name) => name.startsWith('sessions.db.fault-'))
    if (!evidence) throw new Error('Missing SQLite evidence directory')
    expect(readdirSync(join(dir, evidence)).sort()).toEqual([
      'sessions.db',
      'sessions.db-shm',
      'sessions.db-wal',
    ])
  })

  it('retires a corrupt standalone table read and preserves its evidence', async () => {
    const table = s.tables('owner').table('items')
    table.exec('CREATE TABLE items (v INTEGER)')
    const testDb = new DatabaseSync(':memory:')
    const stmt = testDb.prepare('SELECT 1')
    const error = Object.assign(new Error('corrupt page'), { errcode: 11 })
    const fault = vi.spyOn(Object.getPrototypeOf(stmt), 'all').mockImplementationOnce(() => {
      throw error
    })
    try {
      expect(() => table.all('SELECT * FROM items')).toThrow(error)
    } finally {
      fault.mockRestore()
      testDb.close()
    }
    expect(() => table.all('SELECT * FROM items')).toThrowError(
      expect.objectContaining({ code: 'STORAGE_OUTCOME_UNKNOWN' }),
    )
    await s.close()
    expect(readdirSync(join(dir, 'tables')).some((name) => name.includes('.fault-'))).toBe(true)
  })

  it('refuses an open queued behind a corrupt read and joins capture on close', async () => {
    const db = new DatabaseSync(':memory:')
    const fault = vi
      .spyOn(Object.getPrototypeOf(db.prepare('SELECT 1')), 'all')
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('bad page'), { errcode: 11 })
      })
    try {
      const failed = expect(s.registers('a')).rejects.toMatchObject({ errcode: 11 })
      const refused = expect(s.open('b', { writerRunId: 'new', ttlMs: 1000 })).rejects.toMatchObject({
        code: 'STORAGE_OUTCOME_UNKNOWN',
      })
      const closing = s.close()
      await Promise.all([failed, refused, closing])
      expect(() => assertCaptureComplete(join(dir, 'sessions.db'))).not.toThrow()
      expect(readdirSync(dir).some((name) => name.includes('.fault-'))).toBe(true)
    } finally {
      fault.mockRestore()
      db.close()
    }
  })
  it('retains the original startup commit failure and captures its pages', async () => {
    const file = join(dir, 'fresh.db')
    const exec = DatabaseSync.prototype.exec
    const original = Object.assign(new Error('bad schema page'), { errcode: 11 })
    const fault = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === 'COMMIT') {
        exec.call(this, 'ROLLBACK')
        throw original
      }
      return exec.call(this, sql)
    })
    try {
      expect(() => createSqliteStorage({ file })).toThrowError(expect.objectContaining({ cause: original }))
    } finally {
      fault.mockRestore()
    }
    await vi.waitFor(() => expect(() => assertCaptureComplete(file)).not.toThrow())
    expect(readdirSync(dir).some((name) => name.startsWith('fresh.db.fault-'))).toBe(true)
  })
  it('requires offline recovery after a forensic capture fails', async () => {
    const file = join(dir, 'missing-evidence.db')
    const db = new DatabaseSync(':memory:')
    try {
      const failed = retireConnection(db, file, Object.assign(new Error('corrupt'), { errcode: 11 }))
      const concurrent = new DatabaseSync(':memory:')
      try {
        await Promise.all([
          expect(failed).rejects.toThrow(),
          expect(retireConnection(concurrent, file, { errcode: 11 })).rejects.toThrow(),
        ])
        expect(concurrent.isOpen).toBe(false)
      } finally {
        if (concurrent.isOpen) concurrent.close()
      }
      expect(() => assertCaptureComplete(file)).toThrow('offline recovery required')
      expect(() => createSqliteStorage({ file })).toThrow('offline recovery required')
      expect(db.isOpen).toBe(false)
      const peer = new DatabaseSync(':memory:')
      try {
        await expect(retireConnection(peer, file, { errcode: 11 })).rejects.toThrow()
        expect(peer.isOpen).toBe(false)
      } finally {
        if (peer.isOpen) peer.close()
      }
    } finally {
      if (db.isOpen) db.close()
    }
  })

  it('creates the core tables and WAL', () => {
    expect(s.coreTableNames()).toEqual([
      'budget_reservations',
      'budget_scopes',
      'child_admissions',
      'child_attendance',
      'child_ordinals',
      'child_tasks',
      'child_workspaces',
      'child_writer_gens',
      'cost_origins',
      'events',
      'ledger_context_rows_v2',
      'ledger_context_sessions_v2',
      'ledger_integrity_failure_v1',
      'ledger_verified_head_v1',
      'registers',
      'sessions',
      'writer_claim_owners',
      'writer_claim_tokens',
      'writer_claims',
    ])
    expect(s.journalMode()).toBe('wal')
    expect(DDL.length).toBeGreaterThanOrEqual(4)
  })
  it('creates sessions.db exactly as the DDL declares it, indexes included', () => {
    const raw = new DatabaseSync(s.file, { readOnly: true })
    const ddlOnly = new DatabaseSync(':memory:')
    for (const ddl of DDL) ddlOnly.exec(ddl)
    const schema = (db: DatabaseSync) =>
      db
        .prepare(
          "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .all()
    expect(schema(raw)).toEqual(schema(ddlOnly))
    expect(
      (raw.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name),
    ).toEqual([
      'session_key',
      'format_version',
      'parent_key',
      'boundary_seq',
      'created_at',
      'head_version',
      'head_seq',
      'head_digest',
    ])
    expect(
      raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name")
        .all()
        .map((r) => r.name),
    ).toEqual([
      'budget_held_effect',
      'budget_reservations_root_effect',
      'child_tasks_creating',
      'child_tasks_parent',
      'child_tasks_root',
      'child_workspaces_child',
      'events_type',
    ])
    const plan = (sql: string, ...params: string[]) =>
      (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(' | ')
    const TASK =
      'SELECT t.*, s.boundary_seq AS boundary_seq FROM child_tasks t LEFT JOIN sessions s ON s.session_key = t.child_key'
    expect(plan(`${TASK} WHERE t.parent_key = ?`, 'p')).toContain(
      'SEARCH t USING INDEX child_tasks_parent (parent_key=?)',
    )
    expect(plan(`${TASK} WHERE t.root_task_id = ?`, 'r')).toContain(
      'SEARCH t USING INDEX child_tasks_root (root_task_id=?)',
    )
    expect(plan(`${TASK} WHERE t.creation_phase = 'creating'`)).toContain(
      'SCAN t USING INDEX child_tasks_creating',
    )
    expect(plan('SELECT * FROM child_workspaces WHERE child_key = ?', 'c')).toContain(
      'USING INDEX child_workspaces_child (child_key=?)',
    )
    raw.close()
    ddlOnly.close()
  })
  it('keeps the append watermark on the session row', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    const head = () => {
      const raw = new DatabaseSync(s.file, { readOnly: true })
      try {
        return raw
          .prepare('SELECT head_version, head_seq, head_digest FROM sessions WHERE session_key = ?')
          .get('k')
      } finally {
        raw.close()
      }
    }
    expect(head()).toEqual({ head_version: 1, head_seq: 0, head_digest: null })
    await s.commit('k', {
      events: [ev('user/message', {}), ev('user/message', {})],
      expectedWriterRunId: 'r1',
    })
    expect(head()).toEqual({ head_version: 1, head_seq: 2, head_digest: null })
  })
  it('refuses a second reservation for one root and effect', () => {
    const raw = new DatabaseSync(s.file)
    const insert = raw.prepare(
      'INSERT INTO budget_reservations (permit_id, root_task_id, scope_ids, q_micro, effect_id, request_hash, writer_generation, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    insert.run('p1', 'root', '[]', '1', 'e', 'h', 1, 'held')
    expect(() => insert.run('p2', 'root', '[]', '1', 'e', 'h', 1, 'held')).toThrow(
      /UNIQUE constraint failed: budget_reservations\.root_task_id, budget_reservations\.effect_id/,
    )
    raw.close()
  })
  it('reports the stored size of one session in bytes, not characters', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.open('other', { writerRunId: 'r2', ttlMs: 1000 })
    expect(await s.ledgerStats?.('k')).toEqual({ storedBytes: 0, maxRowBytes: 0 })
    const small = { content: [{ type: 'text', text: 'a' }] }
    const wide = { content: [{ type: 'text', text: '€'.repeat(100) }] }
    await s.commit('k', {
      events: [ev('user/message', small), ev('user/message', wide)],
      expectedWriterRunId: 'r1',
    })
    await s.commit('other', { events: [ev('user/message', wide)], expectedWriterRunId: 'r2' })
    const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
    expect(await s.ledgerStats?.('k')).toEqual({
      storedBytes: bytes(small) + bytes(wide),
      maxRowBytes: bytes(wide),
    })
  })
  it('open takes a lease, commit assigns seq and materializes registers', async () => {
    const o = await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    expect(o).toEqual({ lastSeq: 0, formatVersion: 1, created: true })
    const r = await s.commit('k', {
      events: [ev('user/message', { content: [] }), ev('op.state', { step: 1 }, { register: 'op.state' })],
      expectedWriterRunId: 'r1',
    })
    expect(r).toEqual({ firstSeq: 1, seqs: [1, 2] })
    expect(await s.registers('k')).toEqual([{ register: 'op.state', key: 'main', seq: 2, data: { step: 1 } }])
  })

  it.each(['ledger', 'peer'] as const)(
    'invalidates a history read stamp after %s edits below the tail',
    async (writer) => {
      await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
      await s.commit('k', {
        events: [1, 2, 3].map((n) => ev('user/message', { n })),
        expectedWriterRunId: 'r1',
      })
      const db = writer === 'ledger' ? ledgerConnection() : new DatabaseSync(s.file)
      try {
        const original = await s.historyReadStamp?.('k')
        expect(typeof original).toBe('symbol')
        expect(await s.historyReadStamp?.('k')).toBe(original)
        const update = db.prepare('UPDATE events SET data = ? WHERE session_key = ? AND seq = 2')
        const erase = db.prepare('DELETE FROM events WHERE session_key = ? AND seq = 2')
        const restore = db.prepare(
          `INSERT INTO events (session_key, seq, ts, id, type, actor, origin, trust, data)
         SELECT session_key, 2, ts, 'restored', type, actor, origin, trust, ?
         FROM events WHERE session_key = ? AND seq = 3`,
        )
        let previous = original
        for (const { write, values } of [
          { write: () => update.run('{"n":20}', 'k'), values: [1, 20, 3] },
          { write: () => erase.run('k'), values: [1, 3] },
          { write: () => restore.run('{"n":2}', 'k'), values: [1, 2, 3] },
        ]) {
          expect(write().changes).toBe(1)
          const stamp = await s.historyReadStamp?.('k')
          expect(typeof stamp).toBe('symbol')
          expect(stamp).not.toBe(previous)
          expect(await s.historyReadStamp?.('k')).toBe(stamp)
          const events = await s.scan('k', { limit: 10 })
          expect(events.at(-1)?.seq).toBe(3)
          expect(events.map((event) => (event.data as { n: number }).n)).toEqual(values)
          previous = stamp
        }
      } finally {
        if (writer === 'peer') db.close()
      }
    },
  )

  it.each(['history', 'artifact'] as const)(
    'discards a %s stamp on transactional or failed samples',
    async (kind) => {
      await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
      await s.commit('k', { events: [ev('user/message', { n: 1 })], expectedWriterRunId: 'r1' })
      const db = ledgerConnection()
      const readStamp = () =>
        kind === 'history' ? s.historyReadStamp?.('k') : daemonArtifactHistoryStamp(s, 'k')
      const original = await readStamp()
      expect(typeof original).toBe('symbol')
      db.exec('BEGIN')
      try {
        expect(await readStamp()).toBeUndefined()
      } finally {
        db.exec('ROLLBACK')
      }
      const afterTransaction = await readStamp()
      expect(typeof afterTransaction).toBe('symbol')
      expect(afterTransaction).not.toBe(original)

      db.exec('BEGIN')
      try {
        db.prepare('UPDATE events SET data = ? WHERE session_key = ?').run('{"n":2}', 'k')
      } finally {
        db.exec('ROLLBACK')
      }
      expect((await s.scan('k', { limit: 1 }))[0]?.data).toEqual({ n: 1 })
      const afterRollback = await readStamp()
      expect(typeof afterRollback).toBe('symbol')
      expect(afterRollback).not.toBe(afterTransaction)

      const sample = db.prepare('PRAGMA main.data_version')
      const fault = vi.spyOn(Object.getPrototypeOf(sample), 'get').mockImplementationOnce(() => {
        throw new Error('injected marker read failure')
      })
      try {
        expect(await readStamp()).toBeUndefined()
      } finally {
        fault.mockRestore()
      }
      const afterFailure = await readStamp()
      expect(typeof afterFailure).toBe('symbol')
      expect(afterFailure).not.toBe(afterRollback)
      expect(await readStamp()).toBe(afterFailure)
    },
  )

  it.each(['history', 'artifact'] as const)(
    'rejects a %s stamp sampled across a peer commit',
    async (kind) => {
      await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
      await s.commit('k', { events: [ev('user/message', { n: 1 })], expectedWriterRunId: 'r1' })
      const stamp = () =>
        kind === 'history' ? s.historyReadStamp?.('k') : daemonArtifactHistoryStamp(s, 'k')
      const original = await stamp()
      expect(typeof original).toBe('symbol')
      const peer = new DatabaseSync(s.file)
      try {
        peer.exec('BEGIN IMMEDIATE')
        peer.prepare('UPDATE events SET data = ? WHERE session_key = ?').run('{"n":2}', 'k')
        expect(await stamp()).toBe(original)
        const statement = peer.prepare('PRAGMA main.data_version')
        const get = statement.get
        const intervene = vi.spyOn(Object.getPrototypeOf(statement), 'get').mockImplementation(function (
          this: StatementSync,
          ...args: unknown[]
        ) {
          const row: unknown = Reflect.apply(get, this, args)
          if (this.sourceSQL === 'PRAGMA main.data_version' && peer.isTransaction) peer.exec('COMMIT')
          return row
        })
        try {
          expect(await stamp()).toBeUndefined()
        } finally {
          intervene.mockRestore()
        }
        expect((await s.scan('k', { limit: 1 }))[0]?.data).toEqual({ n: 2 })
        const after = await stamp()
        expect(typeof after).toBe('symbol')
        expect(after).not.toBe(original)
      } finally {
        peer.close()
      }
    },
  )
  it('reads bounded presentation rows without changing originals or admitting a removed tail', async () => {
    const opts = {
      storage: s,
      key: 'lean',
      writerRunId: 'reader',
      ttlMs: 60_000,
      ids: defaultIds(),
      clock: () => now,
      timers: { setTimeout: () => 0, clearTimeout() {} },
    }
    const log = await SessionLogImpl.open(opts)
    const original = 'x'.repeat(64 * 1024)
    // The digest covers the whole subject, so a preview that truncates inside a register row is
    // rejected rather than smaller.
    const subject = { call: { name: 'shell', args: { command: { type: 'text', text: original } } } }
    const decision = pendingDecision('big', { subject })
    const call = { toolUseId: 'tool-1', name: 'shell', args: { command: 'a'.repeat(20 * 1024) }, ordinal: 0 }
    const result = {
      isError: false,
      enforcement: { level: 'full', scope: [] },
      authz: { decisionId: 'n/a' },
    } as const
    await log.append([
      ev('user/message', { content: [{ type: 'text', text: original }] }),
      ev(
        'x/core/context-breakdown',
        { sections: [{ id: 's', source: 'synthetic', content: original }] },
        { ignorable: true },
      ),
      ev('decision/state', decision, { register: 'decision/state', origin: 'system' }),
      ev('tool/call', call),
      ev('tool/result', { toolUseId: 'tool-1', content: [{ type: 'text', text: 'ok' }], ...result }),
    ])
    await log.close()
    const lean = await s.scanLean('lean', { limit: 1 })
    expect(JSON.stringify(lean).length).toBeLessThan(2048)
    const diagnostic = await s.scanLean('lean', { fromSeq: 2, limit: 1 })
    expect(diagnostic[0]?.type).toBe('x/agnes/preview-omitted')
    const page = await s.scanLean('lean', { limit: 10 })
    // Display payload is replaced; a row the fold reads for state is not.
    expect(page[2]?.type).toBe('decision/state')
    expect(page[2]?.data).toEqual(decision)
    expect(page[3]?.data).toEqual(call)
    await expect(projectUI(page, { sessionKey: 'lean' })).resolves.toMatchObject({ upto: 5 })
    const withRegister = await SessionLogImpl.open({ ...opts, key: 'lean-register', writerRunId: 'register' })
    await withRegister.append([
      ev(
        'tool/result',
        { toolUseId: 'tool-2', content: [{ type: 'text', text: original }], ...result },
        { register: 'inbox' },
      ),
    ])
    await withRegister.close()
    // The register decides, whichever type the row carries: content trimming never wins over state.
    expect((await s.scanLean('lean-register', { limit: 1 }))[0]?.data).toEqual({
      toolUseId: 'tool-2',
      content: [{ type: 'text', text: original }],
      ...result,
    })
    expect((await s.scan('lean', { limit: 1 }))[0]?.data).toEqual({
      content: [{ type: 'text', text: original }],
    })
    const raw = new DatabaseSync(join(dir, 'sessions.db'))
    raw.prepare('DELETE FROM events WHERE session_key = ?').run('lean')
    raw.close()
    await expect(SessionLogImpl.open({ ...opts, writerRunId: 'bad' })).rejects.toMatchObject({
      code: 'E_LEDGER_INTEGRITY',
    })
  })
  it('discards every row of a newly opened session only while its writer lease is held', async () => {
    await s.open('discard', { writerRunId: 'r1', ttlMs: 1_000 })
    await s.commit('discard', {
      events: [ev('op.state', { step: 1 }, { register: 'op.state' })],
      expectedWriterRunId: 'r1',
    })
    await s.discardNewSession('discard', 'r1')
    const reopened = await s.open('discard', { writerRunId: 'r2', ttlMs: 1_000 })
    expect(reopened).toEqual({ lastSeq: 0, formatVersion: 1, created: true })
    expect(await s.registers('discard')).toEqual([])
    await expect(s.discardNewSession('discard', 'r1')).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
  })
  it('reopens a 1000+ row session from SQLite, folding everything from the ledger while verifying it', async () => {
    const file = join(dir, 'sessions.db')
    const actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }
    const options = {
      storage: s,
      key: 'cached',
      writerRunId: 'r1',
      ttlMs: 1_000,
      clock: () => now,
      ids: defaultIds(),
      relationCheck: () => undefined,
    }
    const first = await openTracked(options)
    await first.log.append(
      Array.from({ length: 1_001 }, (_, index) => ({
        type: 'user/message',
        actor,
        origin: 'system' as const,
        trust: 'trusted' as const,
        data: { content: [{ type: 'text' as const, text: `message-${index}` }] },
      })),
    )
    await first.log.close()
    await s.close()

    s = createSqliteStorage({ file, clock: () => now, tablesDir: join(dir, 'tables') })
    const scannedFrom: number[] = []
    const originalScan = s.scan.bind(s)
    s.scan = async (key, query) => {
      scannedFrom.push(query.fromSeq ?? 1)
      return originalScan(key, query)
    }
    const reopened = await openTracked({ ...options, storage: s, writerRunId: 'r2' })
    expect(reopened.tracker.state.lastSeq).toBe(1_001)
    expect(reopened.surface.nodes()).toHaveLength(1_001)
    expect(reopened.ui.diagnostics().applied).toBe(1_001)
    // Rows are folded while the open verifies them; nothing reads them a second time.
    expect(scannedFrom).toEqual([])
    await s.createChild('cached', 1_001, 'history-child')
    await expect(s.scan('history-child', { fromSeq: 1, toSeq: 1_001 })).rejects.toMatchObject({
      code: 'E_SCAN_TRUNCATED',
    })
    await reopened.log.close()
  })
  it('reports an op cell written as a cell to crash reclaim', async () => {
    await s.open('cell-op', { writerRunId: 'dead-run', ttlMs: 100 })
    await s.commit('cell-op', {
      events: [ev('user/message', {})],
      expectedWriterRunId: 'dead-run',
      opState: { lane: 'main', data: { step: 4 } as never },
    })
    expect(s.crashReclaim.claimForReclaim('cell-op', 'dead-run', 1_100, 1_101)).toEqual({
      opState: { seq: 1, data: { step: 4 } },
      seq: 1,
    })
  })
  it('exposes only the narrow claim/op-state operations production crash reclaim needs', async () => {
    await s.open('recover-me', { writerRunId: 'dead-run', ttlMs: 100 })
    await s.commit('recover-me', {
      events: [ev('op.state', { step: 3 }, { register: 'op.state' })],
      expectedWriterRunId: 'dead-run',
    })
    await s.open('idle-one', { writerRunId: 'idle-run', ttlMs: 100 })
    await s.commit('idle-one', { events: [ev('user/message', {})], expectedWriterRunId: 'idle-run' })

    expect(s.crashReclaim.listExpired(1_099)).toEqual([])
    expect(s.crashReclaim.listExpired(1_101)).toEqual([
      { sessionKey: 'recover-me', runId: 'dead-run', until: 1_100, generation: 1 },
      { sessionKey: 'idle-one', runId: 'idle-run', until: 1_100, generation: 1 },
    ])
    // Only the exact expired row the listing saw is acted on.
    expect(s.crashReclaim.claimForReclaim('recover-me', 'wrong-run', 1_100, 1_101)).toBeNull()
    expect(s.crashReclaim.claimForReclaim('recover-me', 'dead-run', 1_099, 1_101)).toBeNull()
    expect(s.crashReclaim.claimForReclaim('recover-me', 'dead-run', 1_100, 1_100)).toBeNull()
    // An open turn is reported and the row left for the resuming writer.
    expect(s.crashReclaim.claimForReclaim('recover-me', 'dead-run', 1_100, 1_101)).toEqual({
      opState: { seq: 1, data: { step: 3 } },
      seq: 1,
    })
    // No turn open: the row is deleted.
    // The ledger head is reported for an idle session.
    expect(s.crashReclaim.claimForReclaim('idle-one', 'idle-run', 1_100, 1_101)).toEqual({
      opState: undefined,
      seq: 1,
    })
    expect(s.crashReclaim.listExpired(1_101)).toEqual([
      { sessionKey: 'recover-me', runId: 'dead-run', until: 1_100, generation: 1 },
    ])
  })
  it('round-trips every optional envelope field rather than dropping it on the floor', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('k', {
      events: [
        ev(
          'tool/call',
          { a: 1 },
          {
            lane: 'side',
            v: 2,
            ignorable: true,
            sourceEventSeqs: [1, 2],
            trust: 'untrusted',
            origin: 'model',
          },
        ),
      ],
      expectedWriterRunId: 'r1',
    })
    const [row] = await s.scan('k', { limit: 10 })
    expect(row).toMatchObject({
      seq: 1,
      type: 'tool/call',
      lane: 'side',
      v: 2,
      ignorable: true,
      sourceEventSeqs: [1, 2],
      trust: 'untrusted',
      origin: 'model',
      data: { a: 1 },
    })
    expect(row?.actor).toEqual({ id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} })
  })
  it('rejects a second writer while the lease is live and admits it after expiry', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await expect(s.open('k', { writerRunId: 'r2', ttlMs: 1000 })).rejects.toMatchObject({
      code: 'E_WRITER_LEASE',
    })
    now += 2000
    await expect(s.open('k', { writerRunId: 'r2', ttlMs: 1000 })).resolves.toBeDefined()
    await expect(
      s.commit('k', { events: [ev('user/message', {})], expectedWriterRunId: 'r1' }),
    ).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
  })
  it('CAS on register seq refuses before anything is written', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('k', {
      events: [ev('op.state', { step: 1 }, { register: 'op.state' })],
      expectedWriterRunId: 'r1',
    })
    await expect(
      s.commit('k', {
        events: [ev('user/message', {}), ev('op.state', { step: 2 }, { register: 'op.state' })],
        expectedWriterRunId: 'r1',
        expectedRegisterSeq: { register: 'op.state', key: 'main', seq: 99 },
      }),
    ).rejects.toMatchObject({ code: 'E_CAS' })
    expect((await s.scan('k', { limit: 10 })).length).toBe(1)
  })
  // The CAS test above cannot show atomicity: its check runs before the first insert, so nothing
  // has been written when it throws and the assertion holds even with no transaction at all. This
  // one fails in the middle of the batch, after event 1 is already in, which is the only shape that
  // distinguishes a rolled-back batch from a partially applied one.
  it('a failure part-way through a batch rolls the whole batch back', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    const before = await s.historyReadStamp?.('k')
    expect(typeof before).toBe('symbol')
    const circular: Record<string, unknown> = {}
    circular.self = circular
    await expect(
      s.commit('k', {
        events: [ev('user/message', { ok: true }), ev('user/message', circular)],
        expectedWriterRunId: 'r1',
      }),
    ).rejects.toThrow()
    expect((await s.scan('k', { limit: 10 })).length).toBe(0)
    const after = await s.historyReadStamp?.('k')
    expect(typeof after).toBe('symbol')
    expect(after).not.toBe(before)
    expect((await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })).lastSeq).toBe(0)
  })
  it('rolls back the register rows of a failed batch too, not only the events', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('k', {
      events: [ev('op.state', { step: 1 }, { register: 'op.state' })],
      expectedWriterRunId: 'r1',
    })
    const circular: Record<string, unknown> = {}
    circular.self = circular
    await expect(
      s.commit('k', {
        events: [ev('op.state', { step: 2 }, { register: 'op.state' }), ev('user/message', circular)],
        expectedWriterRunId: 'r1',
      }),
    ).rejects.toThrow()
    expect(await s.registers('k')).toEqual([{ register: 'op.state', key: 'main', seq: 1, data: { step: 1 } }])
  })
  it('preserves the live writer incarnation on a same-process reopen', async () => {
    const peer = createSqliteStorage({ file: s.file, clock: () => now })
    try {
      const claim = { writerRunId: 'same', ttlMs: 1000 }
      await s.open('k', claim)
      await peer.open('k', claim)
      await s.renew('k', 'same')
      await peer.renew('k', 'same')
    } finally {
      await peer.close()
    }
  })

  it('waits for a pending writer release without blocking the storage queue', async () => {
    await s.open('k', { writerRunId: 'first', ttlMs: 1000 })
    const opened = expect(s.open('k', { writerRunId: 'next', ttlMs: 1000 })).resolves.toBeDefined()
    await s.release('k', 'first')
    await opened
    await expect(s.renew('k', 'first')).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
    await s.renew('k', 'next')
  })

  it.skipIf(process.platform === 'win32')(
    'recovers only a provably dead writer in this PID scope',
    async () => {
      const raw = new DatabaseSync(s.file)
      const successor = { writerRunId: 'new', ttlMs: 1000 }
      const refused = () => expect(s.open('k', successor)).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
      try {
        await s.open('k', { writerRunId: 'old', ttlMs: 1000 })
        const owner = raw
          .prepare('SELECT scope, pid FROM writer_claim_owners WHERE session_key = ?')
          .get('k') as { scope: string; pid: number }
        expect(owner?.pid).toBe(process.pid)
        const change = raw.prepare('UPDATE writer_claim_owners SET scope = ?, pid = ? WHERE session_key = ?')
        change.run('foreign', 2147483647, 'k')
        await refused()
        change.run(owner.scope, 2147483647, 'k')
        const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('denied'), { code: 'EPERM' })
        })
        try {
          await refused()
        } finally {
          probe.mockRestore()
        }
        await s.open('k', successor)
        await expect(s.renew('k', 'old')).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
        await s.release('k', 'new')
        expect(raw.prepare('SELECT * FROM writer_claim_owners').all()).toEqual([])
      } finally {
        raw.close()
      }
    },
  )

  it('honors legacy writers that reacquire without recording their process identity', async () => {
    const raw = new DatabaseSync(s.file)
    try {
      await s.open('k', { writerRunId: 'first', ttlMs: 1000 })
      // An older binary can upsert even the same run ID after expiry.
      raw.prepare('UPDATE writer_claims SET run_id = run_id, until = ? WHERE session_key = ?').run(3000, 'k')
      expect(raw.prepare('SELECT * FROM writer_claim_owners').all()).toEqual([])
      await expect(s.open('k', { writerRunId: 'new', ttlMs: 1000 })).rejects.toMatchObject({
        code: 'E_WRITER_LEASE',
      })
      // Reopen a stamped pre-upgrade database: installation preserves its live claim.
      await s.close()
      raw.exec('DROP TRIGGER invalidate_writer_owner; DROP TABLE writer_claim_owners')
      s = createSqliteStorage({ file: join(dir, 'sessions.db'), clock: () => now })
      await s.open('k', { writerRunId: 'first', ttlMs: 2000 })
      expect(raw.prepare('SELECT * FROM writer_claim_owners').all()).toEqual([])
      await expect(s.open('k', { writerRunId: 'new', ttlMs: 1000 })).rejects.toMatchObject({
        code: 'E_WRITER_LEASE',
      })
      now = 3001
      await s.open('k', { writerRunId: 'new', ttlMs: 1000 })
    } finally {
      raw.close()
    }
  })

  it('renew extends the lease by the ttl recorded at open', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    now += 900
    await s.renew('k', 'r1')
    now += 900
    await expect(s.open('k', { writerRunId: 'r2', ttlMs: 1000 })).rejects.toMatchObject({
      code: 'E_WRITER_LEASE',
    })
    await expect(s.renew('k', 'r2')).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
    now += 1200
    await expect(s.open('k', { writerRunId: 'r2', ttlMs: 1000 })).resolves.toBeDefined()
  })
  it('release drops the lease so another writer may open at once', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.release('k', 'r2')
    await expect(s.open('k', { writerRunId: 'r2', ttlMs: 1000 })).rejects.toMatchObject({
      code: 'E_WRITER_LEASE',
    })
    await s.release('k', 'r1')
    await expect(s.open('k', { writerRunId: 'r2', ttlMs: 1000 })).resolves.toBeDefined()
  })
  it('tombstone deletes a register row', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('k', {
      events: [
        ev('op.state', { step: 1 }, { register: 'op.state' }),
        ev('op.state', null, { register: 'op.state' }),
      ],
      expectedWriterRunId: 'r1',
    })
    expect(await s.registers('k')).toEqual([])
  })
  it('scan requires a bound and filters by type/lane/order', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('k', {
      events: [ev('user/message', {}), ev('assistant/message', {}, { lane: 'side' })],
      expectedWriterRunId: 'r1',
    })
    await expect(s.scan('k', {})).rejects.toMatchObject({ code: 'E_SCAN_UNBOUNDED' })
    expect((await s.scan('k', { type: 'assistant/message', limit: 10 })).map((e) => e.seq)).toEqual([2])
    expect((await s.scan('k', { lane: 'main', limit: 10 })).map((e) => e.seq)).toEqual([1])
    expect((await s.scan('k', { toSeq: 2, order: 'desc' })).map((e) => e.seq)).toEqual([2, 1])
    expect((await s.scan('k', { fromSeq: 2, limit: 10 })).map((e) => e.seq)).toEqual([2])
    expect(
      (await s.scan('k', { type: ['user/message', 'assistant/message'], limit: 10 })).map((e) => e.seq),
    ).toEqual([1, 2])
    // A reused plan must bind each query afresh and see commits after its first execution.
    await s.commit('k', {
      events: [ev('assistant/message', {}, { lane: 'main' })],
      expectedWriterRunId: 'r1',
    })
    expect((await s.scan('k', { type: 'assistant/message', limit: 10 })).map((e) => e.seq)).toEqual([2, 3])
    expect((await s.scan('k', { fromSeq: 3, limit: 10 })).map((e) => e.seq)).toEqual([3])
    expect((await s.scan('k', { fromSeq: 2, limit: 10 })).map((e) => e.seq)).toEqual([2, 3])
    expect((await s.scanLean('k', { fromSeq: 3, limit: 1 })).map((e) => e.seq)).toEqual([3])
  })
  it('child session reads parent prefix and continues seq', async () => {
    await s.open('p', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('p', {
      events: [ev('user/message', { n: 1 }), ev('assistant/message', { n: 2 }), ev('user/message', { n: 3 })],
      expectedWriterRunId: 'r1',
    })
    await s.createChild('p', 2, 'c')
    await expect(s.historyReadStamp?.('missing')).resolves.toBeUndefined()
    await expect(s.historyReadStamp?.('c')).resolves.toBeUndefined()
    expect(await s.open('c', { writerRunId: 'r9', ttlMs: 1000 })).toMatchObject({
      lastSeq: 2,
      parent: { key: 'p', boundarySeq: 2 },
    })
    expect(
      (await s.commit('c', { events: [ev('session/start', {})], expectedWriterRunId: 'r9' })).seqs,
    ).toEqual([3])
    expect((await s.scan('c', { fromSeq: 1, limit: 10 })).map((e) => e.seq)).toEqual([1, 2, 3])
    expect((await s.scan('c', { fromSeq: 2, order: 'desc', limit: 2 })).map((e) => e.seq)).toEqual([3, 2])
    expect((await s.scan('c', { fromSeq: 3, limit: 10 })).map((e) => e.seq)).toEqual([3])
    expect((await s.scanLean('c', { fromSeq: 3, limit: 1 })).map((e) => e.seq)).toEqual([3])
    await expect(s.scan('c', { fromSeq: 3, limit: 0 })).rejects.toMatchObject({ code: 'E_SCAN_UNBOUNDED' })
    await expect(s.historyReadStamp?.('c')).resolves.toBeUndefined()
    expect(typeof (await s.historyReadStamp?.('p'))).toBe('symbol')
  })

  it('invalidates an artifact history stamp on a same-head edit to a grandparent prefix', async () => {
    const claim = { writerRunId: 'writer', ttlMs: 1000 }
    await s.open('root', claim)
    await s.commit('root', {
      events: [1, 2, 3].map((n) => ev('user/message', { n })),
      expectedWriterRunId: claim.writerRunId,
    })
    await s.createChild('root', 2, 'middle')
    await s.open('middle', claim)
    await s.commit('middle', {
      events: [ev('user/message', { n: 30 })],
      expectedWriterRunId: claim.writerRunId,
    })
    await s.createChild('middle', 3, 'leaf')
    await s.open('leaf', claim)
    await s.commit('leaf', {
      events: [ev('user/message', { n: 40 })],
      expectedWriterRunId: claim.writerRunId,
    })
    const stamp = () => daemonArtifactHistoryStamp(s, 'leaf')
    const read = () => s.scan('leaf', { limit: 10 })
    const original = stamp()
    expect(typeof original).toBe('symbol')
    expect(stamp()).toBe(original)
    await expect(s.historyReadStamp?.('leaf')).resolves.toBeUndefined()
    expect(stamp()).toBe(original)
    const before = await read()
    expect(before.map((event) => event.data)).toEqual([{ n: 1 }, { n: 2 }, { n: 30 }, { n: 40 }])
    const peer = new DatabaseSync(s.file)
    try {
      peer.prepare('UPDATE events SET data = ? WHERE session_key = ? AND seq = 1').run('{"n":10}', 'root')
      const after = await read()
      expect(after[0]?.data).toEqual({ n: 10 })
      expect(after.at(-1)).toEqual(before.at(-1))
      const edited = stamp()
      expect(typeof edited).toBe('symbol')
      expect(edited).not.toBe(original)

      peer.prepare('UPDATE sessions SET boundary_seq = 1 WHERE session_key = ?').run('middle')
      peer.exec(`INSERT INTO events (session_key, seq, ts, id, type, actor, origin, trust, data)
        SELECT 'middle', 2, ts, 'middle-at-2', type, actor, origin, trust, '{"n":20}'
        FROM events WHERE session_key = 'root' AND seq = 2`)
      expect((await read()).map((event) => event.data)).toEqual([{ n: 10 }, { n: 20 }, { n: 30 }, { n: 40 }])
      const cut = stamp()
      expect(typeof cut).toBe('symbol')
      expect(cut).not.toBe(edited)

      // A fork may cut inside the parent's inherited prefix. The walk must still validate
      // every edge, including the root header that supplies the first row.
      await s.createChild('leaf', 1, 'early')
      expect((await s.scan('early', { limit: 10 })).map((event) => event.data)).toEqual([{ n: 10 }])
      expect(typeof daemonArtifactHistoryStamp(s, 'early')).toBe('symbol')
      const root = peer.prepare('UPDATE sessions SET parent_key = ?, boundary_seq = ? WHERE session_key = ?')
      for (const [parent, boundary] of [
        ['missing', 1],
        ['middle', 1],
        ['', 1],
        [null, 1],
      ] as const) {
        root.run(parent, boundary, 'root')
        expect(daemonArtifactHistoryStamp(s, 'early')).toBeUndefined()
      }
      root.run('middle', 1, 'root')
      await expect(read()).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
      await expect(s.scan('leaf', { fromSeq: 4, limit: 1 })).rejects.toMatchObject({
        code: 'E_LEDGER_INTEGRITY',
      })
      root.run(null, null, 'root')
      root.run('root', 4, 'middle')
      expect(daemonArtifactHistoryStamp(s, 'early')).toBeUndefined()
      root.run('root', 1, 'middle')
      expect(typeof daemonArtifactHistoryStamp(s, 'early')).toBe('symbol')
    } finally {
      peer.close()
    }
  })
  it('compares inherited plan revisions at the fork boundary and honors local tombstones after reopening', async () => {
    const claim = { writerRunId: 'writer', ttlMs: 1000 }
    const set = (key: string, seq: number | null, goal: string | null) =>
      s.commit(key, {
        expectedWriterRunId: 'writer',
        expectedRegisterSeq: { register: 'plan.items', key: 'main', seq },
        events: [ev('plan.items', goal === null ? null : { goal, items: [] }, { register: 'plan.items' })],
      })
    await s.open('p', claim)
    await set('p', null, 'Original')
    await s.createChild('p', 1, 'c')
    await set('p', 1, 'Parent only')
    await s.open('c', claim)
    const writes = await Promise.allSettled([set('c', 1, 'Child'), set('c', 1, 'Competing')])
    expect(writes.map((w) => w.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(writes.find((w) => w.status === 'rejected')?.reason).toMatchObject({ code: 'E_CAS' })
    await s.commit('c', {
      expectedWriterRunId: 'writer',
      expectedRegisterSeq: { register: 'plan.items', key: 'main', seq: 2 },
      events: [ev('plan.items', { items: [], goal: 'Child', revoked: true }, { register: 'plan.items' })],
    })
    expect((await s.scan('c', { type: 'plan.items', order: 'desc', limit: 1 }))[0]?.data).toMatchObject({
      revoked: true,
    })
    await set('c', 3, null)
    await s.release('c', 'writer')
    await s.close()
    s = createSqliteStorage({
      file: join(dir, 'sessions.db'),
      clock: () => now,
      tablesDir: join(dir, 'tables'),
    })
    await s.open('c', claim)
    await expect(set('c', 1, 'stale')).rejects.toMatchObject({ code: 'E_CAS' })
    await set('c', null, 'New plan')
    expect((await s.scan('p', { type: 'plan.items', order: 'desc', limit: 1 }))[0]?.data).toMatchObject({
      goal: 'Parent only',
    })
  })

  it('a child never sees what the parent appended after the fork boundary', async () => {
    await s.open('p', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('p', {
      events: [ev('user/message', { n: 1 }), ev('user/message', { n: 2 })],
      expectedWriterRunId: 'r1',
    })
    await s.createChild('p', 2, 'c')
    await s.commit('p', { events: [ev('user/message', { n: 3 })], expectedWriterRunId: 'r1' })
    await s.open('c', { writerRunId: 'r9', ttlMs: 1000 })
    expect((await s.scan('c', { limit: 10 })).map((e) => e.seq)).toEqual([1, 2])
  })
  it('tables(owner) gives each package its own database file, out of reach of the core tables', () => {
    const t = s.tables('@agnes/base').table('usage_ledger')
    t.exec('create table if not exists usage_ledger (id integer primary key, credits real)')
    t.run('insert into usage_ledger (credits) values (?)', [1.5])
    expect(t.all<{ credits: number }>('select credits from usage_ledger')).toEqual([{ credits: 1.5 }])
    expect(t.get<{ credits: number }>('select credits from usage_ledger')).toEqual({ credits: 1.5 })
    t.run('insert into usage_ledger (credits) values (?)', [2.5])
    expect(t.all<{ credits: number }>('select credits from usage_ledger')).toEqual([
      { credits: 1.5 },
      { credits: 2.5 },
    ])
    // Reusing a query must read current rows and retain parameter validation and owner confinement.
    const query = 'select credits from usage_ledger where id = ?'
    expect(t.get(query, [1])).toEqual({ credits: 1.5 })
    expect(t.get(query, [2])).toEqual({ credits: 2.5 })
    expect(t.get(query)).toBeUndefined()
    expect(() => t.get(query, ['bad\u0000value'])).toThrow(/bind parameter/)
    const other = s.tables('@acme/other').table('usage_ledger')
    other.exec('create table usage_ledger (id integer primary key, credits real)')
    other.run('insert into usage_ledger (credits) values (?)', [9])
    expect(other.get(query, [1])).toEqual({ credits: 9 })
    t.exec('alter table usage_ledger add column note text')
    expect(t.get(query, [1])).toEqual({ credits: 1.5 })
    expect(() => s.tables('@agnes/base').table('Bad Name')).toThrow(/table name/)
    // The property the name check alone never had: a package handle cannot see, read or drop the
    // ledger tables, because they are not on this connection.
    expect(() => t.all('select * from writer_claims')).toThrow(/no such table/)
    expect(() => t.exec('drop table events')).toThrow(/no such table/)
    // Nor another package's tables.
    expect(() => s.tables('@acme/unopened').table('usage_ledger').all('select * from usage_ledger')).toThrow(
      /no such table/,
    )
  })
  it('a package table transaction rolls back on throw', () => {
    const t = s.tables('@agnes/base').table('t')
    t.exec('create table t (v integer)')
    expect(() =>
      t.transaction(() => {
        t.run('insert into t (v) values (?)', [1])
        throw new Error('nope')
      }),
    ).toThrow('nope')
    expect(t.all('select v from t')).toEqual([])
  })
  it('refuses a bind parameter SQLite cannot carry instead of handing it to the driver', () => {
    const t = s.tables('@agnes/base').table('t')
    t.exec('create table t (v integer)')
    expect(() => t.run('insert into t (v) values (?)', [{ nope: true } as unknown as number])).toThrow(
      /bind parameter/,
    )
  })
  it('survives reopen (durability)', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
    await s.commit('k', { events: [ev('user/message', { x: 1 })], expectedWriterRunId: 'r1' })
    await s.close()
    s = createSqliteStorage({ file: join(dir, 'sessions.db'), clock: () => now + 5000 })
    expect((await s.open('k', { writerRunId: 'r2', ttlMs: 1000 })).lastSeq).toBe(1)
  })

  it('refuses orphaned event history without rewriting its rows', async () => {
    await s.close()
    const raw = new DatabaseSync(join(dir, 'sessions.db'))
    raw.exec(`INSERT INTO events (session_key, seq, ts, id, type, lane, v, actor, origin, trust, data) VALUES (
      'k', 1, '2026-09-12T00:00:00.000Z', 'old', 'user/message', x'6d61696e', 1,
      '{"id":"u","org":"local","role":"owner","deptPath":[],"attrs":{}}', 'principal', 'trusted', '{"content":[]}')`)
    raw.close()
    s = createSqliteStorage({
      file: join(dir, 'sessions.db'),
      clock: () => now,
      tablesDir: join(dir, 'tables'),
    })
    await expect(s.open('k', { writerRunId: 'new', ttlMs: 1000 })).rejects.toMatchObject({
      code: 'E_LEDGER_INTEGRITY',
    })
    expect(await s.scanIntegrity('k', { fromSeq: 1, toSeq: 1, limit: 10 })).toMatchObject([
      { sessionKey: 'k', event: { id: 'old', seq: 1 }, integrity: null },
    ])
  })

  it('detects direct mutation of a protected SQLite event on the next open', async () => {
    const file = join(dir, 'sessions.db')
    const log = await SessionLogImpl.open({
      storage: s,
      key: 'protected',
      writerRunId: 'writer',
      ttlMs: 1000,
      ids: defaultIds(),
      clock: () => now,
      timers: { setTimeout: () => 0, clearTimeout: () => undefined },
    })
    await log.append([
      ev('user/message', { content: [{ type: 'text', text: 'original' }] }),
      ev('user/message', { content: [{ type: 'text', text: 'valid successor' }] }),
    ])
    await log.close()
    await s.close()

    const attacker = new DatabaseSync(file)
    attacker
      .prepare('UPDATE events SET data = ? WHERE session_key = ? AND seq = 1')
      .run(JSON.stringify({ content: [{ type: 'text', text: 'changed' }] }), 'protected')
    attacker.close()

    s = createSqliteStorage({ file, clock: () => now + 5000, tablesDir: join(dir, 'tables') })
    const reopen = (writerRunId: string) =>
      SessionLogImpl.open({
        storage: s,
        key: 'protected',
        writerRunId,
        ttlMs: 1000,
        ids: defaultIds(),
        clock: () => now + 5000,
        timers: { setTimeout: () => 0, clearTimeout: () => undefined },
      })
    // The writer's close left a verified-head checkpoint, so this open starts from it without hashing
    // the prefix; the explicit full verification then finds the row, seals the session and drops it.
    const reader = await reopen('reader')
    await reader.verifyHistory({ rehashPrefix: true })
    await expect(reader.fullVerified()).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
    await reader.close()
    await expect(reopen('second-reader')).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
  })

  it('continues a protected parent prefix under the physical owner key', async () => {
    const openLog = (key: string, writerRunId: string) =>
      SessionLogImpl.open({
        storage: s,
        key,
        writerRunId,
        ttlMs: 1000,
        ids: defaultIds(),
        clock: () => now,
        timers: { setTimeout: () => 0, clearTimeout: () => undefined },
      })
    const parent = await openLog('parent', 'parent-writer')
    await parent.append([ev('user/message', { content: [{ type: 'text', text: 'parent' }] })])
    await s.createChild('parent', 1, 'child')
    const child = await openLog('child', 'child-writer')
    await child.append([ev('user/message', { content: [{ type: 'text', text: 'child' }] })])
    await child.close()
    await parent.close()

    const rows = await s.scanIntegrity('child', { fromSeq: 1, toSeq: 2, limit: 10 })
    expect(rows.map((row) => [row.sessionKey, row.integrity?.mode])).toEqual([
      ['parent', 'anchor'],
      ['child', 'chain'],
    ])
    const reopened = await openLog('child', 'child-reader')
    expect(reopened.lastSeq).toBe(2)
    await reopened.close()
  })

  // Two owners legitimately close this handle - core's Kernel.close() and the adapter bundle that
  // opened it - and DatabaseSync throws on an already-closed handle, so a second close used to turn
  // an orderly shutdown into a reported teardown failure.
  it('close is idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-sqlite-close-'))
    const s = createSqliteStorage({ file: join(dir, 'x.db'), tablesDir: join(dir, 'tables') })
    try {
      s.tables('@agnes/base').table('t')
      await s.open('k', { writerRunId: 'r1', ttlMs: 1000 })
      const before = await s.historyReadStamp?.('k')
      expect(typeof before).toBe('symbol')
      const closing = s.close()
      await expect(s.historyReadStamp?.('k')).resolves.toBeUndefined()
      await closing
      await expect(s.close()).resolves.toBeUndefined()
      await expect(s.historyReadStamp?.('k')).resolves.toBeUndefined()
      const reopened = createSqliteStorage({ file: s.file, tablesDir: join(dir, 'tables') })
      try {
        const after = await reopened.historyReadStamp?.('k')
        expect(typeof after).toBe('symbol')
        expect(after).not.toBe(before)
      } finally {
        await reopened.close()
      }
    } finally {
      await s.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses an owner DB that still contains a session_profiles table', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-sqlite-legacy-'))
    const tablesDir = join(dir, 'tables')
    const storage = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir })
    const owner = '@agnes/daemon'
    mkdirSync(tablesDir, { recursive: true })
    const legacy = new DatabaseSync(join(tablesDir, `${ownerFile(owner)}.db`))
    legacy.exec('CREATE TABLE session_profiles (k TEXT)')
    legacy.close()
    // The refused owner file is closed again: Windows cannot delete a directory holding it open.
    const closes = vi.spyOn(DatabaseSync.prototype, 'close')
    try {
      expect(() => storage.tables(owner)).toThrow(/E_SESSION_TREE_SCHEMA/)
      expect(closes).toHaveBeenCalledOnce()
    } finally {
      closes.mockRestore()
    }
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  it.each(['json', 'checksum', 'missing', 'watermark', 'tail-and-watermark', 'empty-and-watermark'])(
    'refuses a damaged %s tail without altering the stored evidence',
    async (kind) => {
      const options = {
        storage: s,
        key: 'tail',
        writerRunId: 'writer',
        ttlMs: 1000,
        ids: defaultIds(),
        clock: () => now,
      }
      const log = await SessionLogImpl.open(options)
      await log.append([
        ev('user/message', { content: [{ type: 'text', text: 'first' }] }),
        ev('user/message', { content: [{ type: 'text', text: 'second' }] }),
        ev('user/message', { content: [{ type: 'text', text: 'damaged' }] }),
      ])
      await log.close()
      const db = new DatabaseSync(s.file)
      db.prepare(
        kind === 'json'
          ? "UPDATE events SET data = '{' WHERE session_key = 'tail' AND seq = 3"
          : kind === 'missing' || kind === 'tail-and-watermark'
            ? "DELETE FROM events WHERE session_key = 'tail' AND seq = 3"
            : kind === 'empty-and-watermark'
              ? "DELETE FROM events WHERE session_key = 'tail'"
              : kind === 'watermark'
                ? "UPDATE sessions SET head_seq = NULL, head_digest = NULL WHERE session_key = 'tail'"
                : "UPDATE events SET integrity_digest = 'bad' WHERE session_key = 'tail' AND seq = 3",
      ).run()
      if (kind === 'tail-and-watermark' || kind === 'empty-and-watermark')
        db.exec("UPDATE sessions SET head_seq = NULL, head_digest = NULL WHERE session_key = 'tail'")
      db.close()
      await s.close()
      s = createSqliteStorage({ file: options.storage.file, clock: () => now })
      await expect(openTracked({ ...options, storage: s, writerRunId: 'reader' })).rejects.toMatchObject({
        code: 'E_LEDGER_INTEGRITY',
      })
      const evidence = new DatabaseSync(s.file)
      expect(
        evidence.prepare("SELECT COUNT(*) AS n FROM events WHERE session_key = 'tail'").get(),
      ).toMatchObject({
        n: kind === 'empty-and-watermark' ? 0 : kind === 'missing' || kind === 'tail-and-watermark' ? 2 : 3,
      })
      expect(
        evidence.prepare("SELECT COUNT(*) AS n FROM writer_claims WHERE session_key = 'tail'").get(),
      ).toMatchObject({ n: 0 })
      evidence.close()
      expect(readdirSync(dir).some((name) => name.includes('.tail-'))).toBe(false)
    },
  )

  it('refuses interior damage and future format versions without discarding valid events', async () => {
    const options = {
      storage: s,
      key: 'middle',
      writerRunId: 'writer',
      ttlMs: 1000,
      ids: defaultIds(),
      clock: () => now,
    }
    const log = await SessionLogImpl.open(options)
    await log.append(
      Array.from({ length: 3 }, () => ev('user/message', { content: [{ type: 'text', text: 'valid' }] })),
    )
    await log.close()
    const db = new DatabaseSync(s.file)
    db.prepare("UPDATE events SET integrity_digest = 'bad' WHERE session_key = 'middle' AND seq = 2").run()
    // The writer's close left a verified-head checkpoint, so this open starts from it without hashing
    // the prefix; the explicit full verification then finds the damaged row, seals the session and
    // drops the checkpoint.
    const reader = await SessionLogImpl.open({ ...options, writerRunId: 'reader' })
    await reader.verifyHistory({ rehashPrefix: true })
    await expect(reader.fullVerified()).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
    await reader.close()
    await expect(SessionLogImpl.open({ ...options, writerRunId: 'second-reader' })).rejects.toMatchObject({
      code: 'E_LEDGER_INTEGRITY',
    })
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_key = 'middle'").get()).toMatchObject({
      n: 3,
    })
    expect(readdirSync(dir).some((name) => name.includes('.tail-'))).toBe(false)
    db.prepare("UPDATE sessions SET format_version = 3 WHERE session_key = 'middle'").run()
    await expect(s.open('middle', { writerRunId: 'future-reader', ttlMs: 1000 })).rejects.toMatchObject({
      code: 'E_FORMAT_NEWER',
      detail: { sessionKey: 'middle', formatVersion: 3, supported: [1, 2], location: s.file },
    })
    db.close()
  })

  it.each([
    [3, 'E_FORMAT_NEWER'],
    [0, 'E_FORMAT_OLDER'],
    [-3, 'E_FORMAT_CORRUPT'],
  ])(
    'refuses ledger format %s as %s and leaves the raw ledger and its lease untouched',
    async (version, code) => {
      const dir = mkdtempSync(join(tmpdir(), 'agnes-format-'))
      const s = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
      await s.open('one', { writerRunId: 'writer', ttlMs: 1000 })
      await s.release('one', 'writer')
      const db = new DatabaseSync(s.file)
      db.prepare('UPDATE sessions SET format_version = ? WHERE session_key = ?').run(version, 'one')
      const before = JSON.stringify({
        session: db.prepare('SELECT * FROM sessions').all(),
        events: db.prepare('SELECT * FROM events').all(),
        lease: db.prepare('SELECT * FROM writer_claims').all(),
      })
      const failure = await s.open('one', { writerRunId: 'later', ttlMs: 1000 }).then(
        () => undefined,
        (error: unknown) => error as { code: string; message: string },
      )
      expect(failure?.code).toBe(code)
      expect(failure?.message).toContain('one')
      expect(failure?.message).toContain(s.file)
      expect(
        JSON.stringify({
          session: db.prepare('SELECT * FROM sessions').all(),
          events: db.prepare('SELECT * FROM events').all(),
          lease: db.prepare('SELECT * FROM writer_claims').all(),
        }),
      ).toBe(before)
      db.close()
    },
  )
})
