import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { createSqliteStorage, ownerFile } from '../../src/adapters/storage-sqlite.js'

// The existing real-process ledger lock case belongs in the heavy tier. Owned tables must obey
// the same contract: a daemon and worker legitimately write the same jobs/schedules database.
it.each(['ledger', 'owned table'] as const)(
  'waits for another process holding the %s write lock',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-storage-lock-'))
    const storage = createSqliteStorage({ file: join(root, 'sessions.db') })
    const table = storage.tables('@agnes/daemon').table('fixture')
    table.exec('CREATE TABLE fixture (v INTEGER)')
    await storage.open('session', { writerRunId: 'writer', ttlMs: 5000 })
    const file =
      kind === 'ledger' ? join(root, 'sessions.db') : join(root, 'tables', `${ownerFile('@agnes/daemon')}.db`)
    const child = spawn(process.execPath, [
      '-e',
      `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    if (process.argv[2] === 'owned table') db.exec('INSERT INTO fixture VALUES (7)');
    process.stdout.write('locked');
    setTimeout(() => { db.exec('COMMIT'); db.close() }, 200);
  `,
      file,
      kind,
    ])
    const exited = once(child, 'exit')
    try {
      await once(child.stdout, 'data')
      if (kind === 'ledger') {
        expect(
          await storage.commit('session', {
            events: [ev('user/message', {})],
            expectedWriterRunId: 'writer',
          }),
        ).toEqual({ firstSeq: 1, seqs: [1] })
      } else {
        table.transaction(() => table.run('INSERT INTO fixture VALUES (?)', [8]))
        expect(table.all('SELECT v FROM fixture ORDER BY v')).toEqual([{ v: 7 }, { v: 8 }])
      }
      expect(await exited).toEqual([0, null])
    } finally {
      if (child.exitCode === null) child.kill()
      await exited
      await storage.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform === 'win32')(
  'admits a successor before TTL only after the writer is killed',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-writer-crash-'))
    const file = join(root, 'sessions.db')
    const storage = createSqliteStorage({ file })
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `const { createSqliteStorage } = await import(process.argv[1])
     const storage = createSqliteStorage({ file: process.argv[2] })
     await storage.open('session', { writerRunId: 'original', ttlMs: 300_000 })
     process.stdout.write('ready')
     setInterval(() => {}, 60_000)`,
        new URL('../../src/adapters/storage-sqlite.ts', import.meta.url).href,
        file,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    const exited = once(child, 'exit')
    const claim = { writerRunId: 'successor', ttlMs: 300_000 }
    try {
      const ready = await Promise.race([once(child.stdout, 'data'), exited])
      expect(String(ready[0])).toBe('ready')
      await expect(storage.open('session', claim)).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
      await expect(storage.open('session', { ...claim, writerRunId: 'original' })).rejects.toMatchObject({
        code: 'E_WRITER_LEASE',
      })
      child.kill('SIGKILL')
      expect(await exited).toEqual([null, 'SIGKILL'])
      await storage.open('session', claim)
      await storage.renew('session', claim.writerRunId)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
      await storage.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
