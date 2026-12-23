import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canonicalJson,
  createSqliteStorage,
  DEFAULT_COMPUTER_USE,
  hashInput,
  type ResolvedProfile,
  sha256hex,
} from '@agnes/host'
import { type ApisListResult, META_KEY, type SessionReferenceSearchResult } from '@agnes/protocol'
import {
  createClient,
  type JsonRpcRequest,
  memoryJournal,
  type PermissionOutcome,
  RpcConnection,
  TransportClosed,
  unixTransport,
} from '@agnes/sdk'
import { afterEach, expect, it, vi } from 'vitest'
import { type DaemonConfig, DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { daemonSocketPaths } from '../src/supervisor/socket-paths.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'
import { startSupervisor } from '../src/supervisor/supervisor.js'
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

async function startFixtureSupervisor(dir: string, workspace: string) {
  const profile = buildProfile(dir)
  const profileFile = join(dir, 'profile.json')
  writeFileSync(profileFile, JSON.stringify(profile))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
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
const workspaceMethods = [browseMethod, listMethod, readMethod] as const
type WorkspaceMethod = (typeof workspaceMethods)[number]
const cancelReadMethod = '_agnes/v1/session.read.cancel'
const workspaceReadFrames = new Set<string>([...workspaceMethods, cancelReadMethod])
const cancellationMeta = ['agentCapabilities', '_meta', META_KEY, 'sessionReadCancellation']
const cancellableMethods = workspaceMethods.map((method) => method.slice('_agnes/v1/'.length))
const readRefusal = (code: string) => ({ rpc: { message: 'SEMANTIC_REJECTED', data: { code } } })
const cancelledRead = readRefusal('SESSION_READ_CANCELLED')
const unavailableRead = readRefusal('SESSION_READ_CANCELLATION_UNAVAILABLE')
const duplicateRead = { rpc: { message: 'INVALID_PARAMS' } }

function observingClient(path: string, clientId: string, onRequest: (request: JsonRpcRequest) => void) {
  return createClient({
    transport: localSdkTransport(path),
    journal: memoryJournal(clientId),
    transportFactories: {
      unix: (options) => async (handlers) => {
        if (options.kind !== 'unix') throw new Error('expected a local transport')
        const wire = await unixTransport(options)(handlers)
        return {
          ...wire,
          send(message) {
            const sent = wire.send(message)
            if ('id' in message && 'method' in message) onRequest(message)
            return sent
          },
        }
      },
    },
  })
}

it('scopes cancellable workspace reads to a local connection, session and admitted worker', async () => {
  const dir = tempDir('agnes-browse-data-')
  const workspace = tempDir('agnes-browse-ws-')
  for (const path of ['A', 'B']) {
    mkdirSync(join(workspace, path))
    writeFileSync(join(workspace, path, `${path}.txt`), `file in ${path}`)
  }
  vi.stubEnv('AGNES_FAKE_WORKER_PERMISSION', '1')
  vi.stubEnv('AGNES_FAKE_WORKER_TURNS', '4')
  const { sup, storage } = await startFixtureSupervisor(dir, workspace)
  const transport = localSdkTransport(sup.socketPath)
  const oldFrames: JsonRpcRequest[] = []
  let abortLegacyRead: (() => void) | undefined
  const old = observingClient(sup.socketPath, 'browse-before-worker', (frame) => {
    if (workspaceReadFrames.has(frame.method)) oldFrames.push(frame)
    if (frame.method === listMethod || frame.method === readMethod) abortLegacyRead?.()
  })
  const sdkFrames: JsonRpcRequest[] = []
  let abortSdkRead: (() => void) | undefined
  let reportCancel: ((frame: JsonRpcRequest) => void) | undefined
  const sdk = observingClient(sup.socketPath, 'browse-sdk', (frame) => {
    if (frame.method === browseMethod || frame.method === listMethod || frame.method === readMethod) {
      sdkFrames.push(frame)
      abortSdkRead?.()
    }
    if (frame.method === cancelReadMethod) reportCancel?.(frame)
  })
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
  const params = (sessionId: string, path: string) => ({ sessionId, path })
  const readParams = (method: WorkspaceMethod, sessionId: string, dir: string) =>
    params(sessionId, method === readMethod ? `${dir}/${dir}.txt` : dir)
  const readResult = (method: WorkspaceMethod, dir: string) => {
    if (method === readMethod) return { path: `${dir}/${dir}.txt`, text: `file in ${dir}` }
    return { ...listing(dir), gitStatus: method === listMethod ? 'not-repository' : 'unavailable' }
  }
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
    for (const [method, call] of [
      [listMethod, legacySession.workspaceList.bind(legacySession)],
      [readMethod, legacySession.workspaceRead.bind(legacySession)],
    ] as const) {
      const abort = new AbortController()
      abortLegacyRead = () => abort.abort(new Error('legacy selection changed after send'))
      await expect(call(readParams(method, id, 'A').path, { signal: abort.signal })).resolves.toMatchObject(
        readResult(method, 'A'),
      )
      expect(abort.signal.aborted).toBe(true)
    }
    abortLegacyRead = undefined
    expect(sessionMethods(await old.apis())).not.toContain(cancelReadMethod)
    expect(oldFrames).toEqual(
      workspaceMethods.map((method) => ({
        jsonrpc: '2.0',
        id: expect.any(Number),
        method,
        params: readParams(method, id, 'A'),
      })),
    )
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
    ] as const) {
      const aFirst = `${method}-A-first`
      const bFirst = `${method}-B-first`
      const aReturn = `${method}-A-return`
      // The duplicate uses a different method. The first request keeps this ID and completes.
      await Promise.all([
        expect(workspaceRead(first, method, id, 'A', aFirst)).resolves.toMatchObject(readResult(method, 'A')),
        expect(workspaceRead(first, otherMethod, id, 'B', aFirst)).rejects.toMatchObject(duplicateRead),
      ])
      // Reuse the completed ID. Only the addressed connection, session and request lose their reads.
      await Promise.all([
        expect(workspaceRead(second, otherMethod, id, 'B', aFirst)).resolves.toMatchObject(
          readResult(otherMethod, 'B'),
        ),
        expect(workspaceRead(first, method, id, 'A', aFirst)).rejects.toMatchObject(cancelledRead),
        expect(workspaceRead(first, method, id, 'B', bFirst)).rejects.toMatchObject(cancelledRead),
        expect(workspaceRead(first, otherMethod, independent.id, 'B', aFirst)).resolves.toMatchObject(
          readResult(otherMethod, 'B'),
        ),
        expect(workspaceRead(first, otherMethod, id, 'B', 'unrelated')).resolves.toMatchObject(
          readResult(otherMethod, 'B'),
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

    for (const [method, call] of [
      [browseMethod, session.workspaceBrowse.bind(session)],
      [listMethod, session.workspaceList.bind(session)],
      [readMethod, session.workspaceRead.bind(session)],
    ] as const) {
      const abort = new AbortController()
      const reason = new Error('workspace selection changed')
      const sentCancel = new Promise<JsonRpcRequest>((resolve) => {
        reportCancel = resolve
      })
      abortSdkRead = () => abort.abort(reason)
      const input = readParams(method, id, 'B')
      await expect(call(input.path, { signal: abort.signal })).rejects.toBe(reason)
      const sdkCancel = await sentCancel
      const sdkMeta = sdkFrames[0]?._meta?.[META_KEY] as { readRequestId: string } | undefined
      expect(sdkFrames.splice(0)).toEqual([
        expect.objectContaining({
          method,
          params: input,
          _meta: { [META_KEY]: { readRequestId: expect.any(String) } },
        }),
      ])
      expect(sdkCancel.params).toEqual({ sessionId: id, requestId: sdkMeta?.readRequestId })
      reportCancel = undefined
      abortSdkRead = undefined
      await expect(call(input.path)).resolves.toMatchObject(readResult(method, 'B'))
      expect(sdkFrames.splice(0)).toEqual([{ jsonrpc: '2.0', id: expect.any(Number), method, params: input }])
    }

    expect(approvalSignal.aborted).toBe(false)
    allowTurn({ verdict: 'allowed-once' })
    await expect(turn).resolves.toMatchObject({ reason: 'completed' })
    expect(readFileSync(join(dir, 'permission-dispatched'), 'utf8')).toBe('yes')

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
    await expect(session.workspaceList('A', { signal })).rejects.toMatchObject(unavailableRead)
    await expect(session.workspaceRead('A/A.txt', { signal })).rejects.toMatchObject(unavailableRead)
    expect(sdkFrames.splice(0)).toEqual(
      ([listMethod, readMethod] satisfies WorkspaceMethod[]).map((method) =>
        expect.objectContaining({
          method,
          params: readParams(method, id, 'A'),
          _meta: { [META_KEY]: { readRequestId: expect.any(String) } },
        }),
      ),
    )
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
  } finally {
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
