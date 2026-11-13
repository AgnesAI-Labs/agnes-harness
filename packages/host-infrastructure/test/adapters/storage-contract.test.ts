import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '@agnes/core'
import { describe, expect, it } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { scanPageContract } from '../../../host/test/adapters/scan-page-contract.js'
import {
  claimContract,
  opWriteContract,
  storageContract,
} from '../../../host/test/adapters/storage-contract.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

// Both adapters run the same suite. One of them going green alone would say the durable adapter and
// the in-memory reference have drifted, which is what a session resuming on the other one would
// discover much later and much more expensively.
describe('StorageAdapter contract', () => {
  storageContract('memory', () => new MemoryStorage(), ev)
  scanPageContract('memory', () => new MemoryStorage(), ev)
  storageContract(
    'sqlite',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agnes-c-'))
      return createSqliteStorage({ file: join(d, 'sessions.db'), tablesDir: join(d, 'tables') })
    },
    ev,
  )
  claimContract('memory', (clock) => new MemoryStorage({ clock }), ev)
  claimContract(
    'sqlite',
    (clock) => {
      const d = mkdtempSync(join(tmpdir(), 'agnes-c-'))
      return createSqliteStorage({ file: join(d, 'sessions.db'), tablesDir: join(d, 'tables'), clock })
    },
    ev,
  )
  scanPageContract(
    'sqlite',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agnes-p-'))
      return createSqliteStorage({ file: join(d, 'sessions.db'), tablesDir: join(d, 'tables') })
    },
    ev,
  )
  opWriteContract('memory', () => new MemoryStorage(), ev)
  opWriteContract(
    'sqlite',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agnes-c-'))
      return createSqliteStorage({ file: join(d, 'sessions.db'), tablesDir: join(d, 'tables') })
    },
    ev,
  )
  it('keeps ordinary persistence usable when Observer refuses unprotected source bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-observer-contract-'))
    const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
    try {
      await storage.open('one', { writerRunId: 'writer', ttlMs: 60_000 })
      const input = ev('x/test', { text: 'original bytes' })
      await storage.commit('one', { expectedWriterRunId: 'writer', events: [input] })
      await expect(
        storage.observer.scanBounded(
          'one',
          {
            fromSeq: 1,
            toSeq: 1,
            limit: 64,
            maxBytes: 1024 * 1024,
            maxEventBytes: 4 * 1024 * 1024,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
      expect(await storage.scan('one', { fromSeq: 1, toSeq: 1 })).toEqual([{ ...input, seq: 1 }])
      await storage.commit('one', {
        expectedWriterRunId: 'writer',
        events: [ev('x/test', { text: 'continued' })],
      })
      expect((await storage.scan('one', { fromSeq: 2, toSeq: 2 }))[0]?.seq).toBe(2)
    } finally {
      await storage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
