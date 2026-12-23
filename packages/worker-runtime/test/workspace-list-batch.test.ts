import * as fs from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createWorkspaceInvocationPort } from '@agnes/core'
import type { HostSession } from '@agnes/host'
import {
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  validateMethod,
} from '@agnes/protocol'
import * as system from '@agnes/system-node'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionWorkspaceFiles } from '../src/workspace-files.js'
import * as git from '../src/workspace-git.js'
import { assertWorkspaceListBatchSize, sessionWorkspaceListBatch } from '../src/workspace-list-batch.js'

vi.mock('node:fs', { spy: true })

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'agh-list-batch-')))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function sessionFor(
  stat = async (_path: string): Promise<void> => {},
  options: { release?: () => void | Promise<void>; legacyRead?: () => boolean } = {},
) {
  const acquire = vi.fn(() => ({
    source: {
      root,
      approval: {},
      checkpoint: {},
      hookSandbox: {},
      documentReadScope: () => ({ root, ...(options.legacyRead?.() ? { legacyManagedRoot: root } : {}) }),
      fs: { stat },
    } as never,
    release: options.release ?? (() => {}),
  }))
  const session = {
    key: 'session',
    workspaceRoot: root,
    yolo: false,
    permissionContext: { sessionId: 'authority', policy: 'default', epoch: 0 },
    d: {
      workspaceInvocation: createWorkspaceInvocationPort(acquire),
      workspaceIdentity: {
        sessionKey: 'session',
        canonicalRoot: root,
        workspaceId: 'workspace',
        authorityRevision: 1,
      },
    },
  }
  return { session: session as unknown as HostSession, acquire, state: session }
}

function batch(session: HostSession, paths: readonly string[]) {
  const overall = new AbortController()
  const items = paths.map(() => new AbortController())
  const params = { sessionId: session.key, items: paths.map((path, i) => ({ path, requestId: `r${i}` })) }
  return {
    overall,
    items,
    params,
    run: () =>
      sessionWorkspaceListBatch(
        session,
        params,
        overall.signal,
        items.map(({ signal }) => signal),
      ),
  }
}

it('matches ordinary listings in request order and shares Git in one workspace invocation', async () => {
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'one.txt'), '')
  const status = vi.spyOn(git, 'readGitStatus').mockResolvedValue({
    status: 'available',
    marks: new Map([['src/one.txt', 'untracked']]),
  })
  const { session, acquire } = sessionFor()
  const paths = ['src', '']
  const ordinary = await Promise.all(paths.map((path) => sessionWorkspaceFiles(session, 'list', path)))
  status.mockClear()
  acquire.mockClear()
  const reply = await batch(session, paths).run()
  expect(validateMethod('_agnes/v1/session.workspace.listBatch', 'result', reply).ok).toBe(true)
  expect(reply.items).toEqual(
    ordinary.map((result, index) => ({ index, result: { ...result, observedAt: expect.any(String) } })),
  )
  expect(acquire).toHaveBeenCalledTimes(1)
  expect(status).toHaveBeenCalledTimes(1)
  await sessionWorkspaceFiles(session, 'list', 'src', true)
  expect(status).toHaveBeenCalledTimes(1)
  await batch(session, ['src']).run()
  expect(status).toHaveBeenCalledTimes(2)
})

type InvalidBatch = [string, SessionWorkspaceListBatchParams & { readRequestId?: string }]
const invalidCases: InvalidBatch[] = [
  ['mismatched session', { sessionId: 'another', items: [{ path: '', requestId: 'r' }] }],
  ['empty batch', { sessionId: 'session', items: [] }],
  [
    'five items',
    {
      sessionId: 'session',
      items: Array.from({ length: 5 }, (_, i) => ({ path: `d${i}`, requestId: `r${i}` })),
    },
  ],
  [
    'duplicate paths',
    {
      sessionId: 'session',
      items: [
        { path: '', requestId: 'a' },
        { path: '', requestId: 'b' },
      ],
    },
  ],
  [
    'duplicate IDs',
    {
      sessionId: 'session',
      items: [
        { path: '', requestId: 'a' },
        { path: 'src', requestId: 'a' },
      ],
    },
  ],
  ['batch-wide ID', { sessionId: 'session', items: [{ path: '', requestId: 'r' }], readRequestId: 'extra' }],
  ...[
    '.',
    'src//nested',
    'src/../nested',
    'src/./nested',
    'src/',
    '/src',
    'C:src',
    'src\\nested',
    'src\0',
    'x'.repeat(4097),
  ].map(
    (path): InvalidBatch => [
      'noncanonical or overlong path',
      { sessionId: 'session', items: [{ path, requestId: 'r' }] },
    ],
  ),
  ...['', 'x'.repeat(129)].map(
    (requestId): InvalidBatch => [
      'out-of-range ID length',
      { sessionId: 'session', items: [{ path: '', requestId }] },
    ],
  ),
]

it.each(invalidCases)('fails closed before acquiring authority for %s', async (_name, params) => {
  const { session, acquire } = sessionFor()
  const { overall, items } = batch(session, ['', 'src', 'a', 'b', 'c'])
  const count = params.items.length
  await expect(
    sessionWorkspaceListBatch(
      session,
      params,
      overall.signal,
      items.slice(0, count).map(({ signal }) => signal),
    ),
  ).rejects.toEqual(rpcError('INVALID_PARAMS'))
  expect(acquire).not.toHaveBeenCalled()
})

it('requires a distinct registered signal at each request index', async () => {
  const { session, acquire } = sessionFor()
  const { params, overall, items } = batch(session, ['', 'src'])
  const signal = items[0]?.signal as AbortSignal
  for (const signals of [[signal], [signal, signal], [signal, overall.signal], Array<AbortSignal>(2)]) {
    await expect(sessionWorkspaceListBatch(session, params, overall.signal, signals)).rejects.toEqual(
      rpcError('INVALID_PARAMS'),
    )
  }
  expect(acquire).not.toHaveBeenCalled()
})

it('rejects an already cancelled batch without entering workspace authority', async () => {
  const { session, acquire } = sessionFor()
  const read = batch(session, [''])
  read.overall.abort(new Error('private cancellation detail'))
  await expect(read.run()).rejects.toEqual(rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }))
  expect(acquire).not.toHaveBeenCalled()
})

it('requires the Host root identity before entering workspace authority', async () => {
  const { session, acquire, state } = sessionFor()
  const identity = state.d.workspaceIdentity
  Object.assign(state.d, { workspaceIdentity: undefined })
  await expect(batch(session, ['']).run()).rejects.toEqual(
    rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED' }),
  )
  expect(acquire).not.toHaveBeenCalled()
  state.d.workspaceIdentity = identity
  await expect(batch(session, ['']).run()).resolves.toMatchObject({ items: [{ result: { path: '' } }] })
})

it('stops reading ignore rules between chunks when its directory is cancelled', async () => {
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', '.aghignore'), `#${'x'.repeat(200 * 1024)}`)
  const reading = gate()
  const release = gate()
  const { read } = await vi.importActual<typeof fs>('node:fs')
  type ReadChunk = (
    fd: number,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (error: NodeJS.ErrnoException | null, count: number, buffer: Buffer) => void,
  ) => void
  const observed = vi
    .spyOn(fs as { read: ReadChunk }, 'read')
    .mockImplementation((fd, buffer, offset, length, position, callback) => {
      reading.release()
      void release.promise.then(() => read(fd, buffer, offset, length, position, callback))
    })
  const request = batch(sessionFor().session, ['src'])
  const pending = request.run()
  try {
    await Promise.race([reading.promise, pending])
    request.items[0]?.abort()
    release.release()
    await expect(pending).resolves.toEqual({ items: [{ index: 0, error: 'SESSION_READ_CANCELLED' }] })
    expect(observed).toHaveBeenCalledTimes(1)
  } finally {
    release.release()
    await pending
  }
})

it.each(['binary', 'oversized', 'symlink', 'unreadable'])(
  'skips a %s ignore file just as ordinary list does',
  async (kind) => {
    const dir = join(root, 'src')
    const ignore = join(dir, '.aghignore')
    await mkdir(dir)
    await writeFile(join(dir, 'visible'), '')
    if (kind === 'symlink') {
      const target = join(root, 'ignore-target')
      await writeFile(target, 'visible\n')
      await symlink(target, ignore, 'file')
    } else if (kind === 'unreadable') {
      const open = system.openCanonicalFileSync
      await writeFile(ignore, 'visible\n')
      vi.spyOn(system, 'openCanonicalFileSync').mockImplementation((path) => {
        if (path === ignore) throw Object.assign(new Error('private OS detail'), { code: 'EACCES' })
        return open(path)
      })
    } else {
      await writeFile(ignore, kind === 'binary' ? Buffer.from([0]) : Buffer.alloc(256 * 1024 + 1, 120))
    }
    const { session } = sessionFor()
    expect(await sessionWorkspaceFiles(session, 'list', 'src')).toMatchObject({
      entries: expect.arrayContaining([{ name: 'visible', kind: 'file' }]),
    })
    expect((await batch(session, ['src']).run()).items).toEqual([
      {
        index: 0,
        result: expect.objectContaining({
          path: 'src',
          entries: expect.arrayContaining([{ name: 'visible', kind: 'file' }]),
        }),
      },
    ])
  },
)

it('keeps last-match ignore behavior without looking under a hidden parent', async () => {
  await mkdir(join(root, 'src'))
  await writeFile(join(root, '.gitignore'), '*.tmp\n')
  await writeFile(join(root, '.aghignore'), '!kept.tmp\n')
  await writeFile(join(root, 'src', 'kept.tmp'), '')
  await writeFile(join(root, 'src', 'ignored.tmp'), '')
  const { session } = sessionFor()
  expect((await batch(session, ['src']).run()).items).toEqual([
    { index: 0, result: expect.objectContaining({ entries: [{ name: 'kept.tmp', kind: 'file' }] }) },
  ])
})

it('keeps missing, non-directories, ignored directories and authority errors local to the item', async () => {
  await mkdir(join(root, 'hidden', 'nested'), { recursive: true })
  await mkdir(join(root, 'blocked'))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'hidden', 'nested', '.aghignore'), '!hidden/\n')
  await writeFile(join(root, '.aghignore'), 'hidden/\n')
  await writeFile(join(root, 'file'), '')
  await writeFile(join(root, 'blocked-file'), '')
  await symlink(join(root, 'src'), join(root, 'linked'), 'dir')
  const stat = vi.fn(async (path: string) => {
    if (path === join(root, 'blocked') || path === join(root, 'blocked-file'))
      throw new Error('private adapter detail')
  })
  const status = vi
    .spyOn(git, 'readGitStatus')
    .mockResolvedValue({ status: 'not-repository', marks: new Map() })
  const { session } = sessionFor(stat)
  const refused = await batch(session, ['missing', 'file', 'hidden/nested', 'blocked']).run()
  expect(refused.items).toEqual([
    { index: 0, error: 'WORKSPACE_PATH_NOT_FOUND' },
    { index: 1, error: 'WORKSPACE_PATH_INVALID' },
    { index: 2, error: 'WORKSPACE_PATH_DENIED' },
    { index: 3, error: 'WORKSPACE_PATH_DENIED' },
  ])
  expect(status).not.toHaveBeenCalled()
  expect(stat).not.toHaveBeenCalledWith(join(root, 'hidden', 'nested', '.aghignore'))
  expect((await batch(session, ['linked', 'src', 'blocked-file', 'hidden/nested']).run()).items).toEqual([
    { index: 0, error: 'WORKSPACE_PATH_DENIED' },
    { index: 1, result: expect.objectContaining({ path: 'src', entries: [] }) },
    { index: 2, error: 'WORKSPACE_PATH_DENIED' },
    { index: 3, error: 'WORKSPACE_PATH_DENIED' },
  ])
  expect(status).toHaveBeenCalledTimes(1)
  expect(await sessionWorkspaceFiles(session, 'list', 'hidden/nested')).toMatchObject({
    path: 'hidden/nested',
  })
})

it('snapshots request order before I/O and overlaps four directory listings despite a slow item', async () => {
  const paths = ['slow', 'right', 'left', 'last']
  const entered = new Set<string>()
  const release = gate()
  const slow = gate()
  for (const path of paths) {
    await mkdir(join(root, path))
    await writeFile(join(root, path, 'marker'), '')
  }
  const { session } = sessionFor(async (path) => {
    if (basename(path) !== 'marker') return
    entered.add(path)
    await (path === join(root, 'slow', 'marker') ? slow : release).promise
  })
  const read = batch(session, paths)
  const done = vi.fn()
  const pending = read.run().then((result) => {
    done()
    return result
  })
  try {
    read.params.items.reverse()
    await vi.waitFor(() => expect(entered.size).toBe(4))
    release.release()
    read.items[0]?.abort(new Error('private cancellation detail'))
    expect(done).not.toHaveBeenCalled()
    slow.release()
    expect((await pending).items).toEqual([
      { index: 0, error: 'SESSION_READ_CANCELLED' },
      ...paths.slice(1).map((path, index) => ({
        index: index + 1,
        result: expect.objectContaining({ path, entries: [{ name: 'marker', kind: 'file' }] }),
      })),
    ])
  } finally {
    release.release()
    slow.release()
    await pending
  }
})

it('skips pre-cancelled items and removes a completed item cancelled during invocation release', async () => {
  await mkdir(join(root, 'early'))
  await mkdir(join(root, 'late'))
  await writeFile(join(root, 'early', 'unread-marker'), '')
  await writeFile(join(root, 'late', 'synthetic-name'), '')
  const releasing = gate()
  const release = gate()
  const stat = vi.fn(async (_path: string) => {})
  const { session, acquire } = sessionFor(stat, {
    release: () => {
      releasing.release()
      return release.promise
    },
  })
  const read = batch(session, ['early', 'late', ''])
  read.items[0]?.abort()
  const pending = read.run()
  try {
    await Promise.race([releasing.promise, pending])
    read.items[1]?.abort()
    release.release()
    expect((await pending).items).toEqual([
      { index: 0, error: 'SESSION_READ_CANCELLED' },
      { index: 1, error: 'SESSION_READ_CANCELLED' },
      { index: 2, result: expect.objectContaining({ path: '' }) },
    ])
    expect(stat).not.toHaveBeenCalledWith(join(root, 'early', 'unread-marker'))
    expect(stat).toHaveBeenCalledWith(join(root, 'late', 'synthetic-name'))
    for (const item of read.items) item.abort()
    expect((await read.run()).items).toEqual(
      read.items.map((_, index) => ({ index, error: 'SESSION_READ_CANCELLED' })),
    )
    expect(acquire).toHaveBeenCalledTimes(1)
  } finally {
    release.release()
    await pending
  }
})

it.each(['root authority', 'authority mode', 'invocation binding', 'document scope', 'root replacement'])(
  'refuses the whole batch and recovers after %s changes',
  async (change) => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'entry'), '')
    const backup = `${root}-previous`
    let changed = false
    let armed = true
    const { session, state } = sessionFor(
      async (path) => {
        if (path === root && changed && change === 'root authority') throw new Error('private refusal')
        if (!armed || path !== join(root, 'src', 'entry')) return
        armed = false
        changed = true
        if (change === 'authority mode') state.yolo = true
        if (change === 'invocation binding')
          state.d.workspaceInvocation = sessionFor().state.d.workspaceInvocation
        if (change === 'root replacement') {
          await rename(root, backup)
          await mkdir(root)
        }
      },
      { legacyRead: () => changed && change === 'document scope' },
    )
    const port = state.d.workspaceInvocation
    try {
      await expect(batch(session, ['src', '']).run()).rejects.toEqual(
        rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED' }),
      )
      state.yolo = false
      state.d.workspaceInvocation = port
      changed = false
      if (change === 'root replacement') {
        await rm(root, { recursive: true, force: true })
        await rename(backup, root)
      }
      expect((await batch(session, ['src']).run()).items).toEqual([
        {
          index: 0,
          result: expect.objectContaining({ path: 'src', entries: [{ name: 'entry', kind: 'file' }] }),
        },
      ])
    } finally {
      await rm(backup, { recursive: true, force: true })
    }
  },
)

it.each([
  'rule added',
  'rule removed',
  'rule became unreadable',
  'rule authority denied',
  'directory replaced',
  'directory denied',
])('rechecks a fast directory after its slow peer finishes (%s)', async (change) => {
  for (const dir of ['fast', 'slow']) {
    await mkdir(join(root, dir))
    await writeFile(join(root, dir, 'entry'), '')
  }
  const visited = gate()
  const slow = gate()
  let changed = false
  const ignore = join(root, 'fast', '.aghignore')
  if (change === 'rule removed' || change === 'rule became unreadable' || change === 'rule authority denied')
    await writeFile(ignore, 'concealed\n')
  if (change === 'rule became unreadable') {
    const open = system.openCanonicalFileSync
    vi.spyOn(system, 'openCanonicalFileSync').mockImplementation((path) => {
      if (changed && path === ignore) throw Object.assign(new Error('private OS detail'), { code: 'EACCES' })
      return open(path)
    })
  }
  const { session } = sessionFor(async (path) => {
    if (changed && change === 'directory denied' && path === join(root, 'fast')) throw new Error('revoked')
    if (changed && change === 'rule authority denied' && path === ignore)
      throw Object.assign(new Error('private authority detail'), { code: 'EACCES' })
    if (path === join(root, 'fast', 'entry')) visited.release()
    if (path === join(root, 'slow', 'entry')) await slow.promise
  })
  const pending = batch(session, ['fast', 'slow']).run()
  try {
    await Promise.race([visited.promise, pending])
    if (change === 'rule added') await writeFile(ignore, 'entry\n')
    if (change === 'rule removed') await rm(ignore)
    if (change === 'directory replaced') {
      await rename(join(root, 'fast'), join(root, 'old-fast'))
      await mkdir(join(root, 'fast'))
    }
    changed = true
    slow.release()
    expect((await pending).items).toEqual([
      { index: 0, error: 'WORKSPACE_PATH_DENIED' },
      { index: 1, result: expect.objectContaining({ path: 'slow' }) },
    ])
  } finally {
    slow.release()
    await pending
  }
})

it('enforces an inclusive 4 MiB limit on serialized UTF-8 bytes', () => {
  const entry = { name: '', kind: 'file' } as const
  const exact: SessionWorkspaceListBatchResult = {
    items: [
      {
        index: 0,
        result: {
          path: '',
          gitStatus: 'available',
          entries: [entry],
          observedAt: '',
          revision: 'r',
          truncated: false,
        },
      },
    ],
  }
  const name = `${'文'.repeat(1024 * 1024)}"\n`
  const listing = exact.items[0]
  if (!listing || !('result' in listing)) throw new Error('invalid test fixture')
  listing.result.entries = [{ ...entry, name }]
  const remainder = 4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(exact))
  listing.result.entries = [{ ...entry, name: name + 'a'.repeat(remainder) }]
  expect(JSON.stringify(exact).length).toBeLessThan(4 * 1024 * 1024)
  expect(() => assertWorkspaceListBatchSize(exact)).not.toThrow()
  listing.result.entries = [{ ...entry, name: name + 'a'.repeat(remainder + 1) }]
  expect(() => assertWorkspaceListBatchSize(exact)).toThrow(
    expect.objectContaining({ data: { code: 'RESULT_TOO_LARGE' } }),
  )
})
