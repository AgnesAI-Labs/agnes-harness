import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import * as host from '@agnes/host'
import * as internalOwnership from '@agnes/host/internal/daemon-ownership-stamp'
import { expect, it, vi } from 'vitest'
import { AssemblyLifetime } from '../src/supervisor/assembly-lifetime.js'
import type { AssemblyBase } from '../src/supervisor/assembly-options.js'
import { openStores, readOwnerStamp, type StoresState } from '../src/supervisor/assembly-stores.js'
import { DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { createScheduledSessionAdmission } from '../src/supervisor/scheduled-session-admission.js'
import { adaptedOwnershipStampReader, adaptHostTables } from '../src/supervisor/storage-adapters.js'

it('requires the leased persistent mark, freezes current revision, and rejects copied or reused admission', async () => {
  const reserve = vi.fn()
  const commit = vi.fn()
  const authority = {
    scheduleEligible: () => true,
    reserveScheduledBinding: reserve,
    commitScheduledBinding: commit,
    interruptScheduledBinding: vi.fn(),
  }
  const job = {
    idempotencyKey: 'schedule:task:2',
    status: 'active',
    leaseOwner: 'owner',
    leaseUntil: 200,
    result: { dispatched: { at: 100, sessionKey: 'fresh', runId: 'run_real' } },
  }
  const admission = createScheduledSessionAdmission({
    repo: { get: () => job } as never,
    authority,
    clock: () => 100,
    targetOf: () => ({
      id: 'task',
      revision: 2,
      jobKey: job.idempotencyKey,
      title: 'Task',
      target: { kind: 'new-session', cwd: '/legacy' },
    }),
  })
  await expect(
    admission.admitLegacyRun(
      { jobKey: job.idempotencyKey, runId: 'forged', sessionKey: 'fresh' },
      new AbortController().signal,
    ),
  ).rejects.toThrow()
  const token = await admission.admitLegacyRun(
    { jobKey: job.idempotencyKey, runId: 'run_real', sessionKey: 'fresh' },
    new AbortController().signal,
  )
  expect(reserve).toHaveBeenCalledWith({
    runId: 'run_real',
    jobKey: job.idempotencyKey,
    taskId: 'task',
    revision: 2,
    sessionKey: 'fresh',
    root: '/legacy',
  })
  expect(() => admission.consume({ ...token }, '/legacy', 'fresh')).toThrow()
  admission.consume(token, '/legacy', 'fresh')
  expect(() => admission.consume(token, '/legacy', 'fresh')).toThrow()
  admission.commit(token, 'fresh')
  expect(commit).toHaveBeenCalledWith('fresh')
  job.leaseUntil = 99
  await expect(
    admission.admitLegacyRun(
      { jobKey: job.idempotencyKey, runId: 'run_real', sessionKey: 'fresh' },
      new AbortController().signal,
    ),
  ).rejects.toThrow(/lease/)
})

it.each(['mark', 'pending', 'bound', 'committed', 'receipt'] as const)(
  'recovers a crash after %s once without creating or running another session',
  async (phase) => {
    const { openDaemonScheduleDb, openScheduleCatalog } = await import('@agnes/base/schedule')
    const { JobsRepo } = await import('@agnes/daemon-foundation/jobs/repo')
    const { Scheduler } = await import('@agnes/daemon-foundation/jobs/scheduler')
    const { ManagedChatAuthority } = await import('@agnes/daemon-foundation/storage/managed-chat-authority')
    const { MemoryWorkspaceBindings } = await import('@agnes/daemon-foundation/storage/workspaces')
    const { createExtensionActivationBarrier } = await import(
      '../../host-extensions/src/ext-host/activation-barrier.js'
    )
    const { sqliteTables } = await import('../../daemon-foundation/test/sqlite-tables.js')
    const tables = sqliteTables()
    let now = 100
    const repo = new JobsRepo(tables.table('jobs'), () => now)
    const catalog = openScheduleCatalog(
      openDaemonScheduleDb(tables.table('schedules')),
      repo.scheduleJobs(),
      () => now,
    )
    const task = catalog.create({
      title: 'Legacy',
      prompt: 'go',
      selector: { after_seconds: 1 },
      target: { kind: 'new-session', cwd: '/legacy' },
    })
    const key = repo.claimDue(1100, 'first', 100, 1)[0]!.idempotencyKey
    const identity = { jobKey: key, runId: 'run_0123456789abcdef0123456789abcdef', sessionKey: 'reserved' }
    repo.markDispatched(key, 'first', { at: 1100, runId: identity.runId, sessionKey: identity.sessionKey })
    const bindings = new MemoryWorkspaceBindings()
    const makeAuthority = () =>
      new ManagedChatAuthority(tables.table('managed_chat_authority'), bindings, '/legacy')
    let authority = makeAuthority()
    await authority.initialize({ bindings: [], schedules: [{ scheduleId: task.id, targetRoot: '/legacy' }] })
    if (phase !== 'mark') {
      const admissions = createScheduledSessionAdmission({
        repo,
        authority,
        clock: () => 1100,
        targetOf: catalog.targetOf,
      })
      const token = await admissions.admitLegacyRun(identity, new AbortController().signal)
      if (phase !== 'pending') {
        admissions.consume(token, '/legacy', 'reserved')
        bindings.putIfAbsent({
          sessionKey: 'reserved',
          workspaceId: 'w',
          revision: 1,
          canonicalRoot: '/legacy',
        })
        if (phase === 'committed' || phase === 'receipt') admissions.commit(token, 'reserved')
      }
    }
    if (phase === 'receipt')
      catalog.recordFailure(key, {
        at: 1100,
        reason: 'interrupted',
        runId: identity.runId,
        sessionKey: 'reserved',
      })
    now = 1201
    authority = makeAuthority()
    await authority.initialize({ bindings: [], schedules: [] })
    const opened = vi.fn()
    const prepare = vi.fn()
    const scheduler = new Scheduler({
      repo,
      clock: () => now,
      owner: 'recovered',
      limits: { tickMs: 100, lockMs: 100, maxStalled: 0 },
      registry: { open: opened, get: () => undefined, keys: () => [] },
      notices: { emit: () => undefined } as never,
      workspaces: {
        restoreBinding: async () => {
          throw new Error('must not open')
        },
      },
      ownership: { resolve: () => undefined },
      activationBarrier: createExtensionActivationBarrier(),
      prepare,
      retryable: () => true,
      onFailed: (_job, info) => {
        authority.interruptScheduledBinding(info.runId!)
        catalog.recordFailure(key, { ...info, reason: 'interrupted' })
      },
    })
    await scheduler.tick()
    await scheduler.tick()
    expect(prepare).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()
    expect(catalog.history({ id: task.id }).runs).toHaveLength(1)
    expect(catalog.history({ id: task.id }).runs[0]).toMatchObject({
      id: identity.runId,
      sessionKey: 'reserved',
      reason: 'interrupted',
    })
    const grant = await authority.authorizeExisting('reserved')
    expect(!!grant).toBe(phase === 'committed' || phase === 'receipt')
    await tables.close()
  },
)

it('revokes a legacy task through the production storage adapter when archiving', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { openDaemonScheduleDb, openScheduleCatalog } = await import('@agnes/base/schedule')
  const { JobsRepo } = await import('@agnes/daemon-foundation/jobs/repo')
  const { ManagedChatAuthority } = await import('@agnes/daemon-foundation/storage/managed-chat-authority')
  const { MemoryWorkspaceBindings } = await import('@agnes/daemon-foundation/storage/workspaces')
  const dir = mkdtempSync(join(tmpdir(), 'agnes-schedule-transaction-'))
  const storage = host.createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
  try {
    const tables = adaptHostTables(storage.tables('@agnes/daemon'))
    const repo = new JobsRepo(tables.table('jobs'), () => 100)
    const authority = new ManagedChatAuthority(
      tables.table('managed_chat_authority'),
      new MemoryWorkspaceBindings(),
      '/legacy',
    )
    await authority.initialize({ bindings: [], schedules: [] })
    const catalog = openScheduleCatalog(
      openDaemonScheduleDb(tables.table('schedules')),
      repo.scheduleJobs(),
      () => 100,
      { allow: () => true, revoke: (id) => authority.revokeSchedule(id, true) },
    )
    const task = catalog.create({
      title: 'Task',
      prompt: 'go',
      selector: { every_seconds: 3600 },
      target: { kind: 'new-session', cwd: '/legacy' },
    })
    expect(catalog.archive(task.id)).toEqual({ deleted: true })
  } finally {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const DAEMON_OWNER = '@agnes/daemon'
const OWNERSHIP_TABLE = 'session_principal_ownership'

async function withOwnershipAssembly(
  run: (fixture: {
    openStorage(name: string): host.SqliteStorage
    assemble(
      tables: NonNullable<AssemblyBase['o']['jobTables']>,
    ): Promise<{ ready: StoresState; dispose(): Promise<void> }>
  }) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), 'agnes-owner-bridge-'))
  const lifetime = new AssemblyLifetime()
  const documents = vi.spyOn(host, 'resolveDocumentsDirectory').mockResolvedValue(home)
  const socketPath = join(home, 'daemon.sock')
  const profile = { name: 'local-dev', packages: [] } as unknown as host.ResolvedProfile
  try {
    await mkdir(join(home, 'primary'))
    await mkdir(join(home, 'other'))
    await run({
      openStorage(name) {
        const dataDir = join(home, name)
        const storage = host.createSqliteStorage({ file: join(dataDir, 'sessions.db') })
        lifetime.own({ dispose: () => storage.close() })
        return storage
      },
      assemble: (jobTables) =>
        lifetime.assemble((phase) =>
          openStores(
            {
              o: {
                jobTables,
                config: {
                  dataDir: home,
                  profileName: profile.name,
                  socketPath,
                  workersSocketPath: join(home, 'workers.sock'),
                  limits: DEFAULT_LIMITS,
                },
                profile,
                profileDir: join(home, 'profiles', profile.name),
                profileFile: join(home, 'profile.json'),
              },
              workerEntry: '',
              composition: undefined,
              clock: () => 100,
              ownerHome: home,
              storageLocked: true,
              lock: {
                owner: {
                  pid: process.pid,
                  processStartId: 'owner-stamp-fixture',
                  generation: 'owner-stamp-fixture',
                  startedAt: new Date(100).toISOString(),
                  socketPath,
                },
                release: async () => {},
              },
            },
            phase,
          ),
        ),
    })
  } finally {
    documents.mockRestore()
    try {
      await lifetime.dispose()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }
}

async function seedOwnership(storage: host.SqliteStorage, principal: string, owner = DAEMON_OWNER) {
  try {
    const tables = adaptHostTables(storage.tables(owner))
    const ownership = new SessionPrincipalOwnershipIndex(tables.table(OWNERSHIP_TABLE))
    expect(ownership.bindNew('session-a', principal)).toBe(true)
    expect(ownership.activateNew('session-a', principal)).toBe(true)
  } finally {
    await storage.close()
  }
}

it('exposes only the ownership stamp query on the Host internal subpath', () => {
  expect(Object.keys(internalOwnership)).toEqual(['daemonOwnershipStamp'])
  expect(host).not.toHaveProperty('daemonOwnershipStamp')
})

it.skipIf(process.platform !== 'darwin')(
  'samples ownership from production assembly and invalidates it after writes and close',
  async ({ onTestFinished }) => {
    await withOwnershipAssembly(async ({ openStorage, assemble }) => {
      await seedOwnership(openStorage('primary'), 'owner-a')

      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
      onTestFinished(() => {
        prepare.mockRestore()
      })
      const storage = openStorage('primary')
      const tables = adaptHostTables(storage.tables(DAEMON_OWNER))
      const {
        ready: { sessionOwnership },
      } = await assemble(tables)
      expect(sessionOwnership.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })
      expect(sessionOwnership.bindNew('session-b', 'owner-a')).toBe(true)
      expect(sessionOwnership.activateNew('session-b', 'owner-a')).toBe(true)
      tables.table(OWNERSHIP_TABLE).transaction(() => {
        expect(readOwnerStamp(sessionOwnership)).toBeUndefined()
      })
      expect(prepare).not.toHaveBeenCalledWith('PRAGMA main.data_version')
      const initial = readOwnerStamp(sessionOwnership)
      expect(typeof initial).toBe('symbol')
      expect(prepare).toHaveBeenCalledWith('PRAGMA main.data_version')
      expect(readOwnerStamp(sessionOwnership)).toBe(initial)

      const peer = openStorage('primary')
      const peerOwnership = new SessionPrincipalOwnershipIndex(
        adaptHostTables(peer.tables(DAEMON_OWNER)).table(OWNERSHIP_TABLE),
      )
      expect(peerOwnership.withdraw('session-a', 'owner-a')).toBe(true)
      expect(sessionOwnership.resolve('session-a')).toBeUndefined()
      const withdrawn = readOwnerStamp(sessionOwnership)
      expect(typeof withdrawn).toBe('symbol')
      expect(withdrawn).not.toBe(initial)

      expect(peerOwnership.activateNew('session-a', 'owner-a')).toBe(true)
      const reactivated = readOwnerStamp(sessionOwnership)
      expect(typeof reactivated).toBe('symbol')
      expect(reactivated).not.toBe(withdrawn)
      expect(sessionOwnership.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })
      expect(readOwnerStamp(sessionOwnership)).toBe(reactivated)
      await peer.close()

      expect(sessionOwnership.resolve('session-b')).toEqual({ active: true, principalId: 'owner-a' })
      const beforeLocalWithdraw = readOwnerStamp(sessionOwnership)
      expect(typeof beforeLocalWithdraw).toBe('symbol')
      expect(sessionOwnership.withdraw('session-b', 'owner-a')).toBe(true)
      expect(sessionOwnership.resolve('session-b')).toBeUndefined()
      const locallyWithdrawn = readOwnerStamp(sessionOwnership)
      expect(typeof locallyWithdrawn).toBe('symbol')
      expect(locallyWithdrawn).not.toBe(beforeLocalWithdraw)

      await storage.close()
      expect(readOwnerStamp(sessionOwnership)).toBeUndefined()

      const reopened = openStorage('primary')
      const {
        ready: { sessionOwnership: newOwnership },
        dispose,
      } = await assemble(adaptHostTables(reopened.tables(DAEMON_OWNER)))
      const reopenedStamp = readOwnerStamp(newOwnership)
      expect(typeof reopenedStamp).toBe('symbol')
      expect(reopenedStamp).not.toBe(reactivated)
      expect(reopenedStamp).not.toBe(locallyWithdrawn)
      expect(newOwnership.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })
      expect(newOwnership.resolve('session-b')).toBeUndefined()
      expect(readOwnerStamp(sessionOwnership)).toBeUndefined()
      await dispose()
      expect(readOwnerStamp(newOwnership)).toBeUndefined()
    })
  },
)

it.skipIf(process.platform !== 'darwin')(
  'refuses forged or cross-database tables while ownership still resolves normally',
  async ({ onTestFinished }) => {
    await withOwnershipAssembly(async ({ openStorage, assemble }) => {
      const unrelatedOwner = '@agnes/daemon/artifact-read-authority'
      await seedOwnership(openStorage('primary'), 'owner-a')
      await seedOwnership(openStorage('primary'), 'owner-c', unrelatedOwner)
      await seedOwnership(openStorage('other'), 'owner-b')
      const primary = openStorage('primary')
      const other = openStorage('other')
      const source = primary.tables(DAEMON_OWNER)
      const otherSource = other.tables(DAEMON_OWNER)
      const tables = adaptHostTables(source)
      const {
        ready: { sessionOwnership },
      } = await assemble(tables)
      expect(typeof readOwnerStamp(sessionOwnership)).toBe('symbol')
      expect(readOwnerStamp(new Proxy(sessionOwnership, {}))).toBeUndefined()
      expect(
        readOwnerStamp(new SessionPrincipalOwnershipIndex(tables.table(OWNERSHIP_TABLE))),
      ).toBeUndefined()

      const sameDatabaseVariants = [
        adaptHostTables({ ...source }),
        adaptHostTables(new Proxy(source, {})),
        new Proxy(tables, {}),
        { ...tables },
      ]
      for (const substitute of sameDatabaseVariants) {
        const {
          ready: { sessionOwnership: ownership },
        } = await assemble(substitute)
        expect(readOwnerStamp(ownership)).toBeUndefined()
        expect(ownership.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })
      }
      const {
        ready: { sessionOwnership: otherOwnership },
      } = await assemble(adaptHostTables(otherSource))
      const otherStamp = readOwnerStamp(otherOwnership)
      const primaryStamp = readOwnerStamp(sessionOwnership)
      expect(typeof otherStamp).toBe('symbol')
      expect(typeof primaryStamp).toBe('symbol')
      expect(otherStamp).not.toBe(primaryStamp)

      const otherTable = otherSource.table(OWNERSHIP_TABLE)
      const originalTable = source.table
      source.table = (name) => (name === OWNERSHIP_TABLE ? otherTable : originalTable(name))
      expect(readOwnerStamp(sessionOwnership)).toBeUndefined()
      expect(sessionOwnership.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })
      const {
        ready: { sessionOwnership: swapped },
      } = await assemble(tables)
      expect(readOwnerStamp(swapped)).toBeUndefined()
      expect(swapped.resolve('session-a')).toEqual({ active: true, principalId: 'owner-b' })

      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
      onTestFinished(() => {
        prepare.mockRestore()
      })
      const {
        ready: { sessionOwnership: unrelated },
      } = await assemble(adaptHostTables(primary.tables(unrelatedOwner)))
      expect(unrelated.resolve('session-a')).toEqual({ active: true, principalId: 'owner-c' })
      expect(readOwnerStamp(unrelated)).toBeUndefined()
      expect(prepare).not.toHaveBeenCalledWith('PRAGMA main.data_version')
    })
  },
)

it.skipIf(process.platform !== 'darwin')(
  'refuses stamps after replacing adapted table methods or the installed resolver',
  async () => {
    await withOwnershipAssembly(async ({ openStorage, assemble }) => {
      await seedOwnership(openStorage('primary'), 'owner-a')
      const storage = openStorage('primary')
      const tables = adaptHostTables(storage.tables(DAEMON_OWNER))
      const handle = tables.table(OWNERSHIP_TABLE)
      const readAdapted = adaptedOwnershipStampReader(tables, handle)
      expect(typeof readAdapted?.()).toBe('symbol')
      expect(adaptedOwnershipStampReader(tables, tables.table('unrelated'))).toBeUndefined()
      Object.defineProperty(handle, 'get', {
        get() {
          throw new Error('stamp query must not invoke a replacement accessor')
        },
      })
      expect(readAdapted?.()).toBeUndefined()

      const {
        ready: { sessionOwnership },
      } = await assemble(tables)
      expect(typeof readOwnerStamp(sessionOwnership)).toBe('symbol')
      sessionOwnership.resolve = sessionOwnership.resolve.bind(sessionOwnership)
      expect(readOwnerStamp(sessionOwnership)).toBeUndefined()
      expect(sessionOwnership.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })

      const {
        ready: { sessionOwnership: ownership },
      } = await assemble(tables)
      expect(typeof readOwnerStamp(ownership)).toBe('symbol')
      const originalTable = tables.table
      tables.table = (name) => originalTable(name)
      expect(readOwnerStamp(ownership)).toBeUndefined()
    })
  },
)
