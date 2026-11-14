import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { cleanup, selection, sourceRow } from './trajectory-spool-fixture.js'
import { lostCatalog } from './trajectory-spool-reconstruction-fixture.js'

afterEach(cleanup)
it('reconstructs an actual 8 MiB boundary batch ending in control with its proved later eligible target and exact original frames', async () => {
  const text = '界'.repeat(Math.floor((4 * 1024 * 1024 - 1024) / 3))
  const x = await lostCatalog(1, async (f) =>
    selection(f, 6, 1, {
      targetSeq: 9,
      rows: async function* () {
        yield sourceRow(6, text)
        yield sourceRow(7, text)
        yield sourceRow(8, 'private control', true)
        yield sourceRow(9, '界'.repeat(1366))
      },
    }),
  )
  const original = x.originals[0]
  if (!original) throw Error('missing original boundary')
  expect(original.batch.frame0).toMatchObject({ fromSeq: 6, toSeq: 8, frameCount: 32 })
  expect(original.batch.payloadBytes).toBeGreaterThan(8 * 1024 * 1024 - 4096)
  expect(original.batch.payloadBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
  expect(x.items[0]?.target.seq).toBe(9)
  const reopened = await x.f.open(),
    batch = await reopened.readManifest(original.batch.frame0.batchId, x.f.options.signal)
  expect(batch.frame0).toEqual(original.batch.frame0)
  expect(batch.frameDigests).toEqual(original.batch.frameDigests)
  expect(batch.payloadBytes).toBe(original.batch.payloadBytes)
  expect((await reopened.readFrame(batch.frame0.batchId, 31, x.f.options.signal)).length).toBeGreaterThan(0)
  expect(
    (await stat(join(x.f.options.directory, 'payload', `payload-${original.batch.intentId}.bin`))).size,
  ).toBe(original.batch.payloadBytes)
})
