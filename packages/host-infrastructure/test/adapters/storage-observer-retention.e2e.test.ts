import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Event } from '@agnes/core'
import { prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import { expect, it } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

it.each([false, true])('recovers pin invalidation when a process exits with commit=%s', async (committed) => {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-observer-crash-'))
  const file = join(dir, 'sessions.db')
  let storage = createSqliteStorage({ file })
  const signal = new AbortController().signal
  try {
    await storage.open('one', { writerRunId: 'writer', ttlMs: 60_000 })
    const input = ev('x/test', {})
    const integrity = prepareIntegrity('one', [{ ...input, seq: 1 } as Event], {
      lastSeq: 0,
      legacyThroughSeq: 0,
      headDigest: null,
    })
    await storage.commit('one', {
      expectedWriterRunId: 'writer',
      events: [input],
      integrity: integrity.entries,
    })
    await storage.observer.pin({ sessionId: 'one', fromSeq: 1, toSeq: 1, reasonId: 'keep' }, signal)
    await storage.close()
    // Exit without closing SQLite. Uncommitted binding and poison changes must roll back together.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA synchronous = FULL; BEGIN IMMEDIATE; DELETE FROM observer_pin_sources_v1');
      ${committed ? "db.exec('COMMIT');" : ''}
      process.exit(0);
    `,
        file,
      ],
      { stdio: 'pipe' },
    )
    storage = createSqliteStorage({ file })
    const read = storage.observer.integrityAt('one', 1, signal)
    if (committed) await expect(read).rejects.toThrow(/pin/i)
    else await expect(read).resolves.toBe(integrity.state.headDigest)
    await expect(storage.discardNewSession('one', 'writer')).rejects.toThrow(/pin/i)
    if (!committed) {
      await storage.observer.release('keep', signal)
      await storage.discardNewSession('one', 'writer')
    }
  } finally {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
