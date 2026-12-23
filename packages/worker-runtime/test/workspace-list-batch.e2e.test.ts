import * as children from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkspaceInvocationPort } from '@agnes/core'
import type { HostSession } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionWorkspaceFiles } from '../src/workspace-files.js'
import { waitForWorkspaceGit } from '../src/workspace-git.js'
import { sessionWorkspaceListBatch } from '../src/workspace-list-batch.js'

vi.mock('node:child_process', { spy: true })

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'agh-list-batch-git-')))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'entry'), '')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

function makeSession() {
  return {
    key: 'synthetic-session',
    workspaceRoot: root,
    yolo: false,
    d: {
      workspaceInvocation: createWorkspaceInvocationPort(() => ({
        source: {
          root,
          approval: {},
          checkpoint: {},
          hookSandbox: {},
          fs: { stat: async () => {} },
        } as never,
        release() {},
      })),
    },
  } as unknown as HostSession
}

function runBatch(session: HostSession) {
  const overall = new AbortController()
  const first = new AbortController()
  const second = new AbortController()
  const pending = sessionWorkspaceListBatch(
    session,
    {
      sessionId: session.key,
      items: [
        { path: 'src', requestId: 'child' },
        { path: '', requestId: 'root' },
      ],
    },
    overall.signal,
    [first.signal, second.signal],
  )
  return { pending, overall, first, second }
}

async function holdGit(phase: 'config' | 'status') {
  const { spawn } = await vi.importActual<typeof children>('node:child_process')
  const held: Array<{ child: ReturnType<typeof spawn>; closed: boolean }> = []
  vi.mocked(children.spawn).mockImplementation((_bin, argv) => {
    const output = argv?.includes('status') ? 'process.stdout.write("?? src/entry\\0")' : ''
    if (!argv?.includes(phase)) return spawn(process.execPath, ['-e', output])
    const child = spawn(process.execPath, [
      '-e',
      `process.stdin.on("end", () => { ${output} }); process.stdin.resume()`,
    ])
    const read = { child, closed: false }
    held.push(read)
    child.once('close', () => {
      read.closed = true
    })
    return child
  })
  return held
}

it('matches ordinary directory results in a real repository', async () => {
  children.execFileSync('git', ['init', '--quiet', root], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  await writeFile(join(root, '.aghignore'), '*.tmp\n')
  await writeFile(join(root, 'src', 'local.tmp'), '')
  const session = makeSession()
  const ordinary = await Promise.all(['src', ''].map((path) => sessionWorkspaceFiles(session, 'list', path)))
  const { pending } = runBatch(session)
  const reply = await pending
  expect(reply.items).toEqual(
    ordinary.map((result, index) => ({
      index,
      result: { ...result, observedAt: expect.any(String) },
    })),
  )
  expect(reply.items[0]).toMatchObject({
    result: { gitStatus: 'available', entries: [{ name: 'entry', kind: 'file', git: 'untracked' }] },
  })
})

it('preserves the ordinary 500-entry ceiling in four multibyte directories', async () => {
  const session = makeSession()
  const paths = ['code', 'docs', 'data', 'test']
  const name = (i: number) => `${'文'.repeat(64)}-${String(i).padStart(3, '0')}`
  await Promise.all(
    paths.map(async (path) => {
      const dir = join(root, path)
      await mkdir(dir, { recursive: true })
      for (let i = 0; i <= 500; i++) await writeFile(join(dir, name(i)), '')
    }),
  )
  const reply = await sessionWorkspaceListBatch(
    session,
    { sessionId: session.key, items: paths.map((path) => ({ path, requestId: path })) },
    new AbortController().signal,
    paths.map(() => new AbortController().signal),
  )
  expect(reply.items).toHaveLength(4)
  for (const [index, item] of reply.items.entries()) {
    if (!('result' in item)) throw new Error(`listing failed: ${item.error}`)
    expect(item.result).toMatchObject({ path: paths[index], truncated: true })
    expect(item.result.entries).toHaveLength(500)
    expect(item.result.entries.at(-1)?.name).toBe(name(499))
  }
})

it('isolates the shared Git child from one item cancel and from a concurrent ordinary read', async () => {
  await mkdir(join(root, '.git'))
  const held = await holdGit('status')
  const session = makeSession()
  const read = runBatch(session)
  const peer = sessionWorkspaceFiles(session, 'list', 'src', false, new AbortController().signal)
  try {
    await vi.waitFor(() => expect(held).toHaveLength(2), { interval: 5 })
    const closing = waitForWorkspaceGit(read.overall.signal)
    expect(closing).toBeDefined()
    read.first.abort()
    expect(waitForWorkspaceGit(read.overall.signal)).toBe(closing)
    for (const { child } of held) child.stdin?.end()
    const [reply, independent] = await Promise.all([read.pending, peer])
    expect(reply.items).toEqual([
      { index: 0, error: 'SESSION_READ_CANCELLED' },
      {
        index: 1,
        result: expect.objectContaining({ entries: [{ name: 'src', kind: 'directory', git: 'untracked' }] }),
      },
    ])
    expect(independent).toMatchObject({ entries: [{ name: 'entry', kind: 'file', git: 'untracked' }] })
    expect(held.map(({ child }) => child.exitCode)).toEqual([0, 0])
    expect(waitForWorkspaceGit(read.overall.signal)).toBeUndefined()
  } finally {
    for (const { child } of held) child.stdin?.end()
    await Promise.allSettled([read.pending, peer])
  }
})

it.each(['cancel all items', 'stop the worker'] as const)(
  'closes the owned Git child when asked to %s',
  async (action) => {
    await mkdir(join(root, '.git'))
    const held = await holdGit(action === 'cancel all items' ? 'config' : 'status')
    const read = runBatch(makeSession())
    const outcome = Promise.allSettled([read.pending])
    try {
      await vi.waitFor(() => expect(held).toHaveLength(1), { interval: 5 })
      const closing = waitForWorkspaceGit(read.overall.signal)
      expect(closing).toBeDefined()
      if (action === 'cancel all items') {
        read.first.abort()
        read.second.abort()
      } else {
        read.overall.abort(new Error('private shutdown detail'))
      }
      await closing
      expect(held).toHaveLength(1)
      expect(held[0]).toMatchObject({ closed: true, child: { signalCode: 'SIGKILL' } })
      expect(waitForWorkspaceGit(read.overall.signal)).toBeUndefined()
      if (action === 'cancel all items') {
        await expect(read.pending).resolves.toEqual({
          items: [
            { index: 0, error: 'SESSION_READ_CANCELLED' },
            { index: 1, error: 'SESSION_READ_CANCELLED' },
          ],
        })
      } else {
        await expect(read.pending).rejects.toEqual(
          rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }),
        )
      }
    } finally {
      for (const { child } of held) child.stdin?.end()
      await outcome
    }
  },
)
