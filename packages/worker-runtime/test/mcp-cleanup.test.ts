import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { LocalGate } from '@agnes/plugin-runtime/host'
import { rpcError } from '@agnes/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  managerClose: vi.fn(async () => undefined),
  hostClose: vi.fn(async () => undefined),
  sessionClose: vi.fn(async () => undefined),
  createHost: vi.fn(),
  bootstrap: vi.fn(),
  isServicePreDispatchFailure: vi.fn((_error: unknown) => false),
}))
vi.mock('@agnes/resource-control-worker', async () => ({
  ...(await vi.importActual<typeof import('@agnes/resource-control-worker')>(
    '@agnes/resource-control-worker',
  )),
  bootstrapWorkerResources: mocks.bootstrap,
}))
vi.mock('@agnes/host', async () => ({
  ...(await vi.importActual<typeof import('@agnes/host')>('@agnes/host')),
  createHost: mocks.createHost,
  isServicePreDispatchFailure: mocks.isServicePreDispatchFailure,
}))
vi.mock('../src/tail.js', () => ({ tailSession: vi.fn() }))

import { parseWorkerHello } from '../src/frames.js'
import { encodeFrame } from '../src/framing.js'
import { runWorker } from '../src/main.js'
import { MAX_READ_BYTES } from '../src/workspace-files.js'

const roots: string[] = []
const links: Duplex[] = []
beforeEach(() => {
  vi.clearAllMocks()
  mocks.managerClose.mockResolvedValue(undefined)
  mocks.hostClose.mockResolvedValue(undefined)
  mocks.sessionClose.mockResolvedValue(undefined)
  mocks.isServicePreDispatchFailure.mockReturnValue(false)
  mocks.bootstrap.mockResolvedValue({
    skillResources: { list: () => [] },
    mcpResources: { list: () => [] },
    skills: [],
    mcp: [],
    mcpEntries: [],
    revision: 'a'.repeat(64),
    discovery: { candidates: [], failedRoots: [], roots: [] },
    runtime: { mcp: { close: mocks.managerClose } },
    reportMcpStatus: vi.fn(),
  })
})
afterEach(async () => {
  // Remove worker shutdown callbacks before restoring process.exit, even if an assertion failed.
  for (const link of links.splice(0)) {
    link.removeAllListeners()
    link.destroy()
  }
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

async function fixture(kind = 'session') {
  const root = await mkdtemp(join(tmpdir(), 'mcc-'))
  roots.push(root)
  const profile = join(root, 'profile.json')
  await writeFile(
    profile,
    JSON.stringify({
      name: 'local-dev',
      dataDir: root,
      cacheDir: root,
      packages: [],
      adapters: { secrets: { kind: 'env' } },
      hash: `sha256-${'0'.repeat(64)}`,
    }),
  )
  const sent: string[] = []
  const link = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      sent.push(Buffer.from(chunk).toString('utf8'))
      callback()
    },
  })
  links.push(link)
  return {
    link,
    env: {
      AGNES_WORKER_TOKEN: 'tok',
      AGNES_SUPERVISOR_SOCKET: '/tmp/mcc.sock',
      AGNES_WORKER_KEY: '@shared',
      AGNES_PROFILE_FILE: profile,
      AGNES_WORKER_GENERATION: '1',
      AGNES_WORKER_ROOT: root,
      AGH_HOME: root,
      HOME: root,
      AGNES_WORKER_KIND: kind,
    },
    io: { connect: async () => link, gate: null },
    sent,
  }
}

it.each(['custom', 'default'])(
  'retires the bootstrapped MCP generation when %s Host assembly fails',
  async (kind) => {
    const f = await fixture()
    const failure = new Error('host assembly rejected')
    mocks.createHost.mockRejectedValue(failure)
    await expect(
      runWorker(
        f.env,
        f.io,
        kind === 'custom'
          ? {
              buildHost: async () => {
                throw failure
              },
            }
          : {},
      ),
    ).rejects.toBe(failure)
    expect(mocks.managerClose).toHaveBeenCalledExactlyOnceWith()
    expect(f.link.destroyed).toBe(true)
  },
)

it('does not pin a shared session worker runtime to AGNES_WORKER_ROOT', async () => {
  const f = await fixture('session')
  const failure = new Error('stop after assembly capture')
  mocks.createHost.mockRejectedValue(failure)

  await expect(runWorker(f.env, f.io)).rejects.toBe(failure)

  expect(f.env.AGNES_WORKER_ROOT).not.toBe(process.cwd())
  expect(mocks.bootstrap.mock.calls[0]?.[0]).not.toHaveProperty('cwd')
  expect(mocks.createHost.mock.calls[0]?.[1]).toMatchObject({ workspaceRoot: f.env.AGH_HOME })
})

// The profile's dataDir (the fixture root) is deliberately a different directory from the home, so
// a profileDir derived from dataDir instead of agnesHome(env) cannot pass by coincidence.
it.each([
  { source: 'AGH_HOME', env: (home: string) => ({ AGH_HOME: home }), root: (home: string) => home },
  {
    source: 'HOME default',
    env: (home: string) => ({ HOME: home }),
    root: (home: string) => join(home, '.agh'),
  },
])('derives the Host profileDir from agnesHome(env) via $source', async ({ env, root }) => {
  const f = await fixture('session')
  const home = await mkdtemp(join(tmpdir(), 'mcc-home-'))
  roots.push(home)
  const { AGH_HOME: _fixtureHome, ...base } = f.env
  const failure = new Error('stop after assembly capture')
  mocks.createHost.mockRejectedValue(failure)

  await expect(runWorker({ ...base, ...env(home) }, f.io)).rejects.toBe(failure)

  expect(mocks.createHost.mock.calls[0]?.[1]).toMatchObject({
    profileDir: join(root(home), 'profiles', 'local-dev'),
  })
})

it('preserves generic Service pre-dispatch failures across the shared session worker wire', async () => {
  const f = await fixture('session')
  const failure = rpcError('INTERNAL_ERROR', { code: 'E_WORKSPACE_REQUIRED' })
  mocks.isServicePreDispatchFailure.mockImplementation((error: unknown) => error === failure)
  mocks.createHost.mockResolvedValue({
    close: mocks.hostClose,
    callService: vi.fn(async () => {
      throw failure
    }),
    inspectService: vi.fn(),
    createSession: vi.fn(),
    acceptWorkspaceBinding: vi.fn(),
  })
  await runWorker(f.env, f.io)
  f.sent.length = 0

  f.link.push(
    Buffer.from(
      `${JSON.stringify({
        kind: 'command',
        requestId: 'service-closed',
        method: 'callService',
        params: {
          callId: 'service-call',
          sessionKey: 'session-closed',
          call: {
            sessionId: 'session-closed',
            extension: 'agnes/reports',
            service: 'sales.create',
            input: {},
          },
          credential: {},
        },
      })}\n`,
    ),
  )

  await expect.poll(() => f.sent.join('')).toContain('"_servicePhase":"pre-dispatch"')
  const reply = JSON.parse(f.sent.join('').trim()) as {
    error?: { data?: Record<string, unknown> }
  }
  expect(reply.error?.data).toMatchObject({
    code: 'E_WORKSPACE_REQUIRED',
    _servicePhase: 'pre-dispatch',
  })
})

it('keeps Host and MCP alive when a session.open creation fails', async () => {
  const f = await fixture()
  const failure = new Error('session rejected')
  const createSession = vi.fn(async () => {
    throw failure
  })
  mocks.createHost.mockResolvedValue({
    close: mocks.hostClose,
    acceptWorkspaceBinding: (envelope: unknown) => envelope,
    createSession,
  })
  await runWorker(f.env, f.io)
  expect(createSession).not.toHaveBeenCalled()

  f.link.push(
    Buffer.from(
      `${JSON.stringify({
        kind: 'session.open',
        requestId: 'open:session',
        sessionKey: 'session',
        params: {
          binding: {
            version: 1,
            sessionKey: 'session',
            workspaceId: 'a'.repeat(64),
            revision: 1,
            canonicalRoot: f.env.AGNES_WORKER_ROOT,
          },
        },
      })}\n`,
    ),
  )
  await vi.waitFor(() => expect(createSession).toHaveBeenCalledExactlyOnceWith(expect.anything()))
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(mocks.hostClose).not.toHaveBeenCalled()
  expect(mocks.managerClose).not.toHaveBeenCalled()
  expect(mocks.sessionClose).not.toHaveBeenCalled()
  expect(f.link.destroyed).toBe(false)
})

it('admits every worker request branch through the one process-local gate', async () => {
  const f = await fixture()
  const enterRead = vi.spyOn(LocalGate.prototype, 'enterRead')
  const kernelSessions = new Map<string, unknown>()
  mocks.createHost.mockResolvedValue({
    close: mocks.hostClose,
    acceptWorkspaceBinding: (envelope: unknown) => envelope,
    kernel: { sessions: kernelSessions },
    createSession: vi.fn(async ({ key }: { key: string }) => {
      const session = {
        key,
        writerRunId: `writer:${key}`,
        lastSeq: 0,
        preset: { name: 'default' },
        d: { log: {} },
        latest: () => null,
        close: mocks.sessionClose,
      }
      kernelSessions.set(key, session)
      return session
    }),
  })
  await runWorker(f.env, f.io)
  f.sent.length = 0

  f.link.push(
    Buffer.from(
      `${JSON.stringify({ kind: 'command', requestId: 'worker-ping', method: 'ping', params: {} })}\n${JSON.stringify(
        {
          kind: 'session.open',
          requestId: 'session-open',
          sessionKey: 'session',
          params: {
            binding: {
              version: 1,
              sessionKey: 'session',
              workspaceId: 'a'.repeat(64),
              revision: 1,
              canonicalRoot: f.env.AGNES_WORKER_ROOT,
            },
          },
        },
      )}\n`,
    ),
  )
  await expect.poll(() => f.sent.join('')).toContain('"requestId":"session-open"')

  f.link.push(
    Buffer.from(
      `${JSON.stringify({
        kind: 'command',
        requestId: 'session-ping',
        sessionKey: 'session',
        method: 'ping',
        params: {},
      })}\n${JSON.stringify({
        kind: 'session.tail',
        requestId: 'session-tail',
        sessionKey: 'session',
        fromSeq: 0,
      })}\n${JSON.stringify({
        kind: 'session.close',
        requestId: 'session-close',
        sessionKey: 'session',
        reason: 'test',
      })}\n`,
    ),
  )
  await expect.poll(() => f.sent.join('')).toContain('"requestId":"session-close"')

  expect(enterRead).toHaveBeenCalledTimes(5)
})

it('cancels reads before gate admission and isolates a replacement worker link', async () => {
  const f = await fixture()
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  const enterRead = vi.spyOn(LocalGate.prototype, 'enterRead')
  const runWorkspace = vi.fn(async () => {
    throw rpcError('CAPABILITY_DENIED')
  })
  const projectUIHistory = vi.fn(async () => ({ cut: 12 }))
  const projectUIPatch = vi.fn(
    async (_after: number, _upto?: number, _opts?: unknown, _signal?: AbortSignal) => ({ cut: 13 }),
  )
  const projectUI = vi.fn(async (_upto?: number, _opts?: unknown, _signal?: AbortSignal) => ({ upto: 13 }))
  const append = vi.fn(async (tx: unknown) => tx)
  const projectUIOpening = vi.fn(async (_opts: { surface: string }, _signal?: AbortSignal) => ({
    cut: 12,
    nodes: [],
  }))
  mocks.createHost.mockResolvedValue({
    close: mocks.hostClose,
    extensionRows: { current: () => [] },
    acceptWorkspaceBinding: (envelope: unknown) => envelope,
    kernel: { sessions: new Map() },
    createSession: async ({ key }: { key: string }) => ({
      close: mocks.sessionClose,
      key,
      writerRunId: 'writer',
      lastSeq: 0,
      preset: { name: 'default' },
      d: { log: {}, workspaceInvocation: { run: runWorkspace } },
      latest: () => null,
      projectUIHistory,
      projectUIOpening,
      projectUIPatch,
      projectUI,
      append,
    }),
  })
  const push = (target: typeof f, ...frames: unknown[]) =>
    target.link.push(Buffer.concat(frames.map(encodeFrame)))
  const replies = (target: typeof f, id: string) =>
    target.sent
      .map((line) => JSON.parse(line))
      .filter((frame) => frame.kind === 'reply' && frame.requestId === id)
  const readCommand = (requestId: string, operation = 'list', browse = false) => ({
    kind: 'command',
    requestId,
    sessionKey: 'session',
    method: 'workspaceFiles',
    cancellableRead: true,
    params: { operation, browse, path: '' },
  })
  const historyCommand = (requestId: string) => ({
    ...readCommand(requestId),
    method: 'projectUIHistory',
    params: { cut: 12, beforeIndex: 4 },
  })
  const conditionalCommand = (requestId: string) => ({
    ...readCommand(requestId),
    method: 'workspaceReadIfChanged',
    params: { path: 'note.txt', revision: 'a'.repeat(64) },
  })
  const summaryCommand = (requestId: string) => ({
    ...readCommand(requestId),
    method: 'workspaceChangeSummary',
    params: { mode: 'count' },
  })
  const openingCommand = (requestId: string) => ({
    ...readCommand(requestId),
    method: 'projectUIOpening',
    params: { surface: 'web' },
  })
  const patchCommand = (requestId: string) => ({
    ...readCommand(requestId),
    method: 'projectUIPatch',
    params: { after: 12, upto: 13, surface: 'web' },
  })
  const fallbackCommand = (requestId: string) => ({
    ...readCommand(requestId),
    method: 'projectUI',
    patchFallback: true,
    params: { upto: 13, surface: 'web' },
  })
  const cancel = (requestId: string) => ({ kind: 'session.read.cancel', requestId, sessionKey: 'session' })
  const cancelledReply = { sessionKey: 'session', error: { data: { code: 'SESSION_READ_CANCELLED' } } }
  const open = (target: typeof f) =>
    push(target, {
      kind: 'session.open',
      requestId: 'open',
      sessionKey: 'session',
      params: {
        binding: {
          version: 1,
          sessionKey: 'session',
          workspaceId: 'a'.repeat(64),
          revision: 1,
          canonicalRoot: target.env.AGH_HOME,
        },
      },
    })
  await runWorker(f.env, f.io)
  open(f)
  await expect.poll(() => replies(f, 'open')).toMatchObject([{ result: { sessionKey: 'session' } }])

  const invalid = [
    { ...summaryCommand('summary-path'), params: { mode: 'count', path: 'note.txt' } },
    { ...summaryCommand('summary-mode'), params: { mode: 'full' } },
    { ...summaryCommand('summary-unregistered'), cancellableRead: false },
    { ...summaryCommand('summary-no-signal'), cancellableRead: undefined },
  ]
  push(f, ...invalid)
  await expect
    .poll(() => invalid.map(({ requestId }) => replies(f, requestId)))
    .toMatchObject(invalid.map(() => [{ error: { message: 'INVALID_PARAMS' } }]))
  expect(runWorkspace).not.toHaveBeenCalled()

  const gate = enterRead.mock.instances.at(-1) as LocalGate
  let releaseWriter = () => {}
  const blocked = new Promise<void>((resolve) => {
    releaseWriter = resolve
  })
  let releaseOpening = () => {}
  const openingResult = new Promise<void>((resolve) => {
    releaseOpening = resolve
  })
  let releaseFallback = () => {}
  const fallbackResult = new Promise<void>((resolve) => {
    releaseFallback = resolve
  })
  let writer: Promise<void> | undefined
  try {
    projectUIOpening.mockImplementationOnce(async () => {
      await openingResult
      return { cut: 11, nodes: [] }
    })
    projectUIPatch.mockImplementationOnce(async () => {
      await openingResult
      return { cut: 13 }
    })
    projectUI.mockImplementationOnce(async () => {
      await fallbackResult
      return { upto: 13 }
    })
    push(
      f,
      openingCommand('active-opening'),
      patchCommand('active-patch'),
      fallbackCommand('active-fallback'),
    )
    await expect.poll(() => projectUIOpening.mock.lastCall?.[1]).toBeInstanceOf(AbortSignal)
    await expect.poll(() => projectUIPatch.mock.lastCall?.[3]).toBeInstanceOf(AbortSignal)
    await expect.poll(() => projectUI.mock.lastCall?.[2]).toBeInstanceOf(AbortSignal)
    const activeSignal = projectUIOpening.mock.lastCall?.[1]
    const activePatchSignal = projectUIPatch.mock.lastCall?.[3]
    const activeFallbackSignal = projectUI.mock.lastCall?.[2]
    const tx = { value: 'synthetic' }
    push(
      f,
      cancel('active-fallback'),
      { ...fallbackCommand('append'), method: 'append', params: { tx } },
      cancel('append'),
    )
    await expect.poll(() => replies(f, 'append')).toMatchObject([{ result: tx }])
    expect(append).toHaveBeenCalledExactlyOnceWith(tx)
    expect(activeFallbackSignal?.aborted).toBe(true)
    expect(activePatchSignal?.aborted).toBe(false)
    expect(activeSignal?.aborted).toBe(false)
    expect(replies(f, 'active-fallback')).toEqual([])
    releaseFallback()
    await expect.poll(() => replies(f, 'active-fallback')).toMatchObject([cancelledReply])

    writer = gate.withClosed(() => blocked)
    const duplicate = summaryCommand('duplicate-summary')
    push(f, duplicate, duplicate, cancel(duplicate.requestId))
    await expect
      .poll(() => replies(f, duplicate.requestId))
      .toMatchObject([{ error: { message: 'INVALID_PARAMS' } }, cancelledReply])
    const queued = [
      ...Array.from({ length: 18 }, (_, index) =>
        readCommand(`queued-${index}`, index % 3 === 0 ? 'read' : 'list', index % 3 === 1),
      ),
      { ...readCommand('queued-changes'), method: 'workspaceChanges', params: {} },
      summaryCommand('queued-summary'),
      conditionalCommand('queued-conditional'),
      { ...historyCommand('queued-reader'), historyCutReader: '00000000-0000-4000-8000-000000000001' },
      historyCommand('queued-history'),
      openingCommand('queued-opening'),
      patchCommand('queued-patch'),
      fallbackCommand('queued-fallback'),
    ]
    push(f, ...queued.flatMap((request) => [request, cancel(request.requestId), cancel(request.requestId)]))
    await expect
      .poll(() => queued.map(({ requestId }) => replies(f, requestId)))
      .toMatchObject(queued.map(() => [cancelledReply]))
    expect(runWorkspace).not.toHaveBeenCalled()
    expect(projectUIHistory).not.toHaveBeenCalled()
    expect(projectUIOpening).toHaveBeenCalledOnce()
    expect(projectUIPatch).toHaveBeenCalledOnce()
    expect(projectUI).toHaveBeenCalledOnce()
    expect(gate.isOpen).toBe(false)
    push(
      f,
      readCommand('disconnect', 'read'),
      conditionalCommand('disconnect-conditional'),
      summaryCommand('disconnect-summary'),
      openingCommand('disconnect-opening'),
      historyCommand('history'),
    )

    const replacement = await fixture()
    await runWorker({ ...replacement.env, AGNES_WORKER_GENERATION: '2' }, replacement.io)
    open(replacement)
    await expect
      .poll(() => replies(replacement, 'open'))
      .toMatchObject([{ result: { sessionKey: 'session' } }])
    push(
      replacement,
      cancel('disconnect'),
      cancel('disconnect-conditional'),
      cancel('disconnect-summary'),
      readCommand('disconnect', 'read'),
      conditionalCommand('disconnect-conditional'),
      summaryCommand('disconnect-summary'),
    )
    await expect
      .poll(() => replies(replacement, 'disconnect'))
      .toMatchObject([{ error: { message: 'CAPABILITY_DENIED' } }])
    await expect
      .poll(() => replies(replacement, 'disconnect-conditional'))
      .toMatchObject([{ error: { message: 'CAPABILITY_DENIED' } }])
    await expect
      .poll(() => replies(replacement, 'disconnect-summary'))
      .toMatchObject([{ error: { message: 'CAPABILITY_DENIED' } }])
    push(replacement, cancel('disconnect-opening'), openingCommand('disconnect-opening'))
    await expect
      .poll(() => replies(replacement, 'disconnect-opening'))
      .toMatchObject([{ result: { cut: 12, nodes: [] } }])
    expect(projectUIOpening).toHaveBeenLastCalledWith({ surface: 'web' }, expect.any(AbortSignal))
    const replacementSignal = projectUIOpening.mock.lastCall?.[1]
    push(
      replacement,
      cancel('history'),
      historyCommand('history'),
      cancel('active-patch'),
      patchCommand('active-patch'),
      fallbackCommand('fallback'),
    )
    await expect.poll(() => replies(replacement, 'history')).toMatchObject([{ result: { cut: 12 } }])
    expect(projectUIHistory).toHaveBeenCalledExactlyOnceWith(12, 4, {}, { signal: expect.any(AbortSignal) })
    await expect.poll(() => replies(replacement, 'active-patch')).toMatchObject([{ result: { cut: 13 } }])
    await expect.poll(() => replies(replacement, 'fallback')).toMatchObject([{ result: { upto: 13 } }])
    expect(projectUIPatch).toHaveBeenLastCalledWith(12, 13, { surface: 'web' }, expect.any(AbortSignal))
    expect(projectUI).toHaveBeenLastCalledWith(13, { surface: 'web' }, expect.any(AbortSignal))
    const replacementPatchSignal = projectUIPatch.mock.lastCall?.[3]

    const replacementGate = enterRead.mock.instances.at(-1) as LocalGate
    for (const fatal of [false, true]) {
      const pending = [`pending-${fatal}-1`, `pending-${fatal}-2`]
      const cancelled = `cancelled-${fatal}`
      const transaction = replacementGate.withClosed(
        async () => {
          push(
            replacement,
            ...pending.map((id) => readCommand(id)),
            readCommand(cancelled, 'read'),
            cancel(cancelled),
          )
          await expect.poll(() => replies(replacement, cancelled)).toMatchObject([cancelledReply])
          expect(replacementGate.isOpen).toBe(false)
          for (const id of pending) expect(replies(replacement, id)).toEqual([])
          if (fatal) throw new Error('fixture permanent gate closure')
        },
        { fatal },
      )
      if (fatal) await expect(transaction).rejects.toThrow('fixture permanent gate closure')
      else await transaction
      expect(replacementGate.isOpen).toBe(!fatal)
      for (const id of pending)
        await expect
          .poll(() => replies(replacement, id))
          .toMatchObject([{ error: { message: fatal ? 'Worker operation failed.' : 'CAPABILITY_DENIED' } }])
    }
    f.link.destroy()
    await expect.poll(() => exit.mock.calls).toEqual([[0]])
    expect(activeSignal?.aborted).toBe(true)
    expect(replacementSignal?.aborted).toBe(false)
    expect(activePatchSignal?.aborted).toBe(true)
    expect(replacementPatchSignal?.aborted).toBe(false)
  } finally {
    releaseOpening()
    releaseFallback()
    releaseWriter()
    await writer
  }
  expect(replies(f, 'disconnect')).toEqual([])
  expect(replies(f, 'disconnect-summary')).toEqual([])
  expect(replies(f, 'disconnect-conditional')).toEqual([])
  expect(replies(f, 'disconnect-opening')).toEqual([])
  expect(replies(f, 'active-opening')).toEqual([])
  expect(replies(f, 'active-patch')).toEqual([])
  expect(replies(f, 'history')).toEqual([])
  expect(mocks.sessionClose).toHaveBeenCalledOnce()
})

it.each([
  ['session', '@shared'],
  ['service', '@shared'],
  ['service', 'resource-control'],
])(
  'retires MCP exactly once on repeated close frames for a %s worker with key %s',
  async (kind, workerKey) => {
    const f = await fixture(kind)
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    mocks.createHost.mockResolvedValue({
      close: mocks.hostClose,
      createSession: async () => ({
        close: mocks.sessionClose,
        key: 'session',
        writerRunId: 'writer',
      }),
    })
    await runWorker(
      {
        ...f.env,
        AGNES_WORKER_KEY: workerKey,
        ...(kind === 'service' ? { AGNES_RESOURCE_CONTROL: '1' } : {}),
      },
      f.io,
    )
    f.link.push(Buffer.from('{"kind":"close","reason":"test"}\n{"kind":"close","reason":"repeat"}\n'))
    await expect.poll(() => exit.mock.calls.length).toBe(1)
    expect(mocks.managerClose).toHaveBeenCalledExactlyOnceWith()
    expect(f.link.destroyed).toBe(true)
    expect(mocks.sessionClose).not.toHaveBeenCalled()
    const hello = parseWorkerHello(JSON.parse(f.sent[0] ?? 'null'))
    expect(hello).toMatchObject({ workerKey, workerKind: kind })
    if (kind === 'session') {
      expect(hello).toHaveProperty('workspaceListBatch', true)
      expect(hello).toHaveProperty('workspaceReadIfChanged', true)
      expect(hello).toHaveProperty('workspaceChangeSummary', true)
      expect(hello).toHaveProperty('sessionReferenceFolders', true)
      expect(hello).toHaveProperty('sessionReadCancellation', ['session.workspace.browse'])
      expect(hello).toHaveProperty('sessionReadCancellationAdditional', [
        'session.workspace.list',
        'session.workspace.read',
      ])
      expect(hello).toHaveProperty('sessionWorkspaceChangesCancellation', true)
      expect(hello).toHaveProperty('sessionUIOpeningCancellation', true)
      expect(hello).toHaveProperty('sessionUIHistoryCancellation', true)
      expect(hello).toHaveProperty('sessionUIPatchCancellation', true)
      expect(hello).toHaveProperty('historyCutReader', true)
    } else {
      expect(hello).not.toHaveProperty('workspaceListBatch')
      expect(hello).not.toHaveProperty('workspaceReadIfChanged')
      expect(hello).not.toHaveProperty('workspaceChangeSummary')
      expect(hello).not.toHaveProperty('sessionReferenceFolders')
      expect(hello).not.toHaveProperty('sessionReadCancellation')
      expect(hello).not.toHaveProperty('sessionReadCancellationAdditional')
      expect(hello).not.toHaveProperty('sessionWorkspaceChangesCancellation')
      expect(hello).not.toHaveProperty('sessionUIOpeningCancellation')
      expect(hello).not.toHaveProperty('sessionUIHistoryCancellation')
      expect(hello).not.toHaveProperty('sessionUIPatchCancellation')
      expect(hello).not.toHaveProperty('historyCutReader')
    }
  },
)

const sharedHello = {
  kind: 'hello',
  token: 'fixture-token',
  workerKey: '@shared',
  workerGeneration: 1,
  profileHash: 'fixture-profile',
  workerKind: 'session',
}

it('accepts older worker hellos and preserves unknown external worker fields', () => {
  expect(parseWorkerHello(sharedHello)).toEqual(sharedHello)
  const externalHello = { ...sharedHello, externalFeature: { version: 1 } }
  expect(parseWorkerHello(externalHello)).toEqual(externalHello)
})

it('accepts a history cut reader offer independently of workspace capabilities', () => {
  const hello = { ...sharedHello, historyCutReader: true }
  expect(parseWorkerHello(hello)).toEqual(hello)
})

it.each([undefined, false, 1, 'true', null, {}])('rejects an invalid history cut reader offer %j', (flag) => {
  expect(() => parseWorkerHello({ ...sharedHello, historyCutReader: flag })).toThrow('invalid worker hello')
})

it.each([
  { ...sharedHello, workerKind: 'service' },
  { ...sharedHello, workerKey: 'other' },
])('rejects a history cut reader offer from $workerKind $workerKey', (hello) => {
  expect(() => parseWorkerHello({ ...hello, historyCutReader: true })).toThrow()
})

it.each([false, 1, 'true', null, {}])('rejects an invalid reference folder flag %j', (flag) => {
  expect(() => parseWorkerHello({ ...sharedHello, sessionReferenceFolders: flag })).toThrow(
    'invalid worker hello',
  )
})

it('rejects a service worker hello carrying the reference folder flag', () => {
  expect(() =>
    parseWorkerHello({ ...sharedHello, workerKind: 'service', sessionReferenceFolders: true }),
  ).toThrow('invalid worker hello')
})

it.each([
  { capability: null },
  { capability: true },
  { capability: [] },
  { capability: ['session.workspace.read'] },
  { capability: ['session.workspace.browse', 'session.workspace.browse'] },
])('rejects an invalid session read cancellation capability $capability', ({ capability }) => {
  expect(() => parseWorkerHello({ ...sharedHello, sessionReadCancellation: capability })).toThrow(
    'invalid worker hello',
  )
})

it('rejects browse cancellation capability on service workers', () => {
  expect(() =>
    parseWorkerHello({
      ...sharedHello,
      workerKind: 'service',
      sessionReadCancellation: ['session.workspace.browse'],
    }),
  ).toThrow('invalid worker hello')
})

const browseCapability = { sessionReadCancellation: ['session.workspace.browse'] }

it('requires own workspace read cancellation and a shared session worker for compact reads', () => {
  const hello = {
    ...sharedHello,
    ...browseCapability,
    sessionReadCancellationAdditional: ['session.workspace.read'],
    workspaceReadIfChanged: true,
  }
  expect(parseWorkerHello(hello)).toEqual(hello)
  const inheritedRead = Object.assign(
    Object.create({
      sessionReadCancellationAdditional: hello.sessionReadCancellationAdditional,
    }),
    { ...sharedHello, ...browseCapability, workspaceReadIfChanged: true },
  )
  const inheritedFlag = Object.assign(Object.create({ workspaceReadIfChanged: true }), sharedHello)
  expect(parseWorkerHello(inheritedFlag)).toEqual(sharedHello)
  for (const invalid of [
    { ...sharedHello, workspaceReadIfChanged: true },
    { ...sharedHello, ...browseCapability, workspaceReadIfChanged: true },
    { ...hello, sessionReadCancellationAdditional: ['session.workspace.list'] },
    { ...hello, workerKind: 'service' },
    { ...hello, workerKey: 'other' },
    inheritedRead,
    ...[undefined, false, 1, 'true', null, {}].map((flag) => ({ ...hello, workspaceReadIfChanged: flag })),
  ])
    expect(() => parseWorkerHello(invalid)).toThrow()
})

it('projects only an admitted, matching conditional workspace read on the worker link', async () => {
  const f = await fixture()
  const root = await realpath(f.env.AGH_HOME)
  const revisionOf = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')
  const text = 'synthetic text'
  const binary = Buffer.from([0, 1, 2])
  const revision = revisionOf(text)
  await Promise.all([
    writeFile(join(root, 'note.txt'), text),
    writeFile(join(root, 'empty.txt'), ''),
    writeFile(join(root, 'binary.bin'), binary),
    writeFile(join(root, 'large.txt'), Buffer.alloc(MAX_READ_BYTES + 1, 97)),
  ])
  let deny = false
  let beforeStat: (() => Promise<void>) | undefined
  const run = async (read: (view: unknown) => unknown) =>
    read({
      root,
      fs: () => ({
        stat: async (path: string) => {
          await beforeStat?.()
          if (deny) throw new Error('fixture revoked')
          return lstat(path)
        },
      }),
      documentReadScope: () => ({ root }),
    })
  mocks.createHost.mockResolvedValue({
    close: mocks.hostClose,
    extensionRows: { current: () => [] },
    acceptWorkspaceBinding: (envelope: unknown) => envelope,
    kernel: { sessions: new Map() },
    createSession: async ({ key }: { key: string }) => ({
      close: mocks.sessionClose,
      key,
      writerRunId: 'writer',
      lastSeq: 0,
      d: { log: {}, workspaceInvocation: { run } },
    }),
  })
  await runWorker(f.env, f.io)
  const reply = async (requestId: string, frame: object) => {
    f.link.push(encodeFrame({ requestId, sessionKey: 'session', ...frame }))
    const findReply = () =>
      f.sent
        .map((line) => JSON.parse(line))
        .find((row) => row.kind === 'reply' && row.requestId === requestId)
    await expect.poll(findReply).toBeDefined()
    return findReply()
  }
  await expect(
    reply('open', {
      kind: 'session.open',
      params: {
        binding: {
          version: 1,
          sessionKey: 'session',
          workspaceId: 'a'.repeat(64),
          revision: 1,
          canonicalRoot: root,
        },
      },
    }),
  ).resolves.toMatchObject({ result: { sessionKey: 'session' } })

  const condition = (path: string, revision: string) => ({
    kind: 'command',
    method: 'workspaceReadIfChanged',
    cancellableRead: true,
    params: { path, revision },
  })
  const match = condition('note.txt', revision)
  expect((await reply('match', match)).result).toEqual({ unchanged: true, path: 'note.txt', revision })
  for (const [id, frame, file] of [
    ['miss', condition('note.txt', 'b'.repeat(64)), { path: 'note.txt', revision, text }],
    ['alias', condition('./note.txt', revision), { path: 'note.txt', revision, text }],
    ['empty', condition('empty.txt', revision), { path: 'empty.txt', text: '' }],
    ['binary', condition('binary.bin', revisionOf(binary)), { binary: true, truncated: false }],
    ['large', condition('large.txt', revision), { binary: false, truncated: true }],
  ] as const) {
    const outcome = await reply(id, frame)
    expect(outcome.result).toMatchObject({ unchanged: false, file })
    if (id === 'binary' || id === 'large') expect(outcome.result.file).not.toHaveProperty('text')
  }
  const ordinary = {
    kind: 'command',
    method: 'workspaceFiles',
    params: { operation: 'read', path: 'note.txt' },
  }
  await expect(reply('ordinary', ordinary)).resolves.toMatchObject({
    result: { path: 'note.txt', revision, text },
  })
  for (const [id, frame] of [
    ['no-opt-in', { ...match, cancellableRead: undefined }],
    ['false-opt-in', { ...match, cancellableRead: false }],
    ['missing-session-key', { ...match, sessionKey: undefined }],
    ['wrong-session-key', { ...match, sessionKey: 'another-session' }],
    ['extra-frame-field', { ...match, patchFallback: true }],
    ['extra-params', { ...match, params: { ...match.params, browse: false } }],
    ['ordinary-with-revision', { ...ordinary, params: { ...ordinary.params, revision } }],
    ['weak', condition('large.txt', 'weak:0:1')],
  ] as const) {
    const refusal = await reply(id, frame)
    expect(refusal).toHaveProperty('error')
    expect(refusal).not.toHaveProperty('result')
  }
  deny = true
  await expect(reply('denied', match)).resolves.toMatchObject({
    error: { data: { code: 'WORKSPACE_PATH_DENIED' } },
  })
  deny = false
  let started = false
  let releaseStat = () => {}
  const statBlocked = new Promise<void>((resolve) => {
    releaseStat = resolve
  })
  beforeStat = async () => {
    started = true
    await statBlocked
  }
  const cancelled = reply('active-conditional', match)
  try {
    await expect.poll(() => started).toBe(true)
    f.link.push(
      encodeFrame({ kind: 'session.read.cancel', requestId: 'active-conditional', sessionKey: 'session' }),
    )
  } finally {
    beforeStat = undefined
    releaseStat()
  }
  await expect(cancelled).resolves.toMatchObject({ error: { data: { code: 'SESSION_READ_CANCELLED' } } })
  await expect(reply('recovered', match)).resolves.toMatchObject({
    result: { unchanged: true, path: 'note.txt', revision },
  })
})

const independentCancellationFlags = [
  'sessionWorkspaceChangesCancellation',
  'sessionUIOpeningCancellation',
  'sessionUIHistoryCancellation',
  'sessionUIPatchCancellation',
]

it.each(independentCancellationFlags)(
  'requires the base browse capability on the shared session worker for %s',
  (capability) => {
    const hello = { ...sharedHello, ...browseCapability, [capability]: true }
    expect(parseWorkerHello(hello)).toEqual(hello)
    for (const invalid of [
      { ...sharedHello, [capability]: true },
      { ...hello, workerKind: 'service' },
      { ...hello, workerKey: 'another-worker' },
    ])
      expect(() => parseWorkerHello(invalid)).toThrow()
  },
)

it.each([undefined, false, 1, 'true', null, {}])(
  'rejects malformed independent cancellation flags %j',
  (flag) => {
    for (const capability of independentCancellationFlags)
      expect(() => parseWorkerHello({ ...sharedHello, ...browseCapability, [capability]: flag })).toThrow(
        'invalid worker hello',
      )
  },
)

it.each([
  { additional: ['session.workspace.list'] },
  { additional: ['session.workspace.read'] },
  { additional: ['session.workspace.list', 'session.workspace.read'] },
])('accepts independent workspace read cancellation capabilities $additional', ({ additional }) => {
  const hello = { ...sharedHello, ...browseCapability, sessionReadCancellationAdditional: additional }
  expect(parseWorkerHello(hello)).toEqual(hello)
})

it('requires cancellable workspace list before accepting a workspace batch offer', () => {
  const old = {
    ...sharedHello,
    ...browseCapability,
    sessionReadCancellationAdditional: ['session.workspace.list'],
  }
  expect(parseWorkerHello(old)).toEqual(old)
  const offered = { ...old, workspaceListBatch: true }
  expect(parseWorkerHello(offered)).toEqual(offered)
  for (const invalid of [
    { ...sharedHello, workspaceListBatch: true },
    { ...offered, sessionReadCancellationAdditional: ['session.workspace.read'] },
    { ...offered, workerKind: 'service' },
    ...[false, 'true', 1, undefined, null].map((workspaceListBatch) => ({ ...old, workspaceListBatch })),
  ]) {
    expect(() => parseWorkerHello(invalid)).toThrow('invalid worker hello')
  }
})

it.each([
  { additional: undefined },
  { additional: 'session.workspace.list' },
  { additional: [] },
  { additional: Array(1) },
  { additional: ['session.workspace.browse'] },
  { additional: ['session.workspace.changes'] },
  { additional: ['session.projectUIOpening'] },
  { additional: ['session.projectUIHistory'] },
  { additional: ['session.projectUIPatch'] },
  { additional: ['session.workspace.list', 'session.workspace.list'] },
])('rejects additional cancellation capabilities outside the allowlist $additional', ({ additional }) => {
  expect(() =>
    parseWorkerHello({ ...sharedHello, ...browseCapability, sessionReadCancellationAdditional: additional }),
  ).toThrow('invalid worker hello')
})

it.each([
  { base: sharedHello },
  { base: { ...sharedHello, workerKind: 'service' } },
  { base: { ...sharedHello, ...browseCapability, workerKey: 'another-worker' } },
])(
  'rejects additional capabilities outside an eligible shared worker hello $base.workerKind $base.workerKey',
  ({ base }) => {
    expect(() =>
      parseWorkerHello({
        ...base,
        sessionReadCancellationAdditional: ['session.workspace.list'],
      }),
    ).toThrow()
  },
)

it('rejects a Host-bearing service worker before connecting to the supervisor', async () => {
  const f = await fixture('service')
  await expect(runWorker(f.env, f.io)).rejects.toThrow(
    'service workers are reserved for resource-control helpers',
  )
})

it('preserves the assembly error even when MCP cleanup also rejects', async () => {
  const f = await fixture()
  const failure = new Error('original assembly error')
  mocks.managerClose.mockRejectedValueOnce(new Error('cleanup failed'))
  await expect(
    runWorker(f.env, f.io, {
      buildHost: async () => {
        throw failure
      },
    }),
  ).rejects.toBe(failure)
  expect(mocks.managerClose).toHaveBeenCalledExactlyOnceWith()
  expect(f.link.destroyed).toBe(true)
})

it('does not repeat cleanup or exit successfully when publishing hello fails after listeners were installed', async () => {
  const f = await fixture()
  const failure = new Error('hello write failed')
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  vi.spyOn(f.link, 'write').mockImplementationOnce(() => {
    throw failure
  })
  mocks.createHost.mockResolvedValue({
    close: mocks.hostClose,
    createSession: async () => ({
      close: mocks.sessionClose,
      key: 'session',
      writerRunId: 'writer',
    }),
  })
  await expect(runWorker(f.env, f.io)).rejects.toBe(failure)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(mocks.managerClose).toHaveBeenCalledExactlyOnceWith()
  expect(mocks.hostClose).toHaveBeenCalledExactlyOnceWith()
  expect(mocks.sessionClose).not.toHaveBeenCalled()
  expect(exit).not.toHaveBeenCalled()
  expect(f.link.destroyed).toBe(true)
})

it('refuses AGNES_HOME before assembling a worker', async () => {
  const f = await fixture('session')
  await expect(runWorker({ ...f.env, AGNES_HOME: f.env.AGH_HOME }, f.io)).rejects.toThrow(
    /AGNES_HOME.*clean home/,
  )
})
