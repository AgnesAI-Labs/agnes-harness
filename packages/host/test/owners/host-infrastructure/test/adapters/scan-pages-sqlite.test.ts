import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PreparedEvent, ScanQuery } from '@agnes/core'
import { SCAN_PAGE_MAX, scanAll, scanPages } from '@agnes/host'
import { daemonArtifactHistoryStamp } from '@agnes/host/internal/daemon-artifact-history-stamp'
import { createSqliteStorage, type SqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ev } from '../../../../adapters/events.js'

const range = (from: number, to: number): number[] =>
  from <= to
    ? Array.from({ length: to - from + 1 }, (_, i) => from + i)
    : Array.from({ length: from - to + 1 }, (_, i) => from - i)

describe('scan paging over the SQLite adapter', () => {
  let dir: string
  let s: SqliteStorage
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agnes-scan-pages-'))
    s = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
  })
  afterEach(async () => {
    await s.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function seed(key: string, runId: string, n: number, typeOf: (i: number) => string): Promise<void> {
    const events: PreparedEvent[] = Array.from({ length: n }, (_, i) => ev(typeOf(i), { i }))
    await s.commit(key, { events, expectedWriterRunId: runId })
  }

  it('reads all 1,234 rows where a single scan stops at 500', async () => {
    await s.open('k', { writerRunId: 'r1', ttlMs: 60_000 })
    await seed('k', 'r1', 1234, (i) => (i % 3 === 0 ? 'tool/call' : 'assistant/output'))
    const read = (q: ScanQuery) => s.scan('k', q)
    // A single scan past the page size is refused rather than returned cut; paging reads through it.
    await expect(read({ toSeq: 1234 })).rejects.toMatchObject({ code: 'E_SCAN_TRUNCATED' })
    expect(await read({ toSeq: 1234, limit: SCAN_PAGE_MAX })).toHaveLength(SCAN_PAGE_MAX)

    expect((await scanAll(read, { toSeq: 1234 })).map((e) => e.seq)).toEqual(range(1, 1234))
    expect((await scanAll(read, { toSeq: 1234, order: 'desc' })).map((e) => e.seq)).toEqual(range(1234, 1))
    const calls = range(1, 1234).filter((seq) => (seq - 1) % 3 === 0)
    expect((await scanAll(read, { toSeq: 1234, type: 'tool/call' })).map((e) => e.seq)).toEqual(calls)
    const pages: number[] = []
    for await (const page of scanPages(read, { fromSeq: 1 })) pages.push(page.length)
    expect(pages).toEqual([500, 500, 234])
  })

  it('pages a child across the boundary between its parent prefix and its own rows', async () => {
    await s.open('p', { writerRunId: 'r1', ttlMs: 60_000 })
    await seed('p', 'r1', 400, () => 'user/message')
    await s.createChild('p', 400, 'c')
    await s.open('c', { writerRunId: 'r9', ttlMs: 60_000 })
    await seed('c', 'r9', 700, () => 'assistant/output')
    const read = (q: ScanQuery) => s.scan('c', q)

    const asc = await scanAll(read, { toSeq: 1100 })
    expect(asc.map((e) => e.seq)).toEqual(range(1, 1100))
    expect(asc.slice(398, 402).map((e) => e.type)).toEqual([
      'user/message',
      'user/message',
      'assistant/output',
      'assistant/output',
    ])
    expect((await scanAll(read, { toSeq: 1100, order: 'desc' })).map((e) => e.seq)).toEqual(range(1100, 1))
  })

  it('scopes the internal artifact history stamp to one real ledger, scan and key', async () => {
    await s.open('parent', { writerRunId: 'r1', ttlMs: 60_000 })
    await seed('parent', 'r1', 1, () => 'user/message')
    await s.createChild('parent', 1, 'child')
    await s.createChild('parent', 1, 'sibling')
    const stamp = () => daemonArtifactHistoryStamp(s, 'child')
    const first = stamp()
    expect(typeof first).toBe('symbol')
    const firstSibling = daemonArtifactHistoryStamp(s, 'sibling')
    expect(typeof firstSibling).toBe('symbol')
    expect(firstSibling).not.toBe(first)
    expect(stamp()).toBe(first)
    expect(daemonArtifactHistoryStamp(new Proxy(s, {}), 'child')).toBeUndefined()
    expect(daemonArtifactHistoryStamp({ ...s }, 'child')).toBeUndefined()
    expect(stamp()).toBe(first)

    const originalScan = s.scan
    try {
      s.scan = (...args) => originalScan(...args)
      expect(stamp()).toBeUndefined()
    } finally {
      s.scan = originalScan
    }
    const restored = stamp()
    expect(typeof restored).toBe('symbol')
    expect(restored).not.toBe(first)
    const sibling = daemonArtifactHistoryStamp(s, 'sibling')
    expect(typeof sibling).toBe('symbol')
    expect(sibling).not.toBe(restored)
    expect(sibling).not.toBe(firstSibling)
    expect(stamp()).toBe(restored)
    expect(daemonArtifactHistoryStamp(s, 'missing')).toBeUndefined()
    expect(stamp()).toBe(restored)
    expect(daemonArtifactHistoryStamp(s, 'sibling')).toBe(sibling)

    const sameFile = createSqliteStorage({ file: s.file })
    const other = createSqliteStorage({ file: join(dir, 'other.db'), tablesDir: join(dir, 'other-tables') })
    const memory = createSqliteStorage({ file: ':memory:', tablesDir: join(dir, 'memory-tables') })
    try {
      const second = daemonArtifactHistoryStamp(sameFile, 'child')
      expect(typeof second).toBe('symbol')
      expect(second).not.toBe(stamp())
      expect(daemonArtifactHistoryStamp(other, 'child')).toBeUndefined()
      await other.open('child', { writerRunId: 'r2', ttlMs: 60_000 })
      const elsewhere = daemonArtifactHistoryStamp(other, 'child')
      expect(typeof elsewhere).toBe('symbol')
      expect(elsewhere).not.toBe(stamp())
      await memory.open('child', { writerRunId: 'r2', ttlMs: 60_000 })
      expect(daemonArtifactHistoryStamp(memory, 'child')).toBeUndefined()
      const closing = s.close()
      expect(stamp()).toBeUndefined()
      await closing
      expect(stamp()).toBeUndefined()
      expect(typeof daemonArtifactHistoryStamp(sameFile, 'child')).toBe('symbol')
    } finally {
      await Promise.all([sameFile.close(), other.close(), memory.close()])
    }
  })

  it('keeps valid artifact history stamps across a stable invalid ancestor and renews them after edits', async () => {
    await s.open('parent', { writerRunId: 'r1', ttlMs: 60_000 })
    await seed('parent', 'r1', 1, () => 'user/message')
    await s.createChild('parent', 1, 'sibling')
    await s.createChild('parent', 1, 'branch')
    await s.createChild('branch', 1, 'child')
    const stamp = (key: string) => daemonArtifactHistoryStamp(s, key)
    const firstChild = stamp('child')
    const firstSibling = stamp('sibling')
    expect(typeof firstChild).toBe('symbol')
    expect(typeof firstSibling).toBe('symbol')

    using peer = new DatabaseSync(s.file)
    const boundary = peer.prepare("UPDATE sessions SET boundary_seq = ? WHERE session_key = 'branch'")
    boundary.run(2)
    expect(stamp('child')).toBeUndefined()
    const sibling = stamp('sibling')
    expect(typeof sibling).toBe('symbol')
    expect(sibling).not.toBe(firstSibling)
    expect(stamp('child')).toBeUndefined()
    expect(stamp('sibling')).toBe(sibling)

    boundary.run(1)
    const restored = stamp('child')
    expect(typeof restored).toBe('symbol')
    expect(restored).not.toBe(firstChild)
    expect(stamp('sibling')).not.toBe(sibling)
  })

  it.for([
    { bound: 'count', keys: Array.from({ length: 257 }, (_, index) => `child-${index}`) },
    { bound: 'bytes', keys: ['a', 'b', 'c'].map((prefix) => prefix + '界'.repeat(10_000)) },
  ])('keeps admitted artifact history stamps at the $bound limit', async ({ keys }) => {
    await s.open('parent', { writerRunId: 'r1', ttlMs: 60_000 })
    await seed('parent', 'r1', 1, () => 'user/message')
    for (const key of keys) await s.createChild('parent', 1, key)

    const stamp = (key: string) => daemonArtifactHistoryStamp(s, key)
    const admitted = keys.slice(0, -1)
    const overflow = keys.at(-1)
    const first = admitted[0]
    if (overflow === undefined || first === undefined) throw new Error('missing synthetic child keys')
    const original = admitted.map(stamp)
    expect(original.every((value) => typeof value === 'symbol')).toBe(true)
    expect(new Set(original).size).toBe(admitted.length)
    expect(stamp(overflow)).toBeUndefined()
    expect(admitted.map(stamp)).toEqual(original)

    await seed('parent', 'r1', 1, () => 'user/message')
    expect(typeof stamp(overflow)).toBe('symbol')
    const renewed = stamp(first)
    expect(typeof renewed).toBe('symbol')
    expect(renewed).not.toBe(original[0])
  })
})
