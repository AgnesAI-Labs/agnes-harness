import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confineToOwnFile } from '../../src/adapters/sql-guard.js'
import { assertCaptureComplete } from '../../src/adapters/sqlite-guard.js'
import { openConfiguredPersistence } from '../../src/adapters/storage-provider.js'
import {
  createSqliteStorage,
  ownerFile,
  daemonOwnershipStamp as queryOwnershipStamp,
  type SqliteStorage,
} from '../../src/adapters/storage-sqlite.js'

// The attack this file pins is the one the isolation comment claims is impossible: a package that
// knows its own path knows the ledger's and every other package's, because the file name is the
// owner id with the unsafe characters replaced. If SQL reaching a table handle can name a second
// file, the separate-file story buys nothing.
const REFUSED = /E_SQL_REFUSED|not authorized|authorization denied/
const DAEMON = '@agnes/daemon'
const OWNERSHIP = 'session_principal_ownership'

function daemonOwnershipStamp(store: object, table: object) {
  return queryOwnershipStamp(store, table, DAEMON, OWNERSHIP)
}

function seedOwnership(root: string, owner = DAEMON) {
  const tables = join(root, 'tables')
  mkdirSync(tables, { recursive: true })
  const file = join(tables, `${ownerFile(owner)}.db`)
  const db = new DatabaseSync(file)
  try {
    db.exec(`CREATE TABLE session_principal_ownership (active INTEGER); INSERT INTO session_principal_ownership VALUES (1);
      CREATE TABLE unrelated (value INTEGER)`)
  } finally {
    db.close()
  }
  return file
}

describe('table store containment', () => {
  let dir: string
  let s: SqliteStorage
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agnes-isolation-'))
    s = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
  })
  afterEach(async () => {
    await s.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function victim(): void {
    const good = s.tables('@good/pkg').table('t')
    good.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)')
    good.run('INSERT INTO t VALUES (?)', ['confidential'])
  }

  it('refuses to attach another package store or the ledger, through every method', () => {
    victim()
    const evil = s.tables('@evil/pkg').table('t')
    const other = join(dir, 'tables', '_40good_2fpkg.db')
    expect(existsSync(other)).toBe(true)
    expect(() => evil.exec(`ATTACH DATABASE '${other}' AS o`)).toThrow(REFUSED)
    expect(() => evil.run(`ATTACH DATABASE '${other}' AS o`)).toThrow(REFUSED)
    expect(() => evil.all(`ATTACH DATABASE '${other}' AS o`)).toThrow(REFUSED)
    expect(() => evil.get(`ATTACH DATABASE '${other}' AS o`)).toThrow(REFUSED)
    expect(() => evil.exec(`ATTACH DATABASE '${join(dir, 'sessions.db')}' AS led`)).toThrow(REFUSED)
    // Nothing was attached, so the names the attack would have read do not resolve.
    expect(() => evil.all('SELECT v FROM o.t')).toThrow()
    expect(() => evil.all("SELECT name FROM led.sqlite_master WHERE type='table'")).toThrow()
  })

  it('refuses the other constructs that reach a second file or the schema', () => {
    const evil = s.tables('@evil/pkg').table('t')
    const copy = join(dir, 'copy.db')
    for (const sql of [
      `VACUUM INTO '${copy}'`,
      'PRAGMA writable_schema = ON',
      'PRAGMA temp_store_directory = "/tmp"',
      'DETACH DATABASE o',
      "CREATE VIRTUAL TABLE v USING dbstat('main')",
      "SELECT load_extension('/tmp/x.so')",
      `ATTACH /* comment */ DATABASE '${copy}' AS o`,
      `attach database '${copy}' as o`,
      `CREATE TABLE ok (x); ATTACH DATABASE '${copy}' AS o`,
    ])
      expect(() => evil.exec(sql), sql).toThrow(REFUSED)
    expect(existsSync(copy)).toBe(false)
  })

  // The containment above is about SQL. This one is not: if two owners derive the same file name
  // they share a store outright, and the cross-package read and write need no statement the gate
  // would ever see. `@A/x` and `@_/x` are the pair that proved it — a sanitiser that folds unsafe
  // characters into one replacement character folds upper case with them.
  it('gives two owners that differ only in folded characters separate files', () => {
    const a = s.tables('@A/x').table('t')
    a.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)')
    a.run('INSERT INTO t VALUES (?)', ['from-@A/x'])
    const b = s.tables('@_/x').table('t')
    // Not an empty result: the victim's table is not in this owner's file at all.
    expect(() => b.all('SELECT v FROM t')).toThrow(/no such table/)
    b.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)')
    b.run('INSERT INTO t VALUES (?)', ['from-@_/x'])
    expect(a.all('SELECT v FROM t')).toEqual([{ v: 'from-@A/x' }])
    expect(b.all('SELECT v FROM t')).toEqual([{ v: 'from-@_/x' }])
  })

  it('derives a distinct file for every distinct owner', () => {
    // Every spelling here collapses onto one of two names under a folding sanitiser, and the pairs
    // that differ only in case would collide again on a case-insensitive filesystem even if the
    // fold were dropped. A one-to-one derivation is the only thing that answers both.
    const owners = ['@A/x', '@_/x', '@a/x', '@A/X', 'A_x', 'a_x', '_a_x', 'a-x', 'a_2dx', 'a.x']
    for (const o of owners) s.tables(o).table('t').exec('CREATE TABLE IF NOT EXISTS t (v TEXT)')
    const files = readdirSync(join(dir, 'tables')).filter((f) => f.endsWith('.db'))
    expect(files.length).toBe(owners.length)
    expect(new Set(files.map((f) => f.toLowerCase())).size).toBe(owners.length)
  })

  // The cases above accept either layer's message, which is right for a guarantee but leaves both
  // layers unpinned individually: deleting either one keeps them green. These two name the layer.
  // They are also the pair that shows the layers are complementary rather than redundant — each
  // construct is stopped by exactly one of them.
  it('stops an eponymous virtual table in the keyword gate, which is the only layer that can', () => {
    // `dbstat` compiles no CREATE_VTABLE action, so no denied action code reaches the authorizer.
    const evil = s.tables('@evil/pkg').table('t')
    expect(() => evil.all('SELECT * FROM dbstat')).toThrow(/E_SQL_REFUSED/)
    expect(() => evil.all('SELECT * FROM sqlite_dbpage')).toThrow(/E_SQL_REFUSED/)
  })

  it('stops the pragma_ table-valued family, which discloses this store path', () => {
    // `_` is a word character, so these passed `\bPRAGMA\b` until the pattern was widened.
    // pragma_database_list returns the file's absolute path.
    const evil = s.tables('@evil/pkg').table('t')
    for (const fn of [
      'pragma_database_list',
      'pragma_table_list',
      'pragma_module_list',
      'pragma_function_list',
      'pragma_compile_options',
    ])
      expect(() => evil.all(`SELECT * FROM ${fn}`), fn).toThrow(/E_SQL_REFUSED/)
  })

  it('refuses ATTACH and the pragma_ family in the authorizer, with the keyword gate out of the way', () => {
    // The gate catches all of these first on a real handle, so the authorizer is exercised on a
    // bare connection instead. Without this, deleting the authorizer leaves the suite green and
    // the depth the tables() contract promises is only asserted, never checked.
    const conn = new DatabaseSync(join(dir, 'bare.db'))
    confineToOwnFile(conn)
    try {
      expect(() => conn.exec(`ATTACH DATABASE '${join(dir, 'sessions.db')}' AS led`)).toThrow(
        /not authorized/,
      )
      expect(() => conn.prepare('SELECT * FROM pragma_database_list').all()).toThrow(/not authorized/)
      expect(() => conn.exec('PRAGMA writable_schema = ON')).toThrow(/not authorized/)
      // Its own file is still fully usable, which is what makes the denial a fence and not a lock.
      conn.exec('CREATE TABLE t (v TEXT)')
      conn.prepare('INSERT INTO t VALUES (?)').run('ok')
      expect(conn.prepare('SELECT v FROM t').all()).toEqual([{ v: 'ok' }])
    } finally {
      conn.close()
    }
  })

  it('refuses to build a table store at all on a runtime without setAuthorizer', () => {
    // A fence that vanishes in silence is the defect, not the missing runtime feature: the
    // tables() contract states both layers, so the assembly has to fail where it cannot keep them.
    const stub = { setAuthorizer: undefined } as unknown as Parameters<typeof confineToOwnFile>[0]
    expect(() => confineToOwnFile(stub)).toThrow(/E_SEAM_INIT/)
    expect(() => confineToOwnFile(stub)).toThrow(/24\.10/)
  })

  it('still allows a package everything it needs inside its own file', () => {
    const h = s.tables('@good/pkg').table('t')
    h.exec('CREATE TABLE IF NOT EXISTS t (k TEXT PRIMARY KEY, v TEXT)')
    h.exec('CREATE INDEX IF NOT EXISTS t_v ON t (v)')
    expect(h.run('INSERT INTO t VALUES (?, ?)', ['a', 'b']).changes).toBe(1)
    expect(h.get('SELECT v FROM t WHERE k = ?', ['a'])).toEqual({ v: 'b' })
    expect(h.all('SELECT * FROM t')).toEqual([{ k: 'a', v: 'b' }])
    expect(h.run('UPDATE t SET v = ? WHERE k = ?', ['c', 'a']).changes).toBe(1)
    expect(h.transaction(() => h.run('DELETE FROM t WHERE k = ?', ['a']).changes)).toBe(1)
    // A value that merely spells a refused keyword is data, not a statement.
    h.run('INSERT INTO t VALUES (?, ?)', ['attach', 'pragma vacuum'])
    expect(h.get('SELECT v FROM t WHERE k = ?', ['attach'])).toEqual({ v: 'pragma vacuum' })
    expect(h.all("SELECT name FROM sqlite_master WHERE type='table'")).toEqual([{ name: 't' }])
  })

  it('skips an owner database created on this connection and untrusted store objects', () => {
    const created = s.tables(DAEMON)
    created.table(OWNERSHIP).exec('CREATE TABLE session_principal_ownership (active INTEGER)')
    const reopened = s.tables(DAEMON)
    expect(daemonOwnershipStamp(reopened, reopened.table(OWNERSHIP))).toBeUndefined()
    expect(daemonOwnershipStamp({ ...created }, created.table(OWNERSHIP))).toBeUndefined()
    expect(daemonOwnershipStamp(created, {})).toBeUndefined()
    const other = s.tables('@agnes/daemon/artifact-read-authority')
    expect(daemonOwnershipStamp(other, other.table(OWNERSHIP))).toBeUndefined()
  })

  describe.skipIf(process.platform !== 'darwin')('daemon ownership stamps', () => {
    it('opens an observer only for the matched owner and table on their original connection', ({
      onTestFinished,
    }) => {
      const otherOwner = '@fixture/another-owner'
      const otherFile = realpathSync.native(seedOwnership(dir, otherOwner))
      const file = realpathSync.native(seedOwnership(dir))
      const location = DatabaseSync.prototype.location
      const connections = new Map<DatabaseSync, string | null>()
      const track = vi.spyOn(DatabaseSync.prototype, 'location').mockImplementation(function (
        this: DatabaseSync,
        ...args: Parameters<DatabaseSync['location']>
      ) {
        const path = location.call(this, ...args)
        connections.set(this, path)
        return path
      })
      onTestFinished(() => {
        track.mockRestore()
      })
      const other = s.tables(otherOwner)
      const sameName = other.table(OWNERSHIP)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      expect(daemonOwnershipStamp(other, sameName)).toBeUndefined()
      const wrongTable = store.table('unrelated')
      expect(daemonOwnershipStamp(store, wrongTable)).toBeUndefined()
      Object.defineProperty(wrongTable, 'name', { value: OWNERSHIP })
      expect(daemonOwnershipStamp(store, wrongTable)).toBeUndefined()
      expect(queryOwnershipStamp(store, table, DAEMON, 'unrelated')).toBeUndefined()
      expect(queryOwnershipStamp(store, table, otherOwner, OWNERSHIP)).toBeUndefined()
      expect(daemonOwnershipStamp(store, sameName)).toBeUndefined()
      expect([...connections.values()].sort()).toEqual([file, otherFile].sort())

      const initial = daemonOwnershipStamp(store, table)
      expect(typeof initial).toBe('symbol')
      expect(daemonOwnershipStamp(store, table)).toBe(initial)
      expect(daemonOwnershipStamp(other, sameName)).toBeUndefined()
      expect([...connections.values()].sort()).toEqual([file, file, otherFile].sort())
    })

    it('binds every trusted store to the original connection and refuses a first sample after replacement', () => {
      const file = seedOwnership(dir)
      const original = s.tables(DAEMON)
      const replacement = join(dir, 'replacement')
      const replacementFile = seedOwnership(replacement)
      renameSync(file, `${file}.old`)
      renameSync(replacementFile, file)
      const reused = s.tables(DAEMON)
      expect(daemonOwnershipStamp(reused, reused.table(OWNERSHIP))).toBeUndefined()
      expect(daemonOwnershipStamp(original, original.table(OWNERSHIP))).toBeUndefined()
      renameSync(file, replacementFile)
      renameSync(`${file}.old`, file)
      expect(daemonOwnershipStamp(reused, reused.table(OWNERSHIP))).toBeUndefined()
      expect(original.table(OWNERSHIP).get('SELECT active FROM session_principal_ownership')).toEqual({
        active: 1,
      })
    })

    it('detects withdrawal and reactivation across connections, including commits during sampling', () => {
      const file = seedOwnership(dir)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      const initial = daemonOwnershipStamp(store, table)
      expect(typeof initial).toBe('symbol')
      const sibling = s.tables(DAEMON)
      expect(daemonOwnershipStamp(sibling, sibling.table(OWNERSHIP))).toBe(initial)
      expect(daemonOwnershipStamp(sibling, table)).toBeUndefined()
      expect(daemonOwnershipStamp(store, store.table('unrelated'))).toBeUndefined()
      expect(daemonOwnershipStamp({ ...store }, table)).toBeUndefined()
      expect(daemonOwnershipStamp(new Proxy(store, {}), table)).toBeUndefined()
      expect(() => table.get('PRAGMA main.data_version')).toThrow(REFUSED)

      const peer = new DatabaseSync(file)
      try {
        peer.exec('BEGIN IMMEDIATE; UPDATE session_principal_ownership SET active = 0')
        expect(daemonOwnershipStamp(store, table)).toBe(initial)
        const marker = peer.prepare('PRAGMA main.data_version')
        const get = marker.get
        const intervene = vi.spyOn(Object.getPrototypeOf(marker), 'get').mockImplementation(function (
          this: StatementSync,
          ...args: unknown[]
        ) {
          const row: unknown = Reflect.apply(get, this, args)
          if (this.sourceSQL === marker.sourceSQL && peer.isTransaction) peer.exec('COMMIT')
          return row
        })
        try {
          expect(daemonOwnershipStamp(store, table)).toBeUndefined()
        } finally {
          intervene.mockRestore()
        }
        expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 0 })
        const withdrawn = daemonOwnershipStamp(store, table)
        expect(typeof withdrawn).toBe('symbol')
        expect(withdrawn).not.toBe(initial)

        table.run('UPDATE session_principal_ownership SET active = 1')
        const reactivated = daemonOwnershipStamp(store, table)
        expect(typeof reactivated).toBe('symbol')
        expect(reactivated).not.toBe(withdrawn)
        peer.exec('INSERT INTO unrelated VALUES (7)')
        const afterUnrelated = daemonOwnershipStamp(store, table)
        expect(typeof afterUnrelated).toBe('symbol')
        expect(afterUnrelated).toBe(reactivated)
        expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 1 })
        expect(daemonOwnershipStamp(store, table)).toBe(afterUnrelated)
        peer.exec(`BEGIN IMMEDIATE;
          UPDATE session_principal_ownership SET active = 0;
          UPDATE session_principal_ownership SET active = 1;
          COMMIT;`)
        expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 1 })
        const cycled = daemonOwnershipStamp(store, table)
        expect(typeof cycled).toBe('symbol')
        expect(cycled).not.toBe(afterUnrelated)
        peer.exec('DROP TRIGGER session_principal_ownership_revision_update')
        expect(daemonOwnershipStamp(store, table)).toBeUndefined()
        expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 1 })
      } finally {
        peer.close()
      }
    })

    it('discards the observation if the original WAL is replaced while the main file stays in place', () => {
      const file = seedOwnership(dir)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      expect(typeof daemonOwnershipStamp(store, table)).toBe('symbol')
      renameSync(`${file}-wal`, `${file}-wal.old`)
      try {
        expect(daemonOwnershipStamp(store, table)).toBeUndefined()
      } finally {
        renameSync(`${file}-wal.old`, `${file}-wal`)
      }
      expect(daemonOwnershipStamp(store, table)).toBeUndefined()
      expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 1 })
    })

    it('does not observe another owner file reached by a filename symlink', () => {
      const file = seedOwnership(dir)
      const otherFile = seedOwnership(dir, '@fixture/another-owner')
      rmSync(file)
      symlinkSync(otherFile, file)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      expect(daemonOwnershipStamp(store, table)).toBeUndefined()
      expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 1 })
    })

    it('forgets samples during transactions and ignores rolled-back ownership changes', () => {
      seedOwnership(dir)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      const initial = daemonOwnershipStamp(store, table)
      expect(typeof initial).toBe('symbol')
      expect(() =>
        table.transaction(() => {
          expect(daemonOwnershipStamp(store, table)).toBeUndefined()
          throw new Error('rollback')
        }),
      ).toThrow('rollback')
      const afterTransaction = daemonOwnershipStamp(store, table)
      expect(typeof afterTransaction).toBe('symbol')
      expect(afterTransaction).not.toBe(initial)

      expect(() =>
        table.transaction(() => {
          table.run('UPDATE session_principal_ownership SET active = 0')
          throw new Error('rollback')
        }),
      ).toThrow('rollback')
      expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 1 })
      const afterRollback = daemonOwnershipStamp(store, table)
      expect(typeof afterRollback).toBe('symbol')
      expect(afterRollback).toBe(afterTransaction)
    })

    it('releases each observer and uses new stamps when either connection reopens with the same version', async () => {
      seedOwnership(dir)
      const observers = new Set<DatabaseSync>()
      const originals = new Set<DatabaseSync>()
      const prepare = DatabaseSync.prototype.prepare
      const track = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        if (sql === 'PRAGMA main.data_version') observers.add(this)
        if (sql === 'SELECT total_changes() AS count') originals.add(this)
        return prepare.call(this, sql)
      })
      try {
        const store = s.tables(DAEMON)
        const table = store.table(OWNERSHIP)
        expect(observers.size).toBe(0)
        const initial = daemonOwnershipStamp(store, table)
        expect(typeof initial).toBe('symbol')
        const [first] = observers
        if (!first) throw new Error('Missing observation connection')
        const version = prepare.call(first, 'PRAGMA main.data_version').get()?.data_version
        first.close()
        const afterObserverReopen = daemonOwnershipStamp(store, table)
        expect(typeof afterObserverReopen).toBe('symbol')
        expect(afterObserverReopen).not.toBe(initial)
        const [, second] = observers
        if (!second) throw new Error('Missing replacement observation connection')
        expect(prepare.call(second, 'PRAGMA main.data_version').get()?.data_version).toBe(version)

        await s.close()
        expect(daemonOwnershipStamp(store, table)).toBeUndefined()
        expect([...originals, ...observers].some((db) => db.isOpen)).toBe(false)
        s = createSqliteStorage({ file: join(dir, 'sessions.db') })
        const reopenedStore = s.tables(DAEMON)
        const reopenedTable = reopenedStore.table(OWNERSHIP)
        const reopened = daemonOwnershipStamp(reopenedStore, reopenedTable)
        expect(typeof reopened).toBe('symbol')
        expect(reopened).not.toBe(afterObserverReopen)
        const [, , third] = observers
        if (!third) throw new Error('Missing observer for the reopened store')
        expect(prepare.call(third, 'PRAGMA main.data_version').get()?.data_version).toBe(version)
        expect(daemonOwnershipStamp(store, reopenedTable)).toBeUndefined()
        await s.close()
        expect([...originals, ...observers].some((db) => db.isOpen)).toBe(false)
      } finally {
        track.mockRestore()
      }
    })

    it('discards a busy observation while ordinary ownership reads continue', () => {
      const file = seedOwnership(dir)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      const before = daemonOwnershipStamp(store, table)
      expect(typeof before).toBe('symbol')
      const peer = new DatabaseSync(file)
      const contender = new DatabaseSync(file)
      try {
        peer.exec('BEGIN IMMEDIATE')
        expect(daemonOwnershipStamp(store, table)).toBe(before)
        let busy: unknown
        try {
          contender.exec('BEGIN IMMEDIATE')
        } catch (error) {
          busy = error
        }
        expect(busy).toMatchObject({ errcode: 5 })
        // WAL normally admits this reader. Deliver a real lock failure at the observation boundary.
        const version = peer.prepare('PRAGMA main.data_version')
        const fault = vi.spyOn(Object.getPrototypeOf(version), 'get').mockImplementationOnce(() => {
          throw busy
        })
        try {
          expect(daemonOwnershipStamp(store, table)).toBeUndefined()
        } finally {
          fault.mockRestore()
        }
        expect(table.get('SELECT active FROM session_principal_ownership')).toEqual({ active: 1 })
        peer.exec('ROLLBACK')
        const recovered = daemonOwnershipStamp(store, table)
        expect(typeof recovered).toBe('symbol')
        expect(recovered).not.toBe(before)
      } finally {
        contender.close()
        peer.close()
      }
    })

    it('rejects substituted store methods, table methods and handles from a second database', async () => {
      seedOwnership(dir)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      const otherDir = join(dir, 'other')
      mkdirSync(otherDir)
      const other = createSqliteStorage({ file: join(otherDir, 'sessions.db') })
      try {
        seedOwnership(otherDir)
        const otherStore = other.tables(DAEMON)
        const otherTable = otherStore.table(OWNERSHIP)
        const original = daemonOwnershipStamp(store, table)
        expect(typeof original).toBe('symbol')
        expect(typeof daemonOwnershipStamp(otherStore, otherTable)).toBe('symbol')
        expect(daemonOwnershipStamp(store, otherTable)).toBeUndefined()
        const tableFactory = store.table
        store.table = () => otherTable
        expect(daemonOwnershipStamp(store, table)).toBeUndefined()
        store.table = tableFactory
        expect(daemonOwnershipStamp(store, table)).toBeUndefined()
        otherTable.get = table.get
        expect(daemonOwnershipStamp(otherStore, otherTable)).toBeUndefined()
      } finally {
        await other.close()
      }
    })

    it('releases the observer on original corruption and keeps forensic capture and recovery in charge', async () => {
      const file = seedOwnership(dir)
      const store = s.tables(DAEMON)
      const table = store.table(OWNERSHIP)
      const prepare = DatabaseSync.prototype.prepare
      let observer: DatabaseSync | undefined
      let original: DatabaseSync | undefined
      const read = 'SELECT active FROM session_principal_ownership'
      const track = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        if (sql === 'PRAGMA main.data_version') observer = this
        if (sql === read) original = this
        return prepare.call(this, sql)
      })
      let before: symbol | undefined
      try {
        expect(table.get(read)).toEqual({ active: 1 })
        before = daemonOwnershipStamp(store, table)
        expect(typeof before).toBe('symbol')
      } finally {
        track.mockRestore()
      }
      if (!observer || !original) throw new Error('Missing ownership connections')
      const error = Object.assign(new Error('corrupt ownership page'), { errcode: 11 })
      const statement = original.prepare(read)
      const fault = vi.spyOn(Object.getPrototypeOf(statement), 'get').mockImplementationOnce(() => {
        throw error
      })
      try {
        expect(() => table.get(read)).toThrow(error)
      } finally {
        fault.mockRestore()
      }
      expect(daemonOwnershipStamp(store, table)).toBeUndefined()
      expect(observer.isOpen).toBe(false)
      expect(() => s.tables(DAEMON)).toThrow(/being preserved/)
      await vi.waitFor(() => expect(() => assertCaptureComplete(file)).not.toThrow())
      expect(original.isOpen).toBe(false)
      expect(readdirSync(join(dir, 'tables')).some((name) => name.includes('.fault-'))).toBe(true)
      const recoveredStore = s.tables(DAEMON)
      const recoveredTable = recoveredStore.table(OWNERSHIP)
      expect(recoveredTable.get(read)).toEqual({ active: 1 })
      const recovered = daemonOwnershipStamp(recoveredStore, recoveredTable)
      expect(typeof recovered).toBe('symbol')
      expect(recovered).not.toBe(before)
      expect(daemonOwnershipStamp(store, table)).toBeUndefined()
    })

    it('preserves the binding on live storage wrappers until their own handles close', async () => {
      const root = join(dir, 'live')
      const first = await openConfiguredPersistence({ dataDir: root })
      seedOwnership(root)
      const second = await openConfiguredPersistence({ dataDir: root })
      const firstTables = first.tables(DAEMON)
      const secondTables = second.tables(DAEMON)
      const firstTable = firstTables.table(OWNERSHIP)
      const secondTable = secondTables.table(OWNERSHIP)
      try {
        const initial = daemonOwnershipStamp(firstTables, firstTable)
        expect(typeof initial).toBe('symbol')
        expect(daemonOwnershipStamp(secondTables, secondTable)).toBe(initial)
        const sqliteTables = first.sqlite?.tables(DAEMON)
        expect(daemonOwnershipStamp(sqliteTables ?? {}, sqliteTables?.table(OWNERSHIP) ?? {})).toBeUndefined()
        await first.close()
        expect(daemonOwnershipStamp(firstTables, firstTable)).toBeUndefined()
        expect(() => firstTables.table(OWNERSHIP)).toThrow(/closed/)
        expect(daemonOwnershipStamp(secondTables, secondTable)).toBe(initial)
      } finally {
        await first.close()
        await second.close()
      }
      expect(daemonOwnershipStamp(secondTables, secondTable)).toBeUndefined()
    })
  })
})
