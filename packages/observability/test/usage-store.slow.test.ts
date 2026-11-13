import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { observerRecordBytes } from '@agnes/core-ledger/project/observer-usage'
import { afterEach, expect, it } from 'vitest'
import { cleanupUsageFixtures, fixture, grant, record } from './usage-store-fixtures.js'

afterEach(cleanupUsageFixtures)
it('rotates durable canonical segments and reconstructs identical bytes and bounded delivery pages', async () => {
  const f = await fixture(),
    store = await f.open()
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
  const recovered = await f.open()
  expect(await recovered.read(record(820).recordId)).toEqual(observerRecordBytes(record(820)))
  expect((await recovered.pending(grant, 64)).slice(0, 32)).toEqual(page.slice(32))
}, 60000)
