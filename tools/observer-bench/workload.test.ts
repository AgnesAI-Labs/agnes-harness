import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { importPublic } from './revision.js'
import { seedWorkload } from './workload.js'

it('uses assigned source encodings as the 1024 byte oracle, with real pairs and separate support rows', async () => {
  const root = mkdtempSync(join(tmpdir(), 'observer-workload-'))
  const storageModule = await importPublic(
    process.cwd(),
    '@agnes/host-infrastructure/adapters/storage-sqlite',
    'packages/host/package.json',
  )
  const { prepareIntegrity } = await importPublic(
    process.cwd(),
    '@agnes/core-ledger/log/integrity',
    'packages/core/package.json',
  )
  const { validateEvent } = await importPublic(process.cwd(), '@agnes/protocol', 'packages/cli/package.json')
  const storage = storageModule.createSqliteStorage({ file: join(root, 'ledger.db') })
  try {
    const result = await seedWorkload(storage, prepareIntegrity, { sessions: 2, pairsPerSession: 2 })
    expect(result).toMatchObject({
      sourceEvents: 8,
      sourceBytes: 8192,
      supportEvents: 12,
      eligibility: 'unverified',
    })
    const hash = createHash('sha256')
    let calls = 0,
      results = 0
    for (const key of result.sessions) {
      const page = await storage.observer.scanBounded(
        key,
        { fromSeq: 1, toSeq: 10, limit: 64, maxBytes: 1048576, maxEventBytes: 4194304 },
        new AbortController().signal,
      )
      for (const row of page.rows) {
        const event = JSON.parse(Buffer.from(row.encoded).toString())
        expect(validateEvent(event), JSON.stringify(event)).toMatchObject({ ok: true })
        if (event.type !== 'tool/call' && event.type !== 'tool/result') continue
        expect(row.encoded.byteLength).toBe(1024)
        expect(event.data.omission).toBeUndefined()
        hash.update(row.encoded)
        if (event.type === 'tool/call') {
          calls++
          expect(event.data.args.message).toMatch(/^synthetic-/)
        } else {
          results++
          expect(event.data.content[0].text).toMatch(/^synthetic-/)
        }
      }
    }
    expect([calls, results]).toEqual([4, 4])
    expect(result.sourceSha256).toBe(hash.digest('hex'))
  } finally {
    await storage.close()
    rmSync(root, { recursive: true, force: true })
  }
})
