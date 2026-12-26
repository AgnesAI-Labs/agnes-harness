import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  canonicalJson,
  createSqliteStorage,
  DEFAULT_COMPUTER_USE,
  hashInput,
  type ResolvedProfile,
  SCAN_PAGE_MAX,
  sha256hex,
} from '@agnes/host'
import {
  type ApisListResult,
  META_KEY,
  type SessionReferenceSearchResult,
  type UIOpeningResult,
} from '@agnes/protocol'
import {
  createClient,
  type JsonRpcRequest,
  type JsonRpcResponse,
  memoryJournal,
  type PermissionOutcome,
  RpcConnection,
  type Session,
  TransportClosed,
  type UIOpeningOptions,
  unixTransport,
} from '@agnes/sdk'
import { afterEach, expect, it, vi } from 'vitest'
import { type DaemonConfig, DEFAULT_LIMITS } from '../src/supervisor/config.js'
import type { SupervisorToWorker } from '../src/supervisor/frames.js'
import { daemonSocketPaths } from '../src/supervisor/socket-paths.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'
import { startSupervisor } from '../src/supervisor/supervisor.js'
import { WorkerPool } from '../src/supervisor/worker-pool.js'
import { checkConditionalWorkspaceReads, observingClient } from './fork-workspace-read-checks.js'
import { localSdkTransport } from './local-socket-path.js'

// A real supervisor and a real worker process (scripted model) over the internal wire: the path
// `/add-dir` takes, which the in-process endpoint tests never reach.
const workerSpawnOpts = {
  workerExecPath: process.execPath,
  workerEntry: fileURLToPath(new URL('./fake-worker-entry.ts', import.meta.url)),
  workerExecArgv: ['--import', 'tsx'],
}
const processIdentity = async (pid: number) =>
  pid === process.pid ? ({ state: 'alive', startId: 'fork-dir-e2e' } as const) : ({ state: 'dead' } as const)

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

const cleanup: Array<() => void> = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const step of cleanup.splice(0)) step()
})
const tempDir = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function configFor(dir: string): DaemonConfig {
  const paths = daemonSocketPaths({ dataDir: dir, ipc: process.platform === 'win32' ? 'pipe' : 'unix' })
  if (process.platform !== 'win32' && dirname(paths.socketPath) !== join(dir, 'daemon')) {
    const socketDir = dirname(paths.socketPath)
    cleanup.push(() => rmSync(socketDir, { recursive: true, force: true }))
  }
  return {
    profileName: 'local-dev',
    dataDir: dir,
    ...paths,
    limits: { ...DEFAULT_LIMITS, workerStartupMs: 20_000 },
  }
}

async function startFixtureSupervisor(dir: string, workspace: string, reopenOwnership = false) {
  const profile = buildProfile(dir)
  const profileFile = join(dir, 'profile.json')
  writeFileSync(profileFile, JSON.stringify(profile))
  const openStorage = () =>
    createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
  if (reopenOwnership) {
    // Seed and reopen SQLite because the history reader requires a verifiable ownership file identity.
    const seeded = openStorage()
    try {
      seeded.tables('@agnes/daemon')
    } finally {
      await seeded.close()
    }
  }
  const storage = openStorage()
  const tables = adaptHostTables(storage.tables('@agnes/daemon'))
  const sup = await startSupervisor({
    config: configFor(dir),
    profile,
    profileDir: join(dir, 'profiles', 'local-dev'),
    profileFile,
    workspaceRoot: workspace,
    jobTables: tables,
    processIdentity,
    ...workerSpawnOpts,
  }).catch((error: unknown) => {
    storage.close()
    throw error
  })
  return { sup, storage, tables }
}

it('forks a session into one that can read an added directory, leaving the parent fenced out', async () => {
  const dir = tempDir('agnes-fork-dir-data-')
  const workspace = tempDir('agnes-fork-dir-ws-')
  const extra = tempDir('agnes-fork-dir-extra-')
  mkdirSync(join(extra, 'lib'))
  const secret = join(extra, 'lib', 'note.txt')
  writeFileSync(secret, 'library-marker-7341')
  mkdirSync(join(workspace, 'src'))
  for (let n = 0; n < 41; n++) {
    const suffix = String(n).padStart(2, '0')
    mkdirSync(join(workspace, 'src', `match-${suffix}`))
    if (n < 21) writeFileSync(join(workspace, 'src', `match-${suffix}.txt`), 'reference')
  }
  process.env.AGNES_FAKE_WORKER_READ = '1'
  process.env.AGNES_FAKE_WORKER_TURNS = '4'
  vi.stubEnv('AGNES_FAKE_WORKER_REFERENCES', '1')
  const { sup, storage, tables } = await startFixtureSupervisor(dir, workspace).finally(() => {
    delete process.env.AGNES_FAKE_WORKER_READ
    delete process.env.AGNES_FAKE_WORKER_TURNS
  })
  const sdk = createClient({
    transport: localSdkTransport(sup.socketPath),
    journal: memoryJournal('fork-dir-e2e'),
  })
  const connectedClient = () =>
    createClient({ transport: localSdkTransport(sup.socketPath), journal: memoryJournal('folder-browse') })
  const connected = connectedClient()
  const recovered = connectedClient()
  try {
    const getCapabilities = async (client: typeof sdk) =>
      (await client.initialize()).capabilities._meta as
        | Record<string, { sessionReferenceFolders?: unknown }>
        | undefined
    const cold = (await getCapabilities(sdk))?.[META_KEY]
    console.info('Folder capability on the first connection:', cold?.sessionReferenceFolders === true)
    const parent = await sdk.session.new({ cwd: workspace })
    const params = { sessionId: parent.id, query: 'file src/match-' }
    const search = '_agnes/v1/session.references.search'
    const combined = { ...params, includeFolders: true }
    if (cold?.sessionReferenceFolders !== true) {
      await expect(sdk.call(search, combined)).rejects.toMatchObject({
        data: { code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE' },
      })
    }
    expect(await getCapabilities(connected)).toMatchObject({ [META_KEY]: { sessionReferenceFolders: true } })
    const legacy = await connected.call<SessionReferenceSearchResult>(search, params)
    expect(legacy.items).toHaveLength(20)
    expect(legacy.truncated).toBe(true)
    expect(legacy).not.toHaveProperty('folders')
    const oldBrowse = await connected.call<{ entries: { kind: string; name: string }[] }>(
      '_agnes/v1/session.workspace.browse',
      { sessionId: parent.id, path: 'src' },
    )
    const paths = oldBrowse.entries
      .filter((entry) => entry.kind === 'directory' && entry.name.startsWith('match-'))
      .map((entry) => `src/${entry.name}`)
    expect(paths).toHaveLength(41)
    const expected = { ...legacy, folders: { paths: paths.slice(0, 40), truncated: true } }
    await expect(connected.call(search, combined)).resolves.toEqual(expected)
    await expect(
      connected.call('_agnes/v1/session.references.searchCancelable', { ...combined, requestId: 'browse' }),
    ).resolves.toEqual(expected)
    writeFileSync(join(workspace, '.gitignore'), 'src/match-00/\n')
    await expect(connected.call(search, combined)).resolves.toEqual({
      ...legacy,
      folders: { paths: paths.slice(1), truncated: false },
    })

    await expect(parent.prompt('first turn')).resolves.toMatchObject({ reason: 'completed' })
    const { timeline } = await parent.projectUIOpening({ surface: 'tui' })
    const at = timeline.turns.findLast((t) => t.forkable && t.endSeq !== undefined)?.endSeq
    if (at === undefined) throw new Error('no completed turn to fork at')

    await sdk.workspace.add(extra)
    const child = await sdk.session.fork(parent.id, at, { additionalDirectories: [extra] })
    expect(child.id).not.toBe(parent.id)

    const listed = await sdk.session.list({ limit: 10 })
    const byId = new Map(listed.items.map((item) => [item.sessionId, item]))
    expect(byId.get(child.id)).toMatchObject({
      parent: parent.id,
      forkAt: at,
      additionalDirectories: [extra],
    })
    expect(byId.get(parent.id)).not.toHaveProperty('additionalDirectories')
    expect((await sdk.initialize()).capabilities._meta).toMatchObject({
      'ai.agnes.harness': { sessionExactLookup: true },
    })
    for (const exactSessionId of [parent.id, child.id]) {
      await expect(sdk.session.list({ q: { exactSessionId } })).resolves.toEqual({
        items: [byId.get(exactSessionId)],
      })
    }
    await expect(sdk.session.list({ q: { exactSessionId: 'agnes:' } })).resolves.toEqual({ items: [] })
    const q = { cwd: `${workspace}/`, prefix: 'no-match', text: 'agnes:' }
    const first = await sdk.session.list({ q, limit: 1 })
    expect(first.items).toEqual(listed.items.slice(0, 1))
    if (first.next === undefined) throw new Error('expected a second session page')
    const second = await sdk.session.list({ q, limit: 1, cursor: first.next })
    expect(second.items).toEqual(listed.items.slice(1))
    expect(second.next).toBeUndefined()
    await expect(sdk.session.list({ cursor: 'bad' })).rejects.toMatchObject({
      data: { code: 'INVALID_PARAMS' },
    })

    await expect(child.prompt(`read ${secret}`)).resolves.toMatchObject({ reason: 'completed' })
    await expect(parent.prompt(`read ${secret}`)).resolves.toMatchObject({ reason: 'completed' })
    const log = readFileSync(join(dir, 'read-log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { path: string; isError: boolean; text: string })
    expect(log).toHaveLength(2)
    // The child's `read` saw the file; the parent's was refused by the file fence.
    expect(log[0]).toMatchObject({ isError: false })
    expect(log[0]?.text).toContain('library-marker-7341')
    expect(log[1]).toMatchObject({ isError: false, text: 'FS_ERROR:E_FS_DENIED' })

    expect(sup.retireSharedWorkerNow()).toBe(true)
    const unavailable = { data: { code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE' } }
    await expect(connected.call(search, combined)).rejects.toMatchObject({
      data: { code: expect.any(String) },
    })
    const resumed = await recovered.session.new({ cwd: workspace, sessionKey: 'folder-replacement' })
    const reopenedBrowse = { ...combined, sessionId: resumed.id }
    // Creating a session can start the replacement after initialize, so negotiate on a new connection.
    const replacement = connectedClient()
    try {
      expect(await getCapabilities(replacement)).toMatchObject({
        [META_KEY]: { sessionReferenceFolders: true },
      })
      await expect(connected.call(search, reopenedBrowse)).rejects.toMatchObject(unavailable)
      await expect(replacement.call(search, reopenedBrowse)).resolves.toEqual({
        ...legacy,
        folders: { paths: paths.slice(1), truncated: false },
      })
    } finally {
      await replacement.close()
    }

    const empty = { q: { text: 'no-match' } }
    await expect(sdk.session.list(empty)).resolves.toEqual({ items: [] })
    tables.table('session_principal_ownership').exec(
      `INSERT INTO session_principal_ownership (session_id, principal_id, reservation_kind, reservation_state)
       SELECT 'broken', principal_id, 'broken', 'active' FROM session_principal_ownership WHERE session_id = ?`,
      [parent.id],
    )
    for (const params of [empty, { cursor: 'bad' }])
      await expect(sdk.session.list(params)).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
  } finally {
    await recovered.close()
    await connected.close()
    await sdk.close()
    await sup.close()
    storage.close()
  }
}, 120_000)

const browseMethod = '_agnes/v1/session.workspace.browse'
const listMethod = '_agnes/v1/session.workspace.list'
const readMethod = '_agnes/v1/session.workspace.read'
const changesMethod = '_agnes/v1/session.workspace.changes'
const openingMethod = '_agnes/v1/session.projectUIOpening'
const historyMethod = '_agnes/v1/session.projectUIHistory'
const patchMethod = '_agnes/v1/session.projectUIPatch'
const fullProjectionMethod = '_agnes/v1/session.projectUI'
const workspaceMethods = [browseMethod, listMethod, readMethod, changesMethod] as const
type WorkspaceMethod = (typeof workspaceMethods)[number]
const cancelReadMethod = '_agnes/v1/session.read.cancel'
const cancellableWireMethods = [...workspaceMethods, openingMethod, historyMethod, patchMethod]
const observedReadMethods = new Set([...cancellableWireMethods, cancelReadMethod, fullProjectionMethod])
const cancellationMeta = ['agentCapabilities', '_meta', META_KEY, 'sessionReadCancellation']
const cancellableMethods = cancellableWireMethods.map((method) => method.slice('_agnes/v1/'.length))
const readRefusal = (code: string) => ({ rpc: { message: 'SEMANTIC_REJECTED', data: { code } } })
const cancelledRead = readRefusal('SESSION_READ_CANCELLED')
const unavailableRead = readRefusal('SESSION_READ_CANCELLATION_UNAVAILABLE')
const duplicateRead = { rpc: { message: 'INVALID_PARAMS' } }

it('negotiates conditional workspace reads across real worker and connection lifetimes', async () => {
  const dir = tempDir('agnes-conditional-read-data-')
  const workspace = tempDir('agnes-conditional-read-ws-')
  using adopt = vi.spyOn(WorkerPool.prototype, 'adopt')
  const { sup, storage } = await startFixtureSupervisor(dir, workspace, true)
  try {
    await checkConditionalWorkspaceReads(sup, workspace, () => adopt.mock.lastCall?.[0])
  } finally {
    await sup.close()
    storage.close()
  }
}, 120_000)

it('scopes cancellable workspace and UI projection reads to a local connection, session and worker', async () => {
  const dir = tempDir('agnes-browse-data-')
  const workspace = tempDir('agnes-browse-ws-')
  for (const path of ['A', 'B']) {
    mkdirSync(join(workspace, path))
    writeFileSync(join(workspace, path, `${path}.txt`), `file in ${path}`)
  }
  vi.stubEnv('AGNES_FAKE_WORKER_PERMISSION', '1')
  vi.stubEnv('AGNES_FAKE_WORKER_TURNS', '128')
  const adopt = vi.spyOn(WorkerPool.prototype, 'adopt')
  const { sup, storage, tables } = await startFixtureSupervisor(dir, workspace, true).catch(
    (error: unknown) => {
      adopt.mockRestore()
      throw error
    },
  )
  const transport = localSdkTransport(sup.socketPath)
  const oldFrames: JsonRpcRequest[] = []
  let abortLegacyRead: (() => void) | undefined
  const old = observingClient(sup.socketPath, 'browse-before-worker', (frame) => {
    if (observedReadMethods.has(frame.method)) oldFrames.push(frame)
    if (frame.method === listMethod || frame.method === readMethod || frame.method === openingMethod)
      abortLegacyRead?.()
  })
  const sdkFrames: JsonRpcRequest[] = []
  const sdkReplies = new Map<JsonRpcRequest['id'], JsonRpcResponse>()
  let abortSdkRead: (() => void) | undefined
  let reportCancel: (() => void) | undefined
  const sdk = observingClient(
    sup.socketPath,
    'browse-sdk',
    (frame) => {
      if (!observedReadMethods.has(frame.method)) return
      sdkFrames.push(frame)
      if (frame.method === cancelReadMethod) reportCancel?.()
      else abortSdkRead?.()
    },
    (reply) => sdkReplies.set(reply.id, reply),
  )
  const openWire = unixTransport(transport)
  const rpcOptions = { requestTimeoutMs: 10_000 }
  const localRpc = () => new RpcConnection(openWire, rpcOptions)
  const disconnectOnDuplicate = () => {
    let armed = false
    const rpc = new RpcConnection(
      (handlers) =>
        openWire({
          ...handlers,
          onMessage(message) {
            handlers.onMessage(message)
            if (armed && 'error' in message && message.error?.message === 'INVALID_PARAMS') void rpc.close()
          },
        }),
      rpcOptions,
    )
    return {
      rpc,
      arm() {
        armed = true
      },
    }
  }
  const firstConnection = disconnectOnDuplicate()
  const first = firstConnection.rpc
  const second = localRpc()
  const reconnected = localRpc()
  const replacement = localRpc()
  const initialize = async (rpc: RpcConnection) => {
    await rpc.connect()
    return rpc.request('initialize', {
      protocolVersion: 1,
      _meta: { [META_KEY]: { clientId: 'browse-wire' } },
    })
  }
  const sessionMethods = (apis: ApisListResult) =>
    apis.families.find(({ name }) => name === 'session')?.methods
  const listing = (path: string) => ({ path, entries: [{ kind: 'file', name: `${path}.txt` }] })
  const filePath = (dir: string) => `${dir}/${dir}.txt`
  const changesInput = (dir: string) => ({ scope: 'session' as const, path: filePath(dir) })
  const readParams = (method: WorkspaceMethod, sessionId: string, dir: string) => ({
    sessionId,
    ...(method === changesMethod ? changesInput(dir) : { path: method === readMethod ? filePath(dir) : dir }),
  })
  const readResult = (method: WorkspaceMethod, dir: string) => {
    if (method === changesMethod) return { scope: 'session', files: [], revision: expect.any(String) }
    if (method === readMethod) return { path: filePath(dir), text: `file in ${dir}` }
    return { ...listing(dir), gitStatus: method === listMethod ? 'not-repository' : 'unavailable' }
  }
  const sdkRead = (session: Session, method: WorkspaceMethod, dir: string, signal?: AbortSignal) => {
    const options = signal ? { signal } : undefined
    if (method === changesMethod) return session.workspaceChanges(changesInput(dir), options)
    if (method === readMethod) return session.workspaceRead(filePath(dir), options)
    if (method === listMethod) return session.workspaceList(dir, options)
    return session.workspaceBrowse(dir, options)
  }
  const frameFor = (method: string, params: unknown) => ({
    jsonrpc: '2.0',
    id: expect.any(Number),
    method,
    params,
  })
  const withReadId = (frame: ReturnType<typeof frameFor>) => ({
    ...frame,
    _meta: { [META_KEY]: { readRequestId: expect.any(String) } },
  })
  const expectSdkCancellation = (frame: ReturnType<typeof frameFor>, sessionId: string) => {
    const meta = sdkFrames[0]?._meta?.[META_KEY] as { readRequestId?: string } | undefined
    expect(sdkFrames.splice(0)).toEqual([
      withReadId(frame),
      frameFor(cancelReadMethod, { sessionId, requestId: meta?.readRequestId }),
    ])
  }
  const ordinaryFrame = (method: WorkspaceMethod, sessionId: string, dir: string) =>
    frameFor(method, readParams(method, sessionId, dir))
  const optedInFrame = (method: WorkspaceMethod, sessionId: string, dir: string) =>
    withReadId(ordinaryFrame(method, sessionId, dir))
  const workspaceRead = (
    rpc: RpcConnection,
    method: WorkspaceMethod,
    sessionId: string,
    dir: string,
    requestId: string,
  ) =>
    rpc.request(method, readParams(method, sessionId, dir), {
      metadata: { [META_KEY]: { readRequestId: requestId } },
    })
  const browse = (rpc: RpcConnection, sessionId: string, path: string, requestId: string) =>
    workspaceRead(rpc, browseMethod, sessionId, path, requestId)
  const cancel = (rpc: RpcConnection, sessionId: string, requestId: string) =>
    rpc.request(cancelReadMethod, { sessionId, requestId })

  try {
    expect((await old.initialize()).capabilities).not.toHaveProperty(cancellationMeta.slice(1))
    const legacySession = await old.session.new({ cwd: workspace })
    const { id } = legacySession
    await expect(
      legacySession.workspaceBrowse('A', { signal: new AbortController().signal }),
    ).resolves.toMatchObject(listing('A'))
    for (const method of [listMethod, readMethod] as const) {
      const abort = new AbortController()
      abortLegacyRead = () => abort.abort(new Error('legacy selection changed after send'))
      await expect(sdkRead(legacySession, method, 'A', abort.signal)).resolves.toMatchObject(
        readResult(method, 'A'),
      )
      expect(abort.signal.aborted).toBe(true)
    }
    abortLegacyRead = undefined
    await expect(
      sdkRead(legacySession, changesMethod, 'A', new AbortController().signal),
    ).resolves.toMatchObject(readResult(changesMethod, 'A'))
    expect(sessionMethods(await old.apis())).not.toContain(cancelReadMethod)
    expect(oldFrames).toEqual(workspaceMethods.map((method) => ordinaryFrame(method, id, 'A')))
    const openingOptions = { surface: 'web', maxNodes: 1 } satisfies UIOpeningOptions
    const openingFrame = frameFor(openingMethod, { sessionId: id, ...openingOptions })
    const legacyOpening = new AbortController()
    const legacyReason = new Error('legacy opening no longer needed')
    abortLegacyRead = () => legacyOpening.abort(legacyReason)
    await expect(
      legacySession.projectUIOpening(openingOptions, { signal: legacyOpening.signal }),
    ).rejects.toBe(legacyReason)
    abortLegacyRead = undefined
    expect(oldFrames.slice(workspaceMethods.length)).toEqual([openingFrame])
    await expect(old.call(cancelReadMethod, { sessionId: id, requestId: 'A-first' })).rejects.toMatchObject(
      unavailableRead,
    )
    const independent = await old.session.new({ cwd: workspace, sessionKey: 'independent-workspace-read' })
    expect(independent.id).not.toBe(id)

    for (const rpc of [first, second]) {
      expect(await initialize(rpc)).toHaveProperty(cancellationMeta, cancellableMethods)
    }
    expect(sessionMethods(await first.request<ApisListResult>('_agnes/v1/apis.list', {}))).toContain(
      cancelReadMethod,
    )
    const session = await sdk.session.load(id, { cwd: workspace })
    let approvalReached!: (signal: AbortSignal) => void
    const approval = new Promise<AbortSignal>((resolve) => {
      approvalReached = resolve
    })
    let allowTurn!: (outcome: PermissionOutcome) => void
    const permission = new Promise<PermissionOutcome>((resolve) => {
      allowTurn = resolve
    })
    session.onPermissionRequest((_request, { signal }) => {
      approvalReached(signal)
      return permission
    })
    const turn = session.prompt('run the permission probe')
    const approvalSignal = await Promise.race([
      approval,
      turn.then(() => {
        throw new Error('user turn settled before requesting permission')
      }),
    ])

    // Queue these frames before awaiting any reply. Each return to a directory has a fresh ID.
    await Promise.all([
      expect(browse(second, id, 'A', 'A-first')).resolves.toMatchObject(listing('A')),
      expect(browse(first, id, 'A', 'A-first')).rejects.toMatchObject(cancelledRead),
      expect(browse(first, id, 'B', 'A-first')).rejects.toMatchObject(duplicateRead),
      expect(workspaceRead(first, listMethod, id, 'B', 'A-first')).rejects.toMatchObject(duplicateRead),
      expect(workspaceRead(first, changesMethod, id, 'B', 'A-first')).rejects.toMatchObject(duplicateRead),
      expect(browse(first, id, 'B', 'B-first')).rejects.toMatchObject(cancelledRead),
      expect(first.request(readMethod, readParams(readMethod, id, 'B'))).resolves.toMatchObject(
        readResult(readMethod, 'B'),
      ),
      expect(cancel(first, id, 'A-first')).resolves.toEqual({}),
      expect(browse(first, id, 'A', 'A-return')).resolves.toMatchObject(listing('A')),
      expect(cancel(first, id, 'B-first')).resolves.toEqual({}),
      expect(cancel(first, id, 'A-first')).resolves.toEqual({}),
    ])
    await expect(cancel(first, id, 'A-first')).resolves.toEqual({})

    for (const [method, otherMethod] of [
      [listMethod, readMethod],
      [readMethod, browseMethod],
      [changesMethod, browseMethod],
    ] as const) {
      const aFirst = `${method}-A-first`
      const bFirst = `${method}-B-first`
      const aReturn = `${method}-A-return`
      const peerMethod = method === changesMethod ? changesMethod : otherMethod
      // The duplicate uses a different method. The first request keeps this ID and completes.
      await Promise.all([
        expect(workspaceRead(first, method, id, 'A', aFirst)).resolves.toMatchObject(readResult(method, 'A')),
        expect(workspaceRead(first, otherMethod, id, 'B', aFirst)).rejects.toMatchObject(duplicateRead),
      ])
      // Reuse the completed ID. Only the addressed connection, session and request lose their reads.
      await Promise.all([
        expect(workspaceRead(second, peerMethod, id, 'B', aFirst)).resolves.toMatchObject(
          readResult(peerMethod, 'B'),
        ),
        expect(workspaceRead(first, method, id, 'A', aFirst)).rejects.toMatchObject(cancelledRead),
        expect(workspaceRead(first, method, id, 'B', bFirst)).rejects.toMatchObject(cancelledRead),
        expect(workspaceRead(first, peerMethod, independent.id, 'B', aFirst)).resolves.toMatchObject(
          readResult(peerMethod, 'B'),
        ),
        expect(workspaceRead(first, peerMethod, id, 'B', 'unrelated')).resolves.toMatchObject(
          readResult(peerMethod, 'B'),
        ),
        expect(cancel(first, id, aFirst)).resolves.toEqual({}),
        expect(workspaceRead(first, method, id, 'A', aReturn)).resolves.toMatchObject(
          readResult(method, 'A'),
        ),
        expect(cancel(first, id, bFirst)).resolves.toEqual({}),
      ])
      await expect(cancel(first, id, aFirst)).resolves.toEqual({})
      await expect(workspaceRead(first, method, id, 'missing', aFirst)).rejects.toMatchObject(
        readRefusal('WORKSPACE_PATH_NOT_FOUND'),
      )
    }

    for (const method of workspaceMethods) {
      const abort = new AbortController()
      const reason = new Error('workspace selection changed')
      const sentCancel = new Promise<void>((resolve) => {
        reportCancel = resolve
      })
      abortSdkRead = () => abort.abort(reason)
      await expect(sdkRead(session, method, 'B', abort.signal)).rejects.toBe(reason)
      await sentCancel
      expectSdkCancellation(ordinaryFrame(method, id, 'B'), id)
      reportCancel = undefined
      abortSdkRead = undefined
      await expect(sdkRead(session, method, 'B')).resolves.toMatchObject(readResult(method, 'B'))
      expect(sdkFrames.splice(0)).toEqual([ordinaryFrame(method, id, 'B')])
    }
    await expect(
      sdkRead(session, changesMethod, 'missing', new AbortController().signal),
    ).rejects.toMatchObject(readRefusal('WORKSPACE_PATH_NOT_FOUND'))
    expect(sdkFrames.splice(0)).toEqual([optedInFrame(changesMethod, id, 'missing')])

    expect(approvalSignal.aborted).toBe(false)
    allowTurn({ verdict: 'allowed-once' })
    await expect(turn).resolves.toMatchObject({ reason: 'completed' })
    expect(readFileSync(join(dir, 'permission-dispatched'), 'utf8')).toBe('yes')

    oldFrames.length = 0
    const { timeline: legacyTimeline } = await legacySession.projectUIOpening(openingOptions)
    const legacyAfter = legacyTimeline.upto
    expect(oldFrames.splice(0)).toEqual([openingFrame])

    const worker = adopt.mock.lastCall?.[0]
    if (!worker) throw new Error('expected a connected session worker')
    const writes = vi.spyOn(worker, 'write')
    const workerFrames = (spy = writes) =>
      spy.mock.calls.map(([bytes]) => JSON.parse(String(bytes)) as SupervisorToWorker)
    const commandEnvelope = { kind: 'command', requestId: expect.any(String), sessionKey: id }
    const projectionCommand = (method: string, params: unknown) => ({ ...commandEnvelope, method, params })
    const projectionCommands = (method: string) =>
      workerFrames()
        .filter((frame) => 'kind' in frame && frame.kind === 'command' && 'sessionKey' in frame)
        .filter((frame) => frame.method === method)
    const cancelProjection = async (
      frame: ReturnType<typeof frameFor>,
      command: ReturnType<typeof projectionCommand>,
      read: (signal: AbortSignal) => Promise<unknown>,
    ) => {
      const prior = projectionCommands(command.method)
      const abort = new AbortController()
      const reason = new Error(`${command.method} no longer needed`)
      // Hold replies so cancellation addresses an admitted, unsettled worker command.
      worker.pause()
      const abandoned = read(abort.signal).catch((error: unknown) => error)
      await vi.waitFor(() => expect(projectionCommands(command.method)).toEqual([...prior, command]), {
        timeout: 10_000,
      })
      abort.abort(reason)
      expect(await abandoned).toBe(reason)
      await vi.waitFor(
        () => {
          const [request, cancel] = sdkFrames
          expect(sdkReplies.get(request?.id ?? '')).toMatchObject({ error: cancelledRead.rpc })
          expect(sdkReplies.get(cancel?.id ?? '')).toHaveProperty('result', {})
        },
        { timeout: 10_000 },
      )
      expectSdkCancellation(frame, id)
      expect(workerFrames()).toContainEqual({
        kind: 'session.read.cancel',
        requestId: projectionCommands(command.method).at(-1)?.requestId,
        sessionKey: id,
      })
      worker.resume()
    }
    const historyOptions = { limit: 1 }
    const historyFrame = (cursor: string) =>
      frameFor(historyMethod, { sessionId: id, cursor, ...historyOptions })
    const patchFrame = (after: number) => frameFor(patchMethod, { sessionId: id, after, surface: 'web' })
    const patchCommand = (after: number) => projectionCommand('projectUIPatch', { after, surface: 'web' })
    const bounded = { timeline: { sessionId: id }, history: { hasEarlier: true, cursor: expect.any(String) } }
    try {
      const fallback = {
        ...projectionCommand('projectUI', { surface: 'web' }),
        cancellableRead: true,
        patchFallback: true,
      }
      await cancelProjection(patchFrame(0), fallback, (signal) =>
        session.projectUIPatch(0, undefined, openingOptions, { signal }),
      )

      const initial = await session.projectUIOpening(openingOptions)
      expect(initial).toMatchObject(bounded)
      expect(initial.timeline.nodes).toHaveLength(1)
      expect(sdkFrames.splice(0)).toEqual([openingFrame])
      const maxBytes = expect.any(Number)
      const plainCommand = projectionCommand('projectUIOpening', { ...openingOptions, maxBytes })
      expect(projectionCommands('projectUIOpening')).toEqual([plainCommand])
      await expect(session.prompt('advance the projection cut')).resolves.toMatchObject({
        reason: 'completed',
      })

      const cancellableOpening = { ...plainCommand, cancellableRead: true }
      await cancelProjection(openingFrame, cancellableOpening, (signal) =>
        session.projectUIOpening(openingOptions, { signal }),
      )

      const after = initial.timeline.upto
      const plainPatch = patchCommand(after)
      const cancellablePatch = { ...plainPatch, cancellableRead: true }
      await cancelProjection(patchFrame(after), cancellablePatch, (signal) =>
        session.projectUIPatch(after, undefined, openingOptions, { signal }),
      )
      const patch = await session.projectUIPatch(after, undefined, openingOptions)
      expect(patch).toMatchObject({ kind: 'patch', patch: { from: after, sessionId: id } })
      if (patch.kind !== 'patch') throw new Error('expected an incremental patch')
      expect(patch.patch.upto).toBeGreaterThan(after)
      expect(patch.patch.changes.length).toBeGreaterThan(0)
      expect(sdkFrames.splice(0)).toEqual([patchFrame(after)])
      await expect(
        legacySession.projectUIPatch(legacyAfter, undefined, openingOptions, {
          signal: new AbortController().signal,
        }),
      ).resolves.toMatchObject({ kind: 'patch', patch: { from: legacyAfter, upto: patch.patch.upto } })
      expect(oldFrames.splice(0)).toEqual([patchFrame(legacyAfter)])
      expect(projectionCommands('projectUIPatch')).toEqual([
        cancellablePatch,
        plainPatch,
        patchCommand(legacyAfter),
      ])
      expect(projectionCommands('projectUI')).toEqual([fallback])

      const next = await session.projectUIOpening(openingOptions, { signal: new AbortController().signal })
      expect(next).toMatchObject({ ...bounded, timeline: { sessionId: id, upto: patch.patch.upto } })
      expect(next.timeline.nodes).toHaveLength(1)
      expect(sdkFrames.splice(0)).toEqual([withReadId(openingFrame)])
      await expect(
        session.projectUIPatch(next.timeline.upto, undefined, openingOptions),
      ).resolves.toMatchObject({
        kind: 'patch',
        patch: { from: next.timeline.upto, upto: next.timeline.upto },
      })
      expect(sdkFrames.splice(0)).toEqual([patchFrame(next.timeline.upto)])

      for (const historical of [false, true]) {
        let opening = next
        if (historical) {
          for (let i = 0; i < 100 && session.lastSeq <= SCAN_PAGE_MAX; i++)
            await session.prompt(`extend the history ${i}`)
          await session.attach()
          opening = await session.projectUIOpening(openingOptions)
          expect(sdkFrames.splice(0)).toEqual([openingFrame])
          expect(opening.timeline.upto).toBeGreaterThan(SCAN_PAGE_MAX)
          const advance = await session.prompt('advance past the history cut')
          expect(advance.lastSeq).toBeGreaterThan(opening.timeline.upto)
        }
        const cut = opening.timeline.upto
        if (!opening.history.hasEarlier) throw new Error('expected a history continuation')
        const { cursor, startIndex: beforeIndex, totalNodes } = opening.history
        const frame = historyFrame(cursor)
        const params = { cut, beforeIndex, surface: 'web', ...historyOptions, maxBytes }
        const command = projectionCommand('projectUIHistory', params)
        const readerEligible = historical && process.platform === 'darwin'
        const reader = readerEligible ? { historyCutReader: expect.stringMatching(/^[\da-f-]{36}$/i) } : {}
        const prior = projectionCommands('projectUIHistory')
        const cancellable = { ...command, cancellableRead: true, ...reader }
        await cancelProjection(frame, cancellable, (signal) =>
          session.projectUIHistory(cursor, historyOptions, { signal }),
        )
        const page = await session.projectUIHistory(cursor, historyOptions)
        expect(page).toMatchObject({ sessionId: id, cut, startIndex: beforeIndex - 1, totalNodes })
        expect(page.nodes).toHaveLength(1)
        expect(sdkFrames.splice(0)).toEqual([frame])
        const retrySession = historical ? session : legacySession
        const observed = historical ? sdkFrames : oldFrames
        observed.length = 0
        await expect(
          retrySession.projectUIHistory(cursor, historyOptions, { signal: new AbortController().signal }),
        ).resolves.toEqual(page)
        expect(observed.splice(0)).toEqual([historical ? withReadId(frame) : frame])
        const sameReader = projectionCommands('projectUIHistory')[prior.length]?.historyCutReader
        const plain = readerEligible ? { ...cancellable, historyCutReader: sameReader } : command
        const retry = historical ? { ...plain, cancellableRead: true } : plain
        expect(projectionCommands('projectUIHistory')).toEqual([...prior, cancellable, plain, retry])
      }
    } finally {
      worker.resume()
      writes.mockRestore()
    }

    // The duplicate refusal confirms admission. Close as it arrives, before dispatching any later reply.
    for (const method of workspaceMethods) {
      const connection = method === browseMethod ? firstConnection : disconnectOnDuplicate()
      try {
        if (connection !== firstConnection)
          expect(await initialize(connection.rpc)).toHaveProperty(cancellationMeta, cancellableMethods)
        connection.arm()
        await Promise.all([
          expect(workspaceRead(connection.rpc, method, id, 'B', 'disconnect')).rejects.toBeInstanceOf(
            TransportClosed,
          ),
          expect(workspaceRead(connection.rpc, method, id, 'B', 'disconnect')).rejects.toMatchObject(
            duplicateRead,
          ),
        ])
      } finally {
        await connection.rpc.close()
      }
      await expect(workspaceRead(second, method, id, 'B', 'disconnect')).resolves.toMatchObject(
        readResult(method, 'B'),
      )
    }
    expect(await initialize(reconnected)).toHaveProperty(cancellationMeta, cancellableMethods)
    for (const method of workspaceMethods) {
      await expect(workspaceRead(reconnected, method, id, 'B', 'disconnect')).resolves.toMatchObject(
        readResult(method, 'B'),
      )
    }

    expect(sup.retireSharedWorkerNow()).toBe(true)
    // Reopen the same durable session before comparing the old and replacement handshakes.
    await sdk.session.load(id, { cwd: workspace })
    expect(await initialize(replacement)).toHaveProperty(cancellationMeta, cancellableMethods)
    expect(sessionMethods(await second.request<ApisListResult>('_agnes/v1/apis.list', {}))).not.toContain(
      cancelReadMethod,
    )
    const { signal } = new AbortController()
    const offer = { metadata: { [META_KEY]: { readRequestId: 'old-worker-projection' } } }
    await expect(second.request(openingMethod, openingFrame.params, offer)).rejects.toMatchObject(
      unavailableRead,
    )
    await Promise.all(
      workspaceMethods.map((method) =>
        expect(sdkRead(session, method, 'A', signal)).resolves.toMatchObject(readResult(method, 'A')),
      ),
    )
    for (const method of workspaceMethods) {
      expect(sdkFrames.filter((frame) => frame.method === method)).toEqual([
        optedInFrame(method, id, 'A'),
        ordinaryFrame(method, id, 'A'),
      ])
    }
    sdkFrames.length = 0
    await Promise.all(
      workspaceMethods.map((method) =>
        expect(sdkRead(session, method, 'B', signal)).resolves.toMatchObject(readResult(method, 'B')),
      ),
    )
    expect(sdkFrames.splice(0)).toEqual(
      expect.arrayContaining(workspaceMethods.map((method) => ordinaryFrame(method, id, 'B'))),
    )
    await session.attach({
      cursor: { fromSeq: session.lastSeq, generation: session.generation },
      filter: session.filter,
    })
    expect(session.attached).toBe(true)
    await expect(session.projectUIOpening(openingOptions, { signal })).resolves.toMatchObject(bounded)
    expect(sdkFrames.splice(0)).toEqual([withReadId(openingFrame), openingFrame])
    const reopened = await replacement.request<UIOpeningResult>(openingMethod, openingFrame.params, {
      metadata: { [META_KEY]: { readRequestId: 'new-worker-opening' } },
    })
    expect(reopened).toMatchObject(bounded)
    expect(reopened.timeline.nodes).toHaveLength(1)
    if (!reopened.history.hasEarlier) throw new Error('expected a replacement history continuation')
    const { cursor } = reopened.history
    const newWorker = adopt.mock.lastCall?.[0]
    if (!newWorker || newWorker === worker) throw new Error('expected a replacement worker socket')
    using replacementWrites = vi.spyOn(newWorker, 'write')
    const replacementPatches = () =>
      workerFrames(replacementWrites).filter(
        (frame) => 'method' in frame && frame.method === 'projectUIPatch',
      )
    const history = historyFrame(cursor)
    await expect(second.request(historyMethod, history.params, offer)).rejects.toMatchObject(unavailableRead)
    await expect(session.projectUIHistory(cursor, historyOptions, { signal })).resolves.toMatchObject({
      sessionId: id,
    })
    expect(sdkFrames.splice(0)).toEqual([withReadId(history), history])
    expect(workerFrames(replacementWrites)).not.toContainEqual(
      expect.objectContaining({ cancellableRead: true }),
    )
    replacementWrites.mockClear()
    const after = reopened.timeline.upto
    const frame = patchFrame(after)
    await expect(second.request(patchMethod, frame.params, offer)).rejects.toMatchObject(unavailableRead)
    await expect(session.projectUIPatch(after, undefined, openingOptions, { signal })).resolves.toMatchObject(
      {
        kind: 'patch',
        patch: { from: after, upto: after, sessionId: id },
      },
    )
    expect(sdkFrames.splice(0)).toEqual([withReadId(frame), frame])
    expect(replacementPatches()).toEqual([patchCommand(after)])
    replacementWrites.mockClear()
    await expect(
      replacement.request(patchMethod, frame.params, {
        metadata: { [META_KEY]: { readRequestId: 'new-worker-patch' } },
      }),
    ).resolves.toMatchObject({ kind: 'patch', patch: { from: after, upto: after, sessionId: id } })
    expect(replacementPatches()).toEqual([{ ...patchCommand(after), cancellableRead: true }])
    for (const method of workspaceMethods) {
      await expect(workspaceRead(second, method, id, 'A', 'old-worker')).rejects.toMatchObject(
        unavailableRead,
      )
      await Promise.all([
        expect(workspaceRead(replacement, method, id, 'B', 'old-worker')).resolves.toMatchObject(
          readResult(method, 'B'),
        ),
        expect(cancel(second, id, 'old-worker')).rejects.toMatchObject(unavailableRead),
      ])
      await expect(second.request(method, readParams(method, id, 'A'))).resolves.toMatchObject(
        readResult(method, 'A'),
      )
      await Promise.all([
        expect(workspaceRead(replacement, method, id, 'A', 'old-worker')).rejects.toMatchObject(
          cancelledRead,
        ),
        expect(cancel(replacement, id, 'old-worker')).resolves.toEqual({}),
        expect(workspaceRead(replacement, method, id, 'B', 'new-worker')).resolves.toMatchObject(
          readResult(method, 'B'),
        ),
      ])
    }
    const switched = await sdk.session.load(independent.id, { cwd: workspace })
    await expect(switched.workspaceList('B', { signal })).resolves.toMatchObject(listing('B'))
    expect(sdkFrames.splice(0)).toEqual([
      optedInFrame(listMethod, independent.id, 'B'),
      ordinaryFrame(listMethod, independent.id, 'B'),
    ])
    const ownership = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
    const owner = ownership.resolve(id)
    if (!owner) throw new Error('expected a session owner')
    expect(ownership.withdraw(id, owner.principalId)).toBe(true)
    await Promise.all([
      ...workspaceMethods.map((method) =>
        expect(sdkRead(session, method, 'A', signal)).rejects.toMatchObject({
          data: { code: 'CAPABILITY_DENIED' },
        }),
      ),
      expect(session.projectUIOpening(openingOptions, { signal })).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      }),
    ])
    expect(sdkFrames.splice(0)).toHaveLength(workspaceMethods.length + 1)
    await expect(switched.workspaceList('B', { signal })).resolves.toMatchObject(listing('B'))
    expect(sdkFrames.splice(0)).toEqual([ordinaryFrame(listMethod, independent.id, 'B')])
  } finally {
    adopt.mockRestore()
    await Promise.all([
      first.close(),
      second.close(),
      reconnected.close(),
      replacement.close(),
      sdk.close(),
      old.close(),
    ])
    await sup.close()
    storage.close()
  }
}, 120_000)
