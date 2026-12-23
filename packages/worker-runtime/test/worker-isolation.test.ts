import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import type { Host, HostSession, Prompter } from '@agnes/host'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

describe('shared worker: one session’s frame error stays with that session', () => {
  it('isolates workspace read cancellation from peer reads, concurrent turns and pending approvals', async () => {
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
        async stat(path: string) {
          if (denied.has(key)) throw new Error('fixture authorization revoked')
          if (!path.includes('/file-')) return
          const dir = path.split('/').at(-2) ?? ''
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
          params: { runId: key, until: 'turn-end' },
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
    expect(await replyTo(fromWorker, 'same-read')).toMatchObject({ result: { text: 'synthetic' } })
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
    heldResult = { ready: beforeClose.resolve, wait: afterClose.promise }
    try {
      link.push(changes('close-read', 'a'))
      await beforeClose.promise
      link.push(encodeFrame({ kind: 'session.close', requestId: 'close-a', sessionKey: 'a', reason: 'test' }))
      expect(await replyTo(fromWorker, 'close-a')).toMatchObject({ result: {} })
    } finally {
      afterClose.resolve()
      heldResult = undefined
    }
    expect(await replyTo(fromWorker, 'close-read')).toMatchObject({
      error: { data: { code: 'SESSION_READ_CANCELLED' } },
    })
    expect(exit).not.toHaveBeenCalled()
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
