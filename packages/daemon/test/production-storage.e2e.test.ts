import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PersistentArtifactReadAuthorityIndex } from '@agnes/daemon-rpc/local/artifact-read-authority'
import {
  canonicalJson,
  createPlatform,
  createSqliteStorage,
  DEFAULT_COMPUTER_USE,
  hashInput,
  type ResolvedProfile,
  resolveProfile,
  sha256hex,
} from '@agnes/host'
import { telemetrySnapshot } from '@agnes/observability'
import { hasPrivateDaclSync } from '@agnes/system-node'
import { describe, expect, it, vi } from 'vitest'
import { pendingDecision } from '../../core-ledger/testkit/decision.js'
import { MemoryTickets } from '../src/storage/lister.js'
import * as assemblyStores from '../src/supervisor/assembly-stores.js'
import { buildConfig, type DaemonConfig, DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { encodeFrame, JsonlDecoder } from '../src/supervisor/framing.js'
import { WorkerRegistry } from '../src/supervisor/registry.js'
import { artifactHistoryStamp } from '../src/supervisor/session-reads.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'
import {
  deliverWorkerEvent,
  type StartSupervisorOptions,
  startProductionSupervisor,
} from '../src/supervisor/supervisor.js'
import * as productionTelemetry from '../src/supervisor/telemetry/production.js'
import { fixtureDocumentsDirectory } from './managed-documents-fixture.js'
import { mcpPreparationDiagnostics } from './mcp-preparation-diagnostics.js'
import { sourceTranspileCache } from './source-transpile-cache.js'

vi.mock('@agnes/host-infrastructure/documents-directory', async (original) => ({
  ...(await original<typeof import('@agnes/host-infrastructure/documents-directory')>()),
  resolveDocumentsDirectory: (await import('./managed-documents-fixture.js')).fixtureDocumentsDirectory,
}))

// These workers assemble the production package graph from TypeScript source before they say
// hello. Cold assembly exceeded 90 s in the Windows regression run; a 180 s diagnostic window
// completed the same startup and Skill assertions. Keep this source-only test budget separate
// from the production startup limit, and leave room for assertions and cleanup below.
const SOURCE_WORKER_STARTUP_MS = 180_000
const runtimeObserver = new URL('./fixtures/mcp-runtime-observer.mjs', import.meta.url)
const { readExecFileObservations } = (await import(runtimeObserver.href)) as {
  readExecFileObservations(file: string): unknown
}
function observedWorkerArguments(output: string): string[] {
  const preload = new URL(runtimeObserver)
  preload.searchParams.set('output', output)
  return ['--import', preload.href, '--import', 'tsx']
}

function profile(dataDir: string): ResolvedProfile {
  const body = {
    name: 'local-dev',
    dataDir,
    transports: [],
    approvals: { mode: 'manual' },
    computerUse: DEFAULT_COMPUTER_USE,
    presets: { default: 'standard', allowed: ['standard'] },
  } as unknown as Omit<ResolvedProfile, 'hash'>
  return { ...body, hash: `sha256-${sha256hex(canonicalJson(hashInput(body)))}` }
}

function config(dataDir: string): DaemonConfig {
  return {
    ...buildConfig({
      args: { profile: 'local-dev' },
      profile: profile(dataDir),
      home: dataDir,
      ipc: createPlatform().snapshot().os === 'win32' ? 'pipe' : 'unix',
    }),
    limits: { ...DEFAULT_LIMITS, jobsTickMs: 60_000 },
  }
}

function options(dataDir: string): Omit<StartSupervisorOptions, 'jobTables'> {
  return {
    config: config(dataDir),
    profile: profile(dataDir),
    profileDir: join(dataDir, 'profiles', 'local-dev'),
    profileFile: join(dataDir, 'profile.json'),
    processIdentity: async (pid) =>
      pid === process.pid ? { state: 'alive', startId: 'production-storage-test' } : { state: 'dead' },
  }
}

async function client(socketPath: string): Promise<{
  call(id: number, method: string, params: unknown): Promise<unknown>
  close(): void
}> {
  const socket = connect(socketPath)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const decoder = new JsonlDecoder()
  const inbox: Array<{ id?: number; result?: unknown; error?: unknown }> = []
  const waiters: Array<(frame: (typeof inbox)[number]) => void> = []
  socket.on('data', (chunk: Buffer) => {
    for (const frame of decoder.feed(chunk) as typeof inbox) {
      const waiter = waiters.shift()
      if (waiter) waiter(frame)
      else inbox.push(frame)
    }
  })
  const next = (): Promise<(typeof inbox)[number]> =>
    inbox.length
      ? Promise.resolve(inbox.shift() as (typeof inbox)[number])
      : new Promise((resolve) => waiters.push(resolve))
  return {
    async call(id, method, params) {
      socket.write(encodeFrame({ jsonrpc: '2.0', id, method, params }))
      for (;;) {
        const frame = await next()
        if (frame.id !== id) continue
        if (frame.error !== undefined) throw frame.error
        return frame.result
      }
    },
    close: () => socket.end(),
  }
}

describe('production supervisor storage', () => {
  const reclaim = {
    listExpired: () => [],
    claimForReclaim: () => null,
  }

  it('indexes worker approval events with the real session workspace before delivery', () => {
    const tickets = new MemoryTickets()
    const delivered: string[] = []
    const order: string[] = []
    const registry = {
      liveFacts: () => ({ cwd: '/workspace/project' }),
      deliver: (key: string, _event: unknown, beforePublish?: () => void) => {
        beforePublish?.()
        order.push(`indexed:${tickets.get('ticket-one') ?? 'missing'}`)
        delivered.push(key)
      },
    }
    deliverWorkerEvent(registry as never, tickets, () => Date.parse('2026-09-11T00:00:00Z'), 'session-one', {
      type: 'decision/state',
      register: 'decision/state',
      data: {
        ...pendingDecision('ticket-one', { sessionId: 'session-one' }),
        request: { ...pendingDecision('ticket-one').request, expiresAt: '2026-09-11T00:01:00Z' },
      },
    } as never)
    expect(tickets.get('ticket-one')).toBe('session-one')
    expect(tickets.cwd('ticket-one')).toBe('/workspace/project')
    expect(delivered).toEqual(['session-one'])
    expect(order).toEqual(['indexed:session-one'])
  })

  it('persists jobs and auth claims through Host isolated storage across production restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-production-storage-'))
    const o = options(dir)
    writeFileSync(o.profileFile, JSON.stringify(o.profile))
    const productionSession = 'agnes:local:default:daemon:dm:production'
    const seeded = createSqliteStorage({
      file: join(dir, 'sessions.db'),
      tablesDir: join(dir, 'tables'),
    })
    const ownership = seeded.tables('@agnes/daemon').table('session_principal_ownership')
    ownership.exec(`CREATE TABLE IF NOT EXISTS session_principal_ownership (
      session_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      reservation_kind TEXT NOT NULL,
      reservation_state TEXT NOT NULL,
      parent_session_id TEXT,
      boundary_seq INTEGER
    )`)
    ownership.run(
      `INSERT INTO session_principal_ownership
       (session_id, principal_id, reservation_kind, reservation_state, parent_session_id, boundary_seq)
       VALUES (?, ?, 'new', 'active', NULL, NULL)`,
      [productionSession, 'local'],
    )
    // A durable, closed ledger must be readable without opening a session in a worker.
    await seeded.open(productionSession, { writerRunId: 'fact-fixture', ttlMs: 10_000 })
    await seeded.commit(productionSession, {
      expectedWriterRunId: 'fact-fixture',
      events: [
        {
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          ts: '2026-01-01T00:00:00Z',
          type: 'tool/call',
          v: 1,
          lane: 'main',
          origin: 'system',
          trust: 'trusted',
          actor: { id: 'local', org: '', role: '', deptPath: [], attrs: {} },
          data: { toolUseId: 'closed-call', name: 'read', args: {} },
        },
      ],
    })
    await seeded.release(productionSession, 'fact-fixture')
    await seeded.close()
    // Fresh installs keep one stable current root in Documents and never create a legacy data/chats.
    let chats: string | undefined
    const supervisor = await startProductionSupervisor(o)
    const rpc = await client(supervisor.socketPath)
    try {
      if (createPlatform().snapshot().os === 'win32')
        expect(hasPrivateDaclSync(join(dir, 'resource-control', 'skill-lkg', 'local-dev'))).toBe(true)
      await rpc.call(1, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      })
      const listed = (await rpc.call(4, '_agnes/v1/workspace.list', {})) as {
        items: Array<{
          path: string
          kind: string
          managedRole?: string
          revision: number
          available: boolean
        }>
      }
      expect(listed.items).toHaveLength(1)
      const current = listed.items[0]
      if (!current) throw new Error('current managed chats root missing')
      expect(current).toMatchObject({
        kind: 'chats',
        managedRole: 'current',
        revision: 1,
        available: true,
      })
      chats = current.path
      expect(chats.startsWith(join(await fixtureDocumentsDirectory(), 'Agnes Harness', 'chats-'))).toBe(true)
      expect(existsSync(join(dir, 'chats'))).toBe(false)
      await expect(
        rpc.call(2, '_agnes/v1/jobs.enqueue', {
          idempotencyKey: 'production-job',
          sessionKey: productionSession,
          payload: { prompt: 'later' },
          schedule: { kind: 'at', at: Date.now() + 60_000 },
        }),
      ).resolves.toEqual({ jobId: 'production-job' })
      await expect(
        rpc.call(3, '_agnes/v1/auth.claim', { kind: 'production-restart', value: 'same-event' }),
      ).resolves.toEqual({ granted: true })
      if (createPlatform().snapshot().os === 'win32') expect(hasPrivateDaclSync(chats)).toBe(true)
      else expect(statSync(chats).mode & 0o777).toBe(0o700)
    } finally {
      rpc.close()
      await supervisor.close()
    }

    const restarted = await startProductionSupervisor(o)
    const retry = await client(restarted.socketPath)
    try {
      await retry.call(1, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      })
      await expect(
        retry.call(2, '_agnes/v1/auth.claim', { kind: 'production-restart', value: 'same-event' }),
      ).resolves.toEqual({ granted: false })
      await expect(retry.call(4, '_agnes/v1/workspace.list', {})).resolves.toMatchObject({
        items: [{ path: chats, kind: 'chats', managedRole: 'current', revision: 1, available: true }],
      })
      expect(existsSync(join(dir, 'chats'))).toBe(false)
      await expect(
        retry.call(3, '_agnes/v1/session.factChain', {
          sessionId: productionSession,
          laneId: 'main',
          anchor: { kind: 'tool', toolUseId: 'closed-call' },
        }),
      ).resolves.toMatchObject({
        atSeq: 1,
        nodes: expect.arrayContaining([
          expect.objectContaining({ kind: 'invocation', toolUseId: 'closed-call', callSeq: 1 }),
          expect.objectContaining({ kind: 'receipt', outcome: 'unknown', resultKind: 'unavailable' }),
        ]),
      })
    } finally {
      retry.close()
      await restarted.close()
    }

    const storage = createSqliteStorage({
      file: join(dir, 'sessions.db'),
      tablesDir: join(dir, 'tables'),
    })
    try {
      expect(
        storage
          .tables('@agnes/daemon')
          .table('jobs')
          .get<{ status: string }>('SELECT status FROM jobs WHERE idempotency_key = ?', ['production-job']),
      ).toEqual({ status: 'waiting' })
    } finally {
      await storage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 150_000)

  it.runIf(createPlatform().snapshot().os === 'win32')(
    'refuses a pre-existing broad Skill cache without changing its ACL',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agnes-broad-skill-cache-'))
      const cache = join(dir, 'resource-control', 'skill-lkg', 'local-dev')
      mkdirSync(cache, { recursive: true })
      const systemRoot = process.env.SystemRoot
      if (!systemRoot) throw new Error('SystemRoot missing')
      const icacls = join(systemRoot, 'System32', 'icacls.exe')
      execFileSync(icacls, [cache, '/grant', '*S-1-1-0:R'], { windowsHide: true })
      const before = execFileSync(icacls, [cache], { windowsHide: true })
      try {
        expect(hasPrivateDaclSync(cache)).toBe(false)
        await expect(startProductionSupervisor(options(dir))).rejects.toMatchObject({ code: 'EACCES' })
        expect(execFileSync(icacls, [cache], { windowsHide: true })).toEqual(before)
        expect(readdirSync(cache)).toEqual([])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('publishes a changed workspace Skill revision and keeps its trust across five roots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-skill-refresh-'))
    const workspace = join(dir, 'workspace')
    const home = join(dir, 'home')
    const priorHome = process.env.HOME
    const priorImportUser = process.env.AGNES_SKILLS_IMPORT_USER
    // The worker inherits process.env: an exported AGH_HOME/AGNES_HOME would move the user-agnes
    // root away from <HOME>/.agh, so clear both for the test and restore them afterwards.
    const priorHomeVars = { AGH_HOME: process.env.AGH_HOME, AGNES_HOME: process.env.AGNES_HOME }
    delete process.env.AGH_HOME
    delete process.env.AGNES_HOME
    let supervisor: Awaited<ReturnType<typeof startProductionSupervisor>> | undefined
    let rpc: Awaited<ReturnType<typeof client>> | undefined
    try {
      const skills = [
        [workspace, '.agh', 'skills', 'workspace-agnes', 'Workspace'],
        [home, '.agh', 'skills', 'user-agnes', 'User Agnes'],
        [home, '.agents', 'skills', 'user-agents', 'User Agents'],
        [home, '.claude', 'skills', 'user-claude', 'User Claude'],
        [home, '.codex', 'skills', 'user-codex', 'User Codex'],
      ] as const
      for (const [root, dot, category, name, description] of skills) {
        const location = join(root, dot, category, name)
        mkdirSync(location, { recursive: true })
        writeFileSync(
          join(location, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${description}\n---\ninitial ${name}`,
        )
      }
      process.env.HOME = home
      // External user roots are opt-in; this case deliberately covers all five roots.
      process.env.AGNES_SKILLS_IMPORT_USER = '1'
      const resourceProfile = await resolveProfile(
        {
          builtin: 'local-dev',
          user: { name: 'local-dev', dataDir: join(dir, 'data'), cacheDir: sourceTranspileCache() },
        },
        { platform: createPlatform().snapshot(), agnesVersion: '0.0.0', now: new Date().toISOString() },
      )
      mkdirSync(resourceProfile.dataDir, { recursive: true })
      supervisor = await startProductionSupervisor({
        config: {
          ...config(resourceProfile.dataDir),
          // This test separates the resolved Agnes home from profile.dataDir. Production workers
          // receive config.home as AGH_HOME, so point it at the root that owns user-agnes/skills.
          home: join(home, '.agh'),
          limits: { ...DEFAULT_LIMITS, workerStartupMs: SOURCE_WORKER_STARTUP_MS, jobsTickMs: 60_000 },
        },
        profile: resourceProfile,
        profileDir: join(dir, 'profiles', 'local-dev'),
        profileFile: join(dir, 'profile.json'),
        workspaceRoot: workspace,
        processIdentity: async (pid) =>
          pid === process.pid ? { state: 'alive', startId: 'skill-refresh-test' } : { state: 'dead' },
        workerExecPath: process.execPath,
        workerExecArgv: ['--import', 'tsx'],
        workerEntry: fileURLToPath(new URL('../src/worker/main.ts', import.meta.url)),
      })
      const connection = await client(supervisor.socketPath)
      rpc = connection
      let id = 1
      const call = (method: string, params: unknown): Promise<unknown> =>
        connection.call(id++, method, params)
      const wait = async (operationId: string): Promise<Record<string, unknown>> => {
        // The daemon's Skill watcher also refreshes after these file edits, and refreshes of one
        // profile run one at a time, so an explicit refresh can queue behind a watcher refresh.
        const deadline = performance.now() + SOURCE_WORKER_STARTUP_MS + 30_000
        while (performance.now() < deadline) {
          const operation = (await call('_agnes/v1/resources.operation.get', {
            profile: 'local-dev',
            operationId,
          })) as Record<string, unknown>
          if (
            operation.state === 'succeeded' ||
            operation.state === 'failed' ||
            operation.state === 'cancelled'
          )
            return operation
          await new Promise<void>((resolve) => setTimeout(resolve, 20))
        }
        throw new Error('resource operation did not settle')
      }
      await call('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        _meta: { 'ai.agnes.harness': { clientId: 'skill-refresh-test' } },
      })
      const refresh = (commandId: string) =>
        call('_agnes/v1/skills.refresh', {
          profile: 'local-dev',
          clientId: 'skill-refresh-test',
          commandId,
        }) as Promise<{
          operationId: string
        }>
      const first = await refresh('skill-refresh-first')
      expect(await wait(first.operationId)).toMatchObject({ state: 'succeeded' })
      const initial = (await call('_agnes/v1/resources.list', { profile: 'local-dev', kind: 'skill' })) as {
        items: Array<{
          resourceId: string
          revision: string
          sourceIdentity: { rootKey: string; scope: string }
        }>
      }
      // The management list also includes runtime contributions; this case owns the five disk roots.
      const diskSkills = initial.items.filter((item) => item.sourceIdentity.scope !== 'runtime')
      expect(diskSkills.map((item) => item.sourceIdentity.rootKey).sort()).toEqual([
        'user-agents',
        'user-agnes',
        'user-claude',
        'user-codex',
        'workspace-agnes',
      ])
      const workspaceSkill = initial.items.find((item) => item.sourceIdentity.rootKey === 'workspace-agnes')
      if (!workspaceSkill) throw new Error('workspace Skill was not discovered')
      const trusted = (await call('_agnes/v1/skills.trust.set', {
        profile: 'local-dev',
        resourceId: workspaceSkill.resourceId,
        expectedRevision: workspaceSkill.revision,
        trust: 'trusted',
        clientId: 'skill-refresh-test',
        commandId: 'skill-trust',
      })) as { operationId: string }
      expect(await wait(trusted.operationId)).toMatchObject({ state: 'succeeded' })
      const enabled = (await call('_agnes/v1/resources.desired.set', {
        profile: 'local-dev',
        resourceId: workspaceSkill.resourceId,
        expectedRevision: workspaceSkill.revision,
        state: 'enabled',
        config: { kind: 'none' },
        clientId: 'skill-refresh-test',
        commandId: 'skill-enable',
      })) as { operationId: string }
      expect(await wait(enabled.operationId)).toMatchObject({ state: 'succeeded' })
      writeFileSync(
        join(workspace, '.agh', 'skills', 'workspace-agnes', 'SKILL.md'),
        '---\nname: workspace-agnes\ndescription: Workspace changed\n---\nchanged body',
      )
      const changed = await refresh('skill-refresh-changed')
      expect(await wait(changed.operationId)).toMatchObject({ state: 'succeeded' })
      const next = (await call('_agnes/v1/resources.get', {
        profile: 'local-dev',
        resourceId: workspaceSkill.resourceId,
      })) as {
        revision: string
        trust: string
        desired: string
        actual: string
        lastSafeError?: { code: string }
      }
      // An edit keeps the Skill's trust decision: it is rebound to the new revision.
      expect(next).toMatchObject({ trust: 'trusted', desired: 'enabled', actual: 'ready' })
      expect(next.revision).not.toBe(workspaceSkill.revision)
      expect(next.lastSafeError).toBeUndefined()
      // The real resource worker rejects the malformed root contents while retaining its last
      // known-good candidate. Publishing that explicitly stale snapshot is a successful refresh.
      writeFileSync(join(workspace, '.agh', 'skills', 'workspace-agnes', 'SKILL.md'), 'malformed')
      const malformed = await refresh('skill-refresh-malformed')
      const malformedResult = await wait(malformed.operationId)
      expect(malformedResult, JSON.stringify(malformedResult)).toMatchObject({ state: 'succeeded' })
      await expect(
        call('_agnes/v1/resources.get', { profile: 'local-dev', resourceId: workspaceSkill.resourceId }),
      ).resolves.toMatchObject({
        revision: next.revision,
        trust: 'trusted',
        stale: true,
      })
    } finally {
      rpc?.close()
      await supervisor?.close()
      if (priorImportUser === undefined) delete process.env.AGNES_SKILLS_IMPORT_USER
      else process.env.AGNES_SKILLS_IMPORT_USER = priorImportUser
      if (priorHome === undefined) delete process.env.HOME
      else process.env.HOME = priorHome
      for (const [name, value] of Object.entries(priorHomeVars))
        if (value !== undefined) process.env[name] = value
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)

  it('projects a killed stdio MCP generation without degrading an unrelated active server', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'agnes-mcp-health-'))
    // Keep executable fixtures outside the private home masked by the workspace sandbox.
    const dir = join(caseRoot, 'home')
    const workspace = join(caseRoot, 'workspace')
    const server = join(workspace, 'mcp-health-server.mjs')
    const runtimeObservation = join(workspace, 'mcp-runtime-observer.jsonl')
    const previousAllowlist = process.env.AGNES_MCP_STDIO_ALLOWLIST
    const previousPath = process.env.PATH
    let supervisor: Awaited<ReturnType<typeof startProductionSupervisor>> | undefined
    let rpc: Awaited<ReturnType<typeof client>> | undefined
    // Windows enables its verified native executable without a deployment grant. Elsewhere the
    // servers name a bare `node`, so the deployment grant and the lookup both go through PATH.
    const windows = process.platform === 'win32'
    const executable = windows ? process.execPath : 'node'
    if (windows) delete process.env.AGNES_MCP_STDIO_ALLOWLIST
    else {
      process.env.AGNES_MCP_STDIO_ALLOWLIST = 'node'
      process.env.PATH = `${dirname(process.execPath)}:${previousPath ?? ''}`
    }
    try {
      mkdirSync(dir)
      mkdirSync(workspace)
      writeFileSync(
        server,
        [
          "import { writeFileSync } from 'node:fs'",
          "import readline from 'node:readline'",
          'const [pidFile] = process.argv.slice(2)',
          'writeFileSync(pidFile, String(process.pid))',
          "const tool = { name: 'status', description: 'status', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }",
          "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')",
          "readline.createInterface({ input: process.stdin }).on('line', (line) => { const request = JSON.parse(line); if (request.method === 'initialize') reply(request.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'health-fixture', version: '1' } }); else if (request.method === 'tools/list') reply(request.id, { tools: [tool] }); else if (request.id !== undefined) reply(request.id, {}); })",
        ].join(';'),
      )
      const resourceProfile = await resolveProfile(
        {
          builtin: 'local-dev',
          user: { name: 'local-dev', dataDir: dir, cacheDir: sourceTranspileCache() },
        },
        { platform: createPlatform().snapshot(), agnesVersion: '0.0.0', now: new Date().toISOString() },
      )
      supervisor = await startProductionSupervisor({
        config: {
          ...config(dir),
          limits: { ...DEFAULT_LIMITS, workerStartupMs: SOURCE_WORKER_STARTUP_MS, jobsTickMs: 60_000 },
        },
        profile: resourceProfile,
        profileDir: join(dir, 'profiles', 'local-dev'),
        profileFile: join(dir, 'profile.json'),
        processIdentity: async (pid) =>
          pid === process.pid ? { state: 'alive', startId: 'mcp-health-test' } : { state: 'dead' },
        workerExecPath: process.execPath,
        workerExecArgv: observedWorkerArguments(runtimeObservation),
        workerEntry: fileURLToPath(new URL('../src/worker/main.ts', import.meta.url)),
      })
      const connection = await client(supervisor.socketPath)
      rpc = connection
      let id = 1
      const call = (method: string, params: unknown): Promise<unknown> =>
        connection.call(id++, method, params)
      const wait = async (operationId: string): Promise<Record<string, unknown>> => {
        const deadline = performance.now() + SOURCE_WORKER_STARTUP_MS + 10_000
        while (performance.now() < deadline) {
          const operation = (await call('_agnes/v1/resources.operation.get', {
            profile: 'local-dev',
            operationId,
          })) as Record<string, unknown>
          if (operation.state === 'succeeded' || operation.state === 'failed') return operation
          await new Promise<void>((resolve) => setTimeout(resolve, 20))
        }
        throw new Error('health operation did not settle')
      }
      // A Linux workspace-write server runs in a bubblewrap PID namespace and publishes that
      // namespace's pid. Signal the host process whose innermost NSpid it is.
      const hostPid = (file: string, inner: number): number => {
        if (!existsSync('/proc/self/status')) return inner
        for (const entry of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
          try {
            if (!readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').includes(file)) continue
            const ids = /^NSpid:\s+(.+)$/m.exec(readFileSync(`/proc/${entry}/status`, 'utf8'))?.[1]
            if (ids?.trim().split(/\s+/).map(Number).at(-1) === inner) return Number(entry)
          } catch {
            // The process exited while it was being read.
          }
        }
        throw new Error(`no host process publishes ${inner} in ${file}`)
      }
      const pid = async (file: string): Promise<number> => {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (existsSync(file)) {
            const value = Number(readFileSync(file, 'utf8'))
            if (Number.isSafeInteger(value) && value > 0) return hostPid(file, value)
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 20))
        }
        throw new Error('stdio fixture did not publish a pid')
      }
      await call('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        _meta: { 'ai.agnes.harness': { clientId: 'mcp-health-test' } },
      })
      const activate = async (serverId: string): Promise<{ revision: string; pidFile: string }> => {
        const pidFile = join(workspace, `${serverId}.pid`)
        const definition = {
          serverId,
          displayName: serverId,
          sandboxProfile: windows ? 'off-with-warning' : 'workspace-write',
          workspacePath: workspace,
          transport: { kind: 'stdio', executable, args: [server, pidFile] },
          secretBinding: { kind: 'none' },
          toolPolicy: { allow: ['status'] },
        }
        const created = (await call('_agnes/v1/mcp.servers.create', {
          profile: 'local-dev',
          definition,
          clientId: 'mcp-health-test',
          commandId: `${serverId}-create`,
        })) as { operationId: string }
        expect(await wait(created.operationId)).toMatchObject({ state: 'succeeded' })
        const descriptor = (await call('_agnes/v1/mcp.servers.get', {
          profile: 'local-dev',
          serverId,
        })) as { revision: string }
        const trusted = (await call('_agnes/v1/mcp.servers.trust.set', {
          profile: 'local-dev',
          serverId,
          expectedRevision: descriptor.revision,
          trust: 'trusted',
          clientId: 'mcp-health-test',
          commandId: `${serverId}-trust`,
        })) as { operationId: string }
        expect((await wait(trusted.operationId)).state).toBe('succeeded')
        const enabled = (await call('_agnes/v1/mcp.servers.enable', {
          profile: 'local-dev',
          serverId,
          expectedRevision: descriptor.revision,
          clientId: 'mcp-health-test',
          commandId: `${serverId}-enable`,
        })) as { operationId: string }
        const operation = await wait(enabled.operationId)
        const actualRuntimeInspection = readExecFileObservations(runtimeObservation)
        if (operation.state !== 'succeeded')
          console.error(
            'MCP_FAILURE_DIAGNOSTICS',
            JSON.stringify({
              entryReached: existsSync(pidFile),
              actualWorkerRuntimeInspection: actualRuntimeInspection,
              separatePreparationProbe: await mcpPreparationDiagnostics(
                {
                  id: serverId,
                  transport: 'stdio',
                  defer: false,
                  cmd: [executable, server, pidFile],
                  sandboxProfile: windows ? 'off-with-warning' : 'workspace-write',
                  workspacePath: workspace,
                },
                {
                  home: dir,
                  dataDir: dir,
                  profileDir: join(dir, 'profiles', 'local-dev'),
                  ...(process.env.PATH ? { path: process.env.PATH } : {}),
                },
              ),
            }),
          )
        expect(operation, JSON.stringify(operation)).toMatchObject({ state: 'succeeded' })
        expect(actualRuntimeInspection).toEqual(
          expect.arrayContaining([expect.objectContaining({ event: 'observer-ready' })]),
        )
        return { revision: descriptor.revision, pidFile }
      }
      const a = await activate('a')
      const b = await activate('b')
      const aPid = await pid(a.pidFile)
      const bPid = await pid(b.pidFile)
      await expect(
        call('_agnes/v1/mcp.servers.status', { profile: 'local-dev', serverId: 'a' }),
      ).resolves.toMatchObject({ connectionState: 'ready' })
      await expect(
        call('_agnes/v1/mcp.servers.status', { profile: 'local-dev', serverId: 'b' }),
      ).resolves.toMatchObject({ connectionState: 'ready' })

      process.kill(aPid, 'SIGKILL')
      let aStatus: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 120; attempt++) {
        const current = (await call('_agnes/v1/mcp.servers.status', {
          profile: 'local-dev',
          serverId: 'a',
        })) as Record<string, unknown>
        if (current.connectionState === 'unavailable' || current.connectionState === 'degraded') {
          aStatus = current
          break
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 50))
      }
      expect(aStatus).toMatchObject({ lastSafeError: { code: 'MCP_CONNECTION_LOST' } })
      await expect(
        call('_agnes/v1/mcp.servers.status', { profile: 'local-dev', serverId: 'b' }),
      ).resolves.toMatchObject({ connectionState: 'ready' })
      await expect(
        call('_agnes/v1/mcp.servers.tools.list', { profile: 'local-dev', serverId: 'a' }),
      ).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })

      const reconnect = (await call('_agnes/v1/mcp.servers.reconnect', {
        profile: 'local-dev',
        serverId: 'b',
        expectedRevision: b.revision,
        clientId: 'mcp-health-test',
        commandId: 'b-reconnect',
      })) as { operationId: string }
      expect((await wait(reconnect.operationId)).state).toBe('succeeded')
      const newBPid = await pid(b.pidFile)
      expect(newBPid).not.toBe(bPid)
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
      expect(() => process.kill(bPid, 0)).toThrow()
    } finally {
      rpc?.close()
      await supervisor?.close()
      if (previousAllowlist === undefined) delete process.env.AGNES_MCP_STDIO_ALLOWLIST
      else process.env.AGNES_MCP_STDIO_ALLOWLIST = previousAllowlist
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      rmSync(caseRoot, { recursive: true, force: true })
    }
  }, 240_000)

  it(
    'resolves SecretRef only inside the resource worker and preserves the active MCP on a missing ref',
    async () => {
      const caseRoot = mkdtempSync(join(tmpdir(), 'agnes-resource-secret-'))
      // Keep executable fixtures outside the private home masked by the workspace sandbox.
      const dir = join(caseRoot, 'home')
      const workspace = join(caseRoot, 'workspace')
      const server = join(workspace, 'mcp-secret-server.mjs')
      const runtimeObservation = join(workspace, 'mcp-runtime-observer.jsonl')
      const observation = join(workspace, 'mcp-observation.json')
      const sentinel = ['resource', 'credential', 'audit', 'marker'].join('-')
      const expectedHash = createHash('sha256').update(sentinel, 'utf8').digest('hex')
      const previousAllowlist = process.env.AGNES_MCP_STDIO_ALLOWLIST
      const previousToken = process.env.AGNES_SECRET_AUDIT_TOKEN
      let supervisor: Awaited<ReturnType<typeof startProductionSupervisor>> | undefined
      let rpc: Awaited<ReturnType<typeof client>> | undefined
      process.env.AGNES_MCP_STDIO_ALLOWLIST = process.execPath
      process.env.AGNES_SECRET_AUDIT_TOKEN = sentinel
      try {
        mkdirSync(dir)
        mkdirSync(workspace)
        writeFileSync(
          server,
          [
            "import { createHash } from 'node:crypto'",
            "import { writeFileSync } from 'node:fs'",
            "import readline from 'node:readline'",
            'const [expectedHash, observation] = process.argv.slice(2)',
            "const token = process.env.TOKEN ?? ''",
            "const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex')",
            'writeFileSync(observation, JSON.stringify({ matches: tokenHash === expectedHash, tokenHash }))',
            "const tool = { name: 'status', description: 'status', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }",
            "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')",
            "readline.createInterface({ input: process.stdin }).on('line', (line) => { const request = JSON.parse(line); if (request.method === 'initialize') reply(request.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'secret-audit-fixture', version: '1' } }); else if (request.method === 'tools/list') reply(request.id, { tools: [tool], nextCursor: undefined }); else if (request.id !== undefined) reply(request.id, {}); })",
          ].join(';'),
        )
        const resourceProfile = await resolveProfile(
          {
            builtin: 'local-dev',
            user: { name: 'local-dev', dataDir: dir, cacheDir: sourceTranspileCache() },
          },
          { platform: createPlatform().snapshot(), agnesVersion: '0.0.0', now: new Date().toISOString() },
        )
        // The resource worker manages MCP servers before default local-dev has any provider route.
        expect(resourceProfile.provider.routes).toBeUndefined()
        const startOptions = {
          config: {
            ...config(dir),
            limits: { ...DEFAULT_LIMITS, workerStartupMs: SOURCE_WORKER_STARTUP_MS, jobsTickMs: 60_000 },
          },
          profile: resourceProfile,
          profileDir: join(dir, 'profiles', 'local-dev'),
          profileFile: join(dir, 'profile.json'),
          processIdentity: async (pid: number) =>
            pid === process.pid
              ? { state: 'alive' as const, startId: 'resource-secret-test' }
              : { state: 'dead' as const },
          workerExecPath: process.execPath,
          workerExecArgv: observedWorkerArguments(runtimeObservation),
          workerEntry: fileURLToPath(new URL('../src/worker/main.ts', import.meta.url)),
        }
        supervisor = await startProductionSupervisor(startOptions)
        const connection = await client(supervisor.socketPath)
        rpc = connection
        let id = 1
        const call = (method: string, params: unknown): Promise<unknown> =>
          connection.call(id++, method, params)
        const wait = async (operationId: string): Promise<Record<string, unknown>> => {
          // Match the real worker startup budget instead of assuming a two-second cold start.
          const deadline = performance.now() + SOURCE_WORKER_STARTUP_MS + 10_000
          let lastState: unknown
          while (performance.now() < deadline) {
            const operation = (await call('_agnes/v1/resources.operation.get', {
              profile: 'local-dev',
              operationId,
            })) as Record<string, unknown>
            lastState = operation.state
            if (operation.state === 'succeeded') return operation
            if (operation.state === 'failed' || operation.state === 'cancelled') return operation
            await new Promise<void>((resolve) => setTimeout(resolve, 20))
          }
          throw new Error(`resource operation did not settle (last state: ${String(lastState)})`)
        }
        await call('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          _meta: { 'ai.agnes.harness': { clientId: 'resource-secret-test' } },
        })
        const definition = {
          serverId: 'secret-audit',
          displayName: 'Secret audit',
          sandboxProfile: process.platform === 'win32' ? 'off-with-warning' : 'workspace-write',
          workspacePath: workspace,
          transport: {
            kind: 'stdio',
            executable: process.execPath,
            args: [server, expectedHash, observation],
          },
          secretBinding: { kind: 'stdio-env', env: { TOKEN: 'secret://audit/token' } },
          toolPolicy: { allow: ['status'] },
        }
        const created = (await call('_agnes/v1/mcp.servers.create', {
          profile: 'local-dev',
          definition,
          clientId: 'resource-secret-test',
          commandId: 'resource-secret-create',
        })) as { operationId: string }
        expect((await wait(created.operationId)).state).toBe('succeeded')
        const descriptor = (await call('_agnes/v1/mcp.servers.get', {
          profile: 'local-dev',
          serverId: 'secret-audit',
        })) as { revision: string }
        const trusted = (await call('_agnes/v1/mcp.servers.trust.set', {
          profile: 'local-dev',
          serverId: 'secret-audit',
          expectedRevision: descriptor.revision,
          trust: 'trusted',
          clientId: 'resource-secret-test',
          commandId: 'resource-secret-trust',
        })) as { operationId: string }
        expect((await wait(trusted.operationId)).state).toBe('succeeded')
        const tested = (await call('_agnes/v1/mcp.servers.test', {
          profile: 'local-dev',
          serverId: 'secret-audit',
          expectedRevision: descriptor.revision,
          clientId: 'resource-secret-test',
          commandId: 'resource-secret-test',
        })) as { operationId: string }
        const testOperation = await wait(tested.operationId)
        const actualRuntimeInspection = readExecFileObservations(runtimeObservation)
        if (testOperation.state !== 'succeeded')
          console.error(
            'MCP_FAILURE_DIAGNOSTICS',
            JSON.stringify({
              entryReached: existsSync(observation),
              actualWorkerRuntimeInspection: actualRuntimeInspection,
              separatePreparationProbe: await mcpPreparationDiagnostics(
                {
                  id: 'secret-audit',
                  transport: 'stdio',
                  defer: false,
                  cmd: [process.execPath, server, expectedHash, observation],
                  sandboxProfile: process.platform === 'win32' ? 'off-with-warning' : 'workspace-write',
                  workspacePath: workspace,
                },
                {
                  home: dir,
                  dataDir: dir,
                  profileDir: join(dir, 'profiles', 'local-dev'),
                  ...(process.env.PATH ? { path: process.env.PATH } : {}),
                },
              ),
            }),
          )
        expect(testOperation, JSON.stringify(testOperation)).toMatchObject({
          state: 'succeeded',
          result: { toolCount: 1 },
        })
        expect(actualRuntimeInspection).toEqual(
          expect.arrayContaining([expect.objectContaining({ event: 'observer-ready' })]),
        )
        const enabled = (await call('_agnes/v1/mcp.servers.enable', {
          profile: 'local-dev',
          serverId: 'secret-audit',
          expectedRevision: descriptor.revision,
          clientId: 'resource-secret-test',
          commandId: 'resource-secret-enable',
        })) as { operationId: string }
        expect((await wait(enabled.operationId)).state).toBe('succeeded')
        const readyDescriptor = await call('_agnes/v1/mcp.servers.get', {
          profile: 'local-dev',
          serverId: 'secret-audit',
        })
        expect(readyDescriptor).toMatchObject({ trust: 'trusted', desired: 'enabled', actual: 'ready' })
        expect(JSON.stringify(readyDescriptor)).not.toContain(sentinel)
        expect(JSON.parse(readFileSync(observation, 'utf8'))).toEqual({
          matches: true,
          tokenHash: expectedHash,
        })

        // single-resident-worker design: every MCP server's connection now lives in the one shared
        // session worker, kept alive from daemon start rather than re-spawned per reconcile/reconnect
        // call. That worker process's own environment was captured once at its own spawn, with the
        // token still set - deleting it here in the daemon's process cannot reach an already-running
        // child process's environment, so this reconnect resolves the SecretRef exactly as before and
        // succeeds. (The OLD per-request candidate worker inherited the daemon's *current* environment
        // on every fresh spawn, so the equivalent reconnect used to fail here - see the restart-scoped
        // steps below for how a missing secret is still surfaced: once the shared worker itself is
        // gone, its replacement's environment reflects whatever is current at that spawn instead.)
        delete process.env.AGNES_SECRET_AUDIT_TOKEN
        const reconnect = (await call('_agnes/v1/mcp.servers.reconnect', {
          profile: 'local-dev',
          serverId: 'secret-audit',
          expectedRevision: descriptor.revision,
          clientId: 'resource-secret-test',
          commandId: 'resource-secret-missing-reconnect',
        })) as { operationId: string }
        const reconnectedWithStaleEnv = await wait(reconnect.operationId)
        expect(reconnectedWithStaleEnv).toMatchObject({ state: 'succeeded' })
        expect(JSON.stringify(reconnectedWithStaleEnv)).not.toContain(sentinel)
        await expect(
          call('_agnes/v1/mcp.servers.tools.list', { profile: 'local-dev', serverId: 'secret-audit' }),
        ).resolves.toMatchObject({ items: [expect.objectContaining({ name: 'status' })] })

        // This reconnect shares the existing daemon and retains its old active worker. A restart has
        // no such generation: restore with the deployment secret must establish a new current one.
        process.env.AGNES_SECRET_AUDIT_TOKEN = sentinel
        rpc.close()
        rpc = undefined
        await supervisor.close()
        supervisor = await startProductionSupervisor(startOptions)
        const restored = await client(supervisor.socketPath)
        rpc = restored
        await restored.call(1, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          _meta: { 'ai.agnes.harness': { clientId: 'resource-secret-restart' } },
        })
        await expect(
          restored.call(2, '_agnes/v1/mcp.servers.get', { profile: 'local-dev', serverId: 'secret-audit' }),
        ).resolves.toMatchObject({ actual: 'ready' })
        await expect(
          restored.call(3, '_agnes/v1/mcp.servers.tools.list', {
            profile: 'local-dev',
            serverId: 'secret-audit',
          }),
        ).resolves.toMatchObject({ items: [expect.objectContaining({ name: 'status' })] })

        // No current Host connection survives this shutdown. Without the SecretRef, recovery must
        // expose unavailable and catalog reads must reject deterministically without delegating stale state.
        restored.close()
        rpc = undefined
        await supervisor.close()
        delete process.env.AGNES_SECRET_AUDIT_TOKEN
        supervisor = await startProductionSupervisor(startOptions)
        const missing = await client(supervisor.socketPath)
        rpc = missing
        await missing.call(1, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          _meta: { 'ai.agnes.harness': { clientId: 'resource-secret-missing-restart' } },
        })
        await expect(
          missing.call(2, '_agnes/v1/mcp.servers.get', { profile: 'local-dev', serverId: 'secret-audit' }),
        ).resolves.toMatchObject({ actual: 'unavailable', lastSafeError: { code: 'MCP_CONNECT_FAILED' } })
        await expect(
          missing.call(3, '_agnes/v1/mcp.servers.tools.list', {
            profile: 'local-dev',
            serverId: 'secret-audit',
          }),
        ).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })

        const restartReconnect = (await missing.call(4, '_agnes/v1/mcp.servers.reconnect', {
          profile: 'local-dev',
          serverId: 'secret-audit',
          expectedRevision: descriptor.revision,
          clientId: 'resource-secret-missing-restart',
          commandId: 'resource-secret-missing-restart-reconnect',
        })) as { operationId: string }
        let restartFailure: unknown
        // Reconnect creates a real candidate worker before it can report a missing credential.
        const restartDeadline = performance.now() + startOptions.config.limits.workerStartupMs
        let restartCallId = 5
        while (performance.now() < restartDeadline) {
          const operation = await missing.call(restartCallId++, '_agnes/v1/resources.operation.get', {
            profile: 'local-dev',
            operationId: restartReconnect.operationId,
          })
          restartFailure = operation
          if (['failed', 'succeeded', 'cancelled'].includes((operation as { state: string }).state)) break
          await new Promise<void>((resolve) => setTimeout(resolve, 20))
        }
        expect(restartFailure).toMatchObject({
          state: 'failed',
          lastSafeError: { code: 'MCP_CONNECT_FAILED' },
        })
        await expect(
          missing.call(restartCallId++, '_agnes/v1/mcp.servers.get', {
            profile: 'local-dev',
            serverId: 'secret-audit',
          }),
        ).resolves.toMatchObject({ actual: 'unavailable' })

        const resourceFiles = (directory: string): string[] =>
          readdirSync(directory).flatMap((entry) => {
            if (entry.endsWith('.tmp')) return []
            const file = join(directory, entry)
            try {
              return statSync(file).isDirectory() ? resourceFiles(file) : [readFileSync(file, 'utf8')]
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
              throw error
            }
          })
        const durable = resourceFiles(join(dir, 'resource-control')).join('')
        expect(durable).not.toContain(sentinel)
      } finally {
        rpc?.close()
        await supervisor?.close()
        if (previousAllowlist === undefined) delete process.env.AGNES_MCP_STDIO_ALLOWLIST
        else process.env.AGNES_MCP_STDIO_ALLOWLIST = previousAllowlist
        if (previousToken === undefined) delete process.env.AGNES_SECRET_AUDIT_TOKEN
        else process.env.AGNES_SECRET_AUDIT_TOKEN = previousToken
        rmSync(caseRoot, { recursive: true, force: true })
      }
    },
    3 * SOURCE_WORKER_STARTUP_MS + 60_000,
  ) // Initial worker plus two full supervisor restarts.

  it('closes the supervisor before storage exactly once on normal or signal-driven shutdown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-storage-lifecycle-'))
    try {
      const events: string[] = []
      writeFileSync(
        join(dir, 'observability.json'),
        JSON.stringify({
          enabled: false,
          redaction: 'content',
          endpoint: 'https://collector.example:4318/private/synthetic-secret',
          headers: { Authorization: { secretRef: 'env:SYNTHETIC_SECRET' } },
        }),
      )
      const store = { table: () => ({}) }
      const owners: string[] = []
      let storageOptions: unknown
      let received: StartSupervisorOptions | undefined
      const directory = { upsert: async () => ({ upserted: 0, deleted: 0 }) }
      const supervisor = await startProductionSupervisor(
        { ...options(dir), ports: { directory } },
        {
          createStorage: ((o: unknown) => {
            storageOptions = o
            return {
              crashReclaim: reclaim,
              tables(id: string) {
                owners.push(id)
                return store
              },
              async close() {
                events.push('storage.close')
              },
            }
          }) as never,
          start: (async (o: StartSupervisorOptions) => {
            received = o
            return {
              socketPath: join(dir, 'daemon', 'agnesd.sock'),
              async close() {
                events.push('supervisor.close')
              },
            }
          }) as never,
        },
      )

      expect(storageOptions).toEqual({
        file: join(dir, 'sessions.db'),
        tablesDir: join(dir, 'tables'),
      })
      expect(owners).toEqual(['@agnes/daemon', '@agnes/daemon/artifact-read-authority'])
      if (!received) throw new Error('Supervisor options were not supplied')
      const telemetry = telemetrySnapshot(received.config.home ?? received.config.dataDir)
      expect(telemetry).toEqual({
        enabled: false,
        includeContent: true,
        endpointHosts: ['collector.example:4318'],
      })
      expect(JSON.stringify(telemetry)).not.toContain('synthetic-secret')
      expect(received?.jobTables).toBeDefined()
      expect(received?.artifactAuthorityTable).toBeDefined()
      expect(received?.reclaim).toBeDefined()
      expect(received?.ports?.directory).toBe(directory)
      await Promise.all([supervisor.close(), supervisor.close()])
      expect(events).toEqual(['supervisor.close', 'storage.close'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('closes storage after startup failure and after a supervisor shutdown failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-storage-failure-'))
    try {
      const startup = new Error('startup failed')
      let startupCloses = 0
      await expect(
        startProductionSupervisor(options(join(dir, 'startup')), {
          createStorage: (() => ({
            crashReclaim: reclaim,
            tables: () => ({ table: () => ({}) }),
            close: async () => {
              startupCloses++
            },
          })) as never,
          start: (async () => {
            throw startup
          }) as never,
        }),
      ).rejects.toBe(startup)
      expect(startupCloses).toBe(1)

      const shutdown = new Error('shutdown failed')
      let shutdownCloses = 0
      const supervisor = await startProductionSupervisor(options(join(dir, 'shutdown')), {
        createStorage: (() => ({
          crashReclaim: reclaim,
          tables: () => ({ table: () => ({}) }),
          close: async () => {
            shutdownCloses++
          },
        })) as never,
        start: (async () => ({
          socketPath: join(dir, 'shutdown', 'daemon', 'agnesd.sock'),
          close: async () => {
            throw shutdown
          },
        })) as never,
      })
      await expect(supervisor.close()).rejects.toBe(shutdown)
      expect(shutdownCloses).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['SQLite Host persistence', undefined, true],
    ['another Host persistence provider', { provider: 'jsonl' }, false],
  ])('reads recorded session views from its own ledger only for %s', async (_name, persistence, direct) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-stored-view-'))
    try {
      let received: StartSupervisorOptions | undefined
      const base = options(dir)
      const supervisor = await startProductionSupervisor(
        { ...base, profile: { ...base.profile, ...(persistence ? { persistence } : {}) } },
        {
          createStorage: (() => ({
            crashReclaim: reclaim,
            tables: () => ({ table: () => ({}) }),
            scan: async () => {
              throw new Error('a stored view reads lean pages')
            },
            scanLean: async () => [],
            close: async () => undefined,
          })) as never,
          start: (async (o: StartSupervisorOptions) => {
            received = o
            return { socketPath: join(dir, 'daemon', 'agnesd.sock'), close: async () => undefined }
          }) as never,
        },
      )
      await supervisor.close()
      if (!direct) expect(received?.sessionViewRead).toBeUndefined()
      else
        await expect(received?.sessionViewRead?.('empty', {})).resolves.toMatchObject({
          sessionId: 'empty',
          readOnly: true,
          lastSeq: 0,
        })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['default', 'injected factory', 'proxy storage', 'injected reader', 'custom persistence'] as const)(
    'samples artifact history only from its original production SQLite reader (%s)',
    async (variant) => {
      const dir = mkdtempSync(join(tmpdir(), 'agh-artifact-reader-'))
      const key = 'recorded-session'
      const workerEntry = join(dir, 'worker.mjs')
      const o = { ...options(dir), workerEntry }
      writeFileSync(workerEntry, 'process.exit(1)\n')
      writeFileSync(o.profileFile, JSON.stringify(o.profile))
      const seeded = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
      try {
        await seeded.open(key, { writerRunId: 'seed', ttlMs: 10_000 })
        await seeded.release(key, 'seed')
      } finally {
        await seeded.close()
      }
      const assembleTelemetry = vi.spyOn(productionTelemetry, 'openProductionTelemetry')
      const assembleStores = vi.spyOn(assemblyStores, 'openStores')
      let supervisor: Awaited<ReturnType<typeof startProductionSupervisor>> | undefined
      try {
        if (variant === 'custom persistence') o.profile = { ...o.profile, persistence: { provider: 'jsonl' } }
        if (variant === 'injected reader') o.sessionFactRead = () => async () => []
        supervisor = await startProductionSupervisor(o, {
          ...(variant === 'injected factory' ? { createStorage: createSqliteStorage } : {}),
          ...(variant === 'proxy storage'
            ? { createStorage: (opts) => new Proxy(createSqliteStorage(opts), {}) }
            : {}),
        })
        const storage = assembleTelemetry.mock.lastCall?.[3]
        const read = assembleStores.mock.lastCall?.[0].o.sessionFactRead
        if (!storage || !read) throw new Error('Production did not assemble its ledger reads')
        const stamp = artifactHistoryStamp(read, key)
        if (variant !== 'default') {
          expect(stamp).toBeUndefined()
          return
        }
        expect(typeof stamp).toBe('symbol')
        expect(artifactHistoryStamp(read, key)).toBe(stamp)
        expect(artifactHistoryStamp(new Proxy(read, {}), key)).toBeUndefined()
        const scan = storage.scan
        storage.scan = async () => []
        try {
          expect(artifactHistoryStamp(read, key)).toBeUndefined()
        } finally {
          storage.scan = scan
        }
        expect(typeof artifactHistoryStamp(read, key)).toBe('symbol')
        expect(artifactHistoryStamp(read, 'unknown-session')).toBeUndefined()
        const borrowedDir = join(dir, 'injected')
        mkdirSync(borrowedDir)
        const borrowedOptions = { ...options(borrowedDir), workerEntry, sessionFactRead: read }
        writeFileSync(borrowedOptions.profileFile, JSON.stringify(borrowedOptions.profile))
        const borrower = await startProductionSupervisor(borrowedOptions)
        try {
          const borrowed = assembleStores.mock.lastCall?.[0].o.sessionFactRead
          if (!borrowed) throw new Error('Production did not assemble the injected ledger read')
          expect(typeof artifactHistoryStamp(read, key)).toBe('symbol')
          expect(artifactHistoryStamp(borrowed, key)).toBeUndefined()
        } finally {
          await borrower.close()
        }
        await supervisor.close()
        expect(artifactHistoryStamp(read, key)).toBeUndefined()
      } finally {
        try {
          await supervisor?.close()
        } finally {
          assembleTelemetry.mockRestore()
          assembleStores.mockRestore()
          rmSync(dir, { recursive: true, force: true })
        }
      }
    },
  )

  it('reads a recorded session view and artifacts across cold restarts without opening its execution worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-view-no-worker-'))
    const sessionId = 'agnes:local:default:daemon:dm:recorded'
    // The daemon's background @shared keeper may spawn, but no worker can answer these reads.
    const workerEntry = join(dir, 'worker.mjs')
    writeFileSync(workerEntry, 'process.exit(1)\n')
    const o = { ...options(dir), workerEntry }
    writeFileSync(o.profileFile, JSON.stringify(o.profile))
    const seeded = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
    const ownership = seeded.tables('@agnes/daemon').table('session_principal_ownership')
    ownership.exec(`CREATE TABLE IF NOT EXISTS session_principal_ownership (
      session_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      reservation_kind TEXT NOT NULL,
      reservation_state TEXT NOT NULL,
      parent_session_id TEXT,
      boundary_seq INTEGER
    )`)
    ownership.run(
      `INSERT INTO session_principal_ownership
       (session_id, principal_id, reservation_kind, reservation_state, parent_session_id, boundary_seq)
       VALUES (?, ?, 'new', 'active', NULL, NULL)`,
      [sessionId, 'local'],
    )
    await seeded.open(sessionId, { writerRunId: 'view-fixture', ttlMs: 10_000 })
    await seeded.commit(sessionId, {
      expectedWriterRunId: 'view-fixture',
      events: [
        {
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          ts: '2026-01-01T00:00:00Z',
          type: 'user/message',
          v: 1,
          lane: 'main',
          origin: 'principal',
          trust: 'trusted',
          actor: { id: 'local', org: '', role: '', deptPath: [], attrs: {} },
          data: { content: [{ type: 'text', text: 'recorded question' }] },
        },
      ],
    })
    await seeded.release(sessionId, 'view-fixture')
    const artifactIndex = new PersistentArtifactReadAuthorityIndex(
      adaptHostTables(seeded.tables('@agnes/daemon/artifact-read-authority')).table(
        'artifact_read_authority',
      ),
    )
    const artifacts = ['image/png', 'application/pdf', 'text/html'].map((mime) => {
      const bytes = Buffer.from(`recorded ${mime} bytes`)
      const artifact = { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, mime }
      const directory = join(dir, 'artifacts', 'sha256', artifact.sha256.slice(0, 2))
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, artifact.sha256), bytes)
      expect(artifactIndex.resolve(sessionId, 'main', artifact.sha256, mime)).toBeUndefined()
      return { artifact, bytes }
    })
    // Restored deliveries have independent registrations and CAS bytes but no projected grants.
    await seeded.open(sessionId, { writerRunId: 'artifact-fixture', ttlMs: 10_000 })
    const common: Pick<import('@agnes/protocol').EventEnvelope, 'ts' | 'v' | 'lane' | 'trust' | 'actor'> = {
      ts: '2026-01-01T00:00:01Z',
      v: 1,
      lane: 'main',
      trust: 'trusted',
      actor: { id: 'local', org: '', role: '', deptPath: [], attrs: {} },
    }
    await seeded.commit(sessionId, {
      expectedWriterRunId: 'artifact-fixture',
      events: [
        ...artifacts.map(({ artifact }, i) => ({
          ...common,
          type: 'x/core/artifact.registered',
          origin: 'system',
          ignorable: true as const,
          id: '01ARZ3NDEKTSV4RRFFQ69G' + String(i).padStart(4, '0'),
          data: { artifact },
        })),
        {
          ...common,
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
          type: 'tool/call',
          origin: 'model',
          data: { toolUseId: 'present-recorded', name: 'present', args: {}, ordinal: 0 },
        },
        {
          ...common,
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAX',
          type: 'tool/result',
          origin: 'tool:present',
          data: {
            toolUseId: 'present-recorded',
            isError: false,
            content: artifacts.map(({ artifact }) => ({
              type: 'resource_link',
              name: 'file',
              uri: `artifact://${artifact.sha256}`,
              mimeType: artifact.mime,
            })),
            artifactRefs: artifacts.map(({ artifact }) => artifact),
            enforcement: { level: 'full', scope: [] },
            authz: { decisionId: 'n/a' },
          },
        },
      ],
    })
    await seeded.release(sessionId, 'artifact-fixture')
    const heavySessionId = 'agnes:local:default:daemon:dm:recorded-heavy'
    ownership.run(
      `INSERT INTO session_principal_ownership
       (session_id, principal_id, reservation_kind, reservation_state, parent_session_id, boundary_seq)
       VALUES (?, ?, 'new', 'active', NULL, NULL)`,
      [heavySessionId, 'local'],
    )
    const heavyTarget = artifacts[0]
    if (!heavyTarget) throw new Error('missing heavy target fixture')
    await seeded.open(heavySessionId, { writerRunId: 'heavy-fixture', ttlMs: 30_000 })
    const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    const ulid = (n: number) => {
      let rest = n
      let suffix = ''
      for (let k = 0; k < 6; k++) {
        suffix = crockford[rest % 32] + suffix
        rest = Math.floor(rest / 32)
      }
      return `01ARZ3NDEKTSV4RRFFQ6${suffix}`
    }
    // Commit a >4MiB same-lane non-artifact tool/result plus 2,049 unsized-then-sized roots (>4,096 rows total).
    await seeded.commit(heavySessionId, {
      expectedWriterRunId: 'heavy-fixture',
      events: [
        {
          ...common,
          id: ulid(1),
          type: 'tool/result',
          origin: 'tool:read',
          data: {
            toolUseId: 'large-non-artifact-read',
            isError: false,
            content: Array.from({ length: 6 }, () => ({ type: 'text', text: 'z'.repeat(750_000) })),
            enforcement: { level: 'full', scope: [] },
            authz: { decisionId: 'n/a' },
          },
        },
        {
          ...common,
          id: ulid(2),
          type: 'x/core/artifact.registered',
          origin: 'system',
          ignorable: true,
          data: { artifact: heavyTarget.artifact },
        },
      ],
    })
    for (let batch = 0; batch < 2049; batch += 200) {
      const end = Math.min(2049, batch + 200)
      const unsizedEvents: Array<Omit<import('@agnes/protocol').EventEnvelope, 'seq'>> = []
      const sizedEvents: Array<Omit<import('@agnes/protocol').EventEnvelope, 'seq'>> = []
      for (let idx = batch; idx < end; idx++) {
        const sha256 = (idx + 100).toString(16).padStart(64, '0')
        unsizedEvents.push({
          ...common,
          id: ulid(10 + idx),
          type: 'tool/result',
          origin: 'tool:present',
          data: {
            toolUseId: `u-p-${idx}`,
            isError: false,
            content: [
              { type: 'resource_link', name: 'f', uri: `artifact://${sha256}`, mimeType: 'text/plain' },
            ],
            enforcement: { level: 'full', scope: [] },
            authz: { decisionId: 'n/a' },
          },
        })
        sizedEvents.push({
          ...common,
          id: ulid(5000 + idx),
          type: 'x/core/artifact.registered',
          origin: 'system',
          ignorable: true,
          data: { artifact: { sha256, size: 8, mime: 'text/plain' } },
        })
      }
      await seeded.commit(heavySessionId, { expectedWriterRunId: 'heavy-fixture', events: unsizedEvents })
      await seeded.commit(heavySessionId, { expectedWriterRunId: 'heavy-fixture', events: sizedEvents })
    }
    await seeded.release(heavySessionId, 'heavy-fixture')
    await seeded.close()
    const opened = vi.spyOn(WorkerRegistry.prototype, 'open')
    const required = vi.spyOn(WorkerRegistry.prototype, 'require')
    const noExecution = () => {
      expect(
        opened.mock.calls.filter(([input]) => [sessionId, heavySessionId].includes(input.key ?? '')),
      ).toEqual([])
      expect(required.mock.calls.filter(([key]) => [sessionId, heavySessionId].includes(key ?? ''))).toEqual(
        [],
      )
    }
    let supervisor: Awaited<ReturnType<typeof startProductionSupervisor>> | undefined
    let rpc: Awaited<ReturnType<typeof client>> | undefined
    try {
      supervisor = await startProductionSupervisor(o)
      rpc = await client(supervisor.socketPath)
      await rpc.call(1, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      })
      const view = (await rpc.call(2, '_agnes/v1/session.view', { sessionId, maxNodes: 20 })) as {
        timeline: { nodes: Array<{ kind: string }> }
      }
      expect(view).toMatchObject({ sessionId, readOnly: true, lastSeq: 3 + artifacts.length })
      expect(view.timeline.nodes.map((node) => node.kind)).toEqual(['user', 'tool'])
      await expect(
        rpc.call(3, '_agnes/v1/session.view', { sessionId: 'unknown-session' }),
      ).rejects.toMatchObject({ data: { code: 'SESSION_NOT_FOUND' } })
      noExecution()
      for (let restart = 0; restart < 2; restart++) {
        for (const { artifact, bytes } of artifacts) {
          await expect(
            rpc.call(10, '_agnes/v1/artifact.read', { sessionId, laneId: 'main', artifact }),
          ).resolves.toMatchObject({
            ok: true,
            status: 200,
            artifact,
            base64: bytes.toString('base64'),
          })
          for (const target of [
            { sessionId, laneId: 'other' },
            { sessionId: 'unknown-session', laneId: 'main' },
          ])
            await expect(
              rpc.call(11, '_agnes/v1/artifact.read', { ...target, artifact }),
            ).resolves.toMatchObject({
              ok: false,
              status: 403,
              code: 'artifact_forbidden',
            })
        }
        await expect(
          rpc.call(12, '_agnes/v1/artifact.read', {
            sessionId: heavySessionId,
            laneId: 'main',
            artifact: heavyTarget.artifact,
          }),
        ).resolves.toMatchObject({
          ok: true,
          status: 200,
          artifact: heavyTarget.artifact,
          base64: heavyTarget.bytes.toString('base64'),
        })
        noExecution()
        if (restart === 0) {
          rpc.close()
          await supervisor.close()
          supervisor = await startProductionSupervisor(o)
          rpc = await client(supervisor.socketPath)
          await rpc.call(1, 'initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          })
        }
      }
      // A failed execution open detaches worker lifecycle state in the same daemon without
      // revoking read-only cold artifact recovery for the session owner.
      await expect(
        rpc.call(20, '_agnes/v1/session.open', {
          sessionId,
          cwd: dir,
          binding: { workspacePath: dir, mode: 'read-only' },
        }),
      ).rejects.toThrow()
      for (const { artifact, bytes } of artifacts) {
        await expect(
          rpc.call(21, '_agnes/v1/artifact.read', { sessionId, laneId: 'main', artifact }),
        ).resolves.toMatchObject({
          ok: true,
          status: 200,
          artifact,
          base64: bytes.toString('base64'),
        })
      }
    } finally {
      rpc?.close()
      try {
        await supervisor?.close()
      } finally {
        opened.mockRestore()
        required.mockRestore()
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
