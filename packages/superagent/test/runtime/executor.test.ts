// Executor cases adapted from dsh-superagent (MIT) tests/runtime.spec.ts: launch, prepare failure, a worker's turn ending
// without a report, passing and lasting turn failures, the stop of an ended ticket and the reconcile after a restart,
// asserted on the AGH session calls and events instead of a DSH agent.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { Effects } from '../../src/app/effects.js'
import {
  type Candidate,
  Engine,
  key,
  latestAssignment,
  latestReport,
  type Policy,
  type Trigger,
} from '../../src/core/index.js'
import { HealthBoard } from '../../src/infra/health.js'
import { SettingsSchema } from '../../src/policy.js'
import { SessionDelivery } from '../../src/runtime/delivery.js'
import { SuperagentExecutor } from '../../src/runtime/executor.js'
import { SessionRegistry, Sessions } from '../../src/runtime/sessions.js'
import { type FakeSession, fakeClient } from './fake-sdk.js'
import { tempStore } from './helpers.js'

let temp: ReturnType<typeof tempStore>
/** Stops what each `setup` started, also after a test that failed or timed out before its own `stop`. */
let stops: (() => Promise<void>)[] = []
beforeEach(() => {
  temp = tempStore()
  stops = []
})
afterEach(async () => {
  // A prepare command still running holds its ticket directory as its working directory, which Windows then refuses
  // to remove: the stop ends the command and the drain waits for it.
  await Promise.all(stops.map((stop) => stop()))
  temp.close()
})

const ticketOf = (id: string) => temp.store.tickets.get(id)!
const message = (id: string): Trigger => ({
  id,
  source: 'chat',
  threads: [{ source: 'chat', id: 'th' }],
  actor: { source: 'chat', id: 'alice' },
  human: true,
  at: `2026-11-14T00:00:${id.padStart(2, '0')}Z`,
  text: `please fix ${id}`,
  channel: { source: 'chat', thread: 'th', address: { message: id } },
  meta: {},
})

function setup(prepare = '') {
  temp.store.saveSettings(SettingsSchema.parse({ executor: { prepare, directory: join(temp.dir, 'work') } }))
  const fake = fakeClient()
  const registry = new SessionRegistry(temp.store)
  const lifetime = new AbortController()
  const sessions = new Sessions({
    client: fake.client,
    registry,
    orchestratorDir: () => temp.dir,
    prepareCommand: () => temp.store.settings().executor.prepare,
    environment: () => ({}),
    lifetime: lifetime.signal,
  })
  const delivery = new SessionDelivery({ sessions, store: temp.store })
  const effects = new Effects(temp.store, new HealthBoard())
  const relays: string[] = []
  effects.handle('relay', async ({ text }) => {
    relays.push(text)
  })
  const requests: Candidate[] = []
  const policy: Policy = {
    version: 'v1',
    paused: false,
    evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true,
    admitsInferred: () => false,
  }
  let closing = false
  let engine!: Engine
  const board = new HealthBoard()
  const health = board.claim('worker')
  const deliveries = board.claim('deliveries')
  const executor = new SuperagentExecutor({
    get engine() {
      return engine
    },
    store: temp.store,
    effects,
    health,
    deliveries,
    stateDir: temp.dir,
    lifetime: lifetime.signal,
    sessions,
    delivery,
    relay: (id, text) => effects.enqueue('relay', id, { text }),
    closing: () => closing,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  })
  engine = new Engine({
    repo: temp.store,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => policy,
    assessor: { request: (candidate) => requests.push(candidate) },
    executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
  })
  const accept = (trigger = message('1')) => {
    engine.receive(trigger)
    engine.evaluateDue()
    const candidate = requests.at(-1)!
    return engine.decide(candidate.triggers[0]!.id, {
      kind: 'accept',
      title: 'Fix login',
      scope: 'small',
      reason: 'requested',
      acknowledgement: 'ok',
      name: 'fix-login',
      evalId: candidate.evalId,
    }).ticketId!
  }
  effects.start()
  const worker = (ticketId: string) => fake.sessions.get(`superagent:worker:${ticketId}`)
  /** Waits until the executor reads the worker session's events. */
  const watched = (ticketId: string) => vi.waitFor(() => expect(worker(ticketId)?.listening()).toBe(1))
  const stop = () => {
    closing = true
    lifetime.abort()
    return executor.shutdown()
  }
  stops.push(async () => {
    await stop()
    await effects.drain()
  })
  return {
    fake,
    engine,
    executor,
    effects,
    sessions,
    relays,
    deliveries,
    health,
    lifetime,
    accept,
    worker,
    watched,
    stop,
  }
}

async function restartWorker() {
  const first = setup()
  const ticketId = first.accept()
  await first.effects.idle('launch')
  await first.stop()
  const session = first.worker(ticketId)
  assert.isDefined(session)
  const again = setup()
  again.fake.sessions.set(session.id, session)
  return { again, ticketId, session }
}

function delayedWorkerStream(session: FakeSession) {
  let resolve!: () => void
  let refuse!: (error: Error) => void
  let attached = false
  const subscribing = new Promise<void>((ok, fail) => {
    resolve = ok
    refuse = fail
  }).then(() => {
    attached = true
  })
  // The fake may be refused even if a test failed before an observer joined it.
  void subscribing.catch(() => {})
  const events = session.handle.events.bind(session.handle)
  let canJoin = false
  const filters: Parameters<typeof events>[0][] = []
  let extraSubscriptions = 0
  Object.assign(session.handle, {
    events: (filter: Parameters<typeof events>[0]) => ({
      [Symbol.asyncIterator]() {
        const iterator = events(filter)[Symbol.asyncIterator]()
        filters.push(filter)
        canJoin = true
        queueMicrotask(() => {
          canJoin = false
        })
        return {
          async next() {
            await subscribing
            return iterator.next()
          },
          return: iterator.return?.bind(iterator),
        }
      },
    }),
    joinEventStream: () => {
      if (!canJoin) extraSubscriptions++
      return subscribing
    },
  })
  return { resolve, refuse, subscribing, attached: () => attached, extra: () => extraSubscriptions, filters }
}

describe('the executor', () => {
  it("launches a ticket's worker session in its ticket directory and starts the assignment", async () => {
    const { accept, effects, worker, engine, stop, fake } = setup()
    const ticketId = accept()
    await effects.idle('launch')
    const ticket = ticketOf(ticketId)
    expect(ticket.assignments.at(-1)?.state).toBe('running')
    expect(existsSync(ticket.execution!.directory)).toBe(true)
    const session = worker(ticketId)!
    expect(session.options).toMatchObject({ cwd: ticket.execution!.directory, preset: 'superagent-worker' })
    const first = session.calls.find((call) => call.method === 'followUp')!
    expect(first.args[1]).toEqual({
      commandId: `superagent:${key(`assignment:${ticketId}`)}`,
      unattended: true,
    })
    expect(JSON.parse(first.args[0] as string)).toMatchObject({
      ticket_id: ticketId,
      title: 'Fix login',
      trigger: { trigger_id: '1', text: 'please fix 1' },
    })
    // A completed ticket can receive another person's message: wake starts a new assignment
    // while ensureWorker reopens the same registered session and keeps its conversation.
    engine.report(ticketId, { state: 'ready', summary: 'First request completed' })
    expect(ticketOf(ticketId).ended?.outcome).toBe('completed')
    engine.receive(message('2'))
    await effects.idle('launch')
    await effects.idle('delivery')
    expect(ticketOf(ticketId).ended).toBeUndefined()
    expect(ticketOf(ticketId).assignments.map((item) => item.state)).toEqual(['ended', 'running'])
    expect(ticketOf(ticketId).assignments[0]?.id).toBe(ticket.assignments[0]?.id)
    expect(worker(ticketId)).toBe(session)
    expect(fake.loads).toContain(session.id)
    expect([...fake.sessions.keys()]).toEqual([session.id])
    const deliveries = session.calls.filter((call) => call.method === 'followUp').map((call) => call.args[1])
    expect(deliveries).toEqual(
      expect.arrayContaining([
        first.args[1],
        {
          commandId: `superagent:${key(`assignment:${ticketId}:${ticketOf(ticketId).assignments[1]!.id}`)}`,
          unattended: true,
        },
      ]),
    )
    expect(new Set(deliveries.map((item) => JSON.stringify(item))).size).toBe(deliveries.length)
    await stop()
  })

  // On Windows the prepare command runs in a real Windows PowerShell. Its start on a loaded hosted runner took up to
  // 7 s in passing runs and outlasted the 15 s Windows default in failing ones, while the executor's part takes
  // milliseconds; the bound is for a shell that never ends, not for a slow one.
  it('fails the ticket when its prepare command fails, without retrying it', async () => {
    const { accept, effects, engine, relays, fake, stop } = setup('exit 7')
    const ticketId = accept()
    await effects.idle('launch')
    await effects.idle('relay')
    expect(latestReport(ticketOf(ticketId))).toMatchObject({ state: 'failed' })
    expect(latestReport(ticketOf(ticketId))?.summary).toMatch(/prepare command failed \(exit 7\)/)
    expect(fake.sessions.size).toBe(0)
    expect(relays.join('\n')).toContain('failed')
    await stop()
  }, 60_000)

  it('reports a worker whose turn ended without a report as waiting, with its last answer', async () => {
    const { accept, effects, worker, watched, relays, stop } = setup()
    const ticketId = accept()
    await effects.idle('launch')
    await watched(ticketId)
    const session = worker(ticketId)!
    session.assistant.push('I looked at it and need the stack trace.')
    session.emit({ type: 'turn/end', data: { reason: 'completed', lastAssistantSeq: 1 } })
    await vi.waitFor(() => expect(latestReport(ticketOf(ticketId))?.state).toBe('waiting'))
    expect(latestReport(ticketOf(ticketId))?.summary).toBe('I looked at it and need the stack trace.')
    await effects.idle('relay')
    expect(relays.at(-1)).toContain('need the stack trace')
    await stop()
  })

  it('fails the ticket on a lasting turn failure, and lets a passing one retry', async () => {
    const { accept, effects, executor, worker, watched, stop } = setup()
    const ticketId = accept()
    await effects.idle('launch')
    await watched(ticketId)
    const session = worker(ticketId)!
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      session.emit({
        type: 'turn/end',
        data: { reason: 'error', error: { code: 'RATE_LIMIT', message: 'provider busy' } },
      })
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0))
      expect(latestReport(ticketOf(ticketId))).toBeUndefined()
      // The ticket card shows the wait while the worker waits it out.
      expect(executor.modelRetry(session.id)).toEqual({
        model_retry: {
          sessionId: session.id,
          code: 'RATE_LIMIT',
          attempts: 1,
          since: expect.any(String),
          lastAt: expect.any(String),
        },
      })
      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() =>
        expect(
          session.pending.some(
            (item) =>
              item.commandId === `superagent:${key(`retry:${ticketOf(ticketId).assignments[0]!.id}:1`)}`,
          ),
        ).toBe(true),
      )
    } finally {
      vi.useRealTimers()
    }
    session.emit({
      type: 'turn/end',
      data: { reason: 'error', error: { code: 'invalid_request', message: 'bad schema' } },
    })
    await vi.waitFor(() => expect(latestReport(ticketOf(ticketId))).toMatchObject({ state: 'failed' }))
    expect(executor.modelRetry(session.id)).toEqual({})
    await stop()
  })

  it('cancels the running turn and kills the jobs of a ticket a person stopped', async () => {
    const { accept, effects, engine, worker, watched, stop } = setup()
    const ticketId = accept()
    await effects.idle('launch')
    await watched(ticketId)
    const session = worker(ticketId)!
    session.jobs.push({ id: 'j1', owner: 'agent', status: 'running', command: 'npm run dev' })
    session.running = true
    session.emit({ type: 'turn/start', data: { turn: 2 } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    engine.stopTicket(ticketId)
    await vi.waitFor(() => {
      expect(session.calls.some((call) => call.method === 'cancel')).toBe(true)
      expect(session.jobs[0]!.status).toBe('killed')
    })
    await stop()
  })

  it("delivers a person's comment put back at a restart again under a fresh command id, and exactly once", async () => {
    const first = setup()
    const ticketId = first.accept()
    await first.effects.idle('launch')
    await first.watched(ticketId)
    const session = first.worker(ticketId)!
    session.queueSteers = true
    session.running = true
    session.emit({ type: 'turn/start', data: { turn: 1 } })
    // A person comments while the worker is busy: the comment waits in the worker's inbox.
    first.engine.receive({ ...message('2'), text: 'also check the logout page' })
    await vi.waitFor(() => expect(ticketOf(ticketId).undelivered).toEqual([]))
    const comment = (item: { preview?: string; text?: string }) =>
      (item.preview ?? item.text ?? '').includes('also check the logout page')
    const original = session.pending.find(comment)!
    expect(original.commandId).toMatch(/^superagent:[0-9a-f]{32}$/)
    // The daemon restarts: the turn ends, the comment stays queued, and Superagent starts again and re-dispatches.
    await first.stop()
    session.running = false
    const again = setup()
    again.fake.sessions.set(session.id, session)
    await again.executor.resume()
    await again.effects.idle('launch')
    await vi.waitFor(() => expect(ticketOf(ticketId).undelivered).toEqual([]))
    await again.effects.idle('delivery')
    const copies = [...session.pending.filter(comment), ...session.taken.filter(comment)]
    expect(copies).toHaveLength(1)
    expect(copies[0]!.commandId).toBe(`${original.commandId}:r1`)
    expect(ticketOf(ticketId).assignments).toHaveLength(2)
    expect(ticketOf(ticketId).delivery).toBeUndefined()
    // The worker taking that copy reads the comment.
    expect(ticketOf(ticketId).inputs.find((input) => input.kind === 'trigger')?.readAt).toBeNull()
    await again.watched(ticketId)
    session.emit({ type: 'user/message', data: { commandId: copies[0]!.commandId } })
    await vi.waitFor(() =>
      expect(ticketOf(ticketId).inputs.find((input) => input.kind === 'trigger')?.readAt).toEqual(
        expect.any(String),
      ),
    )
    await again.stop()
  })

  it("delivers a person's comment whose delivery was unconfirmed at the restart exactly once, under a fresh id", async () => {
    const first = setup()
    const ticketId = first.accept()
    await first.effects.idle('launch')
    await first.watched(ticketId)
    const session = first.worker(ticketId)!
    session.queueSteers = true
    session.running = true
    session.emit({ type: 'turn/start', data: { turn: 1 } })
    // The comment reaches the daemon but its answer is lost: the submission is left unconfirmed.
    session.failNext = 'landed'
    first.engine.receive({ ...message('2'), text: 'also check the logout page' })
    await vi.waitFor(() => expect(ticketOf(ticketId).delivery).toBeDefined())
    expect(session.journal.size).toBe(1)
    const comment = (item: { preview?: string; text?: string }) =>
      (item.preview ?? item.text ?? '').includes('also check the logout page')
    const original = session.pending.find(comment)!
    await first.stop()
    session.running = false
    // While the daemon cannot confirm it, the relaunch neither drops the copy nor fails the ticket.
    session.checkFails = true
    const held = setup()
    held.fake.sessions.set(session.id, session)
    await held.executor.resume()
    await held.effects.idle('launch')
    expect(session.pending.filter(comment)).toEqual([original])
    expect(latestReport(ticketOf(ticketId))).toBeUndefined()
    await held.stop()
    session.checkFails = false
    const again = setup()
    again.fake.sessions.set(session.id, session)
    await again.executor.resume()
    await again.effects.idle('launch')
    await vi.waitFor(() => expect(ticketOf(ticketId).undelivered).toEqual([]))
    await again.effects.idle('delivery')
    const copies = [...session.pending.filter(comment), ...session.taken.filter(comment)]
    expect(copies.map((item) => item.commandId)).toEqual([`${original.commandId}:r1`])
    expect(session.journal.size).toBe(0)
    await again.stop()
  })

  it('names the ticket on the health once its relaunch waited three times to confirm a delivery, and clears it after', async () => {
    const first = setup()
    const ticketId = first.accept()
    await first.effects.idle('launch')
    await first.watched(ticketId)
    const session = first.worker(ticketId)!
    session.queueSteers = true
    session.running = true
    session.emit({ type: 'turn/start', data: { turn: 1 } })
    session.failNext = 'landed'
    first.engine.receive({ ...message('2'), text: 'also check the logout page' })
    await vi.waitFor(() => expect(ticketOf(ticketId).delivery).toBeDefined())
    await first.stop()
    session.running = false
    session.checkFails = true
    const held = setup()
    held.fake.sessions.set(session.id, session)
    await held.executor.resume()
    /** Runs the waiting launch once more now, rather than after its retry delay. */
    const relaunch = async () => {
      temp.store.db.prepare("UPDATE effect SET due = 0 WHERE kind = 'launch'").run()
      await held.effects.idle('launch')
    }
    await held.effects.idle('launch')
    await relaunch()
    expect(held.deliveries.get()).toMatchObject({ state: 'ready' })
    await relaunch()
    expect(held.deliveries.get()).toMatchObject({ state: 'error' })
    expect(held.deliveries.get()?.detail).toMatch(
      new RegExp(`^Ticket ${ticketId} waits to deliver \\S+, 3 times since`),
    )
    expect(held.deliveries.get()?.detail).toContain('UNCERTAIN')
    session.checkFails = false
    await relaunch()
    expect(held.deliveries.get()).toMatchObject({
      state: 'ready',
      detail: 'No delivery waits to be confirmed',
    })
    expect(temp.store.db.prepare("SELECT 1 FROM effect WHERE kind = 'launch'").get()).toBeUndefined()
    await held.stop()
  })

  it("opens a worker session its owner deleted again to deliver a person's message", async () => {
    const { accept, effects, engine, fake, worker, watched, stop } = setup()
    const ticketId = accept()
    await effects.idle('launch')
    await watched(ticketId)
    fake.remove(worker(ticketId)!.id)
    engine.receive({ ...message('2'), text: 'also check the logout page' })
    await vi.waitFor(() => expect(ticketOf(ticketId).undelivered).toEqual([]))
    expect(ticketOf(ticketId).delivery).toBeUndefined()
    const reopened = worker(ticketId)!
    expect(reopened.deleted).toBeUndefined()
    expect(reopened.pending.some((item) => item.preview.includes('also check the logout page'))).toBe(true)
    await stop()
  })

  it.each([false, true])(
    'reads the recovered worker head after its filtered subscribe with an early event: %s',
    async (earlyEvent) => {
      const { again, ticketId, session } = await restartWorker()
      const stream = delayedWorkerStream(session)
      if (earlyEvent) {
        again.executor.watch(session.id, ticketId)
        await again.watched(ticketId)
        session.emit({ type: 'turn/start', data: {} })
      }
      const recoveryRead = again.executor.resume(false).then(async () => {
        const binding = stream.attached()
        const snapshot = await again.sessions.state(session.id)
        await stream.subscribing
        if (binding !== stream.attached()) throw new Error('transport closed: closed')
        return snapshot
      })
      // Listen for failures even if the filter assertion below fails.
      void recoveryRead.catch(() => {})
      await again.watched(ticketId)
      expect(stream.filters).toEqual([{ types: ['turn/start', 'turn/end', 'user/message'] }])
      stream.resolve()
      await expect(recoveryRead).resolves.toMatchObject({ running: false })
      expect(stream.filters).toHaveLength(1)
      expect(stream.extra()).toBe(0)
      if (earlyEvent) await vi.waitFor(() => expect(again.executor.activeCount()).toBe(1))
      expect(ticketOf(ticketId).assignments).toHaveLength(1)
    },
  )

  it('completes the first assignment head read before its worker subscription can change the binding', async () => {
    const { accept, effects, executor, fake, watched, worker } = setup()
    let readStarted!: () => void
    let finishRead!: () => void
    const firstRead = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    const release = new Promise<void>((resolve) => {
      finishRead = resolve
    })
    const create = fake.client.session.new
    let headPending = true
    let stream: ReturnType<typeof delayedWorkerStream> | undefined
    fake.client.session.new = async (options) => {
      const handle = await create(options)
      const session = fake.sessions.get(handle.id)
      assert.isDefined(session)
      const subscription = delayedWorkerStream(session)
      stream = subscription
      const events = handle.events
      handle.events = (filter) => ({
        [Symbol.asyncIterator]() {
          const iterator = events(filter)[Symbol.asyncIterator]()
          if (headPending) subscription.resolve()
          return iterator
        },
      })
      const open = handle.projectUIOpening
      let opening = false
      handle.projectUIOpening = async (options) => {
        const binding = subscription.attached()
        const first = !opening
        opening = true
        const result = await open(options)
        if (first) {
          readStarted()
          await release
        }
        if (binding !== subscription.attached()) throw new Error('transport closed: closed')
        return result
      }
      const followUp = handle.followUp
      handle.followUp = async (...args) => {
        const sent = await followUp(...args)
        session.emit({ type: 'turn/start', data: {} })
        return sent
      }
      return handle
    }
    const ticketId = accept()
    await firstRead
    // Let an independent observer read and subscribe while the first projection is still in flight.
    await new Promise<void>((resolve) => setImmediate(resolve))
    headPending = false
    finishRead()
    await effects.idle('launch')
    expect(ticketOf(ticketId).assignments.map((item) => item.state)).toEqual(['running'])
    expect(worker(ticketId)?.pending).toHaveLength(1)
    await watched(ticketId)
    assert.isDefined(stream)
    expect(stream.filters).toHaveLength(1)
    expect(stream.attached()).toBe(false)
    stream.resolve()
    await vi.waitFor(() => expect(executor.activeCount()).toBe(1))
  })

  it('keeps recovery reads and watches serial and reports a subscription refusal without skipping the next worker', async () => {
    const first = setup()
    const refusedId = first.accept()
    const goodId = first.accept({
      ...message('2'),
      threads: [{ source: 'chat', id: 'other' }],
      channel: { source: 'chat', thread: 'other', address: { message: '2' } },
    })
    await first.effects.idle('launch')
    await first.stop()

    temp.store.tickets.save({ ...ticketOf(refusedId), createdAt: '2026-11-14T00:00:01Z' })
    temp.store.tickets.save({ ...ticketOf(goodId), createdAt: '2026-11-14T00:00:02Z' })
    const again = setup()
    const refused = first.worker(refusedId)
    const good = first.worker(goodId)
    assert.isDefined(refused)
    assert.isDefined(good)
    again.fake.sessions.set(refused.id, refused)
    again.fake.sessions.set(good.id, good)
    const stream = delayedWorkerStream(refused)
    const nextStream = delayedWorkerStream(good)
    const resume = again.executor.resume(false)
    await again.watched(refusedId)
    expect(again.fake.loads).not.toContain(good.id)
    stream.refuse(new Error('worker event subscription denied'))
    await again.watched(goodId)
    nextStream.resolve()
    await resume
    await vi.waitFor(() =>
      expect(again.health.get()).toMatchObject({
        state: 'error',
        detail: 'Error: worker event subscription denied',
      }),
    )
    expect(refused.listening()).toBe(0)
    expect(good.listening()).toBe(1)
    expect(ticketOf(refusedId).assignments).toHaveLength(1)
    expect(ticketOf(goodId).assignments).toHaveLength(1)
  })

  it.each(['lifetime', 'shutdown'] as const)('releases a stalled subscription on %s', async (by) => {
    const { again, ticketId, session } = await restartWorker()
    const stream = delayedWorkerStream(session)
    const resume = again.executor.resume(false)
    await again.watched(ticketId)
    if (by === 'lifetime') again.lifetime.abort()
    else await again.executor.shutdown()
    await resume
    expect(session.listening()).toBe(0)
    expect(stream.filters).toHaveLength(1)
    expect(stream.extra()).toBe(0)
    stream.refuse(new Error('late subscription failure'))
  })

  it('closes recovery during the initial head read without starting a late subscription', async () => {
    const { again, session } = await restartWorker()
    const stream = delayedWorkerStream(session)
    let began!: () => void
    let fail!: (error: Error) => void
    const reading = new Promise<void>((resolve) => {
      began = resolve
    })
    session.handle.projectUIOpening = () => {
      began()
      return new Promise((_, reject) => {
        fail = reject
      })
    }
    const resume = again.executor.resume(false)
    await reading
    await again.executor.shutdown()
    await resume
    fail(new Error('late opening failure'))
    expect(stream.filters).toEqual([])
    expect(stream.extra()).toBe(0)
  })

  it('preserves the watcher of the same SDK handle when recovery re-dispatches work', async () => {
    const { again, ticketId, session } = await restartWorker()
    const stream = delayedWorkerStream(session)
    const resume = again.executor.resume(false)
    await again.watched(ticketId)
    stream.resolve()
    await resume
    const loading = again.sessions.currentHandle(session.id)
    const assignment = latestAssignment(ticketOf(ticketId))
    assert.isDefined(assignment)
    again.engine.assignmentInterrupted(ticketId, assignment.id)
    await again.effects.idle('launch')
    expect(again.sessions.currentHandle(session.id)).not.toBe(loading)
    expect(ticketOf(ticketId).assignments.map((item) => item.state)).toEqual(['ended', 'running'])
    session.emit({ type: 'turn/start', data: {} })
    await vi.waitFor(() => expect(again.executor.activeCount()).toBe(1))
    expect(stream.filters).toHaveLength(1)
  })

  it.each(['subscription', 'next'] as const)(
    'observes a replacement worker while the old %s is in flight',
    async (waiting) => {
      const { again, ticketId, session: original } = await restartWorker()
      const stream = delayedWorkerStream(original)
      const resume = again.executor.resume(false)
      await again.watched(ticketId)
      if (waiting === 'next') {
        stream.resolve()
        await resume
      }
      again.fake.remove(original.id)
      const assignment = latestAssignment(ticketOf(ticketId))
      assert.isDefined(assignment)
      again.engine.assignmentInterrupted(ticketId, assignment.id)
      await again.effects.idle('launch')
      await resume
      await again.watched(ticketId)
      const replacement = again.worker(ticketId)
      assert.isDefined(replacement)
      expect(replacement).not.toBe(original)
      expect(original.listening()).toBe(0)
      if (waiting === 'subscription') stream.refuse(new Error('late subscription failure'))
      replacement.emit({ type: 'turn/start', data: {} })
      await vi.waitFor(() => expect(again.executor.activeCount()).toBe(1))
      expect(stream.filters).toHaveLength(1)
      expect(stream.extra()).toBe(0)
    },
  )

  it('after a restart, re-dispatches an assignment whose worker no longer runs and keeps one that still does', async () => {
    const first = setup()
    const ticketId = first.accept()
    await first.effects.idle('launch')
    await first.stop()
    const again = setup()
    again.fake.sessions.set(`superagent:worker:${ticketId}`, first.worker(ticketId)!)
    await again.executor.resume()
    await again.effects.idle('launch')
    const resumed = ticketOf(ticketId)
    expect(resumed.assignments.map((item) => [item.state, item.endedReason])).toEqual([
      ['ended', 'hostRestarted'],
      ['running', undefined],
    ])
    // A worker that still runs is left running and watched.
    first.worker(ticketId)!.running = true
    const third = setup()
    third.fake.sessions.set(`superagent:worker:${ticketId}`, first.worker(ticketId)!)
    await third.executor.resume()
    expect(ticketOf(ticketId).assignments).toHaveLength(2)
    await third.watched(ticketId)
    await again.stop()
    await third.stop()
  })
})
