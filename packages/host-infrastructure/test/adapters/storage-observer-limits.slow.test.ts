import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Event } from '@agnes/core'
import { prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import { expect, it } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

it('enforces the actual encoded 1 MiB page and 4 MiB event boundaries', async () => {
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
    }
    await seed('overhead', 0)
    const overhead = (await storage.observer.scanBounded('overhead', query, signal)).sourceBytes
    await seed('normal', query.maxBytes - overhead)
    expect((await storage.observer.scanBounded('normal', query, signal)).sourceBytes).toBe(query.maxBytes)
    await seed('large', query.maxEventBytes - overhead, 2)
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
  } finally {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
