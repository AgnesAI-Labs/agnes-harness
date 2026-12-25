import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Duplex } from 'node:stream'
import type { Host, HostSession, Prompter } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleCommand } from '../src/commands.js'
import type { ReplyFrame } from '../src/frames.js'
import { encodeFrame, JsonlDecoder } from '../src/framing.js'
import { runWorker } from '../src/main.js'
import { installWorkerProcessGuards } from '../src/process-guards.js'
import { SharedSessionChannel } from '../src/shared-session-channel.js'

vi.mock('../src/tail.js', () => ({ tailSession: vi.fn() }))

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fakeLink(): { link: Duplex; fromWorker: unknown[] } {
  const fromWorker: unknown[] = []
  const dec = new JsonlDecoder()
  const link = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      for (const frame of dec.feed(chunk as Buffer)) fromWorker.push(frame)
      callback()
    },
  })
  return { link, fromWorker }
}

function frameFrom<T>(fromWorker: unknown[], match: (frame: Record<string, unknown>) => boolean): Promise<T> {
  return vi.waitFor(
    () => {
      const found = fromWorker.find((frame) => match(frame as Record<string, unknown>))
      if (!found) throw new Error('frame not sent yet')
      return found as T
    },
    { timeout: 2_000, interval: 10 },
  )
}

const replyTo = (fromWorker: unknown[], requestId: string) =>
  frameFrom<ReplyFrame>(fromWorker, (frame) => frame.kind === 'reply' && frame.requestId === requestId)

const historyReader = '00000000-0000-4000-8000-000000000001'
const historyOptIn = { historyCutReader: historyReader, cancellableRead: true } as const

it('keeps the three-argument history call without wire registration', async () => {
  const projectUIHistory = vi.fn(async () => ({ cut: 12 }))
  await expect(
    handleCommand(
      { projectUIHistory } as unknown as HostSession,
      {
        kind: 'command',
        method: 'projectUIHistory',
        sessionKey: 'owned',
        requestId: 'synthetic',
        ...historyOptIn,
        params: { cut: 12, beforeIndex: 4 },
      },
      { host: {} as Host, aborts: new Map(), readSignal: new AbortController().signal },
    ),
  ).resolves.toEqual({ cut: 12 })
  expect(projectUIHistory).toHaveBeenCalledWith(12, 4, {})
})

it('keeps the one-argument opening call without wire registration', async () => {
  const projectUIOpening = vi.fn(async () => ({ cut: 12 }))
  await expect(
    handleCommand(
      { projectUIOpening } as unknown as HostSession,
      {
        kind: 'command',
        method: 'projectUIOpening',
        sessionKey: 'owned',
        requestId: 'synthetic',
        ...historyOptIn,
        params: { surface: 'web', ...historyOptIn, signal: {}, reader: historyReader },
      },
      { host: {} as Host, aborts: new Map(), readSignal: new AbortController().signal },
    ),
  ).resolves.toEqual({ cut: 12 })
  expect(projectUIOpening).toHaveBeenCalledExactlyOnceWith({ surface: 'web' })
})

describe('shared worker: one session’s frame error stays with that session', () => {
  it('isolates workspace and UI read cancellation from peer reads, turns and approvals', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wiso-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const profile = join(root, 'profile.json')
    await writeFile(
      profile,
      JSON.stringify({
        name: 'local-dev',
        dataDir: root,
        cacheDir: join(root, 'cache'),
        adapters: { secrets: { kind: 'env' } },
        packages: [],
        hash: `sha256-${'0'.repeat(64)}`,
      }),
    )
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let prompter!: Prompter
    const size = 128
    const scanned = new Map<string, number>()
    const slowStatStarted = deferred()
    const releaseSlowStats = deferred()
    let heldResult: { ready: () => void; wait: Promise<void> } | undefined
    let heldHistory: { ready: () => void; wait: Promise<void> } | undefined
    let heldProjection: { key: string; ready: () => void; wait: Promise<void> } | undefined
    const projectHistory = vi.fn(async (key: string, ..._args: unknown[]) => {
      if (heldProjection?.key === key) {
        heldProjection.ready()
        await heldProjection.wait
      }
      return { cut: 12, nodes: [] }
    })
    const projectOpening = vi.fn(async (key: string, opts: { maxNodes: number }, ..._args: unknown[]) => {
      if (heldProjection?.key === key && opts.maxNodes === 1) {
        heldProjection.ready()
        await heldProjection.wait
      }
      return { cut: opts.maxNodes, nodes: [] }
    })
    const historyRows = new Map<string, number>()
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'wiso-workspace-')))
    cleanup.push(() => rm(workspace, { recursive: true, force: true }))
    for (const dir of ['a-slow', 'a-fast', 'b-fast']) {
      await mkdir(join(workspace, dir))
      await Promise.all(
        Array.from({ length: size }, (_, index) =>
          writeFile(join(workspace, dir, `file-${index}`), 'synthetic'),
        ),
      )
    }
    const denied = new Set<string>()
    const viewFor = (key: string) => ({
      root: workspace,
      documentReadScope: () => ({ root: workspace }),
      fs: () => ({
        async stat(absolutePath: string) {
          if (denied.has(key)) throw new Error('fixture authorization revoked')
          if (!basename(absolutePath).startsWith('file-')) return
          const dir = basename(dirname(absolutePath))
          scanned.set(dir, (scanned.get(dir) ?? 0) + 1)
          if (dir === 'a-slow') {
            slowStatStarted.resolve()
            await releaseSlowStats.promise
          }
        },
      }),
    })
    const session = (key: string) =>
      ({
        key,
        writerRunId: 'writer',
        d: {
          log: { parent: null },
          cwd: root,
          workspaceInvocation: {
            run: (invoke: (view: ReturnType<typeof viewFor>) => unknown) => invoke(viewFor(key)),
          },
          workspacePublication: {
            async workspace<T>(
              resolve: () => {
                port: { run(handler: (view: ReturnType<typeof viewFor>) => Promise<T>): Promise<T> }
                handler: (view: ReturnType<typeof viewFor>) => Promise<T>
              },
            ) {
              const target = resolve()
              const result = await target.port.run(target.handler)
              if (key === 'a' && heldResult) {
                heldResult.ready()
                await heldResult.wait
              }
              return result
            },
          },
        },
        lastSeq: 502,
        async scan(query: Parameters<HostSession['scan']>[0]) {
          if (query?.type === 'session/start') return [{ seq: 1, data: { key } }]
          if (query?.type === 'turn/start') return [{ seq: 2, data: { turn: 1 } }]
          const upto = query?.toSeq ?? 502
          const page = Array.from({ length: Math.min(query?.limit ?? 20, upto - 2) }, (_, index) => ({
            seq: upto - index,
            type: 'tool/call',
            data: { toolUseId: `read-${upto - index}`, name: 'read' },
          }))
          historyRows.set(key, (historyRows.get(key) ?? 0) + page.length)
          if (key === 'a' && heldHistory) {
            heldHistory.ready()
            await heldHistory.wait
          }
          return page
        },
        latest: () => undefined,
        projectUIHistory: (...args: unknown[]) => projectHistory(key, ...args),
        projectUIOpening: (...args: [opts: { maxNodes: number }, ...unknown[]]) =>
          projectOpening(key, ...args),
        preset: { name: 'standard' },
        // Session A's turn asks the supervisor for an approval; B's turn just completes.
        run: async () => {
          if (key === 'a')
            return { reason: await prompter.ask({} as never, { signal: new AbortController().signal }) }
          return { reason: 'completed' }
        },
        close: async () => undefined,
      }) as unknown as HostSession
    const host = {
      extensionRows: { current: () => [], prepare: () => ({}), apply: async () => ({}) },
      kernel: { sessions: new Map() },
      acceptWorkspaceBinding: (envelope: unknown) => envelope,
      createSession: async (options: { key: string }) => session(options.key),
      close: async () => undefined,
    } as unknown as Host
    const { link, fromWorker } = fakeLink()
    cleanup.push(async () => {
      releaseSlowStats.resolve()
      link.removeAllListeners()
      link.destroy()
    })
    await runWorker(
      {
        AGNES_WORKER_TOKEN: 'tok',
        AGNES_SUPERVISOR_SOCKET: '/tmp/wiso.sock',
        AGNES_WORKER_KEY: '@shared',
        AGNES_PROFILE_FILE: profile,
        AGNES_WORKER_GENERATION: '1',
        AGH_HOME: root,
        HOME: root,
      },
      { connect: async () => link, gate: null },
      {
        buildHost: async (_profile, given) => {
          prompter = given
          return host
        },
      },
    )
    for (const key of ['a', 'b']) {
      link.push(
        encodeFrame({
          kind: 'session.open',
          requestId: `open:${key}`,
          sessionKey: key,
          params: {
            binding: {
              version: 1,
              sessionKey: key,
              workspaceId: 'a'.repeat(64),
              revision: 1,
              canonicalRoot: workspace,
            },
          },
        }),
      )
      expect((await replyTo(fromWorker, `open:${key}`)).error).toBeUndefined()
    }

    const run = (key: string) =>
      link.push(
        encodeFrame({
          kind: 'command',
          requestId: `run:${key}`,
          sessionKey: key,
          method: 'run',
          ...historyOptIn,
          params: { runId: key, until: 'turn-end', reader: historyReader },
        }),
      )
    run('a')
    const ask = await frameFrom<{ requestId: string }>(
      fromWorker,
      (frame) => frame.kind === 'request' && frame.sessionKey === 'a',
    )
    const files = (requestId: string, sessionKey: string, args: Record<string, unknown>, optIn = true) =>
      encodeFrame({
        kind: 'command',
        requestId,
        sessionKey,
        method: 'workspaceFiles',
        ...(optIn ? { cancellableRead: true } : {}),
        params: args,
      })
    const browse = (requestId: string, sessionKey: string, path: string, optIn = true) =>
      files(requestId, sessionKey, { operation: 'list', browse: true, path }, optIn)
    const changes = (requestId: string, sessionKey: string, optIn = true, scope?: 'turn') =>
      encodeFrame({
        kind: 'command',
        requestId,
        sessionKey,
        method: 'workspaceChanges',
        ...(optIn ? { cancellableRead: true } : {}),
        params: scope ? { scope } : {},
      })
    const cancel = (requestId: string, sessionKey: string) =>
      encodeFrame({ kind: 'session.read.cancel', requestId, sessionKey })
    const expectFullListing = async (requestId: string, path: string) => {
      const reply = await replyTo(fromWorker, requestId)
      expect(reply).toMatchObject({ result: { path, entries: expect.any(Array) } })
      expect((reply.result as { entries: unknown[] }).entries).toHaveLength(size)
    }

    link.push(files('slow', 'a', { operation: 'list', browse: false, path: 'a-slow' }))
    await slowStatStarted.promise
    link.push(
      Buffer.concat([
        cancel('slow', 'b'),
        browse('same', 'a', 'a-fast'),
        files('other', 'b', { operation: 'list', browse: false, path: 'b-fast' }),
        files('same-read', 'a', { operation: 'read', browse: false, path: 'a-fast/file-0' }),
        cancel('other', 'a'),
        cancel('run:a', 'a'),
      ]),
    )
    await expectFullListing('same', 'a-fast')
    await expectFullListing('other', 'b-fast')
    expect(await replyTo(fromWorker, 'same-read')).toMatchObject({
      result: { path: 'a-fast/file-0', text: 'synthetic' },
    })
    expect(scanned.get('a-fast')).toBe(size + 3)
    expect(scanned.get('b-fast')).toBe(size)
    expect(fromWorker).not.toContainEqual(expect.objectContaining({ kind: 'reply', requestId: 'slow' }))

    const statsBeforeCancel = scanned.get('a-slow') ?? 0
    expect(statsBeforeCancel).toBeGreaterThan(0)
    expect(statsBeforeCancel).toBeLessThanOrEqual(4)
    link.push(Buffer.concat([cancel('slow', 'a'), cancel('slow', 'a')]))
    // A subsequent ping confirms the control reached the worker before the FS adapter unblocks.
    link.push(
      encodeFrame({
        kind: 'command',
        requestId: 'after-cancel',
        sessionKey: 'a',
        method: 'ping',
        params: {},
      }),
    )
    expect(await replyTo(fromWorker, 'after-cancel')).toMatchObject({ result: { ok: true } })
    expect(scanned.get('a-slow')).toBe(statsBeforeCancel)
    // Even an aborted command owns the ID until it unwinds. A different method cannot take it.
    link.push(files('slow', 'a', { operation: 'read', browse: false, path: 'a-fast/file-0' }))
    expect(await replyTo(fromWorker, 'slow')).toMatchObject({
      error: { message: 'Worker operation failed.' },
    })
    fromWorker.splice(
      fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === 'slow'),
      1,
    )
    releaseSlowStats.resolve()
    const cancelled = await replyTo(fromWorker, 'slow')
    expect(cancelled).toMatchObject({ error: { data: { code: 'SESSION_READ_CANCELLED' } } })
    expect(scanned.get('a-slow')).toBe(statsBeforeCancel)

    link.push(
      Buffer.concat([
        cancel('future', 'a'),
        browse('future', 'a', 'a-fast'),
        cancel('same', 'a'),
        browse('legacy', 'a', 'a-fast', false),
        cancel('legacy', 'a'),
        files('ordinary-list', 'a', { operation: 'list', path: 'a-fast' }),
        cancel('ordinary-list', 'a'),
        files('ordinary-read', 'a', { operation: 'read', path: 'a-fast/file-0', browse: true }),
        cancel('ordinary-read', 'a'),
      ]),
    )
    for (const id of ['future', 'legacy', 'ordinary-list']) await expectFullListing(id, 'a-fast')
    expect(await replyTo(fromWorker, 'ordinary-read')).toMatchObject({ result: { text: 'synthetic' } })
    denied.add('a')
    link.push(browse('denied', 'a', 'a-fast'))
    expect(await replyTo(fromWorker, 'denied')).toMatchObject({
      error: { data: { code: 'WORKSPACE_PATH_DENIED' } },
    })
    denied.delete('a')
    link.push(browse('restored', 'a', 'a-fast'))
    await expectFullListing('restored', 'a-fast')
    expect(fromWorker.filter((frame) => (frame as ReplyFrame).requestId === 'slow')).toHaveLength(1)
    // This fixture deliberately reuses settled IDs to measure registration cleanup.
    for (const id of ['slow', 'denied'])
      fromWorker.splice(
        fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === id),
        1,
      )
    link.push(
      Buffer.concat([
        cancel('slow', 'a'),
        files('slow', 'a', { operation: 'list', browse: false, path: 'a-slow' }),
        cancel('denied', 'a'),
        browse('denied', 'a', 'a-fast'),
      ]),
    )
    await expectFullListing('slow', 'a-slow')
    await expectFullListing('denied', 'a-fast')
    expect(scanned.get('a-slow')).toBe(statsBeforeCancel + size)

    const pageReady = deferred()
    const releasePage = deferred()
    heldHistory = { ready: pageReady.resolve, wait: releasePage.promise }
    try {
      link.push(changes('changes', 'a'))
      await pageReady.promise
      link.push(
        Buffer.concat([
          cancel('changes', 'b'),
          changes('legacy-changes', 'b', false),
          cancel('legacy-changes', 'b'),
        ]),
      )
      expect(await replyTo(fromWorker, 'legacy-changes')).toMatchObject({
        result: { toSeq: 502, files: [], unrecorded: false },
      })
      expect(historyRows.get('b')).toBe(500)
      link.push(
        Buffer.concat([
          cancel('changes', 'a'),
          cancel('changes', 'a'),
          files('changes', 'a', { operation: 'read', browse: false, path: 'a-fast/file-0' }),
        ]),
      )
      expect(await replyTo(fromWorker, 'changes')).toMatchObject({
        error: { message: 'Worker operation failed.' },
      })
      fromWorker.splice(
        fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === 'changes'),
        1,
      )
    } finally {
      heldHistory = undefined
      releasePage.resolve()
    }
    expect(await replyTo(fromWorker, 'changes')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    expect(historyRows.get('a')).toBe(20)
    fromWorker.splice(
      fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === 'changes'),
      1,
    )
    link.push(Buffer.concat([cancel('changes', 'a'), changes('changes', 'a')]))
    expect(await replyTo(fromWorker, 'changes')).toMatchObject({ result: { toSeq: 502, files: [] } })
    expect(historyRows.get('a')).toBe(520)

    const reviewReady = deferred()
    const releaseReview = deferred()
    heldResult = { ready: reviewReady.resolve, wait: releaseReview.promise }
    try {
      link.push(changes('changes-ready', 'a', true, 'turn'))
      await reviewReady.promise
      link.push(Buffer.concat([cancel('changes-ready', 'a'), changes('peer-changes', 'b')]))
      expect(await replyTo(fromWorker, 'peer-changes')).toMatchObject({ result: { toSeq: 502, files: [] } })
      expect(historyRows.get('a')).toBe(1020)
      expect(historyRows.get('b')).toBe(500)
    } finally {
      heldResult = undefined
      releaseReview.resolve()
    }
    expect(await replyTo(fromWorker, 'changes-ready')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    link.push(changes('retry-turn-changes', 'a', true, 'turn'))
    expect(await replyTo(fromWorker, 'retry-turn-changes')).toMatchObject({
      result: { scope: 'turn', toSeq: 502, files: [] },
    })
    expect(historyRows.get('a')).toBe(1520)

    const resultReady = deferred()
    const releaseResult = deferred()
    heldResult = { ready: resultReady.resolve, wait: releaseResult.promise }
    try {
      link.push(files('result-ready', 'a', { operation: 'read', browse: false, path: 'a-fast/file-0' }))
      await resultReady.promise
      heldResult = undefined
      link.push(
        Buffer.concat([
          cancel('result-ready', 'a'),
          files('read-b', 'a', { operation: 'read', browse: false, path: 'a-fast/file-1' }),
          files('read-a-return', 'a', { operation: 'read', browse: false, path: 'a-fast/file-0' }),
        ]),
      )
      expect(await replyTo(fromWorker, 'read-b')).toMatchObject({ result: { path: 'a-fast/file-1' } })
      expect(await replyTo(fromWorker, 'read-a-return')).toMatchObject({ result: { path: 'a-fast/file-0' } })
    } finally {
      releaseResult.resolve()
      heldResult = undefined
    }
    expect(await replyTo(fromWorker, 'result-ready')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })

    const peerReader = '00000000-0000-4000-8000-000000000002'
    const historyOpts = { surface: 'web', limit: 2, maxBytes: 16384 }
    const history = (requestId: string, sessionKey: string, frame: Record<string, unknown> = {}) =>
      encodeFrame({
        kind: 'command',
        requestId,
        sessionKey,
        method: 'projectUIHistory',
        params: { cut: 12, beforeIndex: 4, ...historyOpts },
        ...frame,
      })
    const historyArgs = [12, 4, historyOpts]
    link.push(
      Buffer.concat([
        history('legacy-history', 'a'),
        cancel('legacy-history', 'a'),
        history('forged-history', 'a', {
          params: { cut: '12', beforeIndex: 4, ...historyOptIn, reader: historyReader, signal: {} },
        }),
        cancel('forged-history', 'a'),
      ]),
    )
    for (const id of ['legacy-history', 'forged-history'])
      expect(await replyTo(fromWorker, id)).toMatchObject({ result: { cut: 12, nodes: [] } })
    expect(projectHistory.mock.calls.splice(0)).toEqual([
      ['a', ...historyArgs],
      ['a', 12, 4, {}],
    ])

    const invalidFrames = [
      { historyCutReader: historyReader },
      { ...historyOptIn, cancellableRead: false },
      { ...historyOptIn, historyCutReader: null },
      { ...historyOptIn, historyCutReader: '00000000-0000-1000-8000-000000000001' },
      { ...historyOptIn, historyCutReader: '00000000-0000-4000-7000-000000000001' },
      { ...historyOptIn, historyCutReader: `${historyReader}\n` },
      { ...historyOptIn, params: { cut: 12 } },
      { ...historyOptIn, params: { cut: '12', beforeIndex: 4 } },
      { cancellableRead: true, params: { cut: '12', beforeIndex: 4 } },
    ]
    for (const [index, frame] of invalidFrames.entries()) {
      const id = `invalid-history-${index}`
      link.push(history(id, 'a', frame))
      expect(await replyTo(fromWorker, id)).toMatchObject({ error: { message: 'Worker operation failed.' } })
    }
    expect(projectHistory).not.toHaveBeenCalled()

    const cancelOnly = { cancellableRead: true }
    for (const [id, optIn, access] of [
      ['denied-history', historyOptIn, { reader: historyReader, signal: expect.any(AbortSignal) }],
      ['denied-history-cancel-only', cancelOnly, { signal: expect.any(AbortSignal) }],
    ] as const) {
      projectHistory.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
      link.push(history(id, 'a', optIn))
      expect(await replyTo(fromWorker, id)).toMatchObject({ error: { data: { code: 'CAPABILITY_DENIED' } } })
      fromWorker.splice(
        fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === id),
        1,
      )
      link.push(Buffer.concat([cancel(id, 'a'), history(id, 'a', optIn)]))
      expect(await replyTo(fromWorker, id)).toMatchObject({ result: { cut: 12, nodes: [] } })
      expect(projectHistory.mock.lastCall).toStrictEqual(['a', ...historyArgs, access])
    }

    const projectionReady = deferred()
    const releaseProjection = deferred()
    heldProjection = { key: 'a', ready: projectionReady.resolve, wait: releaseProjection.promise }
    try {
      link.push(
        history('history', 'a', {
          ...cancelOnly,
          params: { cut: 12, beforeIndex: 4, ...historyOpts, ...historyOptIn, reader: historyReader },
        }),
      )
      await projectionReady.promise
      expect(projectHistory.mock.lastCall).toStrictEqual([
        'a',
        ...historyArgs,
        { signal: expect.any(AbortSignal) },
      ])
      const access = projectHistory.mock.lastCall?.[4] as { signal: AbortSignal }
      link.push(
        Buffer.concat([
          cancel('history', 'b'),
          cancel(historyReader, 'a'),
          history('peer-history', 'b', { ...historyOptIn, historyCutReader: peerReader }),
        ]),
      )
      expect(await replyTo(fromWorker, 'peer-history')).toMatchObject({ result: { cut: 12, nodes: [] } })
      expect(access.signal.aborted).toBe(false)
      link.push(
        Buffer.concat([cancel('history', 'a'), cancel('history', 'a'), history('history', 'a', cancelOnly)]),
      )
      expect(await replyTo(fromWorker, 'history')).toMatchObject({
        error: { message: 'Worker operation failed.' },
      })
      expect(access.signal.aborted).toBe(true)
      fromWorker.splice(
        fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === 'history'),
        1,
      )
    } finally {
      heldProjection = undefined
      releaseProjection.resolve()
    }
    expect(await replyTo(fromWorker, 'history')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    fromWorker.splice(
      fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === 'history'),
      1,
    )
    link.push(Buffer.concat([cancel('history', 'a'), history('history', 'a', cancelOnly)]))
    expect(await replyTo(fromWorker, 'history')).toMatchObject({ result: { cut: 12, nodes: [] } })

    const opening = (requestId: string, sessionKey: string, maxNodes: number, optIn?: boolean) =>
      encodeFrame({
        kind: 'command',
        requestId,
        sessionKey,
        method: 'projectUIOpening',
        ...(optIn === undefined ? {} : { cancellableRead: optIn }),
        params: {
          surface: 'web',
          maxNodes,
          maxBytes: 16384,
          ...historyOptIn,
          signal: {},
          reader: historyReader,
        },
      })
    const openingOpts = { surface: 'web', maxNodes: 1, maxBytes: 16384 }
    for (const optIn of [undefined, false]) {
      const id = `legacy-opening-${optIn}`
      link.push(Buffer.concat([opening(id, 'a', 1, optIn), cancel(id, 'a')]))
      expect(await replyTo(fromWorker, id)).toMatchObject({ result: { cut: 1, nodes: [] } })
      expect(projectOpening).toHaveBeenLastCalledWith('a', openingOpts)
    }

    const openingReady = deferred()
    const releaseOpening = deferred()
    heldProjection = { key: 'a', ready: openingReady.resolve, wait: releaseOpening.promise }
    try {
      link.push(opening('opening', 'a', 1, true))
      await openingReady.promise
      expect(projectOpening).toHaveBeenLastCalledWith('a', openingOpts, expect.any(AbortSignal))
      const signal = projectOpening.mock.lastCall?.[2] as AbortSignal
      link.push(
        Buffer.concat([
          cancel('opening', 'b'),
          cancel(historyReader, 'a'),
          opening('peer-opening', 'b', 2, true),
          opening('new-opening', 'a', 3, true),
        ]),
      )
      expect(await replyTo(fromWorker, 'peer-opening')).toMatchObject({ result: { cut: 2, nodes: [] } })
      expect(await replyTo(fromWorker, 'new-opening')).toMatchObject({ result: { cut: 3, nodes: [] } })
      expect(signal.aborted).toBe(false)
      link.push(
        Buffer.concat([cancel('opening', 'a'), cancel('opening', 'a'), opening('opening', 'a', 4, true)]),
      )
      expect(await replyTo(fromWorker, 'opening')).toMatchObject({
        error: { message: 'Worker operation failed.' },
      })
      expect(signal.aborted).toBe(true)
      fromWorker.splice(
        fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === 'opening'),
        1,
      )
    } finally {
      heldProjection = undefined
      releaseOpening.resolve()
    }
    expect(await replyTo(fromWorker, 'opening')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    projectOpening.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
    link.push(opening('denied-opening', 'a', 1, true))
    expect(await replyTo(fromWorker, 'denied-opening')).toMatchObject({
      error: { data: { code: 'CAPABILITY_DENIED' } },
    })
    for (const id of ['opening', 'denied-opening']) {
      fromWorker.splice(
        fromWorker.findIndex((frame) => (frame as ReplyFrame).requestId === id),
        1,
      )
      link.push(Buffer.concat([cancel(id, 'a'), opening(id, 'a', 4, true)]))
      expect(await replyTo(fromWorker, id)).toMatchObject({ result: { cut: 4, nodes: [] } })
    }

    // A reply for A's request that names session B used to exit the whole worker.
    link.push(encodeFrame({ kind: 'reply', requestId: ask.requestId, sessionKey: 'b', result: 'wrong' }))
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith('agnes worker: reply frame failed:', expect.any(Error)),
    )
    run('b')
    expect(await replyTo(fromWorker, 'run:b')).toMatchObject({ result: { reason: 'completed' } })

    // A's request is still pending and still settles with its own reply.
    link.push(
      encodeFrame({ kind: 'reply', requestId: ask.requestId, sessionKey: 'a', result: 'allowed-once' }),
    )
    expect(await replyTo(fromWorker, 'run:a')).toMatchObject({ result: { reason: 'allowed-once' } })
    const beforeClose = deferred()
    const afterClose = deferred()
    const closeProjection = deferred()
    const closeOpening = deferred()
    heldResult = { ready: beforeClose.resolve, wait: afterClose.promise }
    heldProjection = { key: 'a', ready: closeProjection.resolve, wait: afterClose.promise }
    try {
      link.push(changes('close-read', 'a'))
      link.push(history('close-history', 'a', cancelOnly))
      await Promise.all([beforeClose.promise, closeProjection.promise])
      heldProjection = { key: 'a', ready: closeOpening.resolve, wait: afterClose.promise }
      link.push(opening('close-opening', 'a', 1, true))
      await closeOpening.promise
      link.push(encodeFrame({ kind: 'session.close', requestId: 'close-a', sessionKey: 'a', reason: 'test' }))
      expect(await replyTo(fromWorker, 'close-a')).toMatchObject({ result: {} })
    } finally {
      afterClose.resolve()
      heldResult = undefined
      heldProjection = undefined
    }
    expect(await replyTo(fromWorker, 'close-read')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    expect(await replyTo(fromWorker, 'close-history')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    expect(await replyTo(fromWorker, 'close-opening')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    expect(exit).not.toHaveBeenCalled()

    const disconnectReady = deferred()
    const releaseDisconnect = deferred()
    heldProjection = { key: 'b', ready: disconnectReady.resolve, wait: releaseDisconnect.promise }
    try {
      link.push(history('disconnect-history', 'b', historyOptIn))
      await disconnectReady.promise
      const access = projectHistory.mock.lastCall?.[4] as { signal: AbortSignal }
      link.destroy()
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
      expect(access.signal.aborted).toBe(true)
    } finally {
      releaseDisconnect.resolve()
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(fromWorker).not.toContainEqual(
      expect.objectContaining({ kind: 'reply', requestId: 'disconnect-history' }),
    )
    expect(JSON.stringify(fromWorker)).not.toContain(historyReader)
    expect(JSON.stringify(fromWorker)).not.toContain(peerReader)
    expect(fromWorker).not.toContainEqual(expect.objectContaining({ kind: 'session.interrupted' }))
  })
})

describe('worker process guards', () => {
  function guarded() {
    const target = new EventEmitter()
    const channel = new SharedSessionChannel(() => undefined)
    const failed: Array<[string, unknown]> = []
    const fatal: unknown[] = []
    const dispose = installWorkerProcessGuards({
      sessionOf: () => channel.sessionInContext(),
      failSession: (key, error) => failed.push([key, error]),
      fatal: (error) => fatal.push(error),
      log: () => undefined,
      target,
    })
    return { target, channel, failed, fatal, dispose }
  }

  it('fails only the session whose async work threw or rejected', async () => {
    const { target, channel, failed, fatal, dispose } = guarded()
    const thrown = new Error('plugin timer threw')
    const rejected = new Error('plugin promise rejected')
    channel.run('a', () => target.emit('uncaughtException', thrown))
    await channel.run('b', async () => {
      await null
      target.emit('unhandledRejection', rejected)
    })
    expect(failed).toEqual([
      ['a', thrown],
      ['b', rejected],
    ])
    expect(fatal).toEqual([])
    dispose()
    expect(target.listenerCount('uncaughtException')).toBe(0)
    expect(target.listenerCount('unhandledRejection')).toBe(0)
  })

  it('logs an unattributed rejection and exits only for an unattributed exception', () => {
    const { target, failed, fatal } = guarded()
    target.emit('unhandledRejection', new Error('stray'))
    expect(fatal).toEqual([])
    const crash = new Error('unknown state')
    target.emit('uncaughtException', crash)
    expect(failed).toEqual([])
    expect(fatal).toEqual([crash])
  })

  it('exits when failing the session itself throws', () => {
    const target = new EventEmitter()
    const channel = new SharedSessionChannel(() => undefined)
    const fatal: unknown[] = []
    installWorkerProcessGuards({
      sessionOf: () => channel.sessionInContext(),
      failSession: () => {
        throw new Error('link gone')
      },
      fatal: (error) => fatal.push(error),
      log: () => undefined,
      target,
    })
    const error = new Error('boom')
    channel.run('a', () => target.emit('uncaughtException', error))
    expect(fatal).toEqual([error])
  })
})
