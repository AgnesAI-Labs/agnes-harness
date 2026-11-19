import { copyFileSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Event, PreparedEvent } from '@agnes/core'
import { type IntegrityState, prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import { ProviderLifetime } from '@agnes/host-common/assemble/provider-lifetime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { observerWithLifetime } from '../../src/adapters/storage-observer-provider.js'
import { openConfiguredPersistence, sqlitePersistenceProvider } from '../../src/adapters/storage-provider.js'
import { createSqliteStorage, type SqliteStorage } from '../../src/adapters/storage-sqlite.js'

const signal = new AbortController().signal
// SQLite opens its file without delete sharing on Windows, so the file of an open source can be
// neither renamed nor replaced there: the OS itself keeps a replacement generation from appearing.
const windows = process.platform === 'win32'
function refusesReplacementWhileOpen(file: string, moved: string) {
  expect(() => renameSync(file, moved)).toThrow(/EBUSY|EPERM|EACCES/)
}
const query = { fromSeq: 1, toSeq: 1, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 }

function admitted(port: PersistenceObserverReadPort | undefined): PersistenceObserverReadPort {
  if (!port) throw new Error('expected an admitted Observer source')
  return port
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

describe('SQLite Observer source', () => {
  let dir: string
  let storage: SqliteStorage
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agnes-observer-'))
    storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  })
  afterEach(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function append(
    key: string,
    inputs: PreparedEvent[],
    initial: IntegrityState = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null },
  ) {
    await storage.open(key, { writerRunId: 'writer', ttlMs: 60_000 })
    const events = inputs.map((e, i) => ({ ...e, seq: initial.lastSeq + i + 1 })) as Event[]
    const integrity = prepareIntegrity(key, events, initial)
    await storage.commit(key, { expectedWriterRunId: 'writer', events: inputs, integrity: integrity.entries })
    return { events, state: integrity.state }
  }
  it('streams strict physical source pages and certifies only a separate original endpoint', async () => {
    const parent = await append('parent', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })])
    await storage.createChild('parent', 2, 'child')
    const child = await append(
      'child',
      Array.from({ length: 128 }, (_, n) => ev('x/test', { n })),
      parent.state,
    )
    expect(storage.observer.openVerifiedWalk).toBeTypeOf('function')
    expect(storage.observer.openAnchoredRange).toBeTypeOf('function')
    const walk = await storage.observer.openVerifiedWalk!('child', 130, signal)
    const range = await storage.observer.openAnchoredRange!(
      'child',
      {
        fromSeq: 65,
        toSeq: 130,
        endDigest: child.state.headDigest!,
      },
      signal,
    )
    try {
      const page = await walk.next(signal)
      expect(page.state).toBe('verifiedPrefix')
      if (page.state === 'verifiedEnd') throw Error('expected page')
      expect(page.rows).toHaveLength(64)
      expect(page.rows.slice(0, 3).map((r) => [r.sessionKey, r.seq])).toEqual([
        ['parent', 1],
        ['parent', 2],
        ['child', 3],
      ])
      expect(page.sourceBytes).toBe(page.rows.reduce((n, r) => n + r.encoded.byteLength, 0))
      expect(JSON.parse(Buffer.from(page.rows[2]!.encoded).toString())).toEqual(child.events[0])
      const rangePage = await range.next(signal)
      expect(rangePage.state).toBe('unverifiedPage')
      if (rangePage.state === 'verifiedEnd') throw Error('expected range page')
      expect(rangePage.rows.map((r) => r.seq)).toEqual(Array.from({ length: 64 }, (_, n) => n + 65))
      await append('child', [ev('x/test', { later: true })], child.state)
      expect((await walk.next(signal)).state).toBe('verifiedPrefix')
      expect((await range.next(signal)).state).toBe('unverifiedPage')
      expect(await range.next(signal)).toEqual({
        state: 'verifiedEnd',
        fromSeq: 65,
        toSeq: 130,
        digest: child.state.headDigest,
      })
      expect((await walk.next(signal)).state).toBe('verifiedPrefix')
      expect(await walk.next(signal)).toEqual({
        state: 'verifiedEnd',
        fromSeq: 1,
        toSeq: 130,
        digest: child.state.headDigest,
      })
      await expect(range.next(signal)).rejects.toThrow()
      await expect(walk.next(signal)).rejects.toThrow()
    } finally {
      await walk.close()
      await range.close()
    }
  })
  it('reuses a row verification only for identical stored bytes and chain state', async () => {
    await append('one', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 }), ev('x/test', { n: 3 })])
    const all = { ...query, toSeq: 3 }
    const first = await storage.observer.scanBounded('one', all, signal)
    // The same rows again, through a lease that resumes from the point the first pass recorded.
    const lease = await storage.observer.snapshot!('one', 3, signal)
    expect((await lease.scan({ ...all, fromSeq: 1 }, signal)).rows).toEqual(first.rows)
    const digest = await lease.integrityAt(3, signal)
    await lease.close()
    expect(digest).toBe(await storage.observer.integrityAt('one', 3, signal))
    // A row changed after it was verified is verified again, and fails.
    const raw = new DatabaseSync(storage.file)
    raw.prepare('UPDATE events SET data = ? WHERE seq = 2').run('{"n":20}')
    raw.close()
    await expect(storage.observer.scanBounded('one', all, signal)).rejects.toThrow(/integrity|digest/i)
  })
  it('holds no strict source transaction between calls and shares admission with snapshots', async () => {
    await append('one', [ev('x/test', {})])
    expect(storage.observer.openVerifiedWalk).toBeTypeOf('function')
    // `opened` holds connections inside a read transaction; `connections` every one not yet closed.
    const opened = new Set<DatabaseSync>(),
      connections = new Set<DatabaseSync>()
    const execute = DatabaseSync.prototype.exec
    const close = DatabaseSync.prototype.close
    const beginSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === 'BEGIN') {
        opened.add(this)
        connections.add(this)
      }
      if (sql === 'ROLLBACK') opened.delete(this)
      return execute.call(this, sql)
    })
    const closeSpy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (
      this: DatabaseSync,
    ) {
      close.call(this)
      opened.delete(this)
      connections.delete(this)
    })
    try {
      const walk = await storage.observer.openVerifiedWalk!('one', 1, signal)
      expect(opened.size).toBe(0)
      const lease = await storage.observer.snapshot!('one', 1, signal)
      expect(opened.size).toBe(1)
      await expect(walk.next(signal)).rejects.toThrow(/busy/i)
      await expect(storage.observer.integrityAt('one', 1, signal)).rejects.toThrow(/busy/i)
      await lease.close()
      expect(opened.size).toBe(0)
      await walk.close()
      const replacement = await storage.observer.openVerifiedWalk!('one', 1, signal)
      expect((await replacement.next(signal)).state).toBe('verifiedPrefix')
      expect(opened.size).toBe(0)
      expect((await replacement.next(signal)).state).toBe('verifiedEnd')
      expect(opened.size).toBe(0)
      await replacement.close()
      // Between reads the admission keeps at most one connection, outside any transaction, and
      // closes it once reads stop.
      expect(connections.size).toBeLessThanOrEqual(1)
      await vi.waitFor(() => expect(connections.size).toBe(0), { timeout: 3000 })
    } finally {
      beginSpy.mockRestore()
      closeSpy.mockRestore()
    }
  })
  it.each([false, true])(
    'refuses replacement generations, including after metadata close (%s)',
    async (openedBefore) => {
      await append('one', [ev('x/test', {})])
      if (openedBefore) {
        const walk = await storage.observer.openVerifiedWalk!('one', 1, signal)
        await walk.close()
      }
      const original = join(dir, 'original.db')
      if (windows) return refusesReplacementWhileOpen(storage.file, original)
      renameSync(storage.file, original)
      copyFileSync(original, storage.file)
      try {
        await expect(storage.observer.openVerifiedWalk!('one', 1, signal)).rejects.toThrow(
          /generation|binding/i,
        )
      } finally {
        unlinkSync(storage.file)
        renameSync(original, storage.file)
      }
    },
  )
  it('rejects unclosed range inputs before source work or metadata allocation', async () => {
    const one = await append('one', [ev('x/test', {})])
    const base = { fromSeq: 1, toSeq: 1, endDigest: one.state.headDigest! }
    for (const input of [
      { fromSeq: 1, toSeq: 1 },
      { ...base, importedCarry: {} },
      { ...base, key: 'other' },
    ]) {
      await expect(storage.observer.openAnchoredRange!('one', input as typeof base, signal)).rejects.toThrow()
    }
    const walk = await storage.observer.openVerifiedWalk!('one', 1, signal)
    const range = await storage.observer.openAnchoredRange!('one', base, signal)
    await walk.close()
    await range.close()
  })
  it.each(['missing', 'invalid'])(
    'keeps %s strict methods unsupported on a usable custom source',
    async (mode) => {
      const custom = {
        ...sqlitePersistenceProvider,
        id: 'old-observer',
        async open(options: Parameters<typeof sqlitePersistenceProvider.open>[0]) {
          const store = await sqlitePersistenceProvider.open(options)
          return {
            ...store,
            observer: {
              ...admitted(store.observer),
              openVerifiedWalk: mode === 'missing' ? undefined : 42,
              openAnchoredRange: undefined,
            } as unknown as PersistenceObserverReadPort,
          }
        },
      }
      const selected = await openConfiguredPersistence({
        dataDir: join(dir, 'old'),
        providerId: custom.id,
        providers: [custom],
      })
      try {
        expect(admitted(selected.observer).openVerifiedWalk).toBeUndefined()
        expect(admitted(selected.observer).openAnchoredRange).toBeUndefined()
        expect((await admitted(selected.observer).list(undefined, 1, signal)).items).toEqual([])
        expect(await selected.open('ordinary', { writerRunId: 'writer', ttlMs: 1000 })).toMatchObject({
          created: true,
        })
      } finally {
        await selected.close()
      }
    },
  )
  it.each([
    ['walk', 'during'],
    ['range', 'during'],
    ['walk', 'before'],
    ['range', 'before'],
  ])('drains original %s close before an aborted next can settle (%s)', async (kind, timing) => {
    const started = deferred<void>(),
      closing = deferred<void>(),
      finish = deferred<void>(),
      result = deferred<never>()
    const lifetime = new ProviderLifetime('persistence', 'controlled-strict')
    let originalStarted = false
    const original = {
      next: async () => {
        originalStarted = true
        started.resolve()
        return result.promise
      },
      close: async () => {
        closing.resolve()
        if (originalStarted) result.reject(Error('original next canceled'))
        await finish.promise
      },
    }
    const port = observerWithLifetime(
      {
        ...storage.observer,
        openVerifiedWalk: async () => original,
        openAnchoredRange: async () => original,
      },
      lifetime,
    )
    const walk = port.openVerifiedWalk,
      range = port.openAnchoredRange
    if (!walk || !range) throw Error('expected strict source methods')
    const handle =
      kind === 'walk'
        ? await walk.call(port, 'one', 1, signal)
        : await range.call(port, 'one', { fromSeq: 1, toSeq: 1, endDigest: 'a'.repeat(64) }, signal)
    const caller = new AbortController()
    if (timing === 'before') caller.abort(Error('caller already canceled'))
    let pending: Promise<unknown> | undefined
    try {
      expect(() => {
        pending = handle.next(caller.signal)
      }).not.toThrow()
      if (!pending) throw Error('expected original next Promise')
      const rejection = expect(pending).rejects.toThrow()
      let settled = false
      void pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      if (timing === 'during') {
        await started.promise
        caller.abort(Error('caller canceled'))
      }
      const later = handle.next(signal)
      await expect(later).rejects.toThrow(/closed|busy/)
      await closing.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      finish.resolve()
      await rejection
      await expect(handle.next(signal)).rejects.toThrow(/closed/)
    } finally {
      finish.resolve()
      await pending?.catch(() => undefined)
      await handle.close().catch(() => undefined)
      await lifetime.close().catch(() => undefined)
    }
  })
  it.each(['body', 'predecessor', 'endpoint', 'gap', 'legacy'])(
    'refuses strict range %s corruption without certifying an endpoint',
    async (kind) => {
      const source = await append('one', [
        ev('x/test', { n: 1 }),
        ev('x/test', { n: 2 }),
        ev('x/test', { n: 3 }),
      ])
      const range = await storage.observer.openAnchoredRange!(
        'one',
        {
          fromSeq: 2,
          toSeq: 3,
          endDigest: kind === 'endpoint' ? 'a'.repeat(64) : source.state.headDigest!,
        },
        signal,
      )
      const raw = new DatabaseSync(storage.file)
      try {
        if (kind === 'body') raw.prepare('UPDATE events SET data = ? WHERE seq = 2').run('{"changed":true}')
        else if (kind === 'predecessor')
          raw.prepare('UPDATE events SET integrity_prev = ? WHERE seq = 2').run('b'.repeat(64))
        else if (kind === 'gap') raw.exec('DELETE FROM events WHERE seq = 2')
        else if (kind === 'legacy')
          raw.exec(
            'UPDATE events SET integrity_mode = NULL, integrity_prev = NULL, integrity_digest = NULL WHERE seq = 2',
          )
        if (kind === 'endpoint') {
          expect((await range.next(signal)).state).toBe('unverifiedPage')
          await expect(range.next(signal)).rejects.toThrow(/endpoint/i)
        } else await expect(range.next(signal)).rejects.toThrow(/integrity|sequence|source/i)
      } finally {
        raw.close()
        await range.close()
      }
    },
  )
  it('authenticates a selected range without rehashing unrelated earlier source bytes', async () => {
    const source = await append(
      'one',
      Array.from({ length: 66 }, (_, n) => ev('x/test', { n })),
    )
    const raw = new DatabaseSync(storage.file)
    raw.prepare('UPDATE events SET data = ? WHERE seq = 1').run('{"unrelated":true}')
    raw.close()
    const range = await storage.observer.openAnchoredRange!(
      'one',
      { fromSeq: 65, toSeq: 66, endDigest: source.state.headDigest! },
      signal,
    )
    try {
      const page = await range.next(signal)
      expect(page.state).toBe('unverifiedPage')
      if (page.state === 'verifiedEnd') throw Error('expected range page')
      expect(page.rows.map((r) => r.seq)).toEqual([65, 66])
      expect(await range.next(signal)).toEqual({
        state: 'verifiedEnd',
        fromSeq: 65,
        toSeq: 66,
        digest: source.state.headDigest,
      })
      await expect(
        storage.observer.scanBounded('one', { ...query, fromSeq: 65, toSeq: 66 }, signal),
      ).rejects.toThrow(/integrity/i)
    } finally {
      await range.close()
    }
  })
  it('reserves at most two metadata handles until original close, including completed and aborted ranges', async () => {
    const source = await append('one', [ev('x/test', {})])
    const input = { fromSeq: 1, toSeq: 1, endDigest: source.state.headDigest! }
    const canceled = new AbortController()
    const partial = storage.observer.openVerifiedWalk!('one', 1, canceled.signal)
    canceled.abort()
    await expect(partial).rejects.toThrow()
    const walk = await storage.observer.openVerifiedWalk!('one', 1, signal)
    const range = await storage.observer.openAnchoredRange!('one', input, signal)
    expect((await range.next(signal)).state).toBe('unverifiedPage')
    expect((await range.next(signal)).state).toBe('verifiedEnd')
    await expect(storage.observer.openVerifiedWalk!('one', 1, signal)).rejects.toThrow(/metadata limit/)
    const first = range.close()
    expect(range.close()).toBe(first)
    await first
    const caller = new AbortController()
    const replacement = await storage.observer.openAnchoredRange!('one', input, caller.signal)
    caller.abort()
    await expect(replacement.next(signal)).rejects.toThrow()
    await replacement.close()
    await walk.close()
    const final = await storage.observer.openVerifiedWalk!('one', 1, signal)
    await final.close()
  })
  it('rejects strict oversized keys and symlink bindings without changing ordinary reads', async () => {
    await append('x'.repeat(257), [ev('x/test', {})])
    await expect(storage.observer.openVerifiedWalk!('x'.repeat(257), 1, signal)).rejects.toThrow()
    expect((await storage.observer.scanBounded('x'.repeat(257), query, signal)).rows).toHaveLength(1)
    const original = join(dir, 'real.db')
    if (windows) return refusesReplacementWhileOpen(storage.file, original)
    renameSync(storage.file, original)
    symlinkSync(original, storage.file)
    try {
      await expect(storage.observer.openVerifiedWalk!('x', 1, signal)).rejects.toThrow()
    } finally {
      unlinkSync(storage.file)
      renameSync(original, storage.file)
    }
  })
  it('withholds verifiedEnd when cancellation wins during original connection cleanup', async () => {
    const source = await append('one', [ev('x/test', {})])
    const range = await storage.observer.openAnchoredRange!(
      'one',
      { fromSeq: 1, toSeq: 1, endDigest: source.state.headDigest! },
      signal,
    )
    expect((await range.next(signal)).state).toBe('unverifiedPage')
    const caller = new AbortController(),
      original = DatabaseSync.prototype.exec
    // Cleanup starts by ending the read transaction; the connection may then stay open idle.
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === 'ROLLBACK') caller.abort(Error('lost endpoint reply'))
      return original.call(this, sql)
    })
    try {
      await expect(range.next(caller.signal)).rejects.toThrow()
      await range.close()
    } finally {
      spy.mockRestore()
    }
    const next = await storage.observer.openVerifiedWalk!('one', 1, signal)
    await next.close()
  })
  it.each(['strict', 'ordinary'])(
    'retains unknown original %s reader close and the original verification error',
    async (mode) => {
      const source = await append('one', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })])
      const range =
        mode === 'strict'
          ? await storage.observer.openAnchoredRange!(
              'one',
              { fromSeq: 1, toSeq: 2, endDigest: source.state.headDigest! },
              signal,
            )
          : undefined
      const raw = new DatabaseSync(storage.file)
      raw.prepare('UPDATE events SET data = ? WHERE seq = 1').run('{"changed":true}')
      raw.close()
      const original = DatabaseSync.prototype.close,
        closeFailure = Error('original connection close failed')
      let leaked: DatabaseSync | undefined
      const spy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
        if (!leaked) {
          leaked = this
          throw closeFailure
        }
        return original.call(this)
      })
      try {
        const operation = range
          ? range.next(signal)
          : storage.observer.scanBounded('one', { ...query, toSeq: 2 }, signal)
        const failure = await operation.catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(AggregateError)
        expect((failure as AggregateError).errors).toContain(closeFailure)
        expect((failure as AggregateError).errors.some((e) => String(e).includes('digest mismatch'))).toBe(
          true,
        )
        await expect(storage.observer.list(undefined, 1, signal)).rejects.toThrow(/drain unavailable/)
        if (range) await expect(range.close()).rejects.toThrow(/drain unavailable/)
        await expect(storage.close()).rejects.toThrow(/drain/)
      } finally {
        spy.mockRestore()
        if (leaked) original.call(leaked)
      }
    },
  )
  it.each([
    ['walk', false],
    ['range', false],
    ['walk', true],
    ['range', true],
  ] as const)(
    'owns late %s constructor results through original close after unload (closeFailure=%s)',
    async (kind, fails) => {
      const created = deferred<void>(),
        allowReturn = deferred<void>(),
        closing = deferred<void>(),
        allowClose = deferred<void>()
      const lifetime = new ProviderLifetime('persistence', 'late-strict')
      const closeFailure = Error('original late strict close failed')
      const containsOriginal = (error: unknown): boolean =>
        error === closeFailure || (error instanceof AggregateError && error.errors.some(containsOriginal))
      const factory = async () => {
        created.resolve()
        await allowReturn.promise
        return {
          next: async (): Promise<never> => {
            throw Error('unused')
          },
          close: async () => {
            closing.resolve()
            await allowClose.promise
            if (fails) throw closeFailure
          },
        }
      }
      const port = observerWithLifetime(
        { ...storage.observer, openVerifiedWalk: factory, openAnchoredRange: factory },
        lifetime,
      )
      const walk = port.openVerifiedWalk,
        range = port.openAnchoredRange
      if (!walk || !range) throw Error('expected strict source methods')
      const pending =
        kind === 'walk'
          ? walk.call(port, 'one', 1, signal)
          : range.call(port, 'one', { fromSeq: 1, toSeq: 1, endDigest: 'a'.repeat(64) }, signal)
      const rejection = expect(pending).rejects.toThrow()
      let returned = false,
        disposed = false
      void pending.then(
        () => {
          returned = true
        },
        () => {
          returned = true
        },
      )
      await created.promise
      const disposal = lifetime.close()
      const outcome = fails ? expect(disposal).rejects.toThrow() : expect(disposal).resolves.toBeUndefined()
      void disposal.then(
        () => {
          disposed = true
        },
        () => {
          disposed = true
        },
      )
      try {
        allowReturn.resolve()
        await closing.promise
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(returned).toBe(false)
        expect(disposed).toBe(false)
        await expect(walk.call(port, 'later', 1, signal)).rejects.toThrow(/unloaded/)
      } finally {
        allowReturn.resolve()
        allowClose.resolve()
        await rejection
        await outcome
      }
      expect(lifetime.close()).toBe(disposal)
      if (fails) {
        expect(containsOriginal(await pending.catch((error: unknown) => error))).toBe(true)
        expect(containsOriginal(await disposal.catch((error: unknown) => error))).toBe(true)
        await expect(walk.call(port, 'after-failure', 1, signal)).rejects.toThrow(/unloaded/)
      }
    },
  )
  it('does not release old snapshot admission when its original constructor close is unknown', async () => {
    await append('one', [ev('x/test', {})])
    const raw = new DatabaseSync(storage.file)
    raw.exec('PRAGMA ignore_check_constraints = ON; UPDATE observer_pin_meta_v1 SET version = 2')
    const original = DatabaseSync.prototype.close
    let leaked: DatabaseSync | undefined
    const spy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      if (!leaked) {
        leaked = this
        throw Error('original snapshot constructor close failed')
      }
      return original.call(this)
    })
    try {
      await expect(storage.observer.snapshot!('one', 1, signal)).rejects.toThrow()
      raw.exec('UPDATE observer_pin_meta_v1 SET version = 1')
      await expect(storage.observer.list(undefined, 1, signal)).rejects.toThrow(/drain unavailable/)
      await expect(storage.close()).rejects.toThrow(/drain/)
    } finally {
      spy.mockRestore()
      if (leaked) original.call(leaked)
      raw.close()
    }
  })
  it('rejects non-data strict range inputs without invoking accessors', async () => {
    const source = await append('one', [ev('x/test', {})])
    let invoked = 0
    const accessor = Object.defineProperty({ fromSeq: 1, toSeq: 1 }, 'endDigest', {
      enumerable: true,
      get() {
        invoked++
        return source.state.headDigest
      },
    })
    await expect(
      storage.observer.openAnchoredRange!(
        'one',
        accessor as { fromSeq: number; toSeq: number; endDigest: string },
        signal,
      ),
    ).rejects.toThrow()
    expect(invoked).toBe(0)
    const array = Object.assign([], { fromSeq: 1, toSeq: 1, endDigest: source.state.headDigest! })
    await expect(storage.observer.openAnchoredRange!('one', array, signal)).rejects.toThrow()
  })
  it('keeps strict UTF-8 key and physical ancestry metadata bounded without changing ordinary capabilities', async () => {
    const parent = await append('é'.repeat(128), [ev('x/test', {})])
    const walk = await storage.observer.openVerifiedWalk!('é'.repeat(128), 1, signal)
    expect((await walk.next(signal)).state).toBe('verifiedPrefix')
    await walk.close()
    await append('é'.repeat(129), [ev('x/test', {})])
    await storage.createChild('é'.repeat(129), 1, 'child')
    await expect(storage.observer.openVerifiedWalk!('child', 1, signal)).rejects.toThrow(/ancestry/)
    expect((await storage.observer.scanBounded('child', query, signal)).rows).toHaveLength(1)
    let key = 'level-1'
    await append(key, [ev('x/test', {})])
    for (let level = 2; level <= 64; level++) {
      const child = 'level-' + level
      await storage.createChild(key, 1, child)
      key = child
    }
    const limit = await storage.observer.openVerifiedWalk!(key, 1, signal)
    const page = await limit.next(signal)
    if (page.state === 'verifiedEnd') throw Error('expected inherited row')
    expect(page.rows.map((r) => r.sessionKey)).toEqual(['level-1'])
    await limit.close()
    await storage.createChild(key, 1, 'level-65')
    await expect(storage.observer.openVerifiedWalk!('level-65', 1, signal)).rejects.toThrow(/ancestry/)
    expect(parent.state.headDigest).toMatch(/^[a-f0-9]{64}$/)
  })
  it('refuses changed ancestry even when the physical contributing prefix remains the same', async () => {
    await append('root', [ev('x/test', {})])
    await storage.createChild('root', 1, 'middle')
    await storage.createChild('middle', 1, 'leaf')
    const walk = await storage.observer.openVerifiedWalk!('leaf', 1, signal)
    const raw = new DatabaseSync(storage.file)
    raw.prepare('UPDATE sessions SET parent_key = ? WHERE session_key = ?').run('root', 'leaf')
    raw.close()
    try {
      await expect(walk.next(signal)).rejects.toThrow(/binding|ancestry/)
    } finally {
      await walk.close()
    }
  })
  it('refuses oversized strict metadata while ordinary bounded source remains usable', async () => {
    let key = 'a'.repeat(253) + '001'
    let source = await append(key, [ev('x/test', {})])
    for (let level = 2; level <= 64; level++) {
      const child = 'a'.repeat(253) + String(level).padStart(3, '0')
      await storage.createChild(key, level - 1, child)
      source = await append(child, [ev('x/test', {})], source.state)
      key = child
    }
    await expect(storage.observer.openVerifiedWalk!(key, 64, signal)).rejects.toThrow(/metadata limit/)
    const page = await storage.observer.scanBounded(key, { ...query, toSeq: 64 }, signal)
    expect(page.rows).toHaveLength(64)
    expect(page.nextSeq).toBe(65)
    const firstKey = 'a'.repeat(253) + '001'
    const one = await storage.observer.openVerifiedWalk!(firstKey, 1, signal)
    const two = await storage.observer.openVerifiedWalk!(firstKey, 1, signal)
    await one.close()
    await two.close()
  })
  it('discovers stable keyset pages and returns original bounded bytes with verified cuts', async () => {
    const a = await append('a', [ev('x/test', { text: '雪\\"\n' }, { lane: 'lane\u0000雪' })])
    await append('b', [ev('x/test', { value: 2 })])
    expect(storage.observer).toBeDefined()
    const first = await storage.observer.list(undefined, 1, signal)
    expect(first).toEqual({ items: [{ key: 'a', lastSeq: 1 }], cursor: 'a' })
    expect((await storage.observer.list(first.cursor, 1, signal)).items).toEqual([{ key: 'b', lastSeq: 1 }])
    const page = await storage.observer.scanBounded('a', query, signal)
    const row = page.rows[0]
    if (!row) throw new Error('expected a source row')
    expect(JSON.parse(Buffer.from(row.encoded).toString())).toEqual(a.events[0])
    expect(page.sourceBytes).toBe(row.encoded.byteLength)
    expect(page.nextSeq).toBe(2)
    expect(await storage.observer.integrityAt('a', 1, signal)).toBe(a.state.headDigest)
    expect(storage.observer.snapshot).toBeTypeOf('function')
    const lease = await storage.observer.snapshot!('a', 1, signal)
    const cut = await lease.scan(
      { fromSeq: 1, limit: 64, maxBytes: query.maxBytes, maxEventBytes: query.maxEventBytes },
      signal,
    )
    expect(cut.rows.map((row) => row.seq)).toEqual([1])
    expect(await lease.integrityAt(1, signal)).toBe(a.state.headDigest)
    await append('a', [ev('x/test', { later: true })], a.state)
    expect(await lease.integrityAt(1, signal)).toBe(a.state.headDigest)
    await lease.close()
    await expect(lease.integrityAt(1, signal)).rejects.toThrow()
    const replacement = await storage.observer.snapshot!('a', 2, signal)
    const verifiedEnd = await replacement.integrityAt(2, signal)
    expect(verifiedEnd).toMatch(/^[a-f0-9]{64}$/)
    await replacement.scan(
      { fromSeq: 1, limit: 1, maxBytes: query.maxBytes, maxEventBytes: query.maxEventBytes },
      signal,
    )
    await replacement.scan(
      { fromSeq: 2, limit: 1, maxBytes: query.maxBytes, maxEventBytes: query.maxEventBytes },
      signal,
    )
    await expect(replacement.integrityAt(1, signal)).rejects.toThrow()
    await replacement.close()
  })
  it('keeps fork ancestry and durable logical/physical pins through reopen', async () => {
    const parent = await append('parent', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })])
    await storage.createChild('parent', 2, 'child')
    await append('child', [ev('x/test', { n: 3 })], parent.state)
    expect(storage.observer).toBeDefined()
    expect(await storage.observer.ancestry('child', signal)).toEqual([{ key: 'parent', throughSeq: 2 }])
    await storage.ensureRootScope('parent', 1000000n)
    await storage.createDelegatedChild({
      fresh: true,
      childKey: 'fresh',
      parentKey: 'parent',
      boundarySeq: 2,
      creationId: 'creation',
      kind: 'spawn',
      rootTaskId: 'parent',
      runtimeOwnerSessionKey: 'parent',
      generationDepth: 1,
      generationLimit: 8,
      maxFanOut: 8,
      inputHash: 'synthetic',
      inputText: '',
      cwd: dir,
      actorId: 'owner',
      isolation: 'shared',
      workspaceId: 'ws:fresh',
      treeCapMicro: 1000000n,
      childCapMicro: null,
      writerRunId: 'writer',
    })
    await append('fresh', [ev('x/test', { fresh: true })])
    expect(await storage.observer.ancestry('fresh', signal)).toEqual([])
    expect(await storage.observer.privacyParents!('fresh', signal)).toEqual([
      { key: 'parent', throughSeq: 2 },
    ])
    expect((await storage.observer.scanBounded('fresh', query, signal)).rows.map((row) => row.seq)).toEqual([
      1,
    ])

    const pin = { sessionId: 'child', fromSeq: 1, toSeq: 3, reasonId: 'pending' }
    await storage.observer.pin(pin, signal)
    await storage.observer.pin(pin, signal)
    await expect(storage.observer.pin({ ...pin, fromSeq: 2 }, signal)).rejects.toThrow(/pin/i)
    await storage.close()
    storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
    await expect(storage.discardNewSession('parent', 'writer')).rejects.toThrow(/pin/i)
    await expect(storage.discardNewSession('child', 'writer')).rejects.toThrow(/pin/i)
    const raw = new DatabaseSync(storage.file)
    try {
      expect(() => raw.exec("DELETE FROM events WHERE session_key = 'parent'")).toThrow(/pin/i)
      expect(() => raw.exec("DELETE FROM sessions WHERE session_key = 'child'")).toThrow(/pin/i)
    } finally {
      raw.close()
    }
    const page = await storage.observer.scanBounded('child', { ...query, toSeq: 3 }, signal)
    expect(page.rows.map((r) => r.seq)).toEqual([1, 2, 3])
    await storage.observer.release('pending', signal)
    await storage.discardNewSession('child', 'writer')
    await storage.discardNewSession('parent', 'writer')
  })
  it.each(['missing', 'changed', 'gap'])('refuses %s integrity without advancing a range', async (kind) => {
    await append('one', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })])
    const raw = new DatabaseSync(storage.file)
    raw.exec(
      kind === 'missing'
        ? 'UPDATE events SET integrity_mode = NULL, integrity_prev = NULL, integrity_digest = NULL WHERE seq = 1'
        : kind === 'changed'
          ? 'UPDATE events SET data = \'{"n":3}\' WHERE seq = 1'
          : 'DELETE FROM events WHERE seq = 1',
    )
    raw.close()
    expect(storage.observer).toBeDefined()
    await expect(
      storage.observer.scanBounded('one', { ...query, fromSeq: 2, toSeq: 2 }, signal),
    ).rejects.toThrow(/integrity|sequence/i)
    await expect(storage.observer.integrityAt('one', 2, signal)).rejects.toThrow(/integrity|sequence/i)
  })
  it('enforces exact envelope bytes, one large row alone, and rejects an oversized scalar before decode', async () => {
    await append('one', [ev('x/test', { text: '雪'.repeat(200) }), ev('x/test', { text: 'small' })])
    expect(storage.observer).toBeDefined()
    const first = await storage.observer.scanBounded('one', { ...query, toSeq: 2, limit: 1 }, signal)
    const size = first.sourceBytes
    expect(
      (
        await storage.observer.scanBounded(
          'one',
          { ...query, toSeq: 2, maxBytes: size - 1, maxEventBytes: size },
          signal,
        )
      ).rows,
    ).toHaveLength(1)
    await expect(
      storage.observer.scanBounded('one', { ...query, maxEventBytes: size - 1 }, signal),
    ).rejects.toThrow(/eventTooLarge/)
    const raw = new DatabaseSync(storage.file)
    raw.prepare('UPDATE events SET id = ?, data = ? WHERE seq = 1').run('x'.repeat(4 * 1024 * 1024), '{')
    raw.close()
    await expect(storage.observer.scanBounded('one', query, signal)).rejects.toThrow(/eventTooLarge/)
  })
  it.each(['depth', 'nodes'])('rejects excessive %s before JSON decoding', async (kind) => {
    await append('one', [ev('x/test', {})])
    const raw = new DatabaseSync(storage.file)
    // Invalid trailing JSON proves the structural limit is observed before JSON.parse.
    const data = kind === 'depth' ? `${'['.repeat(66)}0${']'.repeat(66)}` : `[${'0,'.repeat(65_536)}0]`
    raw.prepare('UPDATE events SET data = ?').run(`${data}!`)
    raw.close()
    expect(storage.observer).toBeDefined()
    await expect(storage.observer.scanBounded('one', query, signal)).rejects.toThrow(/eventTooLarge/)
  })
  it('fails closed on unknown retention state while ordinary appends remain available', async () => {
    await append('one', [ev('x/test', {})])
    expect(storage.observer).toBeDefined()
    await storage.observer.pin({ sessionId: 'one', fromSeq: 1, toSeq: 1, reasonId: 'keep' }, signal)
    const raw = new DatabaseSync(storage.file)
    raw.exec('PRAGMA ignore_check_constraints = ON; UPDATE observer_pin_meta_v1 SET version = 2')
    raw.close()
    await storage.close()
    storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
    await expect(storage.discardNewSession('one', 'writer')).rejects.toThrow(/pin/i)
    await expect(storage.observer.release('keep', signal)).rejects.toThrow(/pin/i)
    await append('unrelated', [ev('x/test', {})])
  })

  it('preserves admitted provider ports and independently fences closed process references', async () => {
    const first = await openConfiguredPersistence({ dataDir: join(dir, 'selected') })
    const second = await openConfiguredPersistence({ dataDir: join(dir, 'selected') })
    try {
      expect(first.capabilities.observer).toBe(true)
      expect(first.observer).toBeDefined()
      const input = ev('x/test', { synthetic: true })
      await first.open('leased', { writerRunId: 'writer', ttlMs: 60000 })
      const integrity = prepareIntegrity('leased', [{ ...input, seq: 1 }] as Event[], {
        lastSeq: 0,
        legacyThroughSeq: 0,
        headDigest: null,
      })
      await first.commit('leased', {
        expectedWriterRunId: 'writer',
        events: [input],
        integrity: integrity.entries,
      })
      expect(first.observer!.openVerifiedWalk).toBeTypeOf('function')
      expect(first.observer!.openAnchoredRange).toBeTypeOf('function')
      const inputRange = { fromSeq: 1, toSeq: 1, endDigest: integrity.state.headDigest! }
      const openingRange = first.observer!.openAnchoredRange!('leased', inputRange, signal)
      inputRange.toSeq = 99
      const retainedRange = await openingRange
      expect((await retainedRange.next(signal)).state).toBe('unverifiedPage')
      expect(await retainedRange.next(signal)).toEqual({
        state: 'verifiedEnd',
        fromSeq: 1,
        toSeq: 1,
        digest: integrity.state.headDigest,
      })
      await retainedRange.close()
      const walk = await first.observer!.openVerifiedWalk!('leased', 1, signal)
      expect((await walk.next(signal)).state).toBe('verifiedPrefix')
      const lease = await first.observer!.snapshot!('leased', 1, signal)
      expect(await lease.integrityAt(1, signal)).toBe(integrity.state.headDigest)
      await first.close()
      await expect(lease.integrityAt(1, signal)).rejects.toThrow(/closed|unloaded/i)
      await expect(walk.next(signal)).rejects.toThrow(/closed|unloaded/i)
      await walk.close()
      await lease.close()
      await expect(admitted(first.observer).list(undefined, 1, signal)).rejects.toThrow(/closed|unloaded/i)
      expect((await admitted(second.observer).list(undefined, 1, signal)).items).toEqual([
        { key: 'leased', lastSeq: 1 },
      ])
    } finally {
      await first.close()
      await second.close()
    }
  })
  it.each(['absent', 'unadvertised', 'incomplete'])(
    'keeps %s custom Observer capability unsupported without default fallback',
    async (mode) => {
      const custom = {
        ...sqlitePersistenceProvider,
        id: 'custom',
        capabilities: { ...sqlitePersistenceProvider.capabilities, observer: mode !== 'unadvertised' },
        async open(options: Parameters<typeof sqlitePersistenceProvider.open>[0]) {
          const store = await sqlitePersistenceProvider.open(options)
          const candidate = { ...store }
          if (mode === 'absent') delete candidate.observer
          else if (mode === 'incomplete') candidate.observer = {} as NonNullable<typeof store.observer>
          return candidate
        },
      }
      const selected = await openConfiguredPersistence({
        dataDir: join(dir, 'custom'),
        providerId: 'custom',
        providers: [custom],
      })
      try {
        expect(selected.observer).toBeUndefined()
        expect(await selected.open('conversation', { writerRunId: 'writer', ttlMs: 1000 })).toMatchObject({
          created: true,
        })
      } finally {
        await selected.close()
      }
    },
  )

  it('cancels only the closing reference and drains its provider operation', async () => {
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let released = false,
      releaseLease!: () => void,
      leaseClosed = false
    const custom = {
      ...sqlitePersistenceProvider,
      id: 'slow-source',
      capabilities: { ...sqlitePersistenceProvider.capabilities, observer: true },
      async open(options: Parameters<typeof sqlitePersistenceProvider.open>[0]) {
        const store = await sqlitePersistenceProvider.open(options)
        return {
          ...store,
          observer: {
            ...admitted(store.observer),
            async snapshot() {
              return {
                scan: () =>
                  new Promise<never>((_resolve, reject) => {
                    releaseLease = () => reject(Error('lease closed'))
                  }),
                integrityAt: async () => 'a'.repeat(64),
                close: async () => {
                  leaseClosed = true
                  releaseLease?.()
                },
              }
            },
            async list(cursor: string | undefined, _limit: number, abort: AbortSignal) {
              if (cursor !== 'wait') return { items: [] }
              entered()
              try {
                await new Promise<void>((_resolve, reject) => {
                  abort.addEventListener('abort', () => reject(abort.reason), { once: true })
                  abort.throwIfAborted()
                })
              } finally {
                released = true
              }
              return { items: [] }
            },
          },
        }
      },
    }
    const options = { dataDir: join(dir, 'slow'), providerId: custom.id, providers: [custom] }
    const first = await openConfiguredPersistence(options)
    const second = await openConfiguredPersistence(options)
    try {
      expect(first.observer).toBeDefined()
      const lease = await admitted(first.observer).snapshot!('custom', 1, signal)
      const scan = lease.scan(query, signal)
      const scanRejection = expect(scan).rejects.toThrow('lease closed')
      const pending = admitted(first.observer).list('wait', 1, signal)
      const rejection = expect(pending).rejects.toBeDefined()
      await started
      await first.close()
      await rejection
      await scanRejection
      expect(leaseClosed).toBe(true)
      expect(released).toBe(true)
      expect((await admitted(second.observer).list(undefined, 1, signal)).items).toEqual([])
    } finally {
      await first.close()
      await second.close()
    }
  })

  it('accepts exact structural limits, Unicode chunk boundaries and BOM inside strings', async () => {
    let nested: unknown = 0
    for (let i = 0; i < 63; i++) nested = [nested]
    await append('depth', [ev('x/test', nested)])
    expect((await storage.observer.scanBounded('depth', query, signal)).rows).toHaveLength(1)
    const nodes = (value: unknown): number =>
      value && typeof value === 'object'
        ? 1 + Object.values(value).reduce<number>((n, v) => n + nodes(v), 0)
        : 1
    const input = ev('x/test', [])
    const emptyCount = nodes({ ...input, seq: 1 })
    input.data = Array(65_536 - emptyCount).fill(0)
    await append('nodes', [input])
    expect((await storage.observer.scanBounded('nodes', query, signal)).rows).toHaveLength(1)
    const unicode = `${'a'.repeat(16_383)}雪\ufeff${'\\'.repeat(100)}"`
    const original = await append('unicode', [ev('x/test', { text: unicode }, { lane: unicode })])
    const page = await storage.observer.scanBounded('unicode', query, signal)
    const row = page.rows[0]
    if (!row) throw new Error('expected a source row')
    expect(JSON.parse(Buffer.from(row.encoded).toString())).toEqual(original.events[0])
  })
  it.each(['table', 'trigger', 'partial-pin'])(
    'refuses %s retention damage without repairing state to empty',
    async (kind) => {
      await append('one', [ev('x/test', {})])
      await storage.observer.pin({ sessionId: 'one', fromSeq: 1, toSeq: 1, reasonId: 'keep' }, signal)
      const raw = new DatabaseSync(storage.file)
      raw.exec(
        kind === 'table'
          ? 'DROP TABLE observer_pin_meta_v1'
          : kind === 'trigger'
            ? 'DROP TRIGGER observer_pin_events_v1'
            : 'DELETE FROM observer_pin_sources_v1',
      )
      raw.close()
      await storage.close()
      storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
      await expect(storage.observer.scanBounded('one', query, signal)).rejects.toThrow(/pin/i)
      await expect(storage.discardNewSession('one', 'writer')).rejects.toThrow(/pin/i)
      await append('unrelated', [ev('x/test', {})])
    },
  )
  it('cancels a source snapshot and permits later reads without releasing pins', async () => {
    await append('one', [ev('x/test', {})])
    await storage.observer.pin({ sessionId: 'one', fromSeq: 1, toSeq: 1, reasonId: 'keep' }, signal)
    const controller = new AbortController()
    const pending = storage.observer.scanBounded('one', query, controller.signal)
    controller.abort(new Error('cancel source'))
    await expect(pending).rejects.toThrow(/cancel source/)
    expect((await storage.observer.scanBounded('one', query, signal)).rows).toHaveLength(1)
    const leaseAbort = new AbortController()
    const lateAbort = new AbortController()
    const late = storage.observer.snapshot!('one', 1, lateAbort.signal)
    lateAbort.abort()
    await expect(late).rejects.toBeDefined()
    const lease = await storage.observer.snapshot!('one', 1, leaseAbort.signal)
    const active = lease.integrityAt(1, signal)
    leaseAbort.abort(new Error('lease cancelled'))
    await expect(active).rejects.toThrow()
    await lease.close()
    await expect(lease.scan(query, signal)).rejects.toThrow()

    await expect(storage.discardNewSession('one', 'writer')).rejects.toThrow(/pin/i)
    const closingRead = storage.observer.integrityAt('one', 1, signal)
    const rejection = expect(closingRead).rejects.toBeDefined()
    await storage.close()
    await rejection
  })
  it('refuses a persisted integrity failure even when the current bytes hash correctly', async () => {
    await append('one', [ev('x/test', {})])
    await storage.writeIntegrityFailure('one', { seq: 1 })
    await expect(storage.observer.scanBounded('one', query, signal)).rejects.toThrow(/integrity/i)
    await expect(storage.observer.integrityAt('one', 1, signal)).rejects.toThrow(/integrity/i)
  })
  function tamper(sql: string) {
    const raw = new DatabaseSync(storage.file)
    try {
      raw.exec(sql)
    } finally {
      raw.close()
    }
  }
  it('resumes from a cut this process verified, yet hashes every row it returns', async () => {
    const first = await append('one', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })])
    expect(await storage.observer.integrityAt('one', 2, signal)).toBe(first.state.headDigest)
    // Below the verified cut, with its stored digests untouched: only a full rehash notices.
    tamper('UPDATE events SET data = \'{"changed":true}\' WHERE seq = 1')
    const second = await append('one', [ev('x/test', { n: 3 })], first.state)
    expect(await storage.observer.integrityAt('one', 3, signal)).toBe(second.state.headDigest)
    const tail = await storage.observer.scanBounded('one', { ...query, fromSeq: 3, toSeq: 3 }, signal)
    expect(tail.rows.map((row) => row.seq)).toEqual([3])
    const lease = await storage.observer.snapshot!('one', 3, signal)
    try {
      expect(await lease.integrityAt(3, signal)).toBe(second.state.headDigest)
      await expect(lease.scan(query, signal)).rejects.toThrow(/digest mismatch/)
    } finally {
      await lease.close()
    }
    // The failure dropped every resume point.
    await expect(storage.observer.integrityAt('one', 3, signal)).rejects.toThrow(/digest mismatch/)
  })
  it('keeps an older resume point behind a long walk for a lease that replays from it', async () => {
    const rows = (count: number) => Array.from({ length: count }, (_, n) => ev('x/test', { n }))
    const first = await append('one', rows(70))
    expect(await storage.observer.integrityAt('one', 70, signal)).toBe(first.state.headDigest)
    const second = await append('one', rows(1100), first.state)
    expect(await storage.observer.integrityAt('one', 1170, signal)).toBe(second.state.headDigest)
    tamper('UPDATE events SET data = \'{"changed":true}\' WHERE seq = 1')
    const lease = await storage.observer.snapshot!('one', 1170, signal)
    try {
      expect(await lease.integrityAt(1170, signal)).toBe(second.state.headDigest)
      const page = await lease.scan({ ...query, fromSeq: 71 }, signal)
      expect(page.rows.map((row) => row.seq)).toEqual(Array.from({ length: 64 }, (_, n) => 71 + n))
    } finally {
      await lease.close()
    }
  })
  it.each(['restart', 'replacement', 'head'])('verifies from seq 1 again after a %s', async (kind) => {
    const first = await append('one', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })])
    expect(await storage.observer.integrityAt('one', 2, signal)).toBe(first.state.headDigest)
    if (kind === 'head') {
      // A changed stored head no longer binds the remembered cut, so the prefix is rehashed.
      const second = await append('one', [ev('x/test', { n: 3 })], first.state)
      tamper(`UPDATE events SET integrity_digest = '${'b'.repeat(64)}' WHERE seq = 2`)
      await expect(storage.observer.integrityAt('one', 3, signal)).rejects.toThrow(/integrity/i)
      expect(second.state.headDigest).toMatch(/^[0-9a-f]{64}$/)
      return
    }
    tamper('UPDATE events SET data = \'{"changed":true}\' WHERE seq = 1')
    if (kind === 'restart') {
      await storage.close()
      storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
    } else {
      const original = join(dir, 'original.db')
      if (windows) return refusesReplacementWhileOpen(storage.file, original)
      tamper('PRAGMA wal_checkpoint(TRUNCATE)')
      renameSync(storage.file, original)
      copyFileSync(original, storage.file)
      try {
        await expect(storage.observer.integrityAt('one', 2, signal)).rejects.toThrow(/digest mismatch/)
      } finally {
        unlinkSync(storage.file)
        renameSync(original, storage.file)
      }
      return
    }
    await expect(storage.observer.integrityAt('one', 2, signal)).rejects.toThrow(/digest mismatch/)
  })
  it('caps discovery and source pages at 64 and holds the explicit cut across an append', async () => {
    await append(
      'one',
      Array.from({ length: 65 }, (_, n) => ev('x/test', { n })),
    )
    const first = await storage.observer.scanBounded('one', { ...query, toSeq: 65, limit: 100 }, signal)
    expect(first.rows).toHaveLength(64)
    expect(first.nextSeq).toBe(65)
    const last = await storage.observer.scanBounded(
      'one',
      { ...query, fromSeq: first.nextSeq, toSeq: 65 },
      signal,
    )
    expect(last.rows.map((row) => row.seq)).toEqual([65])
    for (let n = 0; n < 65; n++)
      await storage.open(`empty-${String(n).padStart(2, '0')}`, { writerRunId: 'writer', ttlMs: 60_000 })
    const listed = await storage.observer.list(undefined, 100, signal)
    expect(listed.items).toHaveLength(64)
    expect((await storage.observer.list(listed.cursor, 100, signal)).items).toHaveLength(2)
    const initial = await append('cut', [ev('x/test', { n: 1 })])
    const pending = storage.observer.scanBounded('cut', query, signal)
    await append('cut', [ev('x/test', { n: 2 })], initial.state)
    expect((await pending).rows.map((row) => row.seq)).toEqual([1])
  })

  it.each(['retarget', 'range', 'logical'])(
    'invalidates %s pin mutation even when row counts still match',
    async (kind) => {
      await append('one', [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })])
      await storage.observer.pin({ sessionId: 'one', fromSeq: 1, toSeq: 2, reasonId: 'keep' }, signal)
      const raw = new DatabaseSync(storage.file)
      raw.exec(
        kind === 'retarget'
          ? "UPDATE observer_pin_sources_v1 SET source_key = 'other'"
          : kind === 'range'
            ? 'UPDATE observer_pin_sources_v1 SET from_seq = 2'
            : "UPDATE observer_pins_v1 SET session_key = 'other'",
      )
      raw.close()
      await expect(storage.observer.scanBounded('one', query, signal)).rejects.toThrow(/pin/i)
      await expect(storage.discardNewSession('one', 'writer')).rejects.toThrow(/pin/i)
    },
  )

  it.each(['cycle', 'missing-parent', 'future-boundary'])(
    'rejects %s ancestry even for a cut before the fork boundary',
    async (kind) => {
      await append('parent', [ev('x/test', {})])
      await storage.createChild('parent', 1, 'child')
      const raw = new DatabaseSync(storage.file)
      raw.exec(
        kind === 'cycle'
          ? "UPDATE sessions SET parent_key = 'child', boundary_seq = 1 WHERE session_key = 'parent'"
          : kind === 'missing-parent'
            ? "UPDATE sessions SET parent_key = 'missing' WHERE session_key = 'child'"
            : "UPDATE sessions SET boundary_seq = 100 WHERE session_key = 'child'",
      )
      raw.close()
      await expect(storage.observer.scanBounded('child', query, signal)).rejects.toThrow(
        /integrity|ancestry/i,
      )
      await expect(
        storage.observer.pin({ sessionId: 'child', fromSeq: 1, toSeq: 1, reasonId: 'invalid' }, signal),
      ).rejects.toThrow(/integrity|ancestry/i)
    },
  )
  it.each([0, 1, 2, 'false', new Uint8Array([49])])(
    'preserves stored boolean representations without coercing invalid ignorable metadata (%s)',
    async (value) => {
      await append('one', [ev('x/test', {}, value === 0 ? {} : { ignorable: true })])
      const raw = new DatabaseSync(storage.file)
      try {
        raw.prepare('UPDATE events SET ignorable = ?').run(value)
      } finally {
        raw.close()
      }
      const read = storage.observer.scanBounded('one', query, signal)
      if (value === 0 || value === 1) await expect(read).resolves.toMatchObject({ nextSeq: 2 })
      else await expect(read).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
    },
  )
})
