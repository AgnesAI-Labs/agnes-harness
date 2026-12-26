import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { promisify } from 'node:util'
import type { HostSession } from '@agnes/host'
import { LocalGate } from '@agnes/plugin-runtime/host'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionCommandFrame, SupervisorToWorker, WorkerReplyFrame } from '../src/frames.js'
import { encodeFrame } from '../src/framing.js'
import { runWorker } from '../src/main.js'
import { SessionReadCancellation } from '../src/session-read-cancellation.js'
import { realHosted } from './real-hosted.js'

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { resolve, promise }
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function closeGate(gate: LocalGate) {
  const block = deferred()
  const writer = gate.withClosed(() => block.promise)
  cleanups.push(block.resolve)
  return async () => {
    block.resolve()
    await writer
  }
}

async function worker(idleMs = 0, exitCode = 0) {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const t = await realHosted({ limits: { 'worker.session_idle_close_ms': idleMs } })
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    return undefined as never
  })
  const written: WorkerReplyFrame[] = []
  const link = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const frame = JSON.parse(String(chunk))
      if (frame.kind === 'reply') written.push(frame)
      done()
    },
  })
  const profile = join(t.root, 'worker-profile.json')
  writeFileSync(profile, JSON.stringify(t.host.profile))
  const send = (...frames: SupervisorToWorker[]) => {
    link.emit('data', Buffer.concat(frames.map(encodeFrame)))
  }
  const reply = async (requestId: string) => {
    const find = () => written.find((frame) => frame.requestId === requestId)
    await vi.waitFor(() => expect(find()).toBeDefined())
    return find()
  }
  const request = (frame: Extract<SupervisorToWorker, { requestId: string }>) => {
    send(frame)
    return reply(frame.requestId)
  }
  const close = () => send({ kind: 'close', reason: 'fixture shutdown' })
  const closeSession = (sessionKey: string) =>
    ({
      kind: 'session.close',
      sessionKey,
      requestId: `close:${sessionKey}`,
      reason: 'fixture close',
    }) as const
  const holdClosing = () => {
    const drain = deferred()
    cleanups.push(drain.resolve)
    const stop = SessionReadCancellation.prototype.stop
    vi.spyOn(SessionReadCancellation.prototype, 'stop').mockImplementationOnce(async function (
      this: SessionReadCancellation,
    ) {
      await Promise.all([stop.call(this), drain.promise])
    })
  }
  cleanups.push(async () => {
    close()
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(exitCode))
    await t.close()
  })
  await runWorker(
    {
      AGH_HOME: t.root,
      AGNES_PROFILE: 'local-dev',
      AGNES_PROFILE_FILE: profile,
      AGNES_WORKER_TOKEN: 'fixture',
      AGNES_SUPERVISOR_SOCKET: join(t.root, 'fixture.sock'),
      AGNES_WORKER_KEY: '@shared',
      AGNES_WORKER_GENERATION: '1',
    },
    { connect: async () => link, gate: null },
    { buildHost: async () => t.host },
  )
  const open = async (key: string) => {
    const response = await request({ ...t.openFrame(key), requestId: t.command(key, 'ping').requestId })
    expect(response?.error).toBeUndefined()
    const session = t.host.kernel.get(key)
    if (!session) throw new Error(`fixture session ${key} is missing`)
    return session
  }
  const enqueue = (session: HostSession, text: string) =>
    t.command(session.key, 'enqueue', {
      target: 'next-turn',
      msg: { actor: session.d.actor, content: [{ type: 'text', text }] },
    })
  const holdRead = () => {
    const held = deferred()
    const enter = LocalGate.prototype.enterRead
    vi.spyOn(LocalGate.prototype, 'enterRead').mockImplementationOnce(async function (this: LocalGate) {
      await held.promise
      return enter.call(this)
    })
    cleanups.push(held.resolve)
    return held.resolve
  }
  const hibernate = async (key: string) => {
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(t.host.kernel.get(key)).toBeUndefined())
  }
  let localGate: LocalGate | undefined
  const enterRead = LocalGate.prototype.enterRead
  const captureGate = vi.spyOn(LocalGate.prototype, 'enterRead').mockImplementationOnce(function (
    this: LocalGate,
  ) {
    localGate = this
    return enterRead.call(this)
  })
  try {
    expect(
      (await request({ kind: 'command', requestId: 'ready', method: 'ping', params: {} }))?.result,
    ).toEqual({ ok: true })
  } finally {
    captureGate.mockRestore()
  }
  if (!localGate) throw new Error('worker did not exercise LocalGate')
  return {
    ...t,
    send,
    reply,
    request,
    open,
    close,
    closeSession,
    holdClosing,
    enqueue,
    holdRead,
    hibernate,
    gate: localGate,
    link,
  }
}

it('closes the worker link on a non-object JSON frame', async () => {
  const t = await worker(0, 1)
  t.link.emit('data', encodeFrame(null))
  await vi.waitFor(() => expect(t.link.destroyed).toBe(true))
})

it('seals worker commands during the close drain and still settles an admitted Core run', async () => {
  const t = await worker()
  const active = await t.open('active')
  const idle = await t.open('idle')
  expect((await t.request(t.enqueue(active, 'hold in Core')))?.error).toBeUndefined()
  const releaseProvider = t.hold()
  cleanups.push(releaseProvider)
  const run = t.command(active.key, 'run', { runId: 'entered' })
  t.send(run)
  await vi.waitFor(() => expect(active.turn).not.toBeNull())

  const releaseRead = t.holdRead()
  const queued = t.enqueue(idle, 'queued behind the gate')
  t.send(queued)
  t.holdClosing()
  t.close()
  releaseRead()
  const after = await t.request(t.enqueue(idle, 'arrived after close'))
  const ping = await t.request({ kind: 'command', requestId: 'worker-ping', method: 'ping', params: {} })
  const open = await t.request(t.openFrame('late'))
  const revoke = await t.request({
    kind: 'command',
    requestId: 'revoke-streams',
    method: 'profileStreams.invalidate',
    params: { globalEpoch: 1 },
  })
  const cancel = await t.request(t.command(active.key, 'abort', { runId: 'entered' }))
  releaseProvider()
  expect(revoke?.result).toEqual({})
  expect(cancel?.result).toEqual({})
  expect((await t.reply(run.requestId))?.result).toMatchObject({ reason: 'aborted' })
  expect(await active.scan({ type: 'turn/end', limit: 1 })).toMatchObject([{ data: { reason: 'aborted' } }])
  expect([await t.reply(queued.requestId), after, ping, open].every((response) => response?.error)).toBe(true)
  expect(idle.latest('inbox')).toBeUndefined()
})

it.each(['enqueue', 'resolveService', 'abort'] as const)(
  'refuses a gate-delayed %s for the previous open while a peer keeps working',
  async (method) => {
    const t = await worker()
    const old = await t.open('reopen')
    const peer = await t.open('peer')
    const inspect = vi.spyOn(t.host, 'resolveService').mockResolvedValue(undefined)
    const release = t.holdRead()
    const stale =
      method === 'resolveService'
        ? ({
            kind: 'command',
            requestId: 'stale-service',
            method,
            params: { sessionKey: old.key, names: [] },
          } as const)
        : method === 'abort'
          ? t.command(old.key, 'abort', { runId: 'reused' })
          : t.enqueue(old, 'previous open')
    t.send(stale)
    expect((await t.request(t.closeSession(old.key)))?.error).toBeUndefined()
    const fresh = await t.open(old.key)
    expect((await t.request(t.enqueue(peer, 'peer input')))?.error).toBeUndefined()
    expect((await t.request(t.enqueue(fresh, 'current input')))?.error).toBeUndefined()
    const releaseProvider = t.hold()
    cleanups.push(releaseProvider)
    const run = t.command(fresh.key, 'run', { runId: 'reused' })
    t.send(run)
    await vi.waitFor(() => expect(fresh.turn).not.toBeNull())
    release()
    const refused = await t.reply(stale.requestId)
    releaseProvider()
    expect((await t.reply(run.requestId))?.result).toMatchObject({ reason: 'completed' })
    expect(refused?.error).toBeDefined()
    expect(inspect).not.toHaveBeenCalled()
  },
)

it('seals business admission on receipt but keeps session destruction in gate order', async () => {
  const t = await worker()
  const existing = await t.open('existing')
  const release = closeGate(t.gate)
  const queued = t.enqueue(existing, 'queued before close')
  const rejected = t.enqueue(existing, 'sent after close')
  const opening = t.openFrame('opening')
  const closeExisting = t.closeSession(existing.key)
  const closeOpening = t.closeSession(opening.sessionKey)
  t.send(queued, closeExisting, rejected, opening, closeOpening)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(t.host.kernel.get(existing.key) === existing).toBe(true)
  await release()

  expect((await t.reply(queued.requestId))?.error).toBeDefined()
  expect((await t.reply(rejected.requestId))?.error).toBeDefined()
  expect((await t.reply(closeExisting.requestId))?.error).toBeUndefined()
  await t.reply(opening.requestId)
  expect((await t.reply(closeOpening.requestId))?.error).toBeUndefined()
  expect(t.host.kernel.get(opening.sessionKey)).toBeUndefined()
  const reopened = await t.open(existing.key)
  expect((await t.request(t.enqueue(reopened, 'new open')))?.error).toBeUndefined()
})

it('matches an abort in the next chunk to the earlier dormant run queued behind a stale notice', async () => {
  const t = await worker(1)
  await t.open('stopped')
  await t.hibernate('stopped')
  const peer = await t.open('peer')
  const unmatched = await t.request(t.command('stopped', 'abort', { runId: 'missing' }))
  expect(unmatched?.result).toEqual({})
  expect(t.host.kernel.get('stopped')).toBeUndefined()

  const startWake = deferred()
  const releaseWake = deferred()
  cleanups.push(releaseWake.resolve)
  const create = t.host.createSession.bind(t.host)
  vi.spyOn(t.host, 'createSession').mockImplementationOnce(async (options) => {
    startWake.resolve()
    await releaseWake.promise
    return create(options)
  })
  const release = closeGate(t.gate)
  const run = t.command('stopped', 'run', { runId: 'same' })
  t.send({ kind: 'command', requestId: 'stale-resource', method: 'resource.stale', params: {} }, run)
  const abort = t.command('stopped', 'abort', { runId: 'same' })
  t.send(abort)
  await release()
  await startWake.promise
  expect((await t.reply(abort.requestId))?.result).toEqual({})
  releaseWake.resolve()
  expect((await t.reply(run.requestId))?.result).toMatchObject({ reason: 'aborted' })
  expect((await t.request(t.enqueue(peer, 'unrelated session')))?.error).toBeUndefined()
})

// The second process takes its own SQLite writer lease and leaves a synthetic tool turn pending.
const writeForeignTurn = promisify(execFile)
const writerScript = `
import { readTool } from '@agnes/core/testkit'
import { createTestHost } from '@agnes/host/testkit'
const binding = JSON.parse(process.argv[1])
const script = [[
  { type: 'toolcall_end', via: 'native', call: { toolUseId: '', name: 'read', args: {}, ordinal: 0 } },
  { type: 'done', reason: 'toolUse' },
]]
const { host } = await createTestHost({ dataDir: binding.canonicalRoot, disableSessionTitle: true, script })
try {
  const session = await host.createSession({
    key: binding.sessionKey,
    binding: host.acceptWorkspaceBinding(binding, binding.sessionKey),
  })
  session.currentTools().add(readTool(), { source: 'test/synthetic-read', trust: 'builtin' })
  await session.enqueue('next-turn', {
    actor: session.d.actor,
    content: [{ type: 'text', text: 'other writer input' }],
  })
  if (!await session.acceptInput()) throw new Error('fixture could not accept input')
  await session.runInference()
  if (session.op()?.phase.kind !== 'tools') throw new Error('fixture did not reach its pending tool')
  console.log(session.lastSeq)
  await session.close()
} finally {
  await host.close()
}
`

async function recordForeignTurn(t: Awaited<ReturnType<typeof worker>>, sessionKey: string) {
  const { stdout } = await writeForeignTurn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', writerScript, JSON.stringify(t.binding(sessionKey))],
    { env: { ...process.env, AGH_HOME: t.root, AGNES_PROFILE: 'local-dev' }, timeout: 15_000 },
  )
  const head = Number(stdout.trim())
  expect(head).toBeGreaterThan(0)
  return head
}

async function expectForeignTurnUntouched(original: HostSession, head: number) {
  const storage = original.d.log.storage
  for (const type of ['inbox', 'tool/result', 'turn/end'])
    expect(await storage.scan(original.key, { type, fromSeq: head + 1, limit: 10 }), type).toEqual([])
}

it.each(['already woken', 'worker closing', 'woken again since receipt'] as const)(
  'preserves a second process turn when the gate-delayed run finds its session %s',
  async (state) => {
    const t = await worker(1)
    const original = await t.open('foreign')
    const initiallyOpen = state === 'woken again since receipt'
    if (!initiallyOpen) await t.hibernate(original.key)
    const releaseRead = t.holdRead()
    const run: SessionCommandFrame = t.command(original.key, 'run', { runId: 'old' })
    t.send(run)
    if (initiallyOpen) await t.hibernate(original.key)
    const head = await recordForeignTurn(t, original.key)
    expect((await t.request(t.command(original.key, 'latest', { register: 'op.state' })))?.error).toBe(
      undefined,
    )
    if (state === 'worker closing') {
      t.holdClosing()
      t.close()
      expect((await t.request(t.enqueue(original, 'late inbox input')))?.error).toBeDefined()
    }
    releaseRead()
    const stale = await t.reply(run.requestId)
    await expectForeignTurnUntouched(original, head)
    expect(stale?.error).toBeDefined()
  },
  25_000,
)

it.each(['session close', 'worker close'] as const)(
  'fences enqueue, run, and scoped service in a shared wake before %s finishes draining',
  async (scope) => {
    const t = await worker(1)
    const original = await t.open('waking')
    await t.hibernate(original.key)
    const startWake = deferred()
    const releaseWake = deferred()
    cleanups.push(releaseWake.resolve)
    const create = t.host.createSession.bind(t.host)
    vi.spyOn(t.host, 'createSession').mockImplementationOnce(async (options) => {
      startWake.resolve()
      await releaseWake.promise
      return create(options)
    })
    const enqueue = t.enqueue(original, 'waiting before the close')
    const run = t.command(original.key, 'run', { runId: 'waking' })
    const service = {
      kind: 'command',
      requestId: 'waiting-service',
      method: 'resolveService',
      params: { sessionKey: original.key, names: [] },
    } as const
    vi.spyOn(t.host, 'resolveService').mockResolvedValue(undefined)
    t.send(enqueue, run, service)
    await startWake.promise
    const head = await recordForeignTurn(t, original.key)
    const close = t.closeSession(original.key)
    const release = scope === 'session close' ? closeGate(t.gate) : undefined
    if (release) t.send(close)
    else {
      t.holdClosing()
      t.close()
    }
    releaseWake.resolve()
    for (const frame of [enqueue, run, service]) expect((await t.reply(frame.requestId))?.error).toBeDefined()
    await expectForeignTurnUntouched(original, head)
    if (release) {
      await release()
      expect((await t.reply(close.requestId))?.result).toEqual({})
      expect(t.host.kernel.get(original.key)).toBeUndefined()
    }
  },
  25_000,
)
