import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../../src/policy.js'
import { createRuntimeParts, createSuperagentApp } from '../../src/runtime/app.js'
import { modelCatalog, resolveRoleModel } from '../../src/runtime/role-models.js'
import { deferred } from '../fixtures/async.js'
import { fakeClient } from './fake-sdk.js'
import { tempStore, ticket } from './helpers.js'

let temp: ReturnType<typeof tempStore>
beforeEach(() => {
  temp = tempStore()
})
afterEach(() => temp.close())

const routes = [
  { route: 'deepseek', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { route: 'openai', models: ['gpt-5'] },
  { route: 'off', models: ['x'], enabled: false },
]
function roles(evalModel: unknown, executorModel: unknown) {
  temp.store.saveSettings(
    SettingsSchema.parse({ eval: { model: evalModel }, executor: { model: executorModel } }),
  )
}
const chat = { provider: 'deepseek', model: 'deepseek-chat' }
const gpt = { provider: 'openai', model: 'gpt-5' }
const reasoner = { provider: 'deepseek', model: 'deepseek-reasoner' }

function barrier() {
  const entered = deferred()
  const release = deferred()
  return {
    entered: entered.promise,
    release: release.resolve,
    wait() {
      entered.resolve()
      return release.promise
    },
  }
}

function getFakeSession(fake: ReturnType<typeof fakeClient>, id: string) {
  const session = fake.sessions.get(id)
  if (!session) throw new Error(`Missing fake session ${id}`)
  return session
}

function setup() {
  const fake = fakeClient({ routes })
  const lifetime = new AbortController()
  const grant = { client: fake.client, stateDirectory: temp.dir }
  const runtime = createRuntimeParts({ store: temp.store, grant, lifetime: lifetime.signal })
  const { sessions, roleModels: models } = runtime
  const setModels = (id: string) =>
    getFakeSession(fake, id)
      .calls.filter((call) => call.method === 'setModel')
      .map((call) => call.args[0])
  const get = fake.client.config.get
  function holdRead() {
    const gate = barrier()
    vi.spyOn(fake.client.config, 'get').mockImplementationOnce(async () => {
      await gate.wait()
      return get()
    })
    return gate
  }
  function holdWrite(id: string, failure?: Error) {
    const gate = barrier()
    const handle = getFakeSession(fake, id).handle
    const set = handle.setModel
    vi.spyOn(handle, 'setModel').mockImplementationOnce(async (...args) => {
      await gate.wait()
      if (failure) throw failure
      return set(...args)
    })
    return gate
  }
  return { fake, sessions, models, setModels, lifetime, holdRead, holdWrite, grant, runtime }
}

describe('role models', () => {
  it("maps a role's provider, model and reasoning effort to the AGH route, model and thinking level", async () => {
    expect(
      await resolveRoleModel(fakeClient({ routes }).client, {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        reasoningEffort: 'high',
      }),
    ).toEqual({ slot: 'primary', route: 'deepseek', model: 'deepseek-reasoner', thinking: 'high' })
    // A configured route is required; its model list is not a restriction.
    expect(
      await resolveRoleModel(fakeClient({ routes }).client, { provider: 'openai', model: 'gpt-5-mini' }),
    ).toEqual({ slot: 'primary', route: 'openai', model: 'gpt-5-mini' })
    await expect(
      resolveRoleModel(fakeClient({ routes }).client, { provider: 'nope', model: 'm' }),
    ).rejects.toThrow(/route nope/)
    await expect(
      resolveRoleModel(fakeClient({ routes }).client, { provider: 'off', model: 'x' }),
    ).rejects.toThrow(/route off/)
    await expect(
      resolveRoleModel(fakeClient({ routes }).client, {
        provider: 'openai',
        model: 'gpt-5',
        reasoningEffort: 'huge',
      }),
    ).rejects.toThrow(/huge/)
  })

  it('selects each role model when its session is created, and none when the role has none', async () => {
    roles({ provider: 'deepseek', model: 'deepseek-chat' }, null)
    const { sessions, setModels } = setup()
    const main = await sessions.ensureOrchestrator()
    const worker = await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
    expect(setModels(main)).toEqual([{ slot: 'primary', route: 'deepseek', model: 'deepseek-chat' }])
    expect(setModels(worker)).toEqual([])
  })

  it("applies a changed setting to the role's open sessions with setModel", async () => {
    roles(null, { provider: 'openai', model: 'gpt-5' })
    const { sessions, models, setModels } = setup()
    const main = await sessions.ensureOrchestrator()
    const worker = await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
    await models.sync()
    expect(setModels(worker)).toEqual([{ slot: 'primary', route: 'openai', model: 'gpt-5' }])
    roles(null, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'max' })
    await models.sync()
    expect(setModels(main)).toEqual([])
    expect(setModels(worker)).toEqual([
      { slot: 'primary', route: 'openai', model: 'gpt-5' },
      { slot: 'primary', route: 'deepseek', model: 'deepseek-reasoner', thinking: 'max' },
    ])
  })

  it.each(['opening', 'sync'])('ignores a late route read during %s after a newer save', async (phase) => {
    const { sessions, models, setModels, holdRead } = setup()
    const id = phase === 'sync' ? await sessions.ensureOrchestrator() : undefined
    roles(chat, null)
    const read = holdRead()
    const first = id ? models.sync().then(() => id) : sessions.ensureOrchestrator()
    await read.entered
    roles(gpt, null)
    await models.sync()
    roles(reasoner, null)
    await models.sync()
    read.release()
    const main = await first
    expect(setModels(main)).toMatchObject([{ model: gpt.model }, { model: reasoner.model }])
  })

  it('does not revive an old route read when the latest save selects the same model again', async () => {
    const { sessions, models, setModels, holdRead } = setup()
    const main = await sessions.ensureOrchestrator()
    roles(chat, null)
    const oldRead = holdRead()
    const first = models.sync()
    await oldRead.entered
    roles(gpt, null)
    await models.sync()
    roles(chat, null)
    const newRead = holdRead()
    const last = models.sync()
    await newRead.entered
    oldRead.release()
    await first
    const beforeLatest = setModels(main)
    newRead.release()
    await last
    expect(beforeLatest).toMatchObject([{ model: gpt.model }])
    expect(setModels(main)).toMatchObject([{ model: gpt.model }, { model: chat.model }])
  })

  it('dispatches only the final selection when all three route reads finish together', async () => {
    const { sessions, models, setModels, holdRead } = setup()
    const main = await sessions.ensureOrchestrator()
    const reads = []
    const saves = []
    for (const model of [chat, gpt, chat]) {
      roles(model, null)
      const gate = holdRead()
      reads.push(gate)
      saves.push(models.sync())
      await gate.entered
    }
    for (const gate of reads) gate.release()
    await Promise.all(saves)
    expect(setModels(main)).toMatchObject([{ model: chat.model }])
  })

  it('coalesces pending saves behind a write, even when returning to the previously applied model', async () => {
    roles(chat, null)
    const { sessions, models, setModels, holdWrite } = setup()
    const main = await sessions.ensureOrchestrator()
    const worker = await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
    const write = holdWrite(main)
    roles(gpt, null)
    const first = models.sync()
    await write.entered
    const other = holdWrite(worker)
    roles(reasoner, gpt)
    const middle = models.sync()
    await other.entered
    other.release()
    roles(chat, gpt)
    const latest = models.sync()
    write.release()
    await Promise.all([first, middle, latest])
    expect(setModels(main)).toMatchObject([
      { model: chat.model },
      { model: gpt.model },
      { model: chat.model },
    ])
    expect(setModels(worker)).toMatchObject([{ model: gpt.model }])
  })

  it('reports a failed write without losing a newer save or blocking a retry on one worker', async () => {
    const { fake, sessions, models, setModels, holdWrite } = setup()
    const main = await sessions.ensureOrchestrator()
    const worker = await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
    const failure = new Error('selection failed')
    const write = holdWrite(main, failure)
    roles(chat, null)
    const first = models.sync()
    await write.entered
    roles(gpt, null)
    const next = models.sync()
    write.release()
    await expect(first).rejects.toMatchObject({ errors: [failure] })
    await next
    expect(setModels(main)).toMatchObject([{ model: gpt.model }])
    vi.spyOn(getFakeSession(fake, worker).handle, 'setModel').mockRejectedValueOnce(failure)
    roles(reasoner, chat)
    await expect(models.sync()).rejects.toMatchObject({ errors: [failure] })
    expect(setModels(main)).toMatchObject([{ model: gpt.model }, { model: reasoner.model }])
    await models.sync()
    expect(setModels(worker)).toMatchObject([{ model: chat.model }])
    expect(setModels(main)).toHaveLength(2)
  })

  it.each(['eval', 'executor'] as const)(
    'retries a failed tool selection on an unchanged %s save without a notice',
    async (block) => {
      const { sessions, models, setModels, grant, runtime } = setup()
      const id =
        block === 'eval'
          ? await sessions.ensureOrchestrator()
          : await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
      const warn = vi.fn()
      const app = createSuperagentApp({
        ...runtime,
        grant,
        store: temp.store,
        log: { warn },
        restart: () => {},
      })
      const { settings, notices } = app.parts
      const notify = vi.spyOn(notices, 'notify')
      const sync = vi.spyOn(models, 'sync')
      vi.spyOn(await sessions.handle(id), 'setModel').mockRejectedValueOnce(new Error('selection failed'))
      const value = { ...settings.current()[block], model: chat }
      vi.useFakeTimers()
      try {
        const saved = await settings.save(block, value, settings.block(block).revision, 'tool')
        await Promise.allSettled(sync.mock.results.map((result) => result.value))
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Selecting role models failed'))
        const retry = await settings.save(block, value, saved.revision, 'panel')
        await Promise.allSettled(sync.mock.results.map((result) => result.value))
        expect(setModels(id)).toMatchObject([{ model: chat.model }])
        expect(retry.revision).toBe(saved.revision)
        expect(notify).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
        await app.stop('disable')
      }
    },
  )

  it('limits concurrent worker loads and skips historical sessions of unaffected roles', async () => {
    const { fake, sessions, models, setModels } = setup()
    const main = await sessions.ensureOrchestrator()
    const workers = Array.from({ length: 12 }, (_, i) => `superagent:worker:${i}`)
    for (const id of workers) {
      fake.make(id)
      sessions.registry.record({ kind: 'worker', ticketId: id }, id)
    }
    roles(chat, null)
    await models.sync()
    roles(gpt, reasoner)
    await models.sync('orchestrator')
    expect(fake.loads).not.toContain(workers[0])
    const gate = barrier()
    const load = fake.client.session.load
    const loading = new Set<string>()
    vi.spyOn(fake.client.session, 'load').mockImplementation(async (id, options) => {
      loading.add(id)
      await gate.wait()
      return load(id, options)
    })
    const pending = models.sync('worker')
    await gate.entered
    const concurrent = loading.size
    roles(reasoner, reasoner)
    await models.sync('orchestrator')
    expect(setModels(main).at(-1)).toMatchObject({ model: reasoner.model })
    gate.release()
    await pending
    expect(concurrent).toBeGreaterThan(1)
    expect(concurrent).toBeLessThan(workers.length)
    for (const id of workers) expect(setModels(id)).toMatchObject([{ model: reasoner.model }])
  })

  it('drops stale work on forget and applies the same selection to a recreated session', async () => {
    const { fake, sessions, models, setModels, holdRead } = setup()
    const main = await sessions.ensureOrchestrator()
    roles(chat, null)
    const read = holdRead()
    const pending = models.sync()
    await read.entered
    sessions.forget(main)
    read.release()
    await pending
    expect(setModels(main)).toEqual([])
    await models.sync()
    expect(setModels(main)).toMatchObject([{ model: chat.model }])
    fake.remove(main)
    await sessions.ensureOrchestrator()
    expect(setModels(main)).toMatchObject([{ model: chat.model }])
  })

  it('starts no late or queued writes after shutdown', async () => {
    const { sessions, models, setModels, lifetime, holdRead, holdWrite } = setup()
    const main = await sessions.ensureOrchestrator()
    const worker = await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
    roles(chat, null)
    const write = holdWrite(main)
    const first = models.sync()
    await write.entered
    roles(gpt, reasoner)
    const read = holdRead()
    const next = models.sync()
    await read.entered
    lifetime.abort()
    read.release()
    write.release()
    await Promise.all([first, next])
    await models.sync()
    expect(setModels(main)).toMatchObject([{ model: chat.model }])
    expect(setModels(worker)).toEqual([])
  })

  it('lists the models AGH has configured, by route', async () => {
    expect(await modelCatalog(fakeClient({ routes }).client)).toEqual({
      default: { route: 'deepseek', model: 'deepseek-chat' },
      groups: [
        {
          id: 'deepseek',
          name: 'deepseek',
          models: [
            { id: 'deepseek-chat', name: 'deepseek-chat' },
            { id: 'deepseek-reasoner', name: 'deepseek-reasoner' },
          ],
        },
        { id: 'openai', name: 'openai', models: [{ id: 'gpt-5', name: 'gpt-5' }] },
      ],
      failures: [],
    })
  })
})
