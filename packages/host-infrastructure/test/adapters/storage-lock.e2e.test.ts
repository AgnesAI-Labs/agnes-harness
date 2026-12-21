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

it('fences delayed mutations and release after a same-run takeover by another process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-writer-incarnation-'))
  const file = join(root, 'sessions.db')
  const storage = createSqliteStorage({ file, clock: () => 1000 })
  try {
    await storage.open('s', { writerRunId: 'r', ttlMs: 10 })
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
      const {createSqliteStorage} = await import(process.argv[1])
      const s = createSqliteStorage({file:process.argv[2], clock:()=>2000})
      await s.open('s', {writerRunId:'r',ttlMs:300000})
      process.stdout.write('held')
      for await (const _ of process.stdin) break
      await s.renew('s','r')
      await s.release('s','r')
      await s.close()
    `,
        new URL('../../src/adapters/storage-sqlite.ts', import.meta.url).href,
        file,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    )
    const exit = once(child, 'exit')
    try {
      expect(String((await Promise.race([once(child.stdout, 'data'), exit]))[0])).toBe('held')
      const claim = { ttlMs: 1000, expectedLastSeq: 0 }
      const commit = () =>
        storage.commit('s', { events: [ev('user/message', {})], expectedWriterRunId: 'r', claim })
      await expect(commit()).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
      await expect(storage.renew('s', 'r', claim)).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
      await expect(storage.discardNewSession('s', 'r', claim)).rejects.toMatchObject({
        code: 'E_WRITER_LEASE',
      })
      await storage.release('s', 'r')
      child.stdin.end('renew')
      expect(await exit).toEqual([0, null])
      await expect(commit()).rejects.toMatchObject({ code: 'E_WRITER_LEASE' })
      expect(await storage.scan('s', { limit: 1 })).toEqual([])
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exit
    }
  } finally {
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(!['darwin', 'linux'].includes(process.platform))(
  'takes a local lease from an unreaped zombie before TTL',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-zombie-lease-'))
    const file = join(root, 'sessions.db')
    const storage = createSqliteStorage({ file })
    // Node reaps its own children. Keep the writer under a parent that waits only after the assertion.
    const parent = spawn(
      'python3',
      [
        '-c',
        `
import subprocess,sys,time
writer=subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL)
try:
    for _ in range(200):
        state=subprocess.run(['ps','-o','stat=','-p',str(writer.pid)],capture_output=True,text=True).stdout.strip()
        if state.startswith('Z'):
            break
        time.sleep(.025)
    else:
        raise RuntimeError('writer did not reach zombie state')
    print('zombie',flush=True)
    sys.stdin.read()
finally:
    writer.wait()
`,
        process.execPath,
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
const {createSqliteStorage} = await import(process.argv[1])
const storage = createSqliteStorage({file:process.argv[2]})
await storage.open('s',{writerRunId:'writer',ttlMs:300000})
await storage.close()
`,
        new URL('../../src/adapters/storage-sqlite.ts', import.meta.url).href,
        file,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    )
    const exit = once(parent, 'exit')
    try {
      expect(String((await Promise.race([once(parent.stdout, 'data'), exit]))[0]).trim()).toBe('zombie')
      await storage.open('s', { writerRunId: 'next', ttlMs: 1000 })
      await storage.renew('s', 'next')
    } finally {
      parent.stdin.end()
      await exit
      await storage.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
