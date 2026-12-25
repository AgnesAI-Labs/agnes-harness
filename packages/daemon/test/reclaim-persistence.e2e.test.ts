import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { WorkspaceCatalog } from '@agnes/daemon-foundation/storage/workspaces'
import {
  canonicalJson,
  createSqliteStorage,
  DEFAULT_COMPUTER_USE,
  hashInput,
  type ResolvedProfile,
  sha256hex,
} from '@agnes/host'
import type { DaemonNotice } from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
import { expect, it, vi } from 'vitest'
import { buildConfig } from '../src/supervisor/config.js'
import { startProductionSupervisor } from '../src/supervisor/supervisor.js'
import { WorkerLink } from '../src/supervisor/worker-link.js'

vi.mock('@agnes/host-infrastructure/documents-directory', async (original) => ({
  ...(await original<typeof import('@agnes/host-infrastructure/documents-directory')>()),
  resolveDocumentsDirectory: (await import('./managed-documents-fixture.js')).fixtureDocumentsDirectory,
}))

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function ledger(file: string, sessionId: string) {
  using db = new DatabaseSync(file, { readOnly: true })
  const op = db
    .prepare("SELECT seq, data FROM registers WHERE session_key = ? AND register = 'op.state' AND key = ?")
    .get(sessionId, Buffer.from('main')) as { seq: number; data: string } | undefined
  const writer = db
    .prepare('SELECT run_id, until, generation FROM writer_claims WHERE session_key = ?')
    .get(sessionId)
  const events = db
    .prepare('SELECT seq, type, data FROM events WHERE session_key = ? ORDER BY seq')
    .all(sessionId)
    .map((row) => ({
      seq: Number(row.seq),
      type: String(row.type),
      data: JSON.parse(String(row.data)) as {
        kind?: string
        effectId?: string
        outcome?: string
        reason?: string
      },
    }))
  return { op, writer, events }
}

function supervisorOptions(dataDir: string, workspaceRoot: string, audit: (record: unknown) => void) {
  const body = {
    name: 'local-dev',
    dataDir,
    transports: [],
    seams: { principals: { provider: 'local' } },
    approvals: { mode: 'manual' },
    computerUse: DEFAULT_COMPUTER_USE,
    presets: { default: 'standard', allowed: ['standard'] },
  } as unknown as Omit<ResolvedProfile, 'hash'>
  const profile = { ...body, hash: `sha256-${sha256hex(canonicalJson(hashInput(body)))}` }
  return {
    audit,
    config: buildConfig({ args: { profile: 'local-dev' }, profile, home: dataDir, ipc: 'unix' }),
    profile,
    profileDir: join(dataDir, 'profiles', profile.name),
    profileFile: join(dataDir, 'profile.json'),
    workspaceRoot,
    workerEntry: fileURLToPath(new URL('./fake-worker-entry.ts', import.meta.url)),
    workerExecArgv: ['--import', 'tsx'],
  }
}

it.skipIf(process.platform === 'win32').each(['binding pending', 'open sent'] as const)(
  'preserves durable reclaim across supervisor shutdown with %s',
  async (boundary) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agh-reclaim-')))
    const home = join(root, 'home')
    const workspace = join(root, 'workspace')
    const file = join(home, 'sessions.db')
    const snapshot = join(root, 'crashed.db')
    const resumedSessions: Array<string | undefined> = []
    const release = gate()
    let closing: Promise<void> | undefined
    let stoppedIntake = false
    const options = supervisorOptions(home, workspace, (record) => {
      const event = record as { kind: string; notice?: DaemonNotice }
      const { notice } = event
      if (event.kind !== 'daemon.notice' || !notice) return
      if (notice.kind === 'resumed')
        resumedSessions.push('sessionId' in notice ? notice.sessionId : undefined)
      if (notice.kind === 'shutting_down' && closing) stoppedIntake = true
    })
    let supervisor: Awaited<ReturnType<typeof startProductionSupervisor>> | undefined
    let sdk: ReturnType<typeof createClient> | undefined
    let manual = false
    const start = async () => {
      supervisor = await startProductionSupervisor(options, {
        createStorage: (options) => {
          const storage = createSqliteStorage(options)
          const reclaim = storage.crashReclaim
          return {
            ...storage,
            crashReclaim: { ...reclaim, listExpired: (now) => (manual ? reclaim.listExpired(now) : []) },
          }
        },
      })
      return supervisor
    }
    const reclaimNow = async (daemon: NonNullable<typeof supervisor>) => {
      manual = true
      try {
        return await daemon.reclaimNow()
      } finally {
        manual = false
      }
    }
    const connect = (path: string) => {
      sdk = createClient({
        auth: { kind: 'local' },
        journal: memoryJournal(),
        transport: { kind: 'unix', path },
      })
      return sdk
    }
    try {
      mkdirSync(home)
      mkdirSync(workspace)
      vi.stubEnv('AGH_HOME', home)
      vi.stubEnv('AGNES_FAKE_WORKER_QUEUE', '1')
      const seed = await start()
      const client = connect(seed.socketPath)
      const session = await client.session.new({ cwd: workspace })
      const sessionId = session.id
      const pending = session.prompt('queue-A')
      void pending.catch(() => undefined)
      await vi.waitFor(
        async () => {
          expect((await session.projectUI()).opState?.phase).toBe('inference')
          expect(ledger(file, sessionId).events.some((row) => row.type === 'request/sent')).toBe(true)
        },
        { timeout: 20_000 },
      )
      {
        using db = new DatabaseSync(file, { readOnly: true })
        await backup(db, snapshot)
      }
      await session.cancel()
      await expect(pending).resolves.toMatchObject({ reason: 'aborted' })
      await client.close()
      await seed.close()

      // Restore the committed mid-inference ledger only after all seed handles have closed.
      // Ownership and workspace bindings live in the untouched daemon tables.
      rmSync(`${file}-wal`, { force: true })
      rmSync(`${file}-shm`, { force: true })
      renameSync(snapshot, file)
      {
        using db = new DatabaseSync(file)
        expect(
          db.prepare('UPDATE writer_claims SET until = 1 WHERE session_key = ?').run(sessionId).changes,
        ).toBe(1)
      }
      const before = ledger(file, sessionId)
      const effectId = before.events.find(
        (row) => row.type === 'effect/intent' && row.data.kind === 'inference',
      )?.data.effectId
      if (!before.op || !effectId) throw new Error('the crash snapshot has no open inference')
      expect(JSON.parse(before.op.data)).toMatchObject({ phase: { kind: 'inference' } })
      const settlements = (state: ReturnType<typeof ledger>) =>
        state.events.filter((row) => row.type === 'effect/settled' && row.data.effectId === effectId)
      expect(settlements(before)).toEqual([])
      expect(before.events.filter((row) => row.type === 'request/sent')).toHaveLength(1)

      // The recovery worker uses the same fixture Host with a provider that can answer both turns.
      vi.stubEnv('AGNES_FAKE_WORKER_QUEUE', '0')
      vi.stubEnv('AGNES_FAKE_WORKER_TURNS', '4')
      const interrupted = await start()
      const stopAt = <T>(result: T | Promise<T>) => {
        closing = interrupted.close()
        return Promise.all([result, release.promise]).then(([value]) => value)
      }
      const restoreBinding = WorkspaceCatalog.prototype.restoreBinding
      const openSession = WorkerLink.prototype.openSession
      const hook =
        boundary === 'binding pending'
          ? vi.spyOn(WorkspaceCatalog.prototype, 'restoreBinding').mockImplementation(async function (
              this: WorkspaceCatalog,
              ...args
            ) {
              const binding = await restoreBinding.apply(this, args)
              return args[0] === sessionId ? stopAt(binding) : binding
            })
          : vi.spyOn(WorkerLink.prototype, 'openSession').mockImplementation(function (
              this: WorkerLink,
              ...args
            ) {
              // openSession writes the frame synchronously. Hold its reply at the supervisor while
              // shutdown stops reclaim intake. Worker/Host can still finish the open during drain.
              const opened = openSession.apply(this, args)
              return args[0] === sessionId ? stopAt(opened) : opened
            })
      try {
        const pass = reclaimNow(interrupted)
        void pass.catch(() => undefined)
        await vi.waitFor(() => expect(stoppedIntake).toBe(true), { timeout: 20_000 })
        release.release()
        await expect(pass).resolves.toEqual([])
        await closing
      } finally {
        release.release()
        hook.mockRestore()
      }

      const stopped = ledger(file, sessionId)
      expect(resumedSessions).toEqual([])
      if (boundary === 'binding pending') {
        expect(stopped.op).toEqual(before.op)
        expect(stopped.writer).toEqual(before.writer)
        expect(settlements(stopped)).toEqual([])
      } else {
        expect(stopped.op?.seq).toBeGreaterThan(before.op.seq)
        expect(stopped.writer).toBeUndefined()
        expect(settlements(stopped).map((row) => row.data.outcome)).toEqual(['error'])
      }

      const restarted = await start()
      const candidates = await reclaimNow(restarted)
      expect(candidates).toEqual(
        boundary === 'binding pending'
          ? [expect.objectContaining({ sessionKey: sessionId, resumed: true, lastSeq: before.op.seq })]
          : [],
      )
      const expectedNotices = boundary === 'binding pending' ? [sessionId] : []
      expect(resumedSessions).toEqual(expectedNotices)
      await expect(reclaimNow(restarted)).resolves.toEqual([])

      const recovered = ledger(file, sessionId)
      expect(recovered.op?.seq).toBeGreaterThan(before.op.seq)
      if (boundary === 'open sent') expect(recovered.op).toEqual(stopped.op)
      expect(settlements(recovered).map((row) => row.data.outcome)).toEqual(['error'])
      expect(recovered.events.filter((row) => row.type === 'request/sent')).toHaveLength(1)
      expect(recovered.events.filter((row) => row.type === 'turn/end')).toEqual([])

      const reopened = await connect(restarted.socketPath).session.load(sessionId, { cwd: workspace })
      await expect(reopened.prompt('queue-B')).resolves.toMatchObject({ reason: 'completed' })
      const timeline = await reopened.projectUI()
      expect(timeline.opState).toBeNull()
      expect(timeline.turns.map((turn) => turn.reason)).toEqual(['completed', 'completed'])
      expect(timeline.nodes.filter((node) => node.kind === 'user').map((node) => node.content)).toEqual(
        ['queue-A', 'queue-B'].map((text) => [{ type: 'text', text }]),
      )
      await expect(reclaimNow(restarted)).resolves.toEqual([])
      expect(resumedSessions).toEqual(expectedNotices)
      await sdk?.close()
      await restarted.close()
      const completed = ledger(file, sessionId)
      expect(completed.op?.data ?? 'null').toBe('null')
      expect(completed.writer).toBeUndefined()
      expect(settlements(completed)).toEqual(settlements(recovered))
      expect(completed.events.filter((row) => row.type === 'turn/end').map((row) => row.data.reason)).toEqual(
        ['completed', 'completed'],
      )
    } finally {
      try {
        await sdk?.close()
      } finally {
        try {
          await supervisor?.close()
        } finally {
          vi.unstubAllEnvs()
          rmSync(root, { recursive: true, force: true })
        }
      }
    }
  },
  90_000,
)
