import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { fakeModel } from '@agnes/ai/testkit'
import {
  canonicalJson,
  DEFAULT_COMPUTER_USE,
  defaultProcessIdentity,
  hashInput,
  type ResolvedProfile,
  sha256hex,
} from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import { type ApprovalDecideParams, DEFAULT_VOICE_SETTINGS, META_KEY } from '@agnes/protocol'
import { createClient, type LedgerEvent, memoryJournal, type Session, wsTransport } from '@agnes/sdk'
import { afterEach, describe, expect, it, onTestFailed, vi } from 'vitest'
import { WebSocket } from 'ws'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import { signSourceAuth, sourceAuthCanonical } from '../src/local/auth.js'
import { SessionPrincipalOwnershipIndex } from '../src/storage/session-ownership.js'
import { type DaemonConfig, DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { encodeFrame, JsonlDecoder } from '../src/supervisor/framing.js'
import { DaemonMutationLockError } from '../src/supervisor/mutation-lock.js'
import { daemonSocketPaths } from '../src/supervisor/socket-paths.js'
import { startSupervisor } from '../src/supervisor/supervisor.js'
import { childDaemonTransport } from './child-daemon-transport.js'
import { localSdkTransport } from './local-socket-path.js'

// A `WorkerPool.workerEntry` override that runs a real worker (`runWorker`, src/worker/main.ts) over
// a fixture Host built with `@agnes/host/testkit`'s `createTestHost` instead of a real package-loader
// assembly - see fake-worker-entry.ts's own header comment for why this is a separate spawned file
// rather than an env-var branch inside worker/main.ts itself.
const fakeWorkerEntry = fileURLToPath(new URL('./fake-worker-entry.ts', import.meta.url))
const workerSpawnOpts = {
  workerExecPath: process.execPath,
  workerEntry: fakeWorkerEntry,
  workerExecArgv: ['--import', 'tsx'],
}
const processIdentity = async (pid: number) =>
  pid === process.pid
    ? ({ state: 'alive', startId: 'supervisor-e2e' } as const)
    : ({ state: 'dead' } as const)
const SOURCE_AUTH_KEY = ['source', 'auth', 'fixture', 'key'].join('-')

type Rpc = { id?: number; method?: string; result?: unknown; error?: unknown }

// Record the actual stalled phase without changing any operation or the test's deadline.
function testStages(name: string) {
  const started = performance.now()
  const stages: Array<{ phase: string; elapsedMs: number }> = []
  onTestFailed(() => {
    console.error(name, JSON.stringify({ elapsedMs: Math.round(performance.now() - started), stages }))
  })
  return (phase: string) => stages.push({ phase, elapsedMs: Math.round(performance.now() - started) })
}

async function client(
  path: string,
  stage?: (phase: string) => void,
): Promise<{
  socket: ReturnType<typeof connect>
  call: (id: number, method: string, params: unknown) => Promise<Rpc>
  /** Every frame received, responses and notifications alike, in arrival order. */
  seen: Rpc[]
}> {
  stage?.('connect raw client')
  const socket = connect(path)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve())
    socket.once('error', reject)
  })
  const dec = new JsonlDecoder()
  const inbox: Rpc[] = []
  const seen: Rpc[] = []
  const waiters: Array<(m: Rpc) => void> = []
  socket.on('data', (chunk: Buffer) => {
    for (const m of dec.feed(chunk) as Rpc[]) {
      seen.push(m)
      const w = waiters.shift()
      if (w) w(m)
      else inbox.push(m)
    }
  })
  const next = (): Promise<Rpc> =>
    inbox.length ? Promise.resolve(inbox.shift() as Rpc) : new Promise((resolve) => waiters.push(resolve))
  const call = async (id: number, method: string, params: unknown): Promise<Rpc> => {
    stage?.(`RPC ${id} ${method}`)
    socket.write(encodeFrame({ jsonrpc: '2.0', id, method, params }))
    for (;;) {
      const m = await next()
      if (m.id === id) return m
    }
  }
  return { socket, call, seen }
}

// Minimal but real ResolvedProfile: only the fields this task's code path actually reads
// (WorkerPool's hash check, session/new's preset gate, the supervisor host facade's
// validatePresetSwitch) need to be genuine - everything else is asserted away, matching this
// package's own worker-pool.e2e.test.ts precedent (`profile: { name: 'p', hash: 'h1' } as never`).
function buildProfile(dataDir: string): ResolvedProfile {
  const body = {
    name: 'local-dev',
    dataDir,
    seams: { principals: { provider: 'local' } },
    approvals: { mode: 'manual' },
    computerUse: DEFAULT_COMPUTER_USE,
    presets: { default: 'standard', allowed: ['standard'] },
    provider: {
      routes: [
        {
          route: 'faux',
          api: 'faux',
          baseUrl: 'https://invalid.test',
          models: [{ route: 'faux', id: 'faux-1' }],
        },
      ],
    },
  } as unknown as Omit<ResolvedProfile, 'hash'>
  return { ...body, hash: `sha256-${sha256hex(canonicalJson(hashInput(body)))}` }
}

const socketDirectories = new Set<string>()
afterEach(() => {
  for (const directory of socketDirectories) rmSync(directory, { recursive: true, force: true })
  socketDirectories.clear()
})
function buildConfigFor(dir: string): DaemonConfig {
  const paths = daemonSocketPaths({ dataDir: dir, ipc: process.platform === 'win32' ? 'pipe' : 'unix' })
  if (process.platform !== 'win32' && dirname(paths.socketPath) !== join(dir, 'daemon'))
    socketDirectories.add(dirname(paths.socketPath))
  return {
    profileName: 'local-dev',
    dataDir: dir,
    ...paths,
    limits: { ...DEFAULT_LIMITS, workerStartupMs: 20_000, jobsTickMs: 60_000 },
  }
}

function tls(): { cert: string; key: string } {
  return {
    cert: readFileSync(
      new URL('../../../tools/test-fixtures/tls/localhost-cert.pem', import.meta.url),
      'utf8',
    ),
    key: readFileSync(new URL('../../../tools/test-fixtures/tls/localhost-key.pem', import.meta.url), 'utf8'),
  }
}

async function wsInitialize(url: string, token: string): Promise<Rpc> {
  const socket = new WebSocket(url, {
    rejectUnauthorized: false,
    headers: { Authorization: `Bearer ${token}` },
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const response = new Promise<Rpc>((resolve) =>
    socket.once('message', (data) => resolve(JSON.parse(data.toString()))),
  )
  socket.send(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      },
    }),
  )
  const result = await response
  socket.close()
  return result
}

async function wsInitializeWithSourceAuth(
  url: string,
  token: string,
  o: { clientId: string; nonce: string; secret: string; timestamp: number },
): Promise<Rpc> {
  const socket = new WebSocket(url, {
    rejectUnauthorized: false,
    headers: { authorization: `Bearer ${token}` },
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const params: Record<string, unknown> = {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    _meta: { 'ai.agnes.harness': { clientId: o.clientId } },
  }
  const canonical = sourceAuthCanonical(o.clientId, params)
  const pocket = (params._meta as Record<string, Record<string, unknown>>)['ai.agnes.harness']
  if (!pocket) throw new Error('missing harness metadata')
  pocket.auth = {
    kind: 'source-auth',
    timestamp: o.timestamp,
    nonce: o.nonce,
    signature: signSourceAuth(o.secret, o.timestamp, o.nonce, canonical),
  }
  const response = new Promise<Rpc>((resolve) =>
    socket.once('message', (data) => resolve(JSON.parse(data.toString()))),
  )
  socket.send(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params }))
  const result = await response
  socket.close()
  return result
}

async function wsSourceAuthCall(
  url: string,
  token: string,
  o: { clientId: string; nonce: string; secret: string; timestamp: number },
  request: Readonly<{ id: number; method: string; params: unknown }>,
): Promise<Rpc> {
  const socket = new WebSocket(url, {
    rejectUnauthorized: false,
    headers: { authorization: `Bearer ${token}` },
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const receive = (): Promise<Rpc> =>
    new Promise((resolve) => socket.once('message', (data) => resolve(JSON.parse(data.toString()))))
  const params: Record<string, unknown> = {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    _meta: { 'ai.agnes.harness': { clientId: o.clientId } },
  }
  const pocket = (params._meta as Record<string, Record<string, unknown>>)['ai.agnes.harness']
  if (!pocket) throw new Error('missing harness metadata')
  pocket.auth = {
    kind: 'source-auth',
    timestamp: o.timestamp,
    nonce: o.nonce,
    signature: signSourceAuth(o.secret, o.timestamp, o.nonce, sourceAuthCanonical(o.clientId, params)),
  }
  const initialized = receive()
  socket.send(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params }))
  const init = await initialized
  if (init.error) throw new Error('source-auth initialize failed')
  const response = receive()
  socket.send(JSON.stringify({ jsonrpc: '2.0', ...request }))
  const result = await response
  socket.close()
  return result
}

describe('agnesd supervisor: real end-to-end', () => {
  it.runIf(process.platform === 'win32')(
    'starts after a transient reader releases the existing profile snapshot',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agnes-profile-reader-'))
      const profile = buildProfile(dir)
      const profileFile = join(dir, 'profile.json')
      writeFileSync(profileFile, '{}')
      let reader: number | undefined = openSync(profileFile, 'r')
      const release = () => {
        if (reader !== undefined) closeSync(reader)
        reader = undefined
      }
      const timer = setTimeout(release, 300)
      const tables = sqliteTables(join(dir, 'daemon.sqlite'))
      let supervisor: Awaited<ReturnType<typeof startSupervisor>> | undefined
      try {
        supervisor = await startSupervisor({
          config: buildConfigFor(dir),
          profile,
          profileDir: join(dir, 'profiles', 'local-dev'),
          profileFile,
          workspaceRoot: dir,
          jobTables: tables,
          processIdentity,
          ...workerSpawnOpts,
        })
        expect(reader).toBeUndefined()
        expect(JSON.parse(readFileSync(profileFile, 'utf8')).hash).toBe(profile.hash)
      } finally {
        clearTimeout(timer)
        release()
        await supervisor?.close()
        await tables.close()
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
  // One restart carries every piece of durable supervisor state these checks need: submit receipts,
  // auth claims, session metadata and source-auth nonces, all under a long Unicode data directory.
  it('keeps submit receipts, claims, session metadata and source-auth nonces across a restart under a long Unicode data directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), `agnes-${'中文长目录'.repeat(10)}-`))
    const profile = buildProfile(dir)
    const profileFile = join(dir, 'profile.json')
    const config = { ...buildConfigFor(dir), ws: { addr: '127.0.0.1:0', ...tls() } }
    const database = join(dir, 'daemon.sqlite')
    const secret = SOURCE_AUTH_KEY
    const auth = {
      clientId: 'channel-adapter',
      nonce: '0123456789abcdef0123456789abcdef',
      secret,
      timestamp: Math.floor(Date.now() / 1000),
    }
    const start = (jobTables: ReturnType<typeof sqliteTables>) =>
      startSupervisor({
        config,
        profile,
        profileDir: join(dir, 'profiles', 'local-dev'),
        profileFile,
        workspaceRoot: dir,
        jobTables,
        remoteAuth: {
          sourceAuthCredentials: [{ credentialId: 'secret://test/source-auth-restart', secret }],
        },
        processIdentity,
        ...workerSpawnOpts,
      })
    writeFileSync(profileFile, JSON.stringify(profile))
    let sessionId = ''
    let firstSeq = 0
    try {
      const tables = sqliteTables(database)
      const supervisor = await start(tables)
      const rpc = await client(supervisor.socketPath)
      try {
        await rpc.call(1, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          _meta: { 'ai.agnes.harness': { clientId: 'restart-client' } },
        })
        expect(
          await rpc.call(10, '_agnes/v1/auth.claim', { kind: 'restart-once', value: 'same-event' }),
        ).toMatchObject({ result: { granted: true } })
        expect(
          await rpc.call(11, '_agnes/v1/auth.claim', {
            kind: 'restart-rate',
            value: 'same-target',
            limit: 2,
            windowMs: 60_000,
          }),
        ).toMatchObject({ result: { granted: true, slot: 1 } })
        const made = await rpc.call(2, 'session/new', { cwd: dir, mcpServers: [] })
        sessionId = (made.result as { sessionId: string }).sessionId
        const sent = await rpc.call(3, '_agnes/v1/submit', {
          clientId: 'restart-client',
          commandId: 'restart-command',
          kind: 'followUp',
          payload: { sessionId, content: [{ type: 'text', text: 'once' }] },
        })
        expect(sent).toMatchObject({ result: { seq: expect.any(Number), replayed: false } })
        firstSeq = (sent.result as { seq: number }).seq
        expect(
          await rpc.call(20, '_agnes/v1/session.rename', { sessionId, title: '持久化名称' }),
        ).toMatchObject({ result: { title: '持久化名称' } })
        expect(await rpc.call(21, '_agnes/v1/session.archive', { sessionId, archived: true })).toMatchObject({
          result: { archived: true },
        })

        const firstWs = supervisor.ws
        if (!firstWs) throw new Error('source-auth test requires ws')
        // The random lifecycle bearer admits the HTTP upgrade only. Once source-auth is configured,
        // presenting that bearer without an initialize credential must still fail closed.
        expect(await wsInitialize(firstWs.url, firstWs.token)).toMatchObject({
          error: { data: { reason: 'local auth not accepted on ws' } },
        })
        expect(await wsInitializeWithSourceAuth(firstWs.url, firstWs.token, auth)).toMatchObject({
          result: { protocolVersion: 1 },
        })
        expect(
          await wsSourceAuthCall(
            firstWs.url,
            firstWs.token,
            { ...auth, nonce: 'fedcba9876543210fedcba9876543210' },
            {
              id: 100,
              method: 'session/new',
              params: {
                cwd: dir,
                mcpServers: [],
                _meta: { 'ai.agnes.harness': { sessionKey: 'agnes:test:remote-explicit' } },
              },
            },
          ),
        ).toMatchObject({
          error: {
            data: {
              code: 'CAPABILITY_DENIED',
              reason: 'remote session actor authority unavailable',
            },
          },
        })
      } finally {
        rpc.socket.end()
        await supervisor.close()
        await tables.close()
      }

      const reopened = sqliteTables(database)
      const restarted = await start(reopened)
      const retry = await client(restarted.socketPath)
      try {
        await retry.call(1, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          _meta: { 'ai.agnes.harness': { clientId: 'restart-client' } },
        })
        expect(await retry.call(20, '_agnes/v1/session.list', {})).toMatchObject({
          result: {
            items: [
              expect.objectContaining({
                sessionId,
                title: '持久化名称',
                titleSource: 'user',
                archived: true,
              }),
            ],
          },
        })
        expect(
          await retry.call(21, '_agnes/v1/session.archive', { sessionId, archived: false }),
        ).toMatchObject({ result: { archived: false, title: '持久化名称' } })
        expect(
          await retry.call(10, '_agnes/v1/auth.claim', { kind: 'restart-once', value: 'same-event' }),
        ).toMatchObject({ result: { granted: false } })
        expect(
          await retry.call(11, '_agnes/v1/auth.claim', {
            kind: 'restart-rate',
            value: 'same-target',
            limit: 2,
            windowMs: 60_000,
          }),
        ).toMatchObject({ result: { granted: true, slot: 2 } })
        expect(
          await retry.call(2, '_agnes/v1/submit', {
            clientId: 'restart-client',
            commandId: 'restart-command',
            kind: 'followUp',
            payload: { sessionId, content: [{ type: 'text', text: 'once' }] },
          }),
        ).toMatchObject({ result: { seq: firstSeq, replayed: true } })
        expect(
          await retry.call(3, '_agnes/v1/submit', {
            clientId: 'restart-client',
            commandId: 'restart-command',
            kind: 'followUp',
            payload: { sessionId, content: [{ type: 'text', text: 'changed' }] },
          }),
        ).toMatchObject({ error: { data: { code: 'ID_CONFLICT' } } })

        const restartedWs = restarted.ws
        if (!restartedWs) throw new Error('source-auth restart test requires ws')
        expect(await wsInitializeWithSourceAuth(restartedWs.url, restartedWs.token, auth)).toMatchObject({
          error: { data: { reason: 'nonce' } },
        })
      } finally {
        retry.socket.end()
        await restarted.close()
        await reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('serves initialize -> session/new -> session/prompt through a real worker subprocess, and refuses a second instance', async () => {
    const stage = testStages('initialize/new/prompt fixture')
    stage('seed durable artifact session')
    const dir = mkdtempSync(join(tmpdir(), 'agnes-sup-'))
    try {
      const profile = buildProfile(dir)
      const profileFile = join(dir, 'profile.json')
      writeFileSync(profileFile, JSON.stringify(profile))
      const config = { ...buildConfigFor(dir), ws: { addr: '127.0.0.1:0', ...tls() } }
      const artifactSessionId = 'agnes:local:default:daemon:dm:artifact-status-e2e'
      // A durable generation must be reopened under the same declared model configuration.
      const seededHost = await createTestHost({
        dataDir: dir,
        script: [],
        profileInputs: {
          user: {
            name: 'local-dev',
            provider: {
              package: '@agnes/ai',
              routes: [
                {
                  route: 'faux',
                  api: 'faux',
                  baseUrl: 'https://invalid.test',
                  models: [fakeModel({ route: 'faux', id: 'faux-1' })],
                },
              ],
            },
          },
        },
      })
      const seededSession = await seededHost.host.createSession({ key: artifactSessionId, cwd: dir })
      await seededSession.append([
        seededSession.ev(
          'artifact/job',
          { jobId: 'artifact-e2e', status: 'queued' },
          { register: 'artifact/job' },
        ),
      ])
      await seededSession.close()
      await seededHost.host.close()
      const tables = sqliteTables(join(dir, 'daemon.sqlite'))
      const ownership = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
      expect(ownership.bindNew(artifactSessionId, 'local')).toBe(true)
      expect(ownership.activateNew(artifactSessionId, 'local')).toBe(true)

      stage('start supervisor')
      const sup = await startSupervisor({
        config,
        profile,
        profileDir: join(dir, 'profiles', 'local-dev'),
        profileFile,
        workspaceRoot: dir,
        jobTables: tables,
        remoteAuth: {
          sourceAuthCredentials: [{ credentialId: 'secret://test/supervisor-e2e', secret: SOURCE_AUTH_KEY }],
        },
        processIdentity,
        ...workerSpawnOpts,
      })
      try {
        expect(sup.ws).toBeDefined()
        stage('reclaim and WebSocket authentication')
        await expect(sup.reclaimNow()).resolves.toEqual([])
        expect(await wsInitialize(sup.ws?.url as string, sup.ws?.token as string)).toMatchObject({
          error: { data: { reason: 'local auth not accepted on ws' } },
        })
        expect(
          await wsInitializeWithSourceAuth(sup.ws?.url as string, sup.ws?.token as string, {
            clientId: 'supervisor-e2e',
            nonce: 'abcdef0123456789abcdef0123456789',
            secret: SOURCE_AUTH_KEY,
            timestamp: Math.floor(Date.now() / 1000),
          }),
        ).toMatchObject({
          result: { protocolVersion: 1 },
        })
        // Negative case first, while the first supervisor is still holding the lock: a second
        // agnesd against the same dataDir must be refused, not queued or silently ignored.
        //
        // The real rejection here is `DaemonMutationLockError` (mutation-lock.ts), not
        // `OwnerLockError` (owner-lock.ts) - `acquireOwnerLock` calls
        // `acquireDaemonMutationLock(dataDir)` *outside* its own try/catch, so while the first
        // supervisor is alive and still holding that SQLite `BEGIN EXCLUSIVE` transaction, the
        // second attempt's mutation-lock acquisition itself throws before `acquireOwnerLock` ever
        // reaches its own owner.json / processStartId staleness logic - and that raw
        // `DaemonMutationLockError` propagates unconverted. `OwnerLockError` is reserved for a
        // different case: a *stale* owner.json (the file's own PID is dead, or ambiguous) left
        // behind by a crashed process, where the SQLite lock is free to reacquire but the recorded
        // owner cannot be safely superseded. Confirmed by actually running this assertion against
        // the plan's originally-assumed `{ name: 'AlreadyRunning' }`/`OwnerLockError` shape first
        // and reading the real failure (see this task's report for the exact before/after output).
        stage('refuse second supervisor')
        await expect(
          startSupervisor({
            config,
            profile,
            profileDir: join(dir, 'profiles', 'local-dev'),
            profileFile,
            workspaceRoot: dir,
            jobTables: tables,
            processIdentity,
            ...workerSpawnOpts,
          }),
        ).rejects.toBeInstanceOf(DaemonMutationLockError)

        const c = await client(sup.socketPath, stage)
        try {
          const init = await c.call(1, 'initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          })
          expect(init.error).toBeUndefined()
          expect((init.result as { protocolVersion: number }).protocolVersion).toBe(1)

          expect(
            await c.call(29, 'session/new', {
              cwd: dir,
              mcpServers: [],
              _meta: { 'ai.agnes.harness': { sessionKey: artifactSessionId } },
            }),
          ).toMatchObject({ result: { sessionId: artifactSessionId } })
          expect(
            await c.call(30, 'session/load', {
              sessionId: artifactSessionId,
              cwd: dir,
              mcpServers: [],
            }),
          ).toMatchObject({ result: {} })
          expect(await c.call(31, '_agnes/v1/artifact.job.status', { jobId: 'artifact-e2e' })).toMatchObject({
            result: { jobId: 'artifact-e2e', status: 'queued' },
          })

          const made = await c.call(2, 'session/new', { cwd: dir, mcpServers: [] })
          expect(made.error).toBeUndefined()
          const sessionId = (made.result as { sessionId: string }).sessionId
          expect(typeof sessionId).toBe('string')

          expect(await c.call(60, '_agnes/v1/session.runtime', { sessionId })).toMatchObject({
            result: { sessionKey: sessionId, loop: { id: expect.any(String) } },
          })
          const beforeView = await c.call(61, '_agnes/v1/session.view', { sessionId, maxNodes: 20 })
          expect(beforeView).toMatchObject({
            result: { sessionId, readOnly: true, lastSeq: expect.any(Number) },
          })
          expect(await c.call(62, '_agnes/v1/session.view', { sessionId, maxNodes: 20 })).toEqual({
            ...beforeView,
            id: 62,
          })
          expect(ownership.bindNew('foreign-session', 'other-principal')).toBe(true)
          expect(ownership.activateNew('foreign-session', 'other-principal')).toBe(true)
          for (const method of ['session.runtime', 'session.view']) {
            expect(await c.call(63, `_agnes/v1/${method}`, { sessionId: 'foreign-session' })).toMatchObject({
              error: { data: { code: 'CAPABILITY_DENIED' } },
            })
            expect(await c.call(64, `_agnes/v1/${method}`, { sessionId: 'unknown-session' })).toMatchObject({
              error: { data: { code: 'SESSION_NOT_FOUND' } },
            })
          }

          expect(
            await c.call(4, '_agnes/v1/session.setModel', {
              sessionId,
              slot: 'primary',
              route: 'faux',
              model: 'faux-1',
            }),
          ).toMatchObject({ result: { effectiveFromSeq: expect.any(Number) } })

          const participantCredential = {
            kind: 'channel',
            channel: 'example-im',
            accountId: 'account-e2e',
            userId: 'participant-e2e',
            chatId: 'chat-e2e',
            chatType: 'group',
          }
          expect(
            await c.call(40, '_agnes/v1/participant.join', {
              sessionId,
              credential: participantCredential,
            }),
          ).toMatchObject({ result: { seq: expect.any(Number) } })
          expect(await c.call(41, '_agnes/v1/participant.list', { sessionId })).toMatchObject({
            result: { participants: [{ actor: { id: 'participant-e2e' }, surface: 'example-im' }] },
          })
          expect(
            await c.call(42, '_agnes/v1/participant.leave', {
              sessionId,
              credential: participantCredential,
            }),
          ).toMatchObject({ result: { seq: expect.any(Number) } })

          // UI responses use the same handler against a RemoteSession in production. A second
          // connection legitimately starts its own requestSeq counter at 1, so its response must
          // not collide with this connection's idempotency key.
          const uiParams = { sessionId, requestSeq: 1, action: 'accept', data: { choice: 'safe' } }
          const firstUi = await c.call(20, '_agnes/v1/ext.ui.response', uiParams)
          expect(firstUi).toMatchObject({ result: { seq: expect.any(Number) } })
          expect(await c.call(21, '_agnes/v1/ext.ui.response', uiParams)).toMatchObject({
            result: { seq: (firstUi.result as { seq: number }).seq },
          })

          const c2 = await client(sup.socketPath, stage)
          try {
            expect(
              await c2.call(1, 'initialize', {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              }),
            ).toMatchObject({ result: { protocolVersion: 1 } })
            const otherUi = await c2.call(2, '_agnes/v1/ext.ui.response', {
              ...uiParams,
              action: 'decline',
            })
            expect(otherUi).toMatchObject({ result: { seq: expect.any(Number) } })
            expect((otherUi.result as { seq: number }).seq).not.toBe((firstUi.result as { seq: number }).seq)

            const [queuedA, queuedB] = await Promise.all([
              c.call(50, '_agnes/v1/submit', {
                clientId: 'dual-client-one',
                kind: 'followUp',
                commandId: 'dual-client-a',
                generation: 1,
                payload: { sessionId, content: [{ type: 'text', text: 'from client one' }] },
              }),
              c2.call(50, '_agnes/v1/submit', {
                clientId: 'dual-client-two',
                kind: 'followUp',
                commandId: 'dual-client-b',
                generation: 1,
                payload: { sessionId, content: [{ type: 'text', text: 'from client two' }] },
              }),
            ])
            expect(queuedA).toMatchObject({ result: { seq: expect.any(Number), replayed: false } })
            expect(queuedB).toMatchObject({ result: { seq: expect.any(Number), replayed: false } })
            expect((queuedA.result as { seq: number }).seq).not.toBe((queuedB.result as { seq: number }).seq)
            // Accepted follow-ups now execute without a new prompt, including through a real worker.
            await vi.waitFor(
              async () => {
                const projected = await c.call(51, '_agnes/v1/session.projectUI', { sessionId })
                expect(projected.error).toBeUndefined()
                const timeline = projected.result as { opState: unknown; turns: unknown[]; nodes: unknown[] }
                expect(timeline.opState).toBeNull()
                expect(timeline.turns).toHaveLength(2)
                expect(JSON.stringify(timeline.nodes)).toContain('from client one')
                expect(JSON.stringify(timeline.nodes)).toContain('from client two')
              },
              { timeout: 10_000 },
            )
          } finally {
            c2.socket.end()
          }

          const enqueued = await c.call(3, '_agnes/v1/jobs.enqueue', {
            idempotencyKey: 'supervisor-e2e-job',
            sessionKey: sessionId,
            payload: { prompt: 'later' },
            schedule: { kind: 'at', at: Date.now() + 60_000 },
          })
          expect(enqueued).toMatchObject({ result: { jobId: 'supervisor-e2e-job' } })
          const polled = await c.call(4, '_agnes/v1/jobs.poll', { jobId: 'supervisor-e2e-job' })
          expect(polled).toMatchObject({ result: { status: 'waiting', attempts: 0 } })
          expect(await c.call(5, '_agnes/v1/jobs.cancel', { jobId: 'supervisor-e2e-job' })).toMatchObject({
            result: {},
          })

          // The follow-up runner can still hold the session after the final turn is projected.
          const res = await vi.waitFor(
            async () => {
              const reply = await c.call(6, 'session/prompt', {
                sessionId,
                prompt: [{ type: 'text', text: 'hi' }],
              })
              expect((reply.error as { message: string } | undefined)?.message).not.toBe('SESSION_BUSY')
              return reply
            },
            { timeout: 10_000 },
          )
          expect(res.error).toBeUndefined()
          expect((res.result as { stopReason: string }).stopReason).toBe('end_turn')
        } finally {
          c.socket.end()
        }
      } finally {
        stage('close supervisor')
        await sup.close()
        await expect(sup.reclaimNow()).resolves.toEqual([])
        stage('close SQLite tables')
        await tables.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

it('restores one attached SDK session after its worker is replaced', async () => {
  const stage = testStages('attached worker replacement fixture')
  stage('start supervisor')
  const dir = mkdtempSync(join(tmpdir(), 'agnes-idle-restore-e2e-'))
  const profile = buildProfile(dir)
  const profileFile = join(dir, 'profile.json')
  writeFileSync(profileFile, JSON.stringify(profile))
  const config = buildConfigFor(dir)
  const tables = sqliteTables(join(dir, 'daemon.sqlite'))
  const sup = await startSupervisor({
    config,
    profile,
    profileDir: join(dir, 'profiles', 'local-dev'),
    profileFile,
    workspaceRoot: dir,
    jobTables: tables,
    processIdentity,
    ...workerSpawnOpts,
  })
  const sdk = createClient({
    journal: memoryJournal(),
    transport: localSdkTransport(sup.socketPath),
  })
  try {
    stage('session/new')
    const session = await sdk.session.new({ cwd: dir })
    stage('session/attach')
    await session.attach({ filter: { preview: true } })
    const seen: Array<{ seq: number; type: string }> = []
    let turnEnds = 0
    let firstEnded!: () => void
    let secondEnded!: () => void
    const firstEnd = new Promise<void>((resolve) => {
      firstEnded = resolve
    })
    const secondEnd = new Promise<void>((resolve) => {
      secondEnded = resolve
    })
    const collect = (async () => {
      for await (const event of session.events({ preview: true })) {
        seen.push({ seq: event.seq, type: event.type })
        if (event.type !== 'turn/end') continue
        turnEnds++
        if (turnEnds === 1) firstEnded()
        if (turnEnds === 2) {
          secondEnded()
          break
        }
      }
    })()

    stage('first prompt')
    await expect(session.prompt('before idle')).resolves.toMatchObject({ reason: 'completed' })
    stage('first turn/end event')
    await firstEnd
    stage('first UI projection')
    const firstTimeline = await session.projectUI()
    const firstMax = Math.max(...seen.map((event) => event.seq))
    const firstCount = seen.length

    // '@shared' is kept up from daemon start (P1) and is exempt from idle eviction, so the
    // worker replacement this test exercises is forced directly rather than through evictIdleNow.
    stage('retire shared worker')
    expect(sup.retireSharedWorkerNow()).toBe(true)
    // No settling sleep: this prompt lands on the exact retirement boundary. WorkerLink.close()
    // must synchronously remove the old registry entry so SDK receives the recoverable not-found,
    // not an opaque command failure against a half-closed socket.
    stage('replacement prompt')
    await expect(session.prompt('after idle')).resolves.toMatchObject({ reason: 'completed' })
    stage('second turn/end event')
    await secondEnd
    stage('finish event iterator')
    await collect

    expect(turnEnds).toBe(2)
    expect(new Set(seen.map((event) => event.seq)).size).toBe(seen.length)
    expect(seen.slice(firstCount).every((event) => event.seq > firstMax)).toBe(true)
    stage('incremental UI projection')
    const incremental = await session.projectUIPatch(firstTimeline.upto)
    expect(incremental.kind).toBe('patch')
    if (incremental.kind !== 'patch') throw new Error('expected worker-backed projection patch')
    expect(incremental.patch.from).toBe(firstTimeline.upto)
    expect(incremental.patch.upto).toBeGreaterThan(firstTimeline.upto)
    expect(incremental.patch.changes.length).toBeGreaterThan(0)
    stage('complete UI projection')
    const timeline = await session.projectUI()
    const rendered = JSON.stringify(timeline.nodes)
    expect(rendered.match(/before idle/g)).toHaveLength(1)
    expect(rendered.match(/after idle/g)).toHaveLength(1)
  } finally {
    stage('close SDK')
    await sdk.close()
    stage('close supervisor')
    await sup.close()
    stage('close SQLite tables')
    await tables.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

// One supervisor with both a unix and a local-Web ws listener serves every check here: Computer Use
// status without a trusted package source, surfaces.mounts registered on unix only, a worker-backed
// session over the local Web bearer and exact origin, and the activation barrier on RPC admission.
//
// surfaces.mounts used to be registered on every transport, including ws, even though its only
// production consumer (`packages/cli/launch/surface-mounts.ts`'s `fetchSurfaceMountLookup`) always
// connects over unix, like its siblings `registerPackageAdmin`/`registerResourceControl` restrict
// themselves off ws. Over ws it must be genuinely unregistered, not merely unauthorized.
it('serves Computer Use status, unix-only mounts, a local Web session and the activation barrier', async () => {
  // Short prefix deliberately: on macOS the Unix domain socket path (this dir + '/daemon/agnesd.sock')
  // must stay under sun_path's ~104-byte limit alongside an already-long `tmpdir()`.
  const dir = mkdtempSync(join(tmpdir(), 'agnes-local-web-'))
  writeFileSync(join(dir, 'fixture-read.txt'), 'synthetic workspace')
  const profile = buildProfile(dir)
  const profileFile = join(dir, 'profile.json')
  writeFileSync(profileFile, JSON.stringify(profile))
  const tables = sqliteTables()
  const config = {
    ...buildConfigFor(dir),
    localWeb: { addr: '127.0.0.1:0', origin: 'http://127.0.0.1:4177' },
  }
  const sup = await startSupervisor({
    config,
    profile,
    profileDir: join(dir, 'profiles', 'local-dev'),
    profileFile,
    workspaceRoot: dir,
    jobTables: tables,
    processIdentity,
    ...workerSpawnOpts,
  })
  if (!sup.ws) throw new Error('missing Web listener')
  const rpc = await client(sup.socketPath)
  const unixClient = createClient({ journal: memoryJournal(), transport: localSdkTransport(sup.socketPath) })
  const wsClient = createClient({
    journal: memoryJournal(),
    auth: { kind: 'local' },
    transportFactories: {
      ws: (option) =>
        wsTransport({ ...option, url: sup.ws?.url ?? '', headers: { Origin: config.localWeb.origin } }),
    },
    transport: {
      kind: 'ws',
      url: sup.ws.url,
      protocols: ['agnes-v1', `agnes-bearer.${sup.ws.token}`],
    },
  })
  try {
    // No trusted source is configured, so locked-package mutation readiness stays unknown.
    const unixInitialize = await rpc.call(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      _meta: { 'ai.agnes.harness': { clientId: 'mutation-status-unknown' } },
    })
    expect(unixInitialize).toHaveProperty(
      ['result', 'agentCapabilities', '_meta', META_KEY, 'workspaceReadOnAttach'],
      true,
    )
    const status = await rpc.call(2, '_agnes/v1/computerUse.status', {})
    expect(status).toMatchObject({ result: { status: 'blocked' } })
    expect(status).not.toHaveProperty('result.lockedPackageMutations')

    await unixClient.initialize()
    await expect(unixClient.surfaces.mounts()).resolves.toEqual({ mounts: [] })

    const initial = await wsClient.initialize()
    const harness = ['capabilities', '_meta', META_KEY]
    expect(initial).toHaveProperty([...harness, 'workspaceReadOnAttach'], true)
    expect(initial).not.toHaveProperty([...harness, 'workspaceListBatch'])
    await expect(wsClient.surfaces.mounts()).rejects.toMatchObject({
      rpc: { message: 'METHOD_NOT_FOUND', data: { code: 'NOT_REGISTERED' } },
    })

    const session = await wsClient.session.new({ cwd: dir })
    expect(session.id).toBeTruthy()
    const sessionIdForReads = session.id
    await expect(
      wsClient.request('_agnes/v1/session.attach', { sessionId: sessionIdForReads }),
    ).resolves.not.toHaveProperty('workspaceReadOnAttach')
    const attachment = await wsClient.request('_agnes/v1/session.attach', {
      sessionId: sessionIdForReads,
      workspaceReadOnAttach: true,
    })
    expect(attachment.workspaceReadOnAttach).toEqual({
      workspaceListBatch: true,
      workspaceReadIfChanged: true,
      workspaceChangeSummary: true,
    })
    await expect(
      rpc.call(13, '_agnes/v1/session.attach', { sessionId: sessionIdForReads, workspaceReadOnAttach: true }),
    ).resolves.toHaveProperty('result.workspaceReadOnAttach', attachment.workspaceReadOnAttach)
    await expect(
      wsClient.request('_agnes/v1/session.workspace.listBatch', {
        sessionId: sessionIdForReads,
        items: [{ path: '', requestId: 'initial-directory' }],
      }),
    ).resolves.toHaveProperty('items.0.result.path', '')
    await expect(
      wsClient.request('_agnes/v1/session.workspace.readIfChanged', {
        sessionId: sessionIdForReads,
        path: 'fixture-read.txt',
        revision: '0'.repeat(64),
      }),
    ).resolves.toMatchObject({ unchanged: false, file: { text: 'synthetic workspace' } })
    await expect(
      wsClient.request('_agnes/v1/session.workspace.changeSummary', {
        sessionId: sessionIdForReads,
        mode: 'count',
      }),
    ).resolves.toMatchObject({ mode: 'count', count: 0 })
    const result = await session.prompt('hello')
    expect(result).toMatchObject({ stopReason: 'end_turn', reason: 'completed' })
    expect((await wsClient.session.list({ limit: 10 })).items.map((x) => x.sessionId)).toContain(session.id)

    // The Web session holds this workspace's default key, so the barrier session names its own.
    const made = await rpc.call(3, 'session/new', {
      cwd: dir,
      mcpServers: [],
      _meta: { 'ai.agnes.harness': { sessionKey: 'agnes:local:default:daemon:dm:activation-barrier' } },
    })
    const sessionId = (made.result as { sessionId: string }).sessionId
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const activation = sup.activationBarrier.quiesce('supervisor-activation', () => held)
    const refused = await rpc.call(4, 'session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'must not cross cutover' }],
    })
    expect(refused).toMatchObject({
      error: {
        code: -32001,
        data: { reason: 'activation-in-progress', operationId: 'supervisor-activation' },
      },
    })
    release()
    await activation
  } finally {
    rpc.socket.end()
    await unixClient.close()
    await wsClient.close()
    await sup.close()
    await tables.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

describe('agnesd supervisor: ACP subscriptions follow the connection', () => {
  async function supervisorFor(dir: string, audit?: (record: unknown) => void) {
    const profile = buildProfile(dir)
    const profileFile = join(dir, 'profile.json')
    writeFileSync(profileFile, JSON.stringify(profile))
    const tables = sqliteTables(join(dir, 'daemon.sqlite'))
    const sup = await startSupervisor({
      config: buildConfigFor(dir),
      profile,
      profileDir: join(dir, 'profiles', 'local-dev'),
      profileFile,
      workspaceRoot: dir,
      jobTables: tables,
      processIdentity,
      ...(audit ? { audit } : {}),
      ...workerSpawnOpts,
    })
    return { sup, tables }
  }
  const initialize = {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
  }
  it('shows and removes durable queued input through a real worker and immediately sends a selected item once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-queue-now-'))
    process.env.AGNES_FAKE_WORKER_QUEUE = '1'
    const { sup, tables } = await supervisorFor(dir).finally(() => {
      delete process.env.AGNES_FAKE_WORKER_QUEUE
    })
    const sdk = createClient({
      transport: localSdkTransport(sup.socketPath),
      journal: memoryJournal('queue-client'),
    })
    try {
      const session = await sdk.session.new({ cwd: dir })
      const active = session.prompt('queue-A')
      void active.catch(() => undefined)
      await vi.waitFor(async () => expect((await session.projectUI()).opState?.phase).toBe('inference'), {
        timeout: 10_000,
      })
      const cut = (await session.projectUIOpening({ surface: 'web' })).timeline.upto
      for (const input of ['queue-B', 'queue-C', 'queue-remove', 'queue-D']) await session.followUp(input)
      const queue = (await session.projectUI()).pendingInputs ?? []
      expect(queue.map((item) => item.preview)).toEqual(['queue-B', 'queue-C', 'queue-remove', 'queue-D'])
      expect(await session.projectUIPatch(cut, undefined, { surface: 'web' })).toMatchObject({
        kind: 'patch',
        patch: { pendingInputs: queue },
      })
      expect((await session.projectUIOpening({ surface: 'web' })).timeline.pendingInputs).toEqual(queue)
      const removed = queue.find((item) => item.preview === 'queue-remove')
      if (!removed) throw new Error('missing input to remove')
      const beforeRemoval = (await session.projectUI()).upto
      await session.removeQueued(removed.itemId, { commandId: 'remove-input' })
      expect((await session.projectUI()).opState?.phase).toBe('inference')
      expect((await session.projectUI()).pendingInputs).toEqual(
        queue.filter((item) => item.itemId !== removed.itemId),
      )
      expect(await session.projectUIPatch(beforeRemoval, undefined, { surface: 'web' })).toMatchObject({
        kind: 'patch',
        patch: { pendingInputs: queue.filter((item) => item.itemId !== removed.itemId) },
      })
      await session.removeQueued(removed.itemId, { commandId: 'remove-input' })
      await expect(
        session.removeQueued(removed.itemId, { commandId: 'stale-removal' }),
      ).rejects.toMatchObject({ data: { code: 'QUEUED_INPUT_GONE' } })
      const selected = queue.find((item) => item.preview === 'queue-C')
      if (!selected) throw new Error('missing selected input')
      await session.sendNow(selected.itemId, { commandId: 'send-C' })
      await expect(active).resolves.toMatchObject({ reason: 'interrupted' })
      await vi.waitFor(
        async () => {
          const timeline = await session.projectUI()
          expect(timeline.opState).toBeNull()
          expect(timeline.pendingInputs).toEqual([])
          expect(timeline.nodes.filter((node) => node.kind === 'user').map((node) => node.content)).toEqual(
            ['queue-A', 'queue-C', 'queue-B', 'queue-D'].map((text) => [{ type: 'text', text }]),
          )
        },
        { timeout: 10_000 },
      )
      await session.sendNow(selected.itemId, { commandId: 'send-C' })
      expect((await session.projectUI()).turns).toHaveLength(4)
    } finally {
      await sdk.close()
      await sup.close()
      await tables.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
  type Update = {
    method?: string
    params?: { sessionId?: string; _meta?: Record<string, { eventSequence: number }> }
  }

  it('streams the answer through a worker as previews without auditing or logging its text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-preview-sentinel-'))
    const sentinel = `sentinel-${Math.random().toString(36).slice(2)}`
    process.env.AGNES_FAKE_WORKER_TEXT = sentinel
    const audited: unknown[] = []
    const { sup, tables } = await supervisorFor(dir, (record) => audited.push(record)).finally(() => {
      delete process.env.AGNES_FAKE_WORKER_TEXT
    })
    const c = await client(sup.socketPath)
    try {
      expect((await c.call(1, 'initialize', initialize)).error).toBeUndefined()
      const made = await c.call(2, 'session/new', { cwd: dir, mcpServers: [] })
      const sessionId = (made.result as { sessionId: string }).sessionId
      expect(
        (await c.call(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })).error,
      ).toBeUndefined()
      const said = (c.seen as Update[])
        .filter((m) => m.method === 'session/update' && m.params?.sessionId === sessionId)
        .map(
          (m) => m.params as unknown as { update?: { sessionUpdate?: string; content?: { text?: string } } },
        )
        .filter((p) => p.update?.sessionUpdate === 'agent_message_chunk')
        .map((p) => p.update?.content?.text ?? '')
        .join('')
      expect(said).toBe(sentinel)
      // Worker log frames reach the daemon audit as worker.log; whatever was audited on this turn,
      // none of it carries the streamed text.
      expect(JSON.stringify(audited)).not.toContain(sentinel)
    } finally {
      c.socket.destroy()
      await sup.close()
      await tables.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('answers a side question from the conversation through the worker that owns the session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-btw-'))
    const { sup, tables } = await supervisorFor(dir)
    const c = await client(sup.socketPath)
    try {
      const init = await c.call(1, 'initialize', initialize)
      expect(init.error).toBeUndefined()
      expect(init.result).toMatchObject({
        agentCapabilities: { _meta: { 'ai.agnes.harness': { sessionBtw: true } } },
      })
      const made = await c.call(2, 'session/new', { cwd: dir, mcpServers: [] })
      const sessionId = (made.result as { sessionId: string }).sessionId
      expect(
        (await c.call(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })).error,
      ).toBeUndefined()
      const answer = await c.call(4, '_agnes/v1/session.btw', { sessionId, question: 'what happened?' })
      expect(answer.error).toBeUndefined()
      expect(answer.result).toMatchObject({ text: 'hello world', model: 'faux-1' })
      const acp = await c.call(5, '_agnes/session/btw', { sessionId, question: 'what changed?' })
      expect(acp.error).toBeUndefined()
      expect(acp.result).toMatchObject({ text: 'hello world', model: 'faux-1' })
    } finally {
      c.socket.destroy()
      await sup.close()
      await tables.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('answers voice.status without a session and greys voice out with no voice account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-voice-status-'))
    const { sup, tables } = await supervisorFor(dir)
    const c = await client(sup.socketPath)
    try {
      expect((await c.call(1, 'initialize', initialize)).error).toBeUndefined()
      const status = await c.call(2, '_agnes/v1/voice.status', {})
      expect(status.error).toBeUndefined()
      expect(status.result).toEqual({
        transcribe: 'unconfigured',
        speech: 'unconfigured',
        reason: 'no-account',
        settings: DEFAULT_VOICE_SETTINGS,
      })
    } finally {
      c.socket.destroy()
      await sup.close()
      await tables.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('pushes each event once to a connection that loads and prompts the same session repeatedly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-feed-once-'))
    process.env.AGNES_FAKE_WORKER_TURNS = '5'
    const { sup, tables } = await supervisorFor(dir).finally(() => {
      delete process.env.AGNES_FAKE_WORKER_TURNS
    })
    const c = await client(sup.socketPath)
    try {
      expect((await c.call(1, 'initialize', initialize)).error).toBeUndefined()
      const made = await c.call(2, 'session/new', { cwd: dir, mcpServers: [] })
      const sessionId = (made.result as { sessionId: string }).sessionId
      for (const id of [3, 4])
        expect(await c.call(id, 'session/load', { sessionId, cwd: dir, mcpServers: [] })).toMatchObject({
          result: {},
        })
      const afterLoads = c.seen.length
      for (let id = 10; id < 15; id++) {
        const started = Date.now()
        const out = await c.call(id, 'session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: `p${id}` }],
        })
        expect(out.error).toBeUndefined()
        // The response waits for this connection's feed to see the turn's last row; hitting the
        // quiescence ceiling means the feed it waited on was not the one being pushed to.
        expect(Date.now() - started).toBeLessThan(2_000)
      }
      const updates = (c.seen.slice(afterLoads) as Update[]).filter(
        (m) => m.method === 'session/update' && m.params?.sessionId === sessionId,
      )
      // Streamed text rides as previews, which are not rows and carry no harness _meta.
      const live = updates
        .map((m) => m.params?._meta?.['ai.agnes.harness']?.eventSequence)
        .filter((seq) => seq !== undefined)
      expect(live.length).toBeGreaterThan(0)
      expect(new Set(live).size).toBe(live.length)
      // Each answer reaches the client exactly once, however it was split between previews and the
      // part the durable message had to add.
      const said = updates
        .map(
          (m) => m.params as unknown as { update?: { sessionUpdate?: string; content?: { text?: string } } },
        )
        .filter((p) => p.update?.sessionUpdate === 'agent_message_chunk')
        .map((p) => p.update?.content?.text ?? '')
        .join('')
      expect(said).toBe('hello world'.repeat(5))
    } finally {
      c.socket.destroy()
      await sup.close()
      await tables.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('stops keeping a session alive across a worker replacement once its only connection closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-feed-close-'))
    const { sup, tables } = await supervisorFor(dir)
    const a = await client(sup.socketPath)
    const b = await client(sup.socketPath)
    try {
      expect((await a.call(1, 'initialize', initialize)).error).toBeUndefined()
      expect((await b.call(1, 'initialize', initialize)).error).toBeUndefined()
      // Two sessions in one workspace need their own keys; the default key is per workspace.
      const open = async (c: typeof a, sessionKey: string) =>
        (
          (
            await c.call(2, 'session/new', {
              cwd: dir,
              mcpServers: [],
              _meta: { 'ai.agnes.harness': { sessionKey } },
            })
          ).result as { sessionId: string }
        ).sessionId
      const dropped = await open(a, 'agnes:local:default:daemon:dm:feed-dropped')
      const watched = await open(b, 'agnes:local:default:daemon:dm:feed-watched')
      expect(dropped).not.toBe(watched)
      const closed = new Promise((resolve) => a.socket.once('close', resolve))
      a.socket.end()
      await closed
      let id = 10
      const setMode = (sessionId: string) =>
        b.call(id++, 'session/set_mode', { sessionId, modeId: 'standard' })
      const pollUntil = async (check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs
        for (;;) {
          if (await check()) return true
          if (Date.now() > deadline) return false
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      const isOpen = async (sessionId: string) => (await setMode(sessionId)).error === undefined
      // Nothing reports when the daemon has handled the close, so rather than guess a delay, replace
      // the worker until a replacement no longer brings the dropped session back. With the closed
      // connection's subscriptions released that is the first or second round; without, never.
      for (let round = 0; ; round++) {
        expect(round, 'the dropped session kept being reopened').toBeLessThan(3)
        expect(sup.retireSharedWorkerNow()).toBe(true)
        // The session a live connection still watches is reopened by the registry on its own.
        expect(await pollUntil(() => isOpen(watched), 30_000)).toBe(true)
        // Both recoveries would start at the same crash, so the dropped one would land alongside.
        if (!(await pollUntil(() => isOpen(dropped), 5_000))) break
      }
      expect(JSON.stringify((await setMode(dropped)).error ?? null)).toContain('SESSION_NOT_FOUND')
    } finally {
      a.socket.destroy()
      b.socket.destroy()
      await sup.close()
      await tables.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 150_000)
})

it.each(['session', 'worker'])(
  'withdraws a real cross-process permission when the %s stops; late allow cannot dispatch',
  async (way) => {
    vi.stubEnv('AGNES_FAKE_WORKER_PERMISSION', '1')
    const dir = mkdtempSync(join(tmpdir(), 'agh-stop-'))
    const profile = buildProfile(dir)
    const profileFile = join(dir, 'profile.json')
    writeFileSync(profileFile, JSON.stringify(profile))
    const tables = sqliteTables()
    const sup = await startSupervisor({
      config: buildConfigFor(dir),
      profile,
      profileDir: join(dir, 'profiles', 'local-dev'),
      profileFile,
      workspaceRoot: dir,
      jobTables: tables,
      processIdentity,
      ...workerSpawnOpts,
    })
    const sdk = createClient({ journal: memoryJournal(), transport: localSdkTransport(sup.socketPath) })
    try {
      const session = await sdk.session.new({ cwd: dir })
      let promptSignal: AbortSignal | undefined
      let late!: (answer: { verdict: 'allowed-once' }) => void
      session.onPermissionRequest((_request, { signal }) => {
        promptSignal = signal
        return new Promise((resolve) => {
          late = resolve
        })
      })
      const running = session.prompt('review').catch((error) => error)
      await vi.waitFor(() => expect(promptSignal).toBeDefined(), { timeout: 15_000 })
      if (way === 'session') await session.cancel()
      else expect(sup.retireSharedWorkerNow()).toBe(true)
      await vi.waitFor(() => expect(promptSignal?.aborted).toBe(true))
      late({ verdict: 'allowed-once' })
      await running
      expect(existsSync(join(dir, 'permission-dispatched'))).toBe(false)
      {
        if (way === 'worker') await sdk.session.load(session.id)
        const timeline = await session.projectUI()
        expect(timeline.nodes.filter((node) => node.kind === 'approval')).toEqual([
          expect.objectContaining({
            state: 'expired',
            decision: expect.objectContaining({ verdict: 'stopped' }),
          }),
        ])
      }
    } finally {
      await sdk.close()
      await sup.close()
      await tables.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  30_000,
)

function approvalSupervisorFixture(dir: string, faults?: { pendingTtlMs: number | undefined }) {
  writeFileSync(join(dir, 'profile.json'), JSON.stringify(buildProfile(dir)))
  writeFileSync(join(dir, 'daemon-config.json'), JSON.stringify(buildConfigFor(dir)))
  return async () => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./fixtures/controlled-supervisor-entry.ts', import.meta.url)),
        dir,
      ],
      {
        env: {
          PATH: process.env.PATH,
          TMPDIR: tmpdir(),
          AGH_HOME: dir,
          AGNES_PROFILE: 'local-dev',
          AGNES_FAKE_WORKER_PERMISSION: '1',
          AGNES_FAKE_WORKER_RECOVERY: '1',
          AGNES_FAKE_WORKER_TURNS: '4',
          ...(faults ? { AGNES_FAKE_WORKER_PERMISSION_RUN_FAULTS: '1' } : {}),
          ...(faults?.pendingTtlMs
            ? { AGNES_FAKE_WORKER_PERMISSION_PENDING_TTL_MS: String(faults.pendingTtlMs) }
            : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    )
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    let stdout = '',
      stderr = ''
    let transport: Awaited<ReturnType<typeof childDaemonTransport>>
    child.stdout?.on('data', (data) => {
      stdout += String(data)
    })
    child.stderr?.on('data', (data) => {
      stderr += String(data)
    })
    try {
      await vi.waitFor(
        () => {
          if (child.exitCode !== null || child.signalCode !== null) throw new Error(stderr)
          expect(stdout).toContain('READY_SOCKET ')
        },
        { timeout: 20000, interval: 100 },
      )
      transport = await childDaemonTransport(dir, child.pid)
    } catch (error) {
      child.kill('SIGKILL')
      await exited
      throw error
    }
    return {
      transport,
      diagnostics: () => stderr,
      async crash() {
        child.kill('SIGKILL')
        await exited
      },
      async close() {
        if (child.exitCode !== null || child.signalCode !== null) return
        try {
          if (process.platform === 'win32') child.send('test:close')
          else child.kill('SIGTERM')
          await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 20000, interval: 100 })
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          await exited
        }
      },
    }
  }
}

it('retains the original request across worker and daemon crashes, then consumes once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-decision-cold-'))
  const recoveryWait = { timeout: 50_000, interval: 500 }
  const open = approvalSupervisorFixture(dir)
  let sup = await open()
  let sdk = createClient({ journal: memoryJournal(), transport: sup.transport })
  try {
    const session = await sdk.session.new({ cwd: dir })
    expect(await session.prompt('review exact call')).toMatchObject({ reason: 'parked' })
    const [original] = (await sdk.approval.list(session.id)).decisions
    expect(original).toMatchObject({
      revision: 1,
      result: null,
      consumption: null,
      request: { spec: { subject: { call: { name: 'permission_probe' } } } },
    })
    expect(existsSync(join(dir, 'permission-dispatched'))).toBe(false)
    const pid = Number(readFileSync(join(dir, 'fixture-worker-pid'), 'utf8'))
    expect(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid).toBe(true)
    process.kill(pid, 'SIGKILL')
    // The existing writer lease must lapse; a killed process cannot voluntarily release it.
    await vi.waitFor(async () => {
      expect((await sdk.approval.list(session.id)).decisions).toEqual([original])
      expect(Number(readFileSync(join(dir, 'fixture-worker-pid'), 'utf8'))).not.toBe(pid)
    }, recoveryWait)
    await sdk.close()
    const remainingWorker = Number(readFileSync(join(dir, 'fixture-worker-pid'), 'utf8'))
    const remainingIdentity = await defaultProcessIdentity(remainingWorker)
    expect(remainingIdentity.state).toBe('alive')
    await sup.crash()
    // Losing the supervisor closes the worker's authority channel and shuts that generation down.
    // Observe its identity instead of signalling a PID that may already have exited or been reused.
    await vi.waitFor(async () => {
      const current = await defaultProcessIdentity(remainingWorker)
      expect(current.state).not.toBe('unknown')
      expect(current).not.toEqual(remainingIdentity)
    }, recoveryWait)
    sup = await open()
    sdk = createClient({ journal: memoryJournal(), transport: sup.transport })
    await vi.waitFor(
      async () => expect((await sdk.approval.list(session.id)).decisions).toEqual([original]),
      recoveryWait,
    )
    expect(original?.handle.sessionId).toBe(session.id)
    const command = {
      id: original!.handle.id,
      sessionId: session.id,
      revision: original!.revision,
      commandId: 'cold-human-answer',
      response: { option: 'allowed-once', value: null },
    }
    const receipt = await sdk.approval.decide(command)
    try {
      await vi.waitFor(() => expect(readFileSync(join(dir, 'permission-dispatched'), 'utf8')).toBe('yes\n'), {
        timeout: 15_000,
      })
    } catch (error) {
      const projection = await sdk.call('_agnes/v1/session.projectUI', { sessionId: session.id })
      throw new Error(`cold execution: ${JSON.stringify(projection)} ${sup.diagnostics()}`, { cause: error })
    }
    await expect(sdk.approval.decide(command)).resolves.toEqual(receipt)
    await expect(sdk.approval.decide({ ...command, commandId: 'second-answer' })).rejects.toMatchObject({
      data: { code: 'APPROVAL_REJECTED' },
    })
    const resumed = await sdk.session.load(session.id, { cwd: dir })
    const rows = await approvalHistory(resumed)
    expect(rows.filter((row) => row.type === 'tool/call')).toHaveLength(1)
    const consumed = rows.find(
      (row) => row.type === 'decision/state' && (row.data as { consumption?: unknown }).consumption,
    )
    expect(consumed).toBeDefined()
    expect(readFileSync(join(dir, 'permission-dispatched'), 'utf8')).toBe('yes\n')
  } finally {
    await sdk.close()
    await sup.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 160_000)

const approvalRunWait = { timeout: 45_000, interval: 200 }
const parkedApprovalRun = ['worker-run', 'core-entry', 'core-return:parked']
const failedApprovalRun = ['worker-run', 'failed-before-core']
const completedApprovalRun = ['worker-run', 'core-entry', 'core-return:completed']
const approvalRejected = { data: { code: 'APPROVAL_REJECTED' } }

async function observeApprovalWorkerExit(dir: string) {
  const pid = Number(readFileSync(join(dir, 'fixture-worker-pid'), 'utf8'))
  const original = await defaultProcessIdentity(pid)
  expect(original.state).toBe('alive')
  return () =>
    vi.waitFor(async () => {
      const current = await defaultProcessIdentity(pid)
      expect(current.state).not.toBe('unknown')
      expect(current).not.toEqual(original)
    }, approvalRunWait)
}

async function approvalHistory(session: Session) {
  const { generation, upto } = await session.projectUI()
  const rows: LedgerEvent[] = []
  for await (const row of session.events({ cursor: { fromSeq: 0, generation } })) {
    rows.push(row)
    if (row.seq >= upto) break
  }
  return rows
}

async function approvalRunFaultFixture(dir: string, pendingTtlMs?: number) {
  const open = approvalSupervisorFixture(dir, { pendingTtlMs })
  let supervisor = await open()
  const connectApprovalClient = () =>
    createClient({ journal: memoryJournal(), transport: supervisor.transport })
  let sdk = connectApprovalClient()
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n') : [])
  return {
    dir,
    get sdk() {
      return sdk
    },
    fault(
      sessionId: string,
      mode: 'crash-before-core' | 'fail-once' | 'fail-always' | 'hold-before-core' | 'lose-reply' | null,
    ) {
      const file = join(dir, `permission-run-fault-${encodeURIComponent(sessionId)}`)
      if (mode === null) rmSync(file, { force: true })
      else writeFileSync(file, mode)
    },
    runs(sessionId: string) {
      return lines(join(dir, `permission-runs-${encodeURIComponent(sessionId)}`))
    },
    effects() {
      return lines(join(dir, 'permission-dispatched'))
    },
    async waitForFailedRuns(count: number) {
      await vi.waitFor(
        () => expect(supervisor.diagnostics().match(/'run-outcome-unknown'/g) ?? []).toHaveLength(count),
        approvalRunWait,
      )
    },
    async restart() {
      await sdk.close()
      await supervisor.close()
      supervisor = await open()
      sdk = connectApprovalClient()
    },
    async close() {
      try {
        await sdk.close()
      } finally {
        await supervisor.close()
      }
    },
  }
}

async function withApprovalRunFaults(
  test: (fixture: Awaited<ReturnType<typeof approvalRunFaultFixture>>) => Promise<void>,
  pendingTtlMs?: number,
) {
  const dir = mkdtempSync(join(tmpdir(), 'agh-decision-run-'))
  try {
    const fixture = await approvalRunFaultFixture(dir, pendingTtlMs)
    try {
      await test(fixture)
    } finally {
      await fixture.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function parkApproval(
  fixture: Awaited<ReturnType<typeof approvalRunFaultFixture>>,
  option: 'allowed-once' | 'rejected' = 'allowed-once',
) {
  const session = await fixture.sdk.session.new({ cwd: fixture.dir })
  expect(await session.prompt('review the probe call')).toMatchObject({ reason: 'parked' })
  const { decisions } = await fixture.sdk.approval.list(session.id)
  expect(decisions).toMatchObject([
    {
      revision: 1,
      result: null,
      consumption: null,
      request: { spec: { subject: { call: { name: 'permission_probe' } } } },
    },
  ])
  expect(fixture.runs(session.id)).toEqual(parkedApprovalRun)
  const [decision] = decisions
  if (!decision) throw new Error('permission probe did not create a decision')
  const command: ApprovalDecideParams = {
    id: decision.handle.id,
    sessionId: session.id,
    revision: decision.revision,
    commandId: 'fixture-human-answer',
    response: { option, value: null },
  }
  return { session, command }
}

async function expectConsumedApproval(
  fixture: Awaited<ReturnType<typeof approvalRunFaultFixture>>,
  sessionId: string,
  option: 'allowed-once' | 'rejected',
) {
  await vi.waitFor(
    async () => expect(await fixture.sdk.approval.list(sessionId)).toEqual({ decisions: [] }),
    approvalRunWait,
  )
  const session = await fixture.sdk.session.load(sessionId, { cwd: fixture.dir })
  const rows = await approvalHistory(session)
  expect(rows.filter((row) => row.type === 'decision/state').at(-1)?.data).toMatchObject({
    result: { reason: 'answered', response: { option } },
    consumption: expect.any(Object),
    invalidation: null,
  })
  if (option === 'allowed-once') expect(rows.filter((row) => row.type === 'tool/call')).toHaveLength(1)
}

it('retries a saved approval only on explicit concurrent resubmission after a worker crashes before Core', async () => {
  await withApprovalRunFaults(async (fixture) => {
    const { session, command } = await parkApproval(fixture)
    const { sdk } = fixture
    const waitForWorkerExit = await observeApprovalWorkerExit(fixture.dir)
    fixture.fault(session.id, 'crash-before-core')
    const receipt = await sdk.approval.decide(command)
    await waitForWorkerExit()
    const failedRuns = [...parkedApprovalRun, ...failedApprovalRun]
    await vi.waitFor(async () => {
      const { decisions } = await sdk.approval.list(session.id)
      expect(decisions).toMatchObject([
        {
          revision: receipt.revision,
          answerCommand: receipt,
          result: { reason: 'answered', response: command.response },
          consumption: null,
          invalidation: null,
        },
      ])
    }, approvalRunWait)
    const other = await sdk.session.new({ cwd: fixture.dir, sessionKey: 'agnes:test:other-approval-session' })
    expect(other.id).not.toBe(session.id)
    await expect(sdk.approval.decide({ ...command, sessionId: other.id })).rejects.toMatchObject(
      approvalRejected,
    )
    await expect(sdk.approval.decide({ ...command, commandId: 'different-answer' })).rejects.toMatchObject(
      approvalRejected,
    )
    await expect(
      sdk.approval.decide({ ...command, response: { option: 'rejected', value: null } }),
    ).rejects.toMatchObject(approvalRejected)
    // Allow a delayed automatic continuation to expose itself while the one-shot fault is disarmed.
    await delay(500)
    expect(fixture.runs(session.id)).toEqual(failedRuns)
    expect(fixture.runs(other.id)).toEqual([])
    expect(fixture.effects()).toEqual([])

    fixture.fault(session.id, 'hold-before-core')
    try {
      const concurrent = Promise.all([sdk.approval.decide(command), sdk.approval.decide(command)])
      await expect(concurrent).resolves.toEqual([receipt, receipt])
      await vi.waitFor(
        () => expect(fixture.runs(session.id)).toEqual([...failedRuns, 'worker-run']),
        approvalRunWait,
      )
      // The resumed worker stays blocked before Core while another exact duplicate arrives.
      await expect(sdk.approval.decide(command)).resolves.toEqual(receipt)
      expect(fixture.effects()).toEqual([])
    } finally {
      fixture.fault(session.id, null)
    }
    await vi.waitFor(
      () => expect(fixture.runs(session.id)).toEqual([...failedRuns, ...completedApprovalRun]),
      approvalRunWait,
    )
    await expectConsumedApproval(fixture, session.id, 'allowed-once')
    await expect(sdk.approval.decide(command)).resolves.toEqual(receipt)
    await delay(500)
    expect(fixture.runs(session.id)).toEqual([...failedRuns, ...completedApprovalRun])
    expect(fixture.effects()).toEqual(['yes'])
  })
}, 120_000)

it('keeps a persistently failing saved approval available for explicit resubmission after restart', async () => {
  await withApprovalRunFaults(async (fixture) => {
    const { session, command } = await parkApproval(fixture)
    fixture.fault(session.id, 'fail-always')
    const receipt = await fixture.sdk.approval.decide(command)
    await fixture.waitForFailedRuns(1)
    await delay(500)
    expect(fixture.runs(session.id)).toEqual([...parkedApprovalRun, ...failedApprovalRun])
    await expect(fixture.sdk.approval.decide(command)).resolves.toEqual(receipt)
    await fixture.waitForFailedRuns(2)
    const failedRuns = [...parkedApprovalRun, ...failedApprovalRun, ...failedApprovalRun]
    expect(fixture.runs(session.id)).toEqual(failedRuns)
    await fixture.restart()
    const { decisions } = await fixture.sdk.approval.list(session.id)
    expect(decisions).toEqual([
      expect.objectContaining({ answerCommand: receipt, consumption: null, invalidation: null }),
    ])
    await delay(500)
    expect(fixture.runs(session.id)).toEqual(failedRuns)
    expect(fixture.effects()).toEqual([])
    fixture.fault(session.id, null)
    await expect(fixture.sdk.approval.decide(command)).resolves.toEqual(receipt)
    await vi.waitFor(
      () => expect(fixture.runs(session.id)).toEqual([...failedRuns, ...completedApprovalRun]),
      approvalRunWait,
    )
    await expectConsumedApproval(fixture, session.id, 'allowed-once')
    expect(fixture.effects()).toEqual(['yes'])
  })
}, 120_000)

it('preserves the consumed approval after Core completes and the worker loses the run reply', async () => {
  await withApprovalRunFaults(async (fixture) => {
    const { session, command } = await parkApproval(fixture)
    const waitForWorkerExit = await observeApprovalWorkerExit(fixture.dir)
    fixture.fault(session.id, 'lose-reply')
    const receipt = await fixture.sdk.approval.decide(command)
    const runs = [...parkedApprovalRun, ...completedApprovalRun, 'reply-dropped']
    await waitForWorkerExit()
    expect(fixture.runs(session.id)).toEqual(runs)
    expect(fixture.effects()).toEqual(['yes'])
    await fixture.restart()
    await expectConsumedApproval(fixture, session.id, 'allowed-once')
    await expect(fixture.sdk.approval.decide(command)).resolves.toEqual(receipt)
    await expect(
      fixture.sdk.approval.decide({ ...command, commandId: 'different-answer' }),
    ).rejects.toMatchObject(approvalRejected)
    await delay(500)
    expect(fixture.runs(session.id)).toEqual(runs)
    expect(fixture.effects()).toEqual(['yes'])
  })
}, 120_000)

it.each(['refused', 'withdrawn', 'expired'] as const)(
  'does not dispatch an approval that is %s when the worker run failed',
  async (state) => {
    const pendingTtlMs = state === 'expired' ? 8_000 : undefined
    await withApprovalRunFaults(async (fixture) => {
      const { session, command } = await parkApproval(
        fixture,
        state === 'refused' ? 'rejected' : 'allowed-once',
      )
      fixture.fault(session.id, 'fail-once')
      const receipt = await fixture.sdk.approval.decide(command)
      await fixture.waitForFailedRuns(1)
      const failedRuns = [...parkedApprovalRun, ...failedApprovalRun]
      expect(fixture.runs(session.id)).toEqual(failedRuns)
      if (state === 'refused') {
        await expect(fixture.sdk.approval.decide(command)).resolves.toEqual(receipt)
        await vi.waitFor(
          () => expect(fixture.runs(session.id)).toEqual([...failedRuns, ...completedApprovalRun]),
          approvalRunWait,
        )
        await expectConsumedApproval(fixture, session.id, 'rejected')
      } else {
        if (state === 'withdrawn') await session.cancel()
        await vi.waitFor(
          async () => expect(await fixture.sdk.approval.list(session.id)).toEqual({ decisions: [] }),
          approvalRunWait,
        )
        const rows = await approvalHistory(session)
        expect(rows.filter((row) => row.type === 'decision/state').at(-1)?.data).toMatchObject({
          answerCommand: receipt,
          consumption: null,
          invalidation: { code: state === 'withdrawn' ? 'stopped' : 'deadline' },
        })
      }
      await expect(fixture.sdk.approval.decide(command)).resolves.toEqual(receipt)
      await expect(
        fixture.sdk.approval.decide({
          ...command,
          commandId: 'replace-answer',
          response: { option: 'allowed-once', value: null },
        }),
      ).rejects.toMatchObject(approvalRejected)
      await delay(500)
      expect(fixture.runs(session.id)).toEqual(
        state === 'refused' ? [...failedRuns, ...completedApprovalRun] : failedRuns,
      )
      expect(fixture.effects()).toEqual([])
    }, pendingTtlMs)
  },
  120_000,
)

it('revokes a session grant through the worker and keeps it revoked after a cold reopen', async () => {
  vi.stubEnv('AGNES_FAKE_WORKER_PERMISSION', '1')
  vi.stubEnv('AGNES_FAKE_WORKER_REPEAT_PERMISSION', '1')
  vi.stubEnv('AGNES_FAKE_WORKER_TURNS', '12')
  const dir = mkdtempSync(join(tmpdir(), 'agh-session-grants-'))
  const profile = buildProfile(dir)
  const profileFile = join(dir, 'profile.json')
  writeFileSync(profileFile, JSON.stringify(profile))
  const tables = sqliteTables(join(dir, 'daemon.sqlite'))
  const start = () =>
    startSupervisor({
      config: buildConfigFor(dir),
      profile,
      profileDir: join(dir, 'profiles', 'local-dev'),
      profileFile,
      workspaceRoot: dir,
      jobTables: tables,
      processIdentity,
      ...workerSpawnOpts,
    })
  let sup = await start()
  const connectSdk = () =>
    createClient({ journal: memoryJournal(), transport: localSdkTransport(sup.socketPath) })
  let sdk = connectSdk()
  try {
    const session = await sdk.session.new({ cwd: dir })
    expect(await sdk.approval.sessionGrants(session.id)).toEqual({ grants: [] })
    let asked = 0
    session.onPermissionRequest(async () => {
      asked++
      return { verdict: 'allowed-session' }
    })
    expect((await session.prompt('approve the first operation')).reason).toBe('completed')
    expect(asked).toBe(1)
    const { grants } = await sdk.approval.sessionGrants(session.id)
    expect(grants).toEqual([expect.objectContaining({ lifetime: 'session', toolId: 'permission_probe' })])
    const grant = grants[0]!
    expect((await session.prompt('reuse this session grant')).reason).toBe('completed')
    expect(asked).toBe(1)
    await expect(sdk.approval.revokeSessionGrant(session.id, 'unknown-grant')).rejects.toMatchObject({
      data: { code: 'APPROVAL_REJECTED' },
    })
    const revoked = await sdk.approval.revokeSessionGrant(session.id, grant.grantId)
    expect(revoked).toMatchObject({ ...grant, revokedAt: expect.any(String) })
    expect(await sdk.approval.sessionGrants(session.id)).toEqual({ grants: [] })
    await expect(sdk.approval.revokeSessionGrant(session.id, grant.grantId)).rejects.toMatchObject({
      data: { code: 'APPROVAL_REJECTED' },
    })
    await sdk.close()
    await sup.close()
    sup = await start()
    sdk = connectSdk()
    const reopened = await sdk.session.load(session.id, { cwd: dir })
    expect(await sdk.approval.sessionGrants(session.id)).toEqual({ grants: [] })
    reopened.onPermissionRequest(async () => {
      asked++
      return { verdict: 'rejected' }
    })
    rmSync(join(dir, 'permission-dispatched'))
    await reopened.prompt('require fresh permission after reopening')
    expect(asked).toBe(2)
    expect(existsSync(join(dir, 'permission-dispatched'))).toBe(false)
    expect(await sdk.approval.sessionGrants(session.id)).toEqual({ grants: [] })
  } finally {
    await sdk.close()
    await sup.close()
    await tables.close()
    rmSync(dir, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
}, 90_000)

it.each(['complete', 'crash'] as const)(
  'runs a single downgraded turn across the real worker boundary (%s)',
  async (mode) => {
    if (mode === 'crash') {
      vi.stubEnv('AGNES_FAKE_WORKER_QUEUE', '1')
      vi.stubEnv('AGNES_FAKE_WORKER_RECOVERY', '1')
    }
    vi.stubEnv('AGNES_FAKE_WORKER_PERMISSION_AXIS', '1')
    const stage = testStages('permission-bound cold restart')
    const dir = mkdtempSync(join(tmpdir(), 'agh-permission-resume-'))
    const profile = buildProfile(dir)
    const profileFile = join(dir, 'profile.json')
    writeFileSync(profileFile, JSON.stringify(profile))
    const tables = sqliteTables(join(dir, 'daemon.sqlite'))
    const start = () =>
      startSupervisor({
        config: buildConfigFor(dir),
        profile,
        profileDir: join(dir, 'profiles', 'local-dev'),
        profileFile,
        workspaceRoot: dir,
        jobTables: tables,
        processIdentity,
        ...workerSpawnOpts,
      })
    let sup = await start()
    const connectSdk = () =>
      createClient({ journal: memoryJournal(), transport: localSdkTransport(sup.socketPath) })
    let sdk = connectSdk()
    try {
      const { id } = await sdk.session.new({ cwd: dir, permission: 'workspace-write' })
      await sdk.close()
      await sup.close()
      sup = await start()
      sdk = connectSdk()
      await expect(sdk.session.load(id, { cwd: dir, permission: 'full-access' })).rejects.toMatchObject({
        code: -32006,
      })
      stage('bind read-only')
      const scoped = await sdk.session.load(id, { cwd: dir, permission: 'read-only' })
      stage('submit scoped prompt')
      if (mode === 'crash') {
        const pending = scoped.prompt('queue-A').catch(() => undefined)
        const marker = join(dir, 'claimed-scoped-prompt')
        await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 20000 })
        const pid = Number(readFileSync(marker, 'utf8'))
        expect(pid > 1 && pid !== process.pid).toBe(true)
        process.kill(pid, 'SIGKILL')
        await pending
        await vi.waitFor(
          async () => {
            const recovered = await sdk.session.load(id, { cwd: dir })
            expect((await recovered.projectUI()).opState).toBeNull()
          },
          { timeout: 55000, interval: 500 },
        )
      } else expect((await scoped.prompt('one read-only turn')).reason).toBe('completed')
      stage('reject reuse')
      await expect(scoped.prompt('second turn')).rejects.toMatchObject({ code: -32006 })
      stage('restore initial binding')
      const ordinary = await sdk.session.load(id, { cwd: dir })
      expect(ordinary).not.toBe(scoped)
      await expect(scoped.prompt('stale after ordinary reload')).rejects.toMatchObject({ code: -32006 })
      expect((await ordinary.prompt('fresh turn after scoped teardown')).reason).toBe('completed')
    } finally {
      await sdk.close()
      await sup.close()
      await tables.close()
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  90_000,
)
