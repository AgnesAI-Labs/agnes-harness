import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { openStore } from '../../src/app/store.js'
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
  let snapshot: Awaited<ReturnType<typeof get>> | undefined
  const config = vi.spyOn(fake.client.config, 'get').mockImplementation(async () => snapshot ?? get())
  async function useDefault(index: number, model?: string) {
    snapshot = await get()
    const account = snapshot.accounts?.[index]
    assert.isDefined(account)
    account.model = model ?? account.model
    snapshot.defaultAccountId = account.accountId
    snapshot.provider = {
      id: account.providerId,
      route: account.route,
      model: account.model,
      credentialConfigured: true,
      baseUrl: account.baseUrl,
    }
    return account
  }
  function holdRead() {
    const gate = barrier()
    config.mockImplementationOnce(async () => {
      const result = snapshot ?? (await get())
      await gate.wait()
      return result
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
  return {
    fake,
    sessions,
    models,
    setModels,
    lifetime,
    holdRead,
    holdWrite,
    grant,
    runtime,
    config,
    useDefault,
  }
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
    const { sessions, setModels, models, fake, config, runtime } = setup()
    const main = await sessions.ensureOrchestrator()
    const worker = await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
    sessions.forget(worker)
    fake.loads.length = 0
    config.mockClear()
    await models.sync('worker')
    expect(fake.loads).toEqual([])
    await runtime.delivery.deliver(worker, { id: 'first', content: 'start', mode: 'followUp' })
    expect(config).not.toHaveBeenCalled()
    expect(setModels(main)).toEqual([
      { slot: 'primary', route: 'deepseek', model: 'deepseek-chat', ifModelSwitch: null },
    ])
    expect(setModels(worker)).toEqual([])
  })

  it("applies a changed setting to the role's open sessions with setModel", async () => {
    roles(null, { provider: 'openai', model: 'gpt-5' })
    const { sessions, models, setModels, fake, useDefault, runtime } = setup()
    const main = await sessions.ensureOrchestrator()
    const worker = await sessions.ensureWorker(ticket('t1'), `${temp.dir}/w1`)
    const session = getFakeSession(fake, worker)
    const first = session.modelSwitch
    await models.sync()
    expect(setModels(worker)).toEqual([
      { slot: 'primary', route: 'openai', model: 'gpt-5', ifModelSwitch: null },
    ])
    roles(null, { ...reasoner, reasoningEffort: 'max' })
    await models.sync()
    const second = session.modelSwitch
    roles(null, null)
    const account = await useDefault(0, reasoner.model)
    const [other, selected] = account.models
    assert.isDefined(other)
    assert.isDefined(selected)
    other.defaultSettings = { thinking: 'minimal' }
    selected.defaultSettings = { thinking: 'low', contextWindow: 65536 }
    await models.sync()
    const third = session.modelSwitch
    expect(setModels(main)).toEqual([])
    expect(setModels(worker)).toEqual([
      { slot: 'primary', route: 'openai', model: 'gpt-5', ifModelSwitch: null },
      {
        slot: 'primary',
        route: 'deepseek',
        model: 'deepseek-reasoner',
        thinking: 'max',
        ifModelSwitch: first,
      },
      {
        slot: 'primary',
        route: 'deepseek',
        model: reasoner.model,
        thinking: 'low',
        contextWindow: 65536,
        ifModelSwitch: second,
      },
    ])
    delete selected.defaultSettings
    await runtime.delivery.deliver(worker, { id: 'start', content: 'go', mode: 'followUp' })
    expect(session.calls.slice(-2)).toMatchObject([
      {
        method: 'setModel',
        args: [{ model: reasoner.model, thinking: null, contextWindow: null, ifModelSwitch: third }],
      },
      { method: 'followUp' },
    ])
    const fourth = session.modelSwitch
    roles(null, chat)
    await models.sync('worker')
    expect(setModels(worker).at(-1)).toMatchObject({ model: chat.model, ifModelSwitch: fourth })
    expect(session.reads.full).toBe(0)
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
    const { sessions, models, setModels, lifetime, holdRead, holdWrite, fake, grant, config } = setup()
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
    const reopening = sessions.ensureOrchestrator()
    fake.loads.length = 0
    lifetime.abort()
    try {
      await expect(reopening).rejects.toBe(lifetime.signal.reason)
    } finally {
      read.release()
      write.release()
    }
    await Promise.all([first, next])
    await models.sync()
    expect(setModels(main)).toMatchObject([{ model: chat.model }])
    expect(setModels(worker)).toEqual([])
    roles(null, null)
    config.mockClear()
    const fresh = createRuntimeParts({ store: temp.store, grant, lifetime: new AbortController().signal })
    await fresh.roleModels.sync()
    expect(fake.loads).toEqual([])
    expect(config).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'waits for the first write on clear (concurrent reopen: %s), then follows defaults without rewriting',
    async (reopen) => {
      const { sessions, models, setModels, fake, runtime, holdWrite, useDefault } = setup()
      const id = await sessions.ensureOrchestrator()
      await useDefault(1)
      const write = holdWrite(id)
      roles({ ...chat, reasoningEffort: 'high' }, null)
      const setting = models.sync()
      await write.entered
      roles(null, null)
      const opening = reopen ? sessions.ensureOrchestrator() : undefined
      const clear = models.sync()
      const waiting = await Promise.race([
        clear.then(() => false),
        new Promise<true>((resolve) => setImmediate(() => resolve(true))),
      ])
      write.release()
      await Promise.all([setting, opening, clear])
      await models.sync()
      expect(waiting).toBe(true)
      expect(setModels(id)).toMatchObject([
        { model: chat.model, ifModelSwitch: null },
        {
          route: 'openai',
          model: gpt.model,
          thinking: null,
          contextWindow: null,
          ifModelSwitch: expect.objectContaining({ seq: 1 }),
        },
      ])
      const receipt = getFakeSession(fake, id).modelSwitch
      await useDefault(0, reasoner.model)
      await sessions.ensureOrchestrator()
      expect(setModels(id).at(-1)).toMatchObject({ model: reasoner.model, ifModelSwitch: receipt })
      await models.sync()
      await runtime.delivery.deliver(id, { id: 'next', content: 'work', mode: 'steer' })
      expect(setModels(id)).toHaveLength(3)
    },
  )

  it('hands opening over to a clear and ignores a late inherited lookup after a new selection', async () => {
    const { sessions, models, setModels, fake, holdRead, useDefault } = setup()
    roles(chat, null)
    await useDefault(1)
    const read = holdRead()
    const opening = sessions.ensureOrchestrator()
    await read.entered
    roles(null, null)
    await models.sync()
    read.release()
    const id = await opening
    expect(setModels(id)).toEqual([])
    roles(chat, null)
    await models.sync()
    roles(null, null)
    const stale = holdRead()
    const clearing = models.sync()
    await stale.entered
    await useDefault(0, reasoner.model)
    await models.sync()
    stale.release()
    await clearing
    expect(setModels(id)).toMatchObject([{ model: chat.model }, { model: reasoner.model }])
    expect(getFakeSession(fake, id).reads.full).toBe(0)
  })

  it.each(['manual', 'preset', 'replacement', 'before first write'])(
    'protects a %s selection across sync, delivery and restart',
    async (change) => {
      const { fake, sessions, models, setModels, useDefault, grant, lifetime } = setup()
      await useDefault(1)
      if (change !== 'before first write') roles(chat, null)
      const id = await sessions.ensureOrchestrator()
      if (change === 'replacement') {
        fake.remove(id)
        fake.make(id)
        sessions.forget(id)
      }
      const session = getFakeSession(fake, id)
      if (change === 'preset') session.modelSwitch = null
      else
        expect(
          await session.handle.setModel({ slot: 'primary', route: chat.provider, model: chat.model }),
        ).toEqual({ effectiveFromSeq: expect.any(Number) })
      const selected = session.modelSwitch
      roles(change === 'before first write' ? gpt : null, null)
      await models.sync()
      expect(session.modelSwitch).toEqual(selected)
      const attempts = setModels(id).length
      lifetime.abort()
      const store = openStore(`${temp.dir}/superagent.sqlite`)
      try {
        const next = createRuntimeParts({ store, grant, lifetime: new AbortController().signal })
        roles(reasoner, null)
        await next.sessions.ensureOrchestrator()
        await next.roleModels.sync()
        await next.delivery.deliver(id, { id: 'continue', content: 'go', mode: 'followUp' })
        expect(session.pending).toHaveLength(1)
        expect(session.modelSwitch).toEqual(selected)
        expect(setModels(id)).toHaveLength(attempts)
        fake.remove(id)
        await next.sessions.ensureOrchestrator()
        expect(setModels(id)).toMatchObject([{ model: reasoner.model, ifModelSwitch: null }])
      } finally {
        store.close()
      }
    },
  )

  it.each([
    'untracked',
    'external',
    'default model',
    'same-name manual switch',
    'preset switch',
    'different role',
    'malformed request',
  ] as const)(
    'recovers an explicitly reviewed legacy selection only against its exact receipt (%s)',
    async (status) => {
      const { fake, sessions, models, grant, setModels, holdWrite, useDefault } = setup()
      const id = await sessions.ensureOrchestrator()
      const entry = getFakeSession(fake, id)
      // The old RoleModels called setModel without a condition or durable follow state.
      roles(chat, null)
      await entry.handle.setModel({ slot: 'primary', route: chat.provider, model: chat.model })
      const legacyReceipt = entry.modelSwitch
      assert.isDefined(legacyReceipt)
      models.stop()

      const warn = vi.fn()
      const restart = () =>
        createRuntimeParts({
          store: temp.store,
          grant,
          lifetime: new AbortController().signal,
          log: { warn },
        })
      const upgraded = restart()
      await upgraded.sessions.ensureOrchestrator()
      expect(setModels(id)).toHaveLength(1)
      expect(temp.store.get(`superagent-role-model:${id}`)).toBeUndefined()
      roles(reasoner, null)
      if (status === 'external') {
        await upgraded.roleModels.sync()
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('follow-role-model.json'))
        warn.mockClear()
        expect(temp.store.get(`superagent-role-model:${id}`)).toEqual({
          role: 'orchestrator',
          mode: 'external',
        })
      }
      upgraded.roleModels.stop()
      if (status === 'default model') {
        roles(null, null)
        await useDefault(0, reasoner.model)
      }

      writeFileSync(
        join(temp.dir, 'follow-role-model.json'),
        JSON.stringify({
          sessionId: id,
          role: status === 'different role' ? 'worker' : 'orchestrator',
          modelSwitch: status === 'malformed request' ? { seq: 0, id: 'invalid' } : legacyReceipt,
        }),
      )
      const recovering = restart()
      const manualSetModel = entry.handle.setModel.bind(entry.handle)
      const atWrite =
        status === 'same-name manual switch' || status === 'preset switch' ? holdWrite(id) : undefined
      const ready = recovering.sessions.ensureOrchestrator()
      if (atWrite) {
        expect(await Promise.race([atWrite.entered.then(() => 'writing'), ready])).toBe('writing')
        if (status === 'preset switch') entry.modelSwitch = null
        else await manualSetModel({ slot: 'primary', route: chat.provider, model: chat.model })
        atWrite.release()
      }
      await ready
      if (atWrite || status === 'malformed request')
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('follow-role-model.json'))
      else expect(warn).not.toHaveBeenCalled()
      recovering.roleModels.stop()
      const expected = entry.modelSwitch
      const next = restart()
      roles(gpt, null)
      await next.sessions.ensureOrchestrator()
      if (status === 'untracked' || status === 'external' || status === 'default model') {
        expect(setModels(id).slice(-2)).toMatchObject([
          { model: reasoner.model, ifModelSwitch: legacyReceipt },
          { model: gpt.model, ifModelSwitch: expected },
        ])
        expect(entry.modelSwitch).not.toEqual(expected)
      } else {
        expect(entry.modelSwitch).toEqual(expected)
        expect(setModels(id)).not.toContainEqual(expect.objectContaining({ model: gpt.model }))
      }
      next.roleModels.stop()
    },
  )

  it('retries missing defaults, denied writes and unsupported conditional responses from the last receipt', async () => {
    const { sessions, models, fake, runtime, useDefault, setModels } = setup()
    roles(chat, null)
    const id = await sessions.ensureOrchestrator()
    const session = getFakeSession(fake, id)
    const expected = session.modelSwitch
    roles(null, null)
    await expect(models.sync()).rejects.toThrow(/default/i)
    const account = await useDefault(1)
    account.credentialConfigured = false
    await expect(models.sync()).rejects.toThrow(/default/i)
    account.credentialConfigured = true
    const denied = Object.assign(new Error('not allowed'), {
      code: -32003,
      data: { code: 'MODEL_SWITCH_CONFLICT' },
    })
    const set = vi
      .spyOn(session.handle, 'setModel')
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(
        Object.assign(new Error('denied'), { code: -32011, data: { code: 'CAPABILITY_DENIED' } }),
      )
      .mockResolvedValueOnce({ effectiveFromSeq: 10 })
    await expect(models.sync()).rejects.toMatchObject({ errors: [denied] })
    const msg = { id: 'try', content: 'go', mode: 'steer' } as const
    await expect(runtime.delivery.deliver(id, msg)).rejects.toThrow('denied')
    await expect(runtime.delivery.deliver(id, msg)).rejects.toThrow(/switch/i)
    expect(session.pending).toEqual([])
    await runtime.delivery.deliver(id, msg)
    for (const [selection] of set.mock.calls) expect(selection.ifModelSwitch).toEqual(expected)
    expect(setModels(id)).toMatchObject([{ model: chat.model }, { model: gpt.model }])
    expect(session.pending[0]?.commandId).toBe('superagent:try')
    expect(session.reads.full).toBe(0)
  })

  it('does not claim failed writes and surfaces a failed receipt save before retrying', async () => {
    const { sessions, models, setModels, fake, useDefault, config } = setup()
    const id = await sessions.ensureOrchestrator()
    roles(chat, null)
    vi.spyOn(getFakeSession(fake, id).handle, 'setModel').mockRejectedValueOnce(new Error('failed'))
    await expect(models.sync()).rejects.toThrow()
    roles(null, null)
    sessions.forget(id)
    config.mockClear()
    fake.loads.length = 0
    await models.sync()
    expect(config).not.toHaveBeenCalled()
    expect(fake.loads).toEqual([])
    await useDefault(1)
    roles(chat, null)
    vi.spyOn(temp.store, 'set').mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    await expect(models.sync()).rejects.toThrow(/disk full/)
    roles(null, null)
    await models.sync()
    expect(setModels(id)).toMatchObject([{ model: chat.model }, { model: gpt.model }])
  })

  it('refreshes inherited settings after restart, but skips held or cancelled deliveries', async () => {
    const { sessions, models, grant, fake, useDefault, lifetime, holdRead, setModels } = setup()
    roles(chat, null)
    const id = await sessions.ensureOrchestrator()
    roles(null, null)
    await useDefault(1)
    await models.sync()
    lifetime.abort()
    const next = createRuntimeParts({ store: temp.store, grant, lifetime: new AbortController().signal })
    const session = getFakeSession(fake, id)
    await useDefault(0)
    const msg = { id: 'held', content: 'go', mode: 'followUp' } as const
    await next.delivery.deliver(id, msg)
    expect(setModels(id)).toMatchObject([{ model: chat.model }, { model: gpt.model }, { model: chat.model }])
    await useDefault(1)
    await next.delivery.renew(id, msg.id)
    await next.delivery.deliver(id, msg)
    expect(setModels(id)).toHaveLength(3)
    let allowed = true
    const authorize = () => {
      if (!allowed) throw new Error('Assignment withdrawn')
    }
    const checking = holdRead()
    const retry = { ...msg, id: 'retry' }
    const attempted = next.delivery.deliver(id, retry, authorize)
    await checking.entered
    allowed = false
    checking.release()
    await expect(attempted).rejects.toThrow('Assignment withdrawn')
    expect(session.pending).toHaveLength(1)
    allowed = true
    await next.delivery.deliver(id, retry, authorize)
    expect(session.pending.map((item) => item.commandId)).toEqual(['superagent:held', 'superagent:retry'])
    await useDefault(0)
    const read = holdRead()
    const pending = next.delivery.deliver(id, { ...msg, id: 'cancelled' })
    await read.entered
    next.roleModels.stop()
    try {
      await expect(pending).rejects.toThrow()
    } finally {
      read.release()
    }
    expect(session.pending).toHaveLength(2)
    expect(setModels(id)).toHaveLength(4)
  })

  it('lists the models AGH has configured, by route', async () => {
    const { fake, useDefault } = setup()
    expect((await modelCatalog(fake.client)).default).toBeNull()
    await useDefault(1)
    expect(await modelCatalog(fake.client)).toEqual({
      default: { route: 'openai', model: 'gpt-5' },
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
