import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { observerRecordBytes } from '@agnes/core-ledger/project/observer-usage'
import { afterEach, expect, it, vi } from 'vitest'
import { lockUsageDirectory } from '../src/usage-journal.js'
import { cleanupUsageFixtures, fixture, record, spilledPages } from './usage-store-fixtures.js'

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
it('rotates durable canonical segments, reconstructs identical bytes and retains a segment with unknown evidence', async () => {
  const f = await fixture(),
    store = await f.open()
  for (let id = 1; id <= 820; id++) await store.put(record(id))
  const names = (await readdir(f.options.directory)).filter((name) => name.startsWith('records-'))
  expect(names.length).toBeGreaterThan(1)
  for (const name of names)
    expect((await stat(join(f.options.directory, name))).size).toBeLessThanOrEqual(1024 * 1024)
  await store.close()
  const recovered = await f.open()
  for (const id of [1, 410, 820])
    expect(await recovered.read(record(id).recordId)).toEqual(observerRecordBytes(record(id)))
  const last = await recovered.put(record(820))
  await recovered.close()
  // Reopen under a forced resident bound and spill every page: each persisted page stays within 64
  // rows and 1 MiB, and an edited page is never trusted even when its payload is self-consistent.
  resident.limit = 1
  const spilled = await f.open()
  const index = resident.indexes.get(f.options.directory)
  if (!index) throw new Error('Resident index missing')
  await index.begin()
  await index.rollback()
  const recordKey = `r|${last.recordId}`
  let recordPage: Awaited<ReturnType<typeof spilledPages>>[number] | undefined
  for (const candidate of await spilledPages(f.options.directory)) {
    expect(candidate.bytes).toBeLessThanOrEqual(1024 * 1024)
    expect(candidate.page.rows.length).toBeLessThanOrEqual(64)
    if (candidate.page.leaf && candidate.page.rows.some(([key]) => key === recordKey)) recordPage = candidate
  }
  if (!recordPage) throw new Error('Record fixture page missing')
  const original = recordPage.page.rows.find(([key]) => key === recordKey) as [string, { digest: string }]
  original[1].digest = 'c'.repeat(64)
  await writeFile(recordPage.path, deflateRawSync(Buffer.from(JSON.stringify(recordPage.page))))
  await expect(spilled.read(last.recordId)).rejects.toThrow('usageIndexCorrupt')
  await spilled.close()
  resident.limit = undefined
  f.advance(31)
  // The last record has no never-authorized evidence: its whole segment stays, earlier ones go.
  const never = { state: 'neverAuthorized' as const, at: '2026-11-01T00:00:00.000Z' }
  const held = await f.open({ retention: async (id) => (id === last.recordId ? undefined : never) })
  await expect(held.read(record(1).recordId)).rejects.toThrow('usageRecordMissing')
  expect(await held.read(last.recordId)).toEqual(observerRecordBytes(record(820)))
  expect(await held.put(record(820))).toEqual(last)
  await expect(held.put({ ...record(820), elapsedMs: 2000 })).rejects.toThrow('projectionConflict')
  await held.close()
  const pruned = await f.open({ retention: async () => never })
  await expect(pruned.read(last.recordId)).rejects.toThrow('usageRecordMissing')
}, 300000)
