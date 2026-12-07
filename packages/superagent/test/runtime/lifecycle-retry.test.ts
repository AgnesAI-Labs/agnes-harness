// A start that fails for a reason other than its setup, such as a daemon client that does not yet reach a daemon that
// has just restarted: it is tried again after growing pauses, shown with the time of the next attempt and warned once
// while it repeats; a recheck tries at once, and a stop cancels the attempt that waits. A session the daemon refuses to
// load while a dead writer's lease holds is read and reconciled again after the same pauses, and only that session.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openStore, type Store } from '../../src/app/store.js'
import { createHookStateCell } from '../../src/runtime/hook-state.js'
import { DATABASE_FILE } from '../../src/runtime/index.js'
import { createLifecycle, type LifecycleDeps, sessionsOnly } from '../../src/runtime/lifecycle.js'
import { SetupError } from '../../src/setup.js'
import {
  AT,
  type FakeSession,
  fakeApp,
  fakeControl,
  fakeSessions,
  ORCHESTRATOR,
  runningTicket,
  workerKey,
} from './lifecycle-fakes.js'

let directory: string
let store: Store
let log: string[]
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sa-lifecycle-retry-'))
  store = openStore(join(directory, DATABASE_FILE))
  log = []
})
afterEach(() => {
  vi.useRealTimers()
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

const plan = {
  stateDir: '/state',
  account: { login: 'agent-bot', email: 'a@example.invalid', blocked: [] },
}
/** Timers and intervals faked; `setImmediate`, which a start awaits first, stays real. */
const fakeTimers = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })

/** A lifecycle over fakes whose environment check is `environment`; it records warnings and reported start problems. */
function setup(environment: () => Promise<typeof plan>, more: Partial<LifecycleDeps> = {}) {
  const sessions = new Map<string, FakeSession>()
  const app = fakeApp(log, () => [...sessions.keys()])
  const problems: ({ detail: string; retryAt: string } | undefined)[] = []
  const warnings: string[] = []
  const adapter = fakeSessions(log, sessions)
  const lifecycle = createLifecycle({
    store,
    sessions: adapter,
    control: fakeControl(log, sessions),
    hooks: createHookStateCell(),
    hookState: sessionsOnly,
    environment: async () => {
      log.push('environment')
      return environment()
    },
    createApp: () => app,
    writeEnvironment: async () => {},
    verifyEnvironment: async () => {},
    archive: () => ({ archived: 0 }),
    now: () => Date.parse(AT),
    log: { warn: (text) => warnings.push(text) },
    startProblem: (problem) => problems.push(problem),
    ...more,
  })
  const attempts = () => log.filter((line) => line === 'environment').length
  return { lifecycle, app, problems, warnings, attempts, sessions, adapter }
}
const unreachable = () => Promise.reject(new Error('daemon discovery owner identity is unavailable'))
const retryAt = (ms: number) => new Date(Date.parse(AT) + ms).toISOString()

it('tries a start that failed for a reason other than its setup again after each pause, until it runs', async () => {
  let failing = 2
  const { lifecycle, attempts, problems } = setup(
    () => (failing-- > 0 ? unreachable() : Promise.resolve(plan)),
    { retryDelaysMs: [5, 10] },
  )
  await lifecycle.start()
  await lifecycle.settled()
  expect(lifecycle.status()).toEqual({
    state: 'failed',
    detail: expect.stringContaining('owner identity is unavailable'),
  })
  await vi.waitFor(() => expect(lifecycle.status()).toEqual({ state: 'running' }), { timeout: 2_000 })
  expect(attempts()).toBe(3)
  expect(log.filter((line) => line === 'app.start')).toHaveLength(1)
  // Each failure showed the next attempt; the start that ran took that back.
  expect(problems.map((problem) => problem?.retryAt)).toEqual([retryAt(5), retryAt(10), undefined])
})

it('starts the app again when its start failed, rather than taking it as begun', async () => {
  const { lifecycle, app } = setup(() => Promise.resolve(plan), { retryDelaysMs: [5] })
  const start = app.start.bind(app)
  let fails = 1
  app.start = async () => {
    if (fails-- > 0) {
      log.push('app.start failed')
      throw new Error('daemon discovery owner identity is unavailable')
    }
    await start()
  }
  await lifecycle.start()
  await vi.waitFor(() => expect(lifecycle.status()).toEqual({ state: 'running' }), { timeout: 2_000 })
  expect(log.filter((line) => line.startsWith('app.start'))).toEqual(['app.start failed', 'app.start'])
})

it('keeps the app paused while upgrade is refused and resumes only after preparation succeeds', async () => {
  let refused = true
  const { lifecycle } = setup(() => Promise.resolve(plan), {
    retryDelaysMs: [60_000],
    async prepareSessionUpgrade() {
      log.push('upgrade')
      if (refused) throw new Error('E_GENERATION_EXECUTION_UNSETTLED')
    },
  })
  await lifecycle.start()
  await lifecycle.settled()
  expect(lifecycle.status()).toEqual({ state: 'failed', detail: 'E_GENERATION_EXECUTION_UNSETTLED' })
  expect(log).toEqual(['environment', 'upgrade'])
  refused = false
  lifecycle.recheck()
  await lifecycle.settled()
  expect(lifecycle.status()).toEqual({ state: 'running' })
  expect(log).toEqual(['environment', 'upgrade', 'environment', 'upgrade', 'app.start'])
  await lifecycle.stop('shutdown')
})

it('backs off to a pause of 10 minutes, shows each next attempt, and warns once while the same failure repeats', async () => {
  fakeTimers()
  let error = 'daemon discovery owner identity is unavailable'
  const { lifecycle, attempts, problems, warnings } = setup(() => Promise.reject(new Error(error)))
  await lifecycle.start()
  await lifecycle.settled()
  const pauses: number[] = []
  for (let attempt = 1; attempt <= 10; attempt++) {
    const shown = problems.at(-1)!
    expect(shown.detail).toContain(error)
    pauses.push((Date.parse(shown.retryAt) - Date.parse(AT)) / 1000)
    await vi.advanceTimersByTimeAsync(Date.parse(shown.retryAt) - Date.parse(AT))
    await lifecycle.settled()
    expect(attempts()).toBe(attempt + 1)
  }
  expect(pauses).toEqual([1, 2, 5, 10, 30, 60, 120, 300, 600, 600])
  expect(warnings).toEqual([expect.stringContaining('owner identity is unavailable')])
  // Another failure is warned again.
  error = 'E_SANDBOX_WORKSPACE'
  await vi.advanceTimersByTimeAsync(600_000)
  await lifecycle.settled()
  expect(warnings).toHaveLength(2)
  expect(warnings[1]).toContain('E_SANDBOX_WORKSPACE')
  await lifecycle.stop('disable')
})

it('tries at once on a recheck and starts the pauses over, and a stop cancels the attempt that waits', async () => {
  fakeTimers()
  const { lifecycle, attempts, problems } = setup(unreachable, { retryDelaysMs: [1_000, 4_000] })
  await lifecycle.start()
  await lifecycle.settled()
  await vi.advanceTimersByTimeAsync(1_000)
  await lifecycle.settled()
  expect(attempts()).toBe(2)
  expect(problems.at(-1)?.retryAt).toBe(retryAt(4_000))
  // A person checks again: an attempt now, and the next one after the first pause again.
  lifecycle.recheck()
  await lifecycle.settled()
  expect(attempts()).toBe(3)
  expect(problems.at(-1)?.retryAt).toBe(retryAt(1_000))
  await lifecycle.stop('disable')
  expect(vi.getTimerCount(), 'no attempt waits after the stop').toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(attempts()).toBe(3)
  expect(lifecycle.status()).toEqual({ state: 'stopped' })
})

it('leaves a setup problem to a recheck, and takes back a failure shown before it', async () => {
  fakeTimers()
  let failure: Error = new Error('daemon discovery owner identity is unavailable')
  const { lifecycle, attempts, problems } = setup(() => Promise.reject(failure), { retryDelaysMs: [1_000] })
  await lifecycle.start()
  await lifecycle.settled()
  failure = new SetupError('repositoryUnset')
  await vi.advanceTimersByTimeAsync(1_000)
  await lifecycle.settled()
  expect(lifecycle.status().state).toBe('setupRequired')
  expect(problems.at(-1), 'the failure shown before is taken back').toBeUndefined()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(attempts(), 'a setup problem waits for a recheck').toBe(2)
  expect(vi.getTimerCount()).toBe(0)
  await lifecycle.stop('disable')
})

/** The daemon's refusal to load a session while the writer that held it before a crash still holds its lease. */
const leaseHeld = () =>
  Object.assign(new Error('Internal error (-32603)'), { code: -32603, data: { code: 'E_WRITER_LEASE' } })

it('reconciles a session the daemon refused to load at start-up once it loads, and no other session twice', async () => {
  const { lifecycle, sessions, adapter, warnings } = setup(() => Promise.resolve(plan), {
    retryDelaysMs: [5, 10, 20],
  })
  // A's worker was mid-turn when the host was killed: the daemon refuses to load it twice while the dead writer's lease
  // holds. The main session loads at once, and its queued input runs.
  store.tickets.save(runningTicket('A'))
  sessions.set(workerKey('A'), { running: true, pending: [], jobs: 0 })
  sessions.set(ORCHESTRATOR, {
    running: false,
    pending: [{ itemId: 'o1', commandId: 'superagent:m-o' }],
    jobs: 0,
  })
  let refusals = 2
  const { state } = adapter
  adapter.state = (id) => (id === workerKey('A') && refusals-- > 0 ? Promise.reject(leaseHeld()) : state(id))
  await lifecycle.start()
  await lifecycle.settled()
  expect(lifecycle.status()).toEqual({ state: 'running' })
  // A is wound down once and re-dispatched; the main session, reconciled before, is not cancelled after its input ran.
  expect(log.filter((line) => /^(cancel|drop|interrupted|sendNow) /.test(line))).toEqual([
    'sendNow superagent:orchestrator o1',
    'cancel superagent:worker:A',
    'interrupted A a-A',
  ])
  expect(warnings).toEqual([])
  await lifecycle.stop('shutdown')
})

it('gives up on a session still refused after the last pause, and at once on one refused for another reason', async () => {
  const { lifecycle, sessions, adapter, warnings } = setup(() => Promise.resolve(plan), {
    retryDelaysMs: [5, 10],
  })
  sessions.set(workerKey('A'), { running: false, pending: [], jobs: 0 })
  sessions.set(workerKey('B'), { running: false, pending: [], jobs: 0 })
  const tries: string[] = []
  adapter.state = (id) => {
    tries.push(id)
    return Promise.reject(
      id === workerKey('A') ? leaseHeld() : new Error('E_STORAGE_FAULT: storage unavailable'),
    )
  }
  await lifecycle.start()
  await lifecycle.settled()
  expect(lifecycle.status()).toEqual({ state: 'running' })
  // A: read once, then after each of the two pauses; B: read once.
  expect(tries).toEqual([workerKey('A'), workerKey('B'), workerKey('A'), workerKey('A')])
  expect(warnings).toEqual([
    `Superagent could not read session ${workerKey('B')}: E_STORAGE_FAULT: storage unavailable`,
    `Superagent could not read session ${workerKey('A')}: Internal error (-32603)`,
  ])
  await lifecycle.stop('shutdown')
})

it('stops trying a refused session once Superagent stops', async () => {
  fakeTimers()
  const { lifecycle, sessions, adapter } = setup(() => Promise.resolve(plan), { retryDelaysMs: [60_000] })
  sessions.set(workerKey('A'), { running: false, pending: [], jobs: 0 })
  let tries = 0
  adapter.state = () => {
    tries++
    return Promise.reject(leaseHeld())
  }
  await lifecycle.start()
  await vi.waitFor(() => expect(tries).toBe(1))
  // The stop reads it once more as it stops every session, and nothing reads it after that.
  await lifecycle.stop('disable')
  const stopped = tries
  await vi.advanceTimersByTimeAsync(120_000)
  expect(tries).toBe(stopped)
  expect(lifecycle.status()).toEqual({ state: 'stopped' })
})
