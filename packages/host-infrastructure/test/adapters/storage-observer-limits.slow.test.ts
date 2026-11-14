import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Event } from '@agnes/core'
import { prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import { expect, it, vi } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

it('enforces the actual encoded 1 MiB page and 4 MiB event boundaries for ordinary and strict source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-observer-limits-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  const signal = new AbortController().signal
  const query = { fromSeq: 1, toSeq: 1, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 }
  try {
    const input = ev('x/test', { text: '' })
    async function seed(key: string, bytes: number, count = 1) {
      const inputs = Array.from({ length: count }, () => ({ ...input, data: { text: 'a'.repeat(bytes) } }))
      await storage.open(key, { writerRunId: 'writer', ttlMs: 60_000 })
      const events = inputs.map((row, n) => ({ ...row, seq: n + 1 })) as Event[]
      const integrity = prepareIntegrity(key, events, { lastSeq: 0, legacyThroughSeq: 0, headDigest: null })
      await storage.commit(key, {
        expectedWriterRunId: 'writer',
        events: inputs,
        integrity: integrity.entries,
      })
      return integrity.state.headDigest!
    }
    await seed('overhead', 0)
    const overhead = (await storage.observer.scanBounded('overhead', query, signal)).sourceBytes
    await seed('normal', query.maxBytes - overhead)
    expect((await storage.observer.scanBounded('normal', query, signal)).sourceBytes).toBe(query.maxBytes)
    const largeDigest = await seed('large', query.maxEventBytes - overhead, 2)
    const first = await storage.observer.scanBounded('large', { ...query, toSeq: 2 }, signal)
    expect(first.rows).toHaveLength(1)
    expect(first.sourceBytes).toBe(query.maxEventBytes)
    expect(first.nextSeq).toBe(2)
    expect(
      (await storage.observer.scanBounded('large', { ...query, fromSeq: 2, toSeq: 2 }, signal)).sourceBytes,
    ).toBe(query.maxEventBytes)
    await seed('too-large', query.maxEventBytes - overhead + 1)
    await expect(
      storage.observer.scanBounded(
        'too-large',
        { ...query, maxBytes: 100_000_000, maxEventBytes: 100_000_000 },
        signal,
      ),
    ).rejects.toThrow(/eventTooLarge/)
    await seed('pair', Math.floor(query.maxBytes * 0.6), 2)
    expect((await storage.observer.scanBounded('pair', { ...query, toSeq: 2 }, signal)).rows).toHaveLength(1)
    const walk = await storage.observer.openVerifiedWalk!('normal', 1, signal)
    try {
      const page = await walk.next(signal)
      expect(page.state).toBe('verifiedPrefix')
      if (page.state === 'verifiedEnd') throw Error('expected strict page')
      expect(page.sourceBytes).toBe(query.maxBytes)
      expect((await walk.next(signal)).state).toBe('verifiedEnd')
    } finally {
      await walk.close()
    }
    const range = await storage.observer.openAnchoredRange!(
      'large',
      { fromSeq: 1, toSeq: 2, endDigest: largeDigest },
      signal,
    )
    try {
      for (const nextSeq of [2, 3]) {
        const page = await range.next(signal)
        expect(page.state).toBe('unverifiedPage')
        if (page.state === 'verifiedEnd') throw Error('expected strict range page')
        expect(page.rows).toHaveLength(1)
        expect(page.sourceBytes).toBe(query.maxEventBytes)
        expect(page.nextSeq).toBe(nextSeq)
      }
      expect(await range.next(signal)).toEqual({
        state: 'verifiedEnd',
        fromSeq: 1,
        toSeq: 2,
        digest: largeDigest,
      })
    } finally {
      await range.close()
    }
    const oversized = await storage.observer.openVerifiedWalk!('too-large', 1, signal)
    try {
      await expect(oversized.next(signal)).rejects.toThrow(/eventTooLarge/)
    } finally {
      await oversized.close()
    }
  } finally {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([
  'v',
  'ignorable',
  'head_digest',
  'integrity_digest',
  'both-digests',
  'head_seq',
  'head_version',
  'seq',
  'boundary_seq',
  'format_version',
])(
  'rejects oversized %s metadata before transferring it from SQLite, including inherited late tails',
  async (field) => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-observer-metadata-'))
    const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
    const raw = new DatabaseSync(storage.file)
    const signal = new AbortController().signal
    try {
      await storage.open('parent', { writerRunId: 'writer', ttlMs: 60_000 })
      const inputs = [ev('x/test', { n: 1 }), ev('x/test', { n: 2 })]
      const integrity = prepareIntegrity(
        'parent',
        inputs.map((input, n) => ({ ...input, seq: n + 1 })) as Event[],
        {
          lastSeq: 0,
          legacyThroughSeq: 0,
          headDigest: null,
        },
      )
      await storage.commit('parent', {
        expectedWriterRunId: 'writer',
        events: inputs,
        integrity: integrity.entries,
      })
      await storage.createChild('parent', 1, 'child')
      const oversized = 'x'.repeat(4 * 1024 * 1024 + 1)
      raw.exec('PRAGMA ignore_check_constraints = ON')
      if (['v', 'ignorable', 'seq', 'integrity_digest'].includes(field))
        raw
          .prepare(`UPDATE events SET ${field} = ? WHERE session_key = 'parent' AND seq = ?`)
          .run(oversized, field === 'v' || field === 'ignorable' ? 1 : 2)
      else if (field === 'both-digests') {
        raw
          .prepare("UPDATE events SET integrity_digest = ? WHERE session_key = 'parent' AND seq = 2")
          .run(oversized)
        raw.prepare("UPDATE sessions SET head_digest = ? WHERE session_key = 'parent'").run(oversized)
      } else
        raw
          .prepare(`UPDATE sessions SET ${field} = ? WHERE session_key = ?`)
          .run(oversized, field === 'format_version' || field === 'boundary_seq' ? 'child' : 'parent')

      // Pass through the actual database API and measure returned values, including metadata
      // read before the requested page. No assertion depends on query spelling or call counts.
      const prototype = Object.getPrototypeOf(raw.prepare('SELECT 1')) as StatementSync
      const originalGet = prototype.get
      const originalAll = prototype.all
      let maxCellBytes = 0
      const measure = (value: unknown): void => {
        if (typeof value === 'string') maxCellBytes = Math.max(maxCellBytes, Buffer.byteLength(value))
        else if (value instanceof Uint8Array) maxCellBytes = Math.max(maxCellBytes, value.byteLength)
        else if (value && typeof value === 'object') for (const child of Object.values(value)) measure(child)
      }
      const get = vi.spyOn(prototype, 'get').mockImplementation(function (this: StatementSync, ...args) {
        const result = originalGet.apply(this, args)
        measure(result)
        return result
      })
      const all = vi.spyOn(prototype, 'all').mockImplementation(function (this: StatementSync, ...args) {
        const result = originalAll.apply(this, args)
        measure(result)
        return result
      })
      try {
        const result = await storage.observer
          .scanBounded(
            'child',
            {
              fromSeq: 1,
              toSeq: 1,
              limit: 64,
              maxBytes: 1024 * 1024,
              maxEventBytes: 4 * 1024 * 1024,
            },
            signal,
          )
          .then(
            () => undefined,
            (error: unknown) => error,
          )
        if (field === 'seq' || field === 'boundary_seq')
          await expect(storage.observer.list(undefined, 64, signal)).rejects.toMatchObject({
            code: 'E_LEDGER_INTEGRITY',
          })
        expect(maxCellBytes).toBeLessThanOrEqual(16 * 1024)
        expect(result).toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
      } finally {
        get.mockRestore()
        all.mockRestore()
      }
    } finally {
      raw.close()
      await storage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
