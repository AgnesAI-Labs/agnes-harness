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
import { META_KEY, type SessionReferenceSearchResult } from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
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
  const profile = buildProfile(dir)
  const profileFile = join(dir, 'profile.json')
  writeFileSync(profileFile, JSON.stringify(profile))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
  const tables = adaptHostTables(storage.tables('@agnes/daemon'))
  process.env.AGNES_FAKE_WORKER_READ = '1'
  process.env.AGNES_FAKE_WORKER_TURNS = '4'
  vi.stubEnv('AGNES_FAKE_WORKER_REFERENCES', '1')
  const sup = await startSupervisor({
    config: configFor(dir),
    profile,
    profileDir: join(dir, 'profiles', 'local-dev'),
    profileFile,
    workspaceRoot: workspace,
    jobTables: tables,
    processIdentity,
    ...workerSpawnOpts,
  }).finally(() => {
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
