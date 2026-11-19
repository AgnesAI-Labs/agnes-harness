import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { observerRecordBytes } from '@agnes/core-ledger/project/observer-usage'
import { afterEach, expect, it, vi } from 'vitest'
import { UsageMetadataIndex } from '../src/usage-index.js'
import { lockUsageDirectory } from '../src/usage-journal.js'
import { cleanupUsageFixtures, fixture, grant, record, spilledPages } from './usage-store-fixtures.js'

/** A forced resident bound makes every transaction spill its pages; indexes are kept per directory. */
const resident = vi.hoisted(() => ({
  limit: undefined as number | undefined,
  indexes: new Map<string, { begin(control?: boolean): Promise<void>; rollback(): Promise<void> }>(),
}))
vi.mock('../src/usage-resident-index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/usage-resident-index.js')>()
  class ForcedSpill extends actual.ResidentUsageIndex {
    constructor(
      ...[directory, reserve, release, signal, limit]: ConstructorParameters<typeof actual.ResidentUsageIndex>
    ) {
      super(directory, reserve, release, signal, resident.limit ?? limit)
      resident.indexes.set(directory, this)
    }
  }
  return { ...actual, ResidentUsageIndex: ForcedSpill }
})
afterEach(async () => {
  resident.limit = undefined
  resident.indexes.clear()
  await cleanupUsageFixtures()
})
it('rotates durable canonical segments and reconstructs identical bytes and bounded delivery pages', async () => {
  const f = await fixture(),
    store = await f.open({ eligible: async () => true })
  for (let id = 1; id <= 820; id++) await store.put(record(id))
  const names = (await readdir(f.options.directory)).filter((name) => name.startsWith('records-'))
  expect(names.length).toBeGreaterThan(1)
  for (const name of names)
    expect((await stat(join(f.options.directory, name))).size).toBeLessThanOrEqual(1024 * 1024)
  const page = await store.pending(grant, 64)
  expect(page).toHaveLength(64)
  for (let round = 0; round < 110; round++) await store.prepare(grant, page)
  for (let round = 0; round < 210; round++) await store.accept(grant, page.slice(0, 32))
  for (const prefix of ['prepared-', 'accepted-']) {
    const journals = (await readdir(f.options.directory)).filter((name) => name.startsWith(prefix))
    expect(journals.length).toBeGreaterThan(1)
    for (const name of journals)
      expect((await stat(join(f.options.directory, name))).size).toBeLessThanOrEqual(1024 * 1024)
  }
  await store.close()
  const recovered = await f.open({ eligible: async () => true })
  expect(await recovered.read(record(820).recordId)).toEqual(observerRecordBytes(record(820)))
  expect((await recovered.pending(grant, 64)).slice(0, 32)).toEqual(page.slice(32))
  const seen = new Set<string>()
  for (;;) {
    const next = await recovered.pending(grant, 64)
    if (!next.length) break
    expect(next.length).toBeLessThanOrEqual(64)
    for (const pair of next) {
      expect(seen.has(pair.recordId)).toBe(false)
      seen.add(pair.recordId)
    }
    await recovered.prepare(grant, next)
    await recovered.accept(grant, next)
  }
  expect(seen.size).toBe(787)
  const last = await recovered.put(record(820))
  // The pending history after the first 64 grants must veto whole-segment retention too.
  for (let epoch = 2; epoch <= 66; epoch++) {
    const other = { ...grant, epoch }
    await recovered.prepare(other, [last])
    if (epoch !== 9) await recovered.accept(other, [last])
  }
  await recovered.close()
  // Reopen under a forced resident bound and spill every page: each persisted page stays within 64
  // rows and 1 MiB, and an edited page is never trusted even when its payload is self-consistent.
  resident.limit = 1
  const spilled = await f.open({ eligible: async () => true })
  const index = resident.indexes.get(f.options.directory)
  if (!index) throw new Error('Resident index missing')
  await index.begin()
  await index.rollback()
  const preparedKey = `p|${last.recordId}|["fixture","stream",1,`
  let preparedPage: Awaited<ReturnType<typeof spilledPages>>[number] | undefined
  for (const candidate of await spilledPages(f.options.directory)) {
    expect(candidate.bytes).toBeLessThanOrEqual(1024 * 1024)
    expect(candidate.page.rows.length).toBeLessThanOrEqual(64)
    if (candidate.page.leaf && candidate.page.rows.some(([key]) => key.startsWith(preparedKey)))
      preparedPage = candidate
  }
  if (!preparedPage) throw new Error('Prepared fixture page missing')
  const original = preparedPage.page.rows.find(([key]) => key.startsWith(preparedKey)) as [
    string,
    { firstPreparedAt: string },
  ]
  original[1].firstPreparedAt = '2026-11-03T00:00:00.000Z'
  await writeFile(preparedPage.path, deflateRawSync(Buffer.from(JSON.stringify(preparedPage.page))))
  await expect(spilled.prepare(grant, [last])).rejects.toThrow('usageIndexCorrupt')
  await spilled.close()
  resident.limit = undefined
  f.advance(31)
  const retention = {
    eligible: async () => true,
    retention: async () => ({ state: 'accepted' as const, at: '2026-11-01T00:00:00.000Z' }),
  }
  const held = await f.open(retention)
  await expect(held.read(record(1).recordId)).rejects.toThrow('usageRecordMissing')
  expect(await held.read(last.recordId)).toEqual(observerRecordBytes(record(820)))
  expect(await held.put(record(820))).toEqual(last)
  await expect(held.put({ ...record(820), elapsedMs: 2000 })).rejects.toThrow('projectionConflict')
  await held.accept({ ...grant, epoch: 9 }, [last])
  await held.close()
  f.advance(31)
  const pruned = await f.open(retention)
  await expect(pruned.read(last.recordId)).rejects.toThrow('usageRecordMissing')
}, 300000)

it.each(['escaping', 'byte skew'] as const)(
  'splits private metadata by actual bytes with %s at the control item bound',
  async (boundary) => {
    const f = await fixture(),
      store = await f.open()
    await store.close()
    const unlock = await lockUsageDirectory(f.options.directory)
    let used = (
      await Promise.all(
        (
          await readdir(f.options.directory)
        ).map(async (name) => (await stat(join(f.options.directory, name))).size),
      )
    ).reduce((total, bytes) => total + bytes, 0)
    const index = new UsageMetadataIndex(
      f.options.directory,
      (bytes) => {
        if (used + bytes > 16 * 1024 * 1024) throw new Error('storageBlocked')
        used += bytes
      },
      (bytes) => {
        used -= bytes
      },
      new AbortController().signal,
    )
    const entries: [string, string][] = []
    const large = (key: string): [string, string] => {
      const available = 32 * 1024 - Buffer.byteLength(JSON.stringify([key, '']))
      return [key, '\n'.repeat(Math.floor(available / 2)) + (available % 2 ? 'x' : '')]
    }
    if (boundary === 'escaping') {
      for (let id = 0; id < 33; id++) entries.push(large(`a${String(id).padStart(2, '0')}`))
    } else {
      for (let id = 0; id < 31; id++) entries.push(large(`a${String(id).padStart(2, '0')}`))
      for (let id = 0; id < 33; id++) entries.push([`z${String(id).padStart(2, '0')}`, 'small'])
      entries.push(large('a31'))
    }
    try {
      await index.reset()
      for (const [key, value] of entries) {
        expect(Buffer.byteLength(JSON.stringify([key, value]))).toBeLessThanOrEqual(32 * 1024)
        index.begin()
        await index.set(key, value)
        await index.seal(true)
        await index.commit()
      }
      for (const [key, value] of entries) expect(index.get(key)).toBe(value)
      for (const name of (await readdir(f.options.directory)).filter((name) =>
        /^metadata-v1-\d{10}\.page$/.test(name),
      )) {
        const bytes = await readFile(join(f.options.directory, name))
        expect(bytes.length).toBeLessThanOrEqual(1024 * 1024)
        expect(JSON.parse(bytes.toString('utf8')).rows.length).toBeLessThanOrEqual(64)
      }
      expect(used).toBe(
        (
          await Promise.all(
            (
              await readdir(f.options.directory)
            ).map(async (name) => (await stat(join(f.options.directory, name))).size),
          )
        ).reduce((total, bytes) => total + bytes, 0),
      )
    } finally {
      try {
        await index.rollback()
      } finally {
        unlock()
      }
    }
  },
  60000,
)
