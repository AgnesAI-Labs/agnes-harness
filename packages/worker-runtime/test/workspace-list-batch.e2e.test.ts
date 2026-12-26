import * as children from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Duplex } from 'node:stream'
import { createWorkspaceInvocationPort } from '@agnes/core'
import type { HostSession } from '@agnes/host'
import { LocalGate } from '@agnes/plugin-runtime/host'
import { rpcError } from '@agnes/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkerReplyFrame } from '../src/frames.js'
import { encodeFrame } from '../src/framing.js'
import { runWorker } from '../src/main.js'
import { sessionWorkspaceFiles } from '../src/workspace-files.js'
import { waitForWorkspaceGit } from '../src/workspace-git.js'
import { sessionWorkspaceListBatch } from '../src/workspace-list-batch.js'
import { realHosted } from './real-hosted.js'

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
    permissionContext: { sessionId: 'authority', policy: 'default', epoch: 0 },
    d: {
      workspaceIdentity: {
        sessionKey: 'synthetic-session',
        canonicalRoot: root,
        workspaceId: 'workspace',
        authorityRevision: 1,
      },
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

async function holdGit(phase: 'config' | 'status', allowKill?: Promise<void>) {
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
    if (allowKill) {
      const kill = child.kill.bind(child)
      child.kill = (signal) => {
        void allowKill.then(() => kill(signal))
        return true
      }
    }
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

function deferred() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, promise }
}

async function worker(idleMs = 0, generation = 1) {
  const t = await realHosted({ limits: { 'worker.session_idle_close_ms': idleMs } })
  const written: WorkerReplyFrame[] = []
  const link = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const frame = JSON.parse(String(chunk))
      if (frame.kind === 'reply') written.push(frame)
      done()
    },
  })
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  const profile = join(t.root, 'worker-profile.json')
  await writeFile(profile, JSON.stringify(t.host.profile))
  await runWorker(
    {
      AGH_HOME: t.root,
      AGNES_PROFILE: 'local-dev',
      AGNES_PROFILE_FILE: profile,
      AGNES_WORKER_TOKEN: 'fixture',
      AGNES_SUPERVISOR_SOCKET: join(t.root, 'fixture.sock'),
      AGNES_WORKER_KEY: '@shared',
      AGNES_WORKER_GENERATION: String(generation),
    },
    { connect: async () => link, gate: null },
    { buildHost: async () => t.host },
  )
  const send = (...frames: unknown[]) => link.emit('data', Buffer.concat(frames.map(encodeFrame)))
  const replies = (requestId: string) => written.filter((frame) => frame.requestId === requestId)
  const reply = async (requestId: string) => {
    await vi.waitFor(() => expect(replies(requestId).length).toBeGreaterThan(0), { interval: 5 })
    return replies(requestId)[0]
  }
  const open = async (key = 'worker-session') => {
    const frame = t.openFrame(key)
    send(frame)
    expect((await reply(frame.requestId))?.error).toBeUndefined()
    const session = t.host.kernel.get(key)
    if (!session) throw new Error(`missing test session ${key}`)
    return session
  }
  const shutdown = () => send({ kind: 'close', reason: 'fixture shutdown' })
  const close = async () => {
    if (!link.destroyed) shutdown()
    await vi.waitFor(() => expect(link.destroyed).toBe(true))
    await t.close()
  }
  return { ...t, send, reply, replies, open, shutdown, close, link, exit }
}

function listBatch(requestId: string, paths: readonly string[], sessionKey = 'worker-session') {
  return {
    kind: 'command',
    method: 'workspaceListBatch',
    cancellableRead: true,
    requestId,
    sessionKey,
    params: {
      sessionId: sessionKey,
      items: paths.map((path, index) => ({ path, requestId: `${requestId}:${index}` })),
    },
  } as const
}

const cancelItem = (command: ReturnType<typeof listBatch>, index: unknown) => ({
  kind: 'session.read.cancelItem',
  requestId: command.requestId,
  sessionKey: command.sessionKey,
  index,
})

const cancelBatch = (command: ReturnType<typeof listBatch>) => ({
  kind: 'session.read.cancel',
  requestId: command.requestId,
  sessionKey: command.sessionKey,
})

function workspacePort(
  session: HostSession,
  stat: (path: string) => Promise<void>,
  release: () => void | Promise<void> = () => {},
) {
  Object.assign(session.d, {
    workspacePublication: undefined,
    workspaceInvocation: createWorkspaceInvocationPort(() => ({
      source: {
        root: session.workspaceRoot,
        approval: {},
        checkpoint: {},
        hookSandbox: {},
        fs: { stat },
      } as never,
      release,
    })),
  })
}

it('admits only the private batch envelope and ignores unmatched control frames at LocalGate', async () => {
  const t = await worker()
  const blocked = deferred()
  const entered = deferred()
  let writer: Promise<unknown> | undefined
  let admissionGate: LocalGate | undefined
  const enterRead = LocalGate.prototype.enterRead
  vi.spyOn(LocalGate.prototype, 'enterRead').mockImplementation(function (this: LocalGate) {
    admissionGate = this
    return enterRead.call(this)
  })
  try {
    const session = await t.open()
    await mkdir(join(t.root, 'src'))
    await writeFile(join(t.root, 'src', 'marker'), '')
    const stat = vi.fn(async () => {})
    workspacePort(session, stat)
    const good = listBatch('s30', ['', 'src'])
    const invalid = [
      { ...listBatch('s20', ['']), cancellableRead: false },
      { ...listBatch('s21', ['']), sessionKey: undefined },
      { ...listBatch('s22', ['']), readRequestId: 'other' },
      listBatch('s23', ['src/']),
      { ...listBatch('s24', ['']), params: { ...good.params, readRequestId: 'other' } },
      { ...listBatch('s25', ['']), params: { ...good.params, sessionId: 'other-session' } },
    ]
    t.send(...invalid)
    for (const { requestId } of invalid)
      expect((await t.reply(requestId))?.error).toMatchObject({ message: 'INVALID_PARAMS' })
    expect(stat).not.toHaveBeenCalled()

    if (!admissionGate) throw new Error('missing LocalGate')
    writer = admissionGate.withClosed(() => {
      entered.release()
      return blocked.promise
    })
    await entered.promise

    const ordinary = {
      ...t.command(session.key, 'workspaceFiles', { operation: 'list', browse: false, path: 'src' }),
      cancellableRead: true,
    }
    const legacy = t.command(session.key, 'workspaceFiles', { operation: 'list', browse: false, path: 'src' })
    const colliding = {
      ...listBatch('s31', ['src', '']),
      params: {
        sessionId: session.key,
        items: [{ path: 'src', requestId: 'unclaimed' }, good.params.items[0]],
      },
    }
    const recovered = {
      ...listBatch('s32', ['src']),
      params: { sessionId: session.key, items: [{ path: 'src', requestId: 'unclaimed' }] },
    }
    t.send(
      cancelItem(good, 1), // Prior to the command it has no recipient.
      good,
      ordinary,
      legacy,
      colliding,
      recovered,
      { ...cancelBatch(good), requestId: legacy.requestId },
      { ...cancelItem(good, 1), sessionKey: 'other-session' },
      cancelItem(good, 2),
      cancelItem(good, '1'),
      { ...cancelItem(good, 1), type: 'runtime.stale' },
      { ...cancelItem(good, 1), method: 'abort' },
      { ...cancelBatch(good), index: 1 },
      { ...cancelItem(good, 0), requestId: ordinary.requestId },
      cancelItem(good, 0),
      cancelItem(good, 0),
    )
    expect(stat).not.toHaveBeenCalled()
    blocked.release()
    expect((await t.reply(good.requestId))?.result).toEqual({
      items: [
        { index: 0, error: 'SESSION_READ_CANCELLED' },
        {
          index: 1,
          result: expect.objectContaining({ path: 'src', entries: [{ name: 'marker', kind: 'file' }] }),
        },
      ],
    })
    expect((await t.reply(ordinary.requestId))?.result).toMatchObject({ path: 'src' })
    expect((await t.reply(legacy.requestId))?.result).toMatchObject({ path: 'src' })
    expect((await t.reply(colliding.requestId))?.error).toMatchObject({ message: 'INVALID_PARAMS' })
    expect((await t.reply(recovered.requestId))?.result).toMatchObject({
      items: [{ result: { path: 'src' } }],
    })
    t.send(good, cancelItem(good, 1))
    await vi.waitFor(() => expect(t.replies(good.requestId)).toHaveLength(2))
    expect(t.replies(good.requestId)[1]?.error).toMatchObject({ message: 'INVALID_PARAMS' })
    const next = listBatch('s33', [''])
    t.send(next, cancelItem(good, 0))
    expect((await t.reply(next.requestId))?.result).toMatchObject({
      items: [{ index: 0, result: { path: '' } }],
    })
  } finally {
    blocked.release()
    await writer
    await t.close()
  }
})

it('fences the file reply at the current permission epoch while lease cleanup drains', async () => {
  const t = await worker()
  const cleaning = deferred()
  const release = deferred()
  try {
    const session = await t.open()
    workspacePort(
      session,
      async () => {},
      () => {
        cleaning.release()
        return release.promise
      },
    )
    const before = listBatch('s1', [''])
    t.send(before)
    await Promise.race([cleaning.promise, t.reply(before.requestId)])
    const epoch = session.permissionContext.epoch
    await session.revokeAutomaticPermissions()
    expect(session.permissionContext.epoch).toBeGreaterThan(epoch)
    expect(t.replies(before.requestId)).toEqual([])
    release.release()
    expect((await t.reply(before.requestId))?.error).toMatchObject({
      data: { code: 'WORKSPACE_PATH_DENIED' },
    })
    t.send(listBatch('s2', ['']))
    expect((await t.reply('s2'))?.result).toMatchObject({ items: [{ index: 0, result: { path: '' } }] })
  } finally {
    release.release()
    await t.close()
  }
})

it('keeps four cancelled Git children in the budget and waits for their real close at shutdown', async () => {
  const t = await worker()
  const release = deferred()
  try {
    await t.open()
    await mkdir(join(t.root, '.git'))
    const held = await holdGit('status', release.promise)
    const commands = Array.from({ length: 4 }, (_, index) => listBatch(`s${index + 1}`, ['']))
    t.send(...commands)
    await vi.waitFor(() => expect(held.length).toBe(4), { interval: 5 })
    t.send(...commands.map(cancelBatch), listBatch('s5', ['']))
    const barrier = t.command('worker-session', 'ping')
    t.send(barrier)
    expect((await t.reply(barrier.requestId))?.result).toMatchObject({ ok: true })
    expect(held.map(({ closed }) => closed)).toEqual([false, false, false, false])
    expect(t.replies('s5')).toEqual([])
    t.shutdown()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(t.link.destroyed).toBe(false)
    expect(t.exit).not.toHaveBeenCalled()
    release.release()
    await vi.waitFor(() => expect(t.exit).toHaveBeenCalledExactlyOnceWith(0))
    expect(held.map(({ closed, child }) => ({ closed, signal: child.signalCode }))).toEqual(
      commands.map(() => ({ closed: true, signal: 'SIGKILL' })),
    )
    for (const { requestId } of [...commands, listBatch('s5', [''])]) expect(t.replies(requestId)).toEqual([])
  } finally {
    release.release()
    await t.close()
  }
})

it('does not wake a dormant session for a withdrawn batch and isolates its replacement link', async () => {
  const old = await worker(1)
  const waking = deferred()
  const acquired = deferred()
  const wake = deferred()
  let replacement: Awaited<ReturnType<typeof worker>> | undefined
  try {
    const session = await old.open()
    await vi.waitFor(() => expect(old.host.kernel.sessions.has(session.key)).toBe(false), { timeout: 7_000 })
    const withdrawn = listBatch('s1', [''])
    old.send(withdrawn, cancelItem(withdrawn, 0))
    expect((await old.reply(withdrawn.requestId))?.error).toMatchObject({
      data: { code: 'SESSION_READ_CANCELLED' },
    })
    expect(old.host.kernel.sessions.has(session.key)).toBe(false)

    const createSession = old.host.createSession.bind(old.host)
    vi.spyOn(old.host, 'createSession').mockImplementationOnce(async (options) => {
      waking.release()
      await acquired.promise
      return createSession(options)
    })
    const interrupted = listBatch('s2', [''])
    old.send(interrupted)
    await Promise.race([waking.promise, old.reply(interrupted.requestId)])
    old.send(cancelBatch(interrupted))
    acquired.release()
    expect((await old.reply(interrupted.requestId))?.error).toMatchObject({
      data: { code: 'SESSION_READ_CANCELLED' },
    })
    const resume = listBatch('s3', [''])
    old.send(resume)
    expect((await old.reply(resume.requestId))?.result).toMatchObject({ items: [{ result: { path: '' } }] })
    expect(old.host.kernel.sessions.has(session.key)).toBe(true)

    const next = await worker(0, 2)
    replacement = next
    const successor = await next.open()
    const entered = deferred()
    workspacePort(successor, async () => {
      entered.release()
      await wake.promise
    })
    next.send(withdrawn)
    await Promise.race([entered.promise, next.reply(withdrawn.requestId)])
    old.send(cancelBatch(withdrawn), cancelItem(withdrawn, 0))
    old.link.destroy()
    wake.release()
    expect((await next.reply(withdrawn.requestId))?.result).toMatchObject({
      items: [{ result: { path: '' } }],
    })
  } finally {
    acquired.release()
    wake.release()
    await replacement?.close()
    await old.close()
  }
}, 12_000)

it('keeps cancelled directory slots until the old reads finish and strips a completed fast item', async () => {
  const t = await worker()
  const release = deferred()
  const slow = deferred()
  const arrived = new Set<string>()
  const first = ['a', 'b', 'c', 'd']
  const second = ['e', 'f', 'g', 'h']
  let current = 0
  let peak = 0
  try {
    const session = await t.open()
    for (const path of [...first, ...second]) {
      await mkdir(join(t.root, path))
      await writeFile(join(t.root, path, `${path}-marker`), '')
    }
    workspacePort(session, async (path) => {
      if (!basename(path).endsWith('-marker')) return
      arrived.add(basename(path))
      peak = Math.max(peak, ++current)
      await (basename(path) === 'h-marker' ? slow.promise : release.promise)
      current--
    })
    const a = listBatch('s1', first)
    const b = listBatch('s2', second)
    t.send(a)
    await vi.waitFor(() => expect(current).toBe(4))
    t.send(cancelBatch(a), b)
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    expect(arrived).toEqual(new Set(first.map((path) => `${path}-marker`)))
    release.release()
    await vi.waitFor(() => expect(arrived.size).toBe(8))
    expect(peak).toBe(4)
    expect(t.replies(b.requestId)).toHaveLength(0)
    t.send(cancelItem(b, 0))
    slow.release()
    expect((await t.reply(a.requestId))?.error).toMatchObject({ data: { code: 'SESSION_READ_CANCELLED' } })
    const reply = await t.reply(b.requestId)
    expect(reply?.result).toMatchObject({
      items: [
        { index: 0, error: 'SESSION_READ_CANCELLED' },
        ...second.slice(1).map((path, index) => ({ index: index + 1, result: { path } })),
      ],
    })
    expect(JSON.stringify(reply)).not.toContain('e-marker')
  } finally {
    release.release()
    slow.release()
    await t.close()
  }
})

it.each([1, 20, 200])(
  'lists %i directories through old and new Worker commands with real Git',
  async (count) => {
    const t = await worker()
    try {
      const session = await t.open()
      let slowFirstFolder = false
      workspacePort(session, async (path) => {
        if (slowFirstFolder && path === join(t.root, 'd0', 'marker'))
          await new Promise<void>((resolve) => setTimeout(resolve, 28))
      })
      const paths = Array.from({ length: count }, (_, index) => `d${index}`)
      for (const path of paths) {
        await mkdir(join(t.root, path))
        await writeFile(join(t.root, path, 'marker'), '')
      }
      children.execFileSync('git', ['init', '--quiet', t.root], {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      })
      const { spawn } = await vi.importActual<typeof children>('node:child_process')
      let sequence = 0
      let git = 0
      let configs = 0
      let activeGit = 0
      let peakGit = 0
      vi.mocked(children.spawn).mockImplementation((bin, args, options) => {
        const child = spawn(bin, args, options)
        if (args?.includes('--git-dir')) {
          if (args.includes('status')) git++
          if (args.includes('config')) configs++
          peakGit = Math.max(peakGit, ++activeGit)
          child.once('close', () => activeGit--)
        }
        return child
      })

      for (const batched of [false, true]) {
        for (const mode of batched
          ? ['expand', 'root-first', 'root-with-folders']
          : ['expand', 'root-first']) {
          const refresh = mode !== 'expand'
          const splitRoot = batched && mode === 'root-first'
          slowFirstFolder = refresh
          git = configs = peakGit = 0
          const start = performance.now()
          let firstMs: number | undefined
          let ipc = 0
          const read = async (dirs: string[]) => {
            const id = `s${++sequence}`
            const frame = batched
              ? listBatch(id, dirs)
              : {
                  ...t.command(session.key, 'workspaceFiles', {
                    operation: 'list',
                    browse: false,
                    path: dirs[0],
                  }),
                  requestId: id,
                }
            t.send(frame)
            ipc++
            const reply = await t.reply(id)
            if (dirs.includes(refresh ? '' : (paths[0] ?? ''))) firstMs = performance.now() - start
            expect(reply?.error).toBeUndefined()
            if (batched) {
              expect(reply?.result).toMatchObject({
                items: dirs.map((path, index) => ({ index, result: { path, gitStatus: 'available' } })),
              })
            } else expect(reply?.result).toMatchObject({ path: dirs[0], gitStatus: 'available' })
          }
          const pending = refresh ? ['', ...paths] : paths
          for (let offset = 0; offset < pending.length; offset += 4) {
            const window = pending.slice(offset, offset + 4)
            if (!batched) await Promise.all(window.map((path) => read([path])))
            else if (splitRoot && offset === 0) await Promise.all([read(['']), read(window.slice(1))])
            else await read(window)
          }
          const roundMs = performance.now() - start
          const expected = batched ? Math.ceil(pending.length / 4) + Number(splitRoot) : pending.length
          expect({ ipc, git, configs, activeGit }).toEqual({
            ipc: expected,
            git: expected,
            configs: expected,
            activeGit: 0,
          })
          expect(peakGit).toBeLessThanOrEqual(4)
          if (process.env.AGH_WORKSPACE_LIST_TIMINGS === '1') {
            console.log(
              'Workspace Worker timings',
              JSON.stringify({ count, batched, mode, ipc, git, configs, peakGit, firstMs, roundMs }),
            )
          }
        }
      }
    } finally {
      await t.close()
    }
  },
  90_000, // Two hundred folders start about a thousand Git processes.
)
