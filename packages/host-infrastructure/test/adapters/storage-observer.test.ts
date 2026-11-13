import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Event, PreparedEvent } from '@agnes/core'
import { type IntegrityState, prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { openConfiguredPersistence, sqlitePersistenceProvider } from '../../src/adapters/storage-provider.js'
import { createSqliteStorage, type SqliteStorage } from '../../src/adapters/storage-sqlite.js'

const signal = new AbortController().signal
const query = { fromSeq: 1, toSeq: 1, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 }

function admitted(port: PersistenceObserverReadPort | undefined): PersistenceObserverReadPort {
  if (!port) throw new Error('expected an admitted Observer source')
  return port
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
      const lease = await first.observer!.snapshot!('leased', 1, signal)
      expect(await lease.integrityAt(1, signal)).toBe(integrity.state.headDigest)
      await first.close()
      await expect(lease.integrityAt(1, signal)).rejects.toThrow(/closed|unloaded/i)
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
