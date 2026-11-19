import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { afterEach, expect, it } from 'vitest'
import { ResidentUsageIndex } from '../src/usage-resident-index.js'
import {
  privateTempRoot,
  replaceWithOrdinaryFileSync,
  writePrivateFileSync,
} from './fixtures/private-temp.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function fixture(limit: number) {
  const directory = privateTempRoot('resident-index-')
  roots.push(directory)
  const state = { used: 0, refuse: false }
  const index = new ResidentUsageIndex(
    directory,
    (bytes) => {
      if (state.refuse) throw new Error('storageBlocked')
      state.used += bytes
    },
    (bytes) => {
      state.used -= bytes
    },
    new AbortController().signal,
    limit,
  )
  const files = async () => (await readdir(directory)).filter((name) => name.endsWith('.page'))
  const disk = async () => {
    let bytes = 0
    for (const name of await readdir(directory)) bytes += (await stat(join(directory, name))).size
    return bytes
  }
  return { directory, index, state, files, disk }
}
/** Deterministic xorshift generator; failures replay exactly. */
function random(seed: number) {
  let value = seed
  return (bound: number) => {
    value ^= value << 13
    value ^= value >>> 17
    value ^= value << 5
    return (value >>> 0) % bound
  }
}

it('matches a sorted model across splits, spills, reloads and rolled back transactions', async () => {
  const { index, state, files, disk } = fixture(48 * 1024)
  const next = random(20261119)
  const model = new Map<string, unknown>()
  const live = (prefix: string) =>
    [...model.entries()]
      .filter(([key, value]) => key.startsWith(prefix) && value !== null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  await index.reset()
  for (let round = 0; round < 160; round++) {
    await index.begin()
    // Memory is back under the bound before any mutation can start.
    expect(index.residentBytes).toBeLessThanOrEqual(48 * 1024)
    const staged = new Map(model)
    for (let operation = next(24); operation >= 0; operation--) {
      const key = `${'abc'[next(3)]}/${String(next(400)).padStart(4, '0')}`
      const roll = next(10)
      const value =
        roll === 0 ? null : roll === 1 ? { text: 'x'.repeat(next(6000)) } : { round, operation, list: [key] }
      await index.set(key, value)
      staged.set(key, value)
      expect(index.get(key)).toEqual(value)
    }
    if (next(5) === 0) await index.rollback()
    else {
      index.commit()
      for (const [key, value] of staged) model.set(key, value)
    }
    for (let probe = 0; probe < 8; probe++) {
      const key = `${'abc'[next(3)]}/${String(next(400)).padStart(4, '0')}`
      expect(index.get(key)).toEqual(model.get(key))
      const prefix = `${'abc'[next(3)]}/`
      const expected = live(prefix).filter(([candidate]) => candidate <= key)
      expect(await index.floor(prefix, key)).toEqual(expected.at(-1))
    }
  }
  expect((await files()).length).toBeGreaterThan(4)
  for (const prefix of ['a/', 'b/', 'c/', 'd/']) {
    const seen: [string, unknown][] = []
    for (let row = await index.next(prefix); row; row = await index.next(prefix, row[0])) seen.push(row)
    expect(seen).toEqual(live(prefix))
  }
  // Every spilled byte is charged and every superseded file is released once cleanup drains.
  await index.drainCleanup()
  expect(state.used).toBe(await disk())
})

it('keeps stored and returned values isolated from caller mutation', async () => {
  const { index } = fixture(1024 * 1024)
  await index.reset()
  const value = { nested: { count: 1 }, list: [1, 2] }
  await index.begin()
  await index.set('key', value)
  index.commit()
  value.nested.count = 2
  const read = index.get<typeof value>('key')!
  read.list.push(3)
  expect(index.get('key')).toEqual({ nested: { count: 1 }, list: [1, 2] })
  expect(await index.next('k')).toEqual(['key', { nested: { count: 1 }, list: [1, 2] }])
})

it('accepts a spilled page only with its exact remembered bytes', async () => {
  const { directory, index, files } = fixture(8 * 1024)
  await index.reset()
  for (let batch = 0; batch < 8; batch++) {
    await index.begin()
    for (let item = 0; item < 64; item++)
      await index.set(`row/${String(batch * 64 + item).padStart(4, '0')}`, { batch, padding: 'p'.repeat(64) })
    index.commit()
  }
  await index.begin()
  index.commit()
  // The first leaf was spilled long ago and is not resident any more.
  let victim = '',
    payload: { leaf: boolean; rows: [string, unknown][] } = { leaf: false, rows: [] }
  for (const name of await files()) {
    const page = JSON.parse(inflateRawSync(await readFile(join(directory, name))).toString('utf8'))
    if (page.leaf && page.rows[0][0] === 'row/0000') [victim, payload] = [join(directory, name), page]
  }
  expect(victim).not.toBe('')
  const key = 'row/0001'
  // A rewritten page with a self-consistent payload is still not the page this process wrote.
  payload.rows[1]![1] = { batch: -1, padding: '' }
  await writeFile(victim, deflateRawSync(Buffer.from(JSON.stringify(payload))))
  expect(() => index.get(key)).toThrow('usageIndexCorrupt')
  // A page that is no longer a private regular file is refused before any read.
  replaceWithOrdinaryFileSync(victim)
  expect(() => index.get(key)).toThrow('usageFileUnsafe')
})

it('refuses a transaction before mutation when spilling cannot reserve quota, then resumes', async () => {
  const { index, state, files } = fixture(4 * 1024)
  await index.reset()
  await index.begin()
  for (let item = 0; item < 200; item++) await index.set(`row/${String(item).padStart(4, '0')}`, { item })
  index.commit()
  state.refuse = true
  await expect(index.begin()).rejects.toThrow('storageBlocked')
  // Committed state is intact and still readable while the next mutation is refused.
  expect(index.get('row/0123')).toEqual({ item: 123 })
  await index.rollback()
  state.refuse = false
  await index.begin()
  expect(index.residentBytes).toBeLessThanOrEqual(4 * 1024)
  await index.set('row/0123', { item: -1 })
  await index.rollback()
  expect(index.get('row/0123')).toEqual({ item: 123 })
  expect((await files()).length).toBeGreaterThan(0)
  const rows: unknown[] = []
  for (let row = await index.next('row/'); row; row = await index.next('row/', row[0])) rows.push(row[1])
  expect(rows).toEqual(Array.from({ length: 200 }, (_, item) => ({ item })))
})

it('discards every surviving derived file on reopen and rebuilds from empty', async () => {
  const first = fixture(4 * 1024)
  await first.index.reset()
  await first.index.begin()
  for (let item = 0; item < 300; item++) await first.index.set(`row/${item}`, { item })
  first.index.commit()
  // The process stops here without draining or closing; its spill files survive on disk.
  await first.index.begin()
  expect((await first.files()).length).toBeGreaterThan(0)
  const legacy = ['metadata-v1-root', 'metadata-v1-0000000001.page', 'projection-v1-0000099999.page.tmp']
  for (const name of legacy) writePrivateFileSync(join(first.directory, name), 'interrupted')
  writePrivateFileSync(join(first.directory, 'unrelated.json'), '{}')
  let released = 0
  const reopened = new ResidentUsageIndex(
    first.directory,
    () => {},
    (bytes) => {
      released += bytes
    },
    new AbortController().signal,
    4 * 1024,
  )
  const before = await first.disk()
  await reopened.reset()
  expect(await readdir(first.directory)).toEqual(['unrelated.json'])
  expect(released).toBe(before - 2)
  expect(reopened.get('row/1')).toBeUndefined()
  expect(await reopened.next('row/')).toBeUndefined()
  await reopened.begin()
  await reopened.set('row/1', { item: 'rebuilt' })
  reopened.commit()
  expect(reopened.get('row/1')).toEqual({ item: 'rebuilt' })
})
