import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type EventEnvelope, type HarnessMeta, rpcError, sessionVersionNotice } from '@agnes/protocol'
import { type Client, JsonRpcError } from '@agnes/sdk'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { CardActionEvent, ChannelEvent, MessageEvent, MessageRef } from '../src/adapter.js'
import { Approval } from '../src/runner/approval.js'
import type { RunnerConfig } from '../src/runner/config.js'
import { startHealthz } from '../src/runner/health.js'
import { Inbound } from '../src/runner/inbound.js'
import { Outbound } from '../src/runner/outbound.js'
import { RefStore } from '../src/runner/ref-store.js'
import { createRunner, type RunnerDeps } from '../src/runner/runner.js'
import { SessionCache } from '../src/runner/session-cache.js'
import { createTransportController } from '../src/runner/transport-state.js'
import { choiceSurface } from '../testkit/choice-surface.js'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '../testkit/index.js'

const config: RunnerConfig = {
  channel: 'fake',
  connect: { kind: 'unix', path: '/tmp/agnes.sock' },
  tenant: 'tenant',
  agent: 'agent',
  credentialsFile: '/dev/null',
  allowFrom: [],
  requireMention: true,
  ackReaction: 'group-mentions',
  workspace: '/workspace',
  outbound: { costLine: true },
  directory: { sync: false },
  healthz: { enabled: false, port: 9877 },
}

const inboundMessage: MessageEvent = {
  kind: 'message',
  eventId: 'event-1',
  messageId: 'message-1',
  accountId: 'account',
  at: '2026-09-11T00:00:00.000Z',
  text: '@bot hello',
  attachments: [],
  chat: { id: 'chat-1', type: 'group' },
  sender: { userId: 'user-1', raw: { staffId: 'staff-1' } },
  mentions: { bot: true, replyToBot: false, quoteBot: false },
}

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

function ledgerEvent(seq: number, type: string): EventEnvelope & { _meta: HarnessMeta } {
  return {
    seq,
    ts: '2026-09-12T00:00:00.000Z',
    id: `ledger-${seq}`,
    type,
    data: {},
    actor: { id: 'user-1', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'principal',
    trust: 'trusted',
    _meta: {
      promptTurnId: 'turn-1',
      eventSequence: seq,
      generation: 1,
      lane: 'main',
      phase: 'event',
    },
  } as EventEnvelope & { _meta: HarnessMeta }
}

describe('createRunner', () => {
  it('accepts the current SDK Client without adding imaginary convenience APIs', () => {
    expectTypeOf<Client>().toMatchTypeOf<RunnerDeps['client']>()
  })

  it('rolls back a failed managed watch so retry activates and its disposer detaches', async () => {
    const client = createFakeClient()
    const runner = createRunner({
      adapter: new FakeChannel(),
      cfg: config,
      secrets: {},
      client,
      log: logger(),
    })
    const key = 'managed-watch'
    const target = { chatId: 'chat-1' }
    const failure = new Error('initial flush failed')
    let enter!: () => void
    let reject!: (error: Error) => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const gate = new Promise<void>((_resolve, fail) => {
      reject = fail
    })
    const first = runner.watchManaged(key, 'session-1', target, async () => {
      enter()
      await gate
    })
    await entered
    const concurrent = runner.watchManaged(key, 'session-1', target, async () => {})
    const firstResult = expect(first).rejects.toBe(failure)
    const concurrentResult = expect(concurrent).rejects.toBe(failure)
    reject(failure)
    await Promise.all([firstResult, concurrentResult])
    expect(client.calls.filter((call) => call.method === 'detach')).toHaveLength(1)

    const dispose = await runner.watchManaged(key, 'session-1', target, async () => {})
    expect(client.calls.filter((call) => call.method === 'session.attach')).toHaveLength(2)
    expect(client.calls.filter((call) => call.method === 'projectUI').length).toBeGreaterThan(0)
    dispose()
    await vi.waitFor(() => expect(client.calls.filter((call) => call.method === 'detach')).toHaveLength(2))
    await runner.stop()
  })

  it('opens a closed managed task session before attaching its watch', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    client.setSurfaces('closed-session', {
      sessionId: 'closed-session',
      lastSeq: 1,
      actions: [],
      surfaces: [
        {
          surface: choiceSurface('question'),
          status: 'open',
          owner: 'agnes/intelligent-ui',
          lane: 'main',
          taskId: 'task',
          createdSeq: 1,
          updatedSeq: 1,
        },
      ],
    })
    client.fireNotFound('closed-session')
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
    })
    const dispose = await runner.watchManaged(
      'managed-watch',
      'closed-session',
      { chatId: 'chat-1' },
      async () => {},
    )
    const methods = client.calls.map((call) => call.method)
    expect(methods.filter((method) => method === 'session.load')).toHaveLength(1)
    expect(methods.filter((method) => method === 'session.attach')).toHaveLength(2)
    expect(methods.indexOf('session.load')).toBeLessThan(methods.lastIndexOf('session.attach'))
    expect(client.calls.find((call) => call.method === 'session.load')?.args).toEqual([
      'closed-session',
      { history: 'none' },
    ])
    expect(
      adapter.sent.some((item) =>
        item.msg.blocks.some((block) => block.kind === 'text' && block.markdown.includes('Pick')),
      ),
    ).toBe(true)
    dispose()
    await runner.stop()
  })

  it('keeps an attach failure that is not SESSION_NOT_FOUND', async () => {
    const client = createFakeClient()
    const failure = new Error('attach failed')
    client.session.attach = vi.fn(async () => {
      throw failure
    })
    const runner = createRunner({
      adapter: new FakeChannel(),
      cfg: config,
      secrets: {},
      client,
      log: logger(),
    })
    await expect(
      runner.watchManaged('managed-watch', 'session-1', { chatId: 'chat-1' }, async () => {}),
    ).rejects.toBe(failure)
    expect(client.calls.some((call) => call.method === 'session.load')).toBe(false)
    await runner.stop()
  })

  it('shares an in-flight managed attach without detaching the active SDK session', async () => {
    const client = createFakeClient()
    const attach = client.session.attach.bind(client.session)
    let release!: () => void
    let enter!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    let detached = false
    let readActive!: () => Promise<unknown>
    client.session.attach = vi.fn(async (id, options) => {
      const session = await attach(id, options)
      const projectUI = session.projectUI.bind(session)
      const detach = session.detach.bind(session)
      session.projectUI = async (...args) => {
        if (detached) throw new Error('session was detached')
        return projectUI(...args)
      }
      readActive = () => session.projectUI()
      session.detach = async () => {
        detached = true
        await detach()
      }
      enter()
      await gate
      return session
    })
    const runner = createRunner({
      adapter: new FakeChannel(),
      cfg: config,
      secrets: {},
      client,
      log: logger(),
    })
    const target = { chatId: 'chat-1' }
    const first = runner.watchManaged('managed-watch', 'session-1', target, async () => {})
    await entered
    const concurrent = runner.watchManaged('managed-watch', 'session-1', target, async () => {})
    release()
    const [dispose, duplicateDispose] = await Promise.all([first, concurrent])
    expect(client.session.attach).toHaveBeenCalledTimes(1)
    expect(detached).toBe(false)
    expect(client.calls.filter((call) => call.method === 'projectUI').length).toBeGreaterThan(0)
    duplicateDispose()
    await expect(readActive()).resolves.toMatchObject({ sessionId: 'session-1' })
    expect(detached).toBe(false)
    dispose()
    await vi.waitFor(() => expect(detached).toBe(true))
    expect(client.calls.filter((call) => call.method === 'detach')).toHaveLength(1)
    await runner.stop()
  })

  it('garbage-collects stale outbound refs while the runner remains live', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'agnes-runner-refs-')), 'refs.sqlite')
    let now = 100
    const seed = new RefStore(path, { clock: () => now })
    seed.put('k', 'old-node', { chatId: 'c', messageId: 'm' }, 'hash')
    seed.retireSession('k', 'k')
    seed.close()
    const runner = createRunner({
      adapter: new FakeChannel(),
      cfg: config,
      secrets: {},
      client: createFakeClient(),
      log: logger(),
      refsPath: path,
      refMaxAgeMs: 50,
      refGcIntervalMs: 5,
      now: () => now,
    })
    await runner.start()
    now = 1_000
    await new Promise((resolve) => setTimeout(resolve, 20))
    await runner.stop()

    const inspect = new RefStore(path)
    expect(inspect.get('k', 'old-node')).toBeUndefined()
    inspect.close()
  })

  it('evicts cache entries and outbound lanes with the bounded tracked-session set', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
      maxTrackedSessions: 2,
    })
    await runner.start()
    for (let index = 1; index <= 3; index++) {
      adapter.emit({
        ...inboundMessage,
        eventId: `event-${index}`,
        messageId: `message-${index}`,
        chat: { id: `chat-${index}`, type: 'group' },
      })
      await vi.waitFor(() => {
        expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(index)
      })
    }

    expect(runner.cache.keys()).toHaveLength(2)
    expect(runner.cache.keys()).not.toContain('agnes:tenant:agent:fake:group:chat-1')
    expect(client.calls.filter((call) => call.method === 'detach')).toHaveLength(1)
    await runner.stop()
  })

  it('bounds unique-key inbound work and replies once to an eligible dropped message in its topic', async () => {
    const client = createFakeClient()
    const originalAttach = client.session.attach.bind(client.session)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    client.session.attach = vi.fn(async (key, options) => {
      await gate
      return originalAttach(key, options)
    })
    const claimed = new Set<string>()
    client.claim.once = async (_kind, key) => {
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    }
    const adapter = new FakeChannel()
    const log = logger()
    const runner = createRunner({
      adapter,
      cfg: { ...config, allowFrom: ['user-1'] },
      secrets: {},
      client,
      log,
      maxTrackedSessions: 2,
      inboundSettleMs: 5,
    })
    await runner.start()

    for (let index = 0; index < 2; index++) {
      adapter.emit({
        ...inboundMessage,
        eventId: `flood-event-${index}`,
        messageId: `flood-message-${index}`,
        chat: { id: `flood-chat-${index}`, type: 'group' },
      })
    }
    const dropped = {
      ...inboundMessage,
      eventId: 'dropped-event',
      messageId: 'dropped-message',
      chat: { id: 'overflow-chat', type: 'thread', threadId: 'overflow-topic' },
    } satisfies MessageEvent
    adapter.emit(dropped)
    adapter.emit(dropped)
    adapter.emit({ ...dropped, eventId: 'unmentioned', mentions: { ...dropped.mentions, bot: false } })
    adapter.emit({ ...dropped, eventId: 'unauthorized', sender: { userId: 'other-user', raw: {} } })
    await vi.waitFor(() => expect(client.session.attach).toHaveBeenCalledTimes(2))
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('capacity'), expect.any(Object))
    await vi.waitFor(() =>
      expect(adapter.sent).toMatchObject([
        {
          target: { chatId: 'overflow-chat', threadId: 'overflow-topic', accountId: 'account' },
          msg: {
            replyTo: { chatId: 'overflow-chat', messageId: 'dropped-message', accountId: 'account' },
            blocks: [{ kind: 'text', markdown: '当前消息处理繁忙，请稍后重新发送。' }],
          },
        },
      ]),
    )
    expect(claimed.has('fake:account:unmentioned')).toBe(false)
    expect(claimed.has('fake:account:unauthorized')).toBe(false)

    const stopping = runner.stop()
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        'channel inbound drain exceeded its grace window; cancelling admitted work',
        { pending: 2 },
      ),
    )
    await stopping
    release()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(client.session.attach).toHaveBeenCalledTimes(2)
    expect(runner.cache.keys()).toEqual([])
  })

  it('keeps an admitted same-route message ahead of its duplicate at capacity', async () => {
    const client = createFakeClient()
    const claimed = new Set<string>()
    client.claim.once = async (_kind, key) => {
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    }
    const adapter = new FakeChannel()
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
      maxTrackedSessions: 2,
    })
    await runner.start()
    try {
      const second = { ...inboundMessage, eventId: 'event-2', messageId: 'message-2', text: '@bot second' }
      adapter.emit(inboundMessage)
      adapter.emit(second)
      adapter.emit(second)
      await vi.waitFor(() =>
        expect(client.calls.filter((call) => call.method === 'followUp').map(({ args }) => args[0])).toEqual([
          [{ type: 'text', text: 'hello' }],
          [{ type: 'text', text: 'second' }],
        ]),
      )
      expect(adapter.sent).toEqual([])
    } finally {
      await runner.stop()
    }
  })

  it('suppresses a capacity reply when the same binding enters a new delivery epoch', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    let epoch = 'original'
    const claim = client.claim.once.bind(client.claim)
    client.claim.once = async (kind, key) => {
      if (key === 'fake:account:event-2') epoch = 'rebound'
      return claim(kind, key)
    }
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
      maxTrackedSessions: 1,
      bindings: {
        resolve: (key) => ({ sessionId: key, afterSeq: 0, deliveryEpoch: epoch }),
        observe() {},
      },
    })
    await runner.start()
    adapter.emit(inboundMessage)
    adapter.emit({ ...inboundMessage, eventId: 'event-2', messageId: 'message-2' })
    await vi.waitFor(() => expect(epoch).toBe('rebound'))
    await runner.stop()
    expect(adapter.sent).toEqual([])
  })

  it('drains an in-flight capacity reply before disconnecting', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const send = adapter.send.bind(adapter)
    const disconnect = vi.spyOn(adapter, 'disconnect')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    adapter.send = vi.fn(async (target, msg) => {
      await gate
      return send(target, msg)
    })
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
      maxTrackedSessions: 1,
    })
    await runner.start()
    adapter.emit(inboundMessage)
    adapter.emit({ ...inboundMessage, eventId: 'event-2', messageId: 'message-2' })
    await vi.waitFor(() => expect(adapter.send).toHaveBeenCalledOnce())
    expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(1)

    const stopping = runner.stop()
    await new Promise((resolve) => setImmediate(resolve))
    try {
      expect(disconnect).not.toHaveBeenCalled()
    } finally {
      release()
      await stopping
    }
    expect(adapter.sent).toHaveLength(1)
  })

  it('warns after the inbound grace window and cancels a claimed late session open', async () => {
    const client = createFakeClient()
    const originalAttach = client.session.attach.bind(client.session)
    const lateSession = await originalAttach('agnes:tenant:agent:fake:group:chat-1')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    client.session.attach = vi.fn(async () => {
      await gate
      return lateSession
    })
    const adapter = new FakeChannel()
    const log = logger()
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log,
      inboundSettleMs: 5,
    })
    await runner.start()
    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(client.session.attach).toHaveBeenCalledOnce())
    const stopping = runner.stop()
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        'channel inbound drain exceeded its grace window; cancelling admitted work',
        { pending: 1 },
      ),
    )
    await stopping
    release()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(runner.cache.keys()).toEqual([])
    expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)
    expect(adapter.sent).toHaveLength(0)
  })

  it('drains a fresh claim through one durable dispatch before tearing down its cache', async () => {
    const client = createFakeClient()
    let resolveClaim!: (fresh: boolean) => void
    client.claim.once = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveClaim = resolve
        }),
    )
    const adapter = new FakeChannel()
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
      inboundSettleMs: 500,
    })
    await runner.start()
    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(client.claim.once).toHaveBeenCalledOnce())

    let stopped = false
    const stopping = runner.stop().then(() => {
      stopped = true
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(stopped).toBe(false)
    resolveClaim(true)
    await stopping

    expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(1)
    expect(client.calls.at(-1)?.method).toBe('close')
  })

  it('initializes, checks APIs, connects, and pumps events into stable sessions', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })

    await runner.start()
    expect(client.calls.slice(0, 2).map((call) => call.method)).toEqual(['initialize', 'apis'])
    expect(adapter.connected).toBe(true)

    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(client.calls.some((call) => call.method === 'followUp')).toBe(true))
    expect(runner.status()).toMatchObject({
      channel: 'connected',
      daemon: 'connected',
      sessions: 1,
    })
    expect(runner.status().lastEventAt).toEqual(expect.any(String))
    expect(runner.directorySupported).toBe(true)

    client.emit('connectionStateChanged', 'reconnecting')
    expect(runner.status().daemon).toBe('reconnecting')
    client.emit('connectionStateChanged', 'connected')
    expect(runner.status().daemon).toBe('connected')
    client.emit('connectionStateChanged', 'closed')
    expect(runner.status().daemon).toBe('closed')

    await runner.stop()
    expect(adapter.connected).toBe(false)
    expect(client.calls.at(-1)?.method).toBe('close')
    expect(runner.status()).toMatchObject({ channel: 'stopped', daemon: 'closed' })
  })

  it('serves live readiness during startup and releases the health port on stop', async () => {
    const reservation = await startHealthz(
      {
        status: () => ({ channel: 'stopped', daemon: 'closed', sessions: 0, degraded: [] }),
      },
      0,
    )
    const port = reservation.port
    await reservation.close()

    const client = createFakeClient()
    const initialize = client.initialize.bind(client)
    let releaseInitialize!: () => void
    const initializeGate = new Promise<void>((resolve) => {
      releaseInitialize = resolve
    })
    client.initialize = vi.fn(async () => {
      await initializeGate
      return initialize()
    })
    const adapter = new FakeChannel()
    const runner = createRunner({
      adapter,
      cfg: { ...config, healthz: { enabled: true, port } },
      secrets: {},
      client,
      log: logger(),
    })

    const starting = runner.start()
    await vi.waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`)
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ channel: 'stopped', daemon: 'connecting' })
    })
    releaseInitialize()
    await starting
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200)

    adapter.emit(inboundMessage)
    await vi.waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`)
      expect(await response.json()).toMatchObject({ sessions: 1, lastEventAt: expect.any(String) })
    })

    await runner.stop()
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow()
    const replacement = await startHealthz({ status: runner.status }, port)
    await replacement.close()
  })

  it('fails runner startup cleanly when the configured health port is occupied', async () => {
    const owner = await startHealthz(
      {
        status: () => ({ channel: 'connected', daemon: 'connected', sessions: 0, degraded: [] }),
      },
      0,
    )
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({
      adapter,
      cfg: { ...config, healthz: { enabled: true, port: owner.port } },
      secrets: {},
      client,
      log: logger(),
    })
    try {
      await expect(runner.start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
      expect(client.calls.some((call) => call.method === 'initialize')).toBe(false)
      expect(client.calls.at(-1)?.method).toBe('close')
      expect(adapter.connected).toBe(false)
      expect(runner.status()).toMatchObject({ channel: 'stopped', daemon: 'closed' })
    } finally {
      await owner.close()
    }
  })

  it('routes daemon notices to their session chat and broadcasts maintenance without job noise', async () => {
    vi.useFakeTimers()
    try {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
      try {
        await runner.start()

        adapter.emit(inboundMessage)
        adapter.emit({
          ...inboundMessage,
          eventId: 'event-2',
          messageId: 'message-2',
          chat: { id: 'chat-2', type: 'group' },
        })
        await vi.waitFor(() => expect(runner.cache.keys()).toHaveLength(2))
        // Both inbound submissions occur after onSession registers their outbound routes.
        await vi.waitFor(() =>
          expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(2),
        )

        client.emitNotice({
          kind: 'resumed',
          sessionId: 'agnes:tenant:agent:fake:group:chat-1',
          detail: { lastStep: 7 },
          at: '2026-09-12T00:00:00.000Z',
        })
        await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
        expect(adapter.sent[0]).toMatchObject({
          target: { chatId: 'chat-1' },
          msg: { blocks: [{ kind: 'text', markdown: '上次停在第 7 步，已续跑' }] },
        })

        client.emitNotice({
          kind: 'job_dispatched',
          detail: {},
          at: '2026-09-12T00:00:01.000Z',
        })
        client.emitNotice({
          kind: 'decisions_changed',
          detail: { profile: 'default', principal: { id: 'operator', org: 'local' } },
          at: '2026-09-12T00:00:01.000Z',
        })
        await vi.advanceTimersByTimeAsync(5)
        expect(adapter.sent).toHaveLength(1)

        client.emitNotice({
          kind: 'shutting_down',
          detail: {},
          at: '2026-09-12T00:00:02.000Z',
        })
        await vi.advanceTimersByTimeAsync(0)
        // Chat 2 has its first token; chat 1 must still obey the original one-message/second limit.
        expect(adapter.sent).toHaveLength(2)
        expect(adapter.sent[1]?.target.chatId).toBe('chat-2')
        await vi.advanceTimersByTimeAsync(1_000)
        await vi.waitFor(() => expect(adapter.sent).toHaveLength(3))
        expect(
          adapter.sent
            .slice(1)
            .map(({ target }) => target.chatId)
            .sort(),
        ).toEqual(['chat-1', 'chat-2'])
        expect(adapter.sent.slice(1).map(({ msg }) => msg.blocks)).toEqual([
          [{ kind: 'text', markdown: '服务维护中，稍后自动恢复' }],
          [{ kind: 'text', markdown: '服务维护中，稍后自动恢复' }],
        ])
      } finally {
        const stopping = runner.stop()
        await vi.advanceTimersByTimeAsync(5_000)
        await stopping
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['open', 'dispatch', 'projection', 'stream'] as const)(
    'stops a history refused during %s once, without leaks, retry or false recovery',
    async (phase) => {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const log = logger()
      const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log })
      const event: MessageEvent = {
        ...inboundMessage,
        chat: { id: 'chat-1', type: 'thread', threadId: 'topic-1' },
      }
      const key = 'agnes:tenant:agent:fake:group:chat-1:thread:topic-1'
      // This is the current server's wire mapping of E_LEDGER_INTEGRITY, including unsafe
      // diagnostics that the channel must never render or log.
      const notice = sessionVersionNotice('corrupt', {
        sessionId: key,
        ledgerPath: '/private/history.db',
      })
      const refusal = new JsonRpcError(
        rpcError('SEMANTIC_REJECTED', {
          code: notice.code,
          issue: notice.issue,
          actions: notice.actions,
          localized: notice.message,
          reason: 'synthetic-private-ledger-bytes',
        }),
      )
      const session = await client.session.attach(key)
      const followUp = vi.spyOn(session, 'followUp')
      const projectUI = vi.spyOn(session, 'projectUI')
      const events = vi.spyOn(session, 'events')
      const attach = vi.spyOn(client.session, 'attach')
      const create = vi.spyOn(client.session, 'new')
      if (phase === 'open') {
        // attach reports an unopened session as not found; session/new with the existing
        // stable key reopens its ledger and maps its integrity refusal on the server.
        client.fireNotFound(key)
        create.mockRejectedValueOnce(refusal)
      }
      if (phase === 'dispatch') followUp.mockRejectedValueOnce(refusal)
      if (phase === 'projection') projectUI.mockRejectedValueOnce(refusal)
      if (phase === 'stream') {
        events.mockReturnValueOnce({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              throw refusal
            },
          }),
        })
      }
      await runner.start()
      try {
        // Queue another message in the same lane before the first refusal settles.
        await Promise.all([
          runner.inbound.handle(event),
          runner.inbound.handle({ ...event, eventId: 'queued', messageId: 'queued' }),
        ])
        if (phase === 'projection') client.emit('gap', { sessionId: key, earliestSeq: 1 })
        await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
        expect(adapter.sent[0]).toMatchObject({
          target: { chatId: 'chat-1', threadId: 'topic-1', deliveryKey: expect.any(String) },
          msg: { blocks: [{ kind: 'text', markdown: '会话历史校验失败，已停止；请联系管理员' }] },
        })
        const attempts = [
          attach.mock.calls.length,
          create.mock.calls.length,
          followUp.mock.calls.length,
          projectUI.mock.calls.length,
          events.mock.calls.length,
        ]
        client.emit('connectionStateChanged', 'reconnecting')
        client.emit('connectionStateChanged', 'connected')
        client.emit('gap', { sessionId: key, earliestSeq: 1 })
        client.emit('generationChanged', { sessionId: key, generation: 2 })
        for (const kind of ['resumed', 'worker_crashed', 'shutting_down'] as const) {
          client.emitNotice({ kind, sessionId: key, detail: { lastStep: 8 }, at: 'later' })
        }
        await runner.inbound.handle({ ...event, eventId: 'later', messageId: 'later' })
        expect([
          attach.mock.calls.length,
          create.mock.calls.length,
          followUp.mock.calls.length,
          projectUI.mock.calls.length,
          events.mock.calls.length,
        ]).toEqual(attempts)
        expect(adapter.sent).toHaveLength(1)
        expect(create).toHaveBeenCalledTimes(phase === 'open' ? 1 : 0)
        expect(client.calls.some((call) => call.method === 'steer')).toBe(false)
        if (phase === 'open') expect(followUp).not.toHaveBeenCalled()

        // A different thread in the same chat remains usable and gets its own notices.
        await runner.inbound.handle({ ...inboundMessage, eventId: 'healthy', messageId: 'healthy' })
        client.emitNotice({
          kind: 'resumed',
          sessionId: 'agnes:tenant:agent:fake:group:chat-1',
          detail: { lastStep: 3 },
          at: 'healthy',
        })
        await vi.waitFor(() => expect(adapter.sent).toHaveLength(2))
        expect(adapter.sent[1]?.target.threadId).toBeUndefined()
        const exposed = JSON.stringify([
          adapter.sent,
          log.info.mock.calls,
          log.warn.mock.calls,
          log.error.mock.calls,
        ])
        expect(exposed).not.toContain('/private/history.db')
        expect(exposed).not.toContain('synthetic-private-ledger-bytes')

        await runner.inbound.handle({ ...event, eventId: 'new', messageId: 'new', text: '/new' })
        const replacement = runner.cache.current(key)
        expect(replacement?.id).toMatch(/:thread:[0-9a-f-]{36}$/)
        if (replacement === undefined) throw new Error('missing replacement session')
        const replacementFollowUp = vi.spyOn(replacement, 'followUp')
        await runner.inbound.handle({ ...event, eventId: 'replacement', messageId: 'replacement' })
        client.emitNotice({ kind: 'resumed', sessionId: key, detail: {}, at: 'stale' })
        await runner.inbound.handle({ ...event, eventId: 'replacement-2', messageId: 'replacement-2' })
        expect(runner.cache.current(key)).toBe(replacement)
        expect(replacementFollowUp).toHaveBeenCalledTimes(2)
        expect(adapter.sent).toHaveLength(3)
        expect(adapter.sent[2]?.msg.blocks).toEqual([{ kind: 'text', markdown: '已开始新会话' }])
      } finally {
        await runner.stop()
      }
    },
  )

  it('bounds stop around an in-flight notice and waits when the adapter send can settle', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    await runner.start()
    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(runner.cache.keys()).toHaveLength(1))

    let release!: () => void
    adapter.send = vi.fn(
      () =>
        new Promise<MessageRef>((resolve) => {
          release = () => resolve({ chatId: 'chat-1', messageId: 'notice' })
        }),
    )
    client.emitNotice({
      kind: 'shutting_down',
      detail: {},
      at: '2026-09-12T01:00:00.000Z',
    })
    await vi.waitFor(() => expect(adapter.send).toHaveBeenCalledOnce())

    let stopped = false
    const stopping = runner.stop().then(() => {
      stopped = true
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(adapter.connected).toBe(false)
  })

  it('rate-limits a broadcast across session targets through the outbound account bucket', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel({
      manifest: {
        ...FAKE_MANIFEST,
        limits: { ...FAKE_MANIFEST.limits, rate: { perAccountPerSec: 1 } },
      },
    })
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    await runner.start()
    for (const [index, chatId] of ['chat-1', 'chat-2'].entries()) {
      adapter.emit({
        ...inboundMessage,
        eventId: `broadcast-${index}`,
        messageId: `broadcast-${index}`,
        chat: { id: chatId, type: 'group' },
      })
    }
    await vi.waitFor(() => expect(runner.cache.keys()).toHaveLength(2))
    adapter.sent.length = 0

    client.emitNotice({
      kind: 'shutting_down',
      detail: {},
      at: '2026-09-12T02:00:00.000Z',
    })
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(adapter.sent).toHaveLength(1)
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(2), { timeout: 1_500 })
    await runner.stop()
  })

  it('removes notice targets and outbound lanes when the session cache evicts them', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    await runner.start()
    adapter.emit(inboundMessage)
    adapter.emit({
      ...inboundMessage,
      eventId: 'cache-lifecycle-2',
      messageId: 'cache-lifecycle-2',
      chat: { id: 'chat-2', type: 'group' },
    })
    await vi.waitFor(() => expect(runner.cache.keys()).toHaveLength(2))
    const removedKey = 'agnes:tenant:agent:fake:group:chat-1'
    await runner.cache.evict(removedKey)

    client.emitNotice({
      kind: 'shutting_down',
      detail: {},
      at: '2026-09-12T03:00:00.000Z',
    })
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
    expect(adapter.sent[0]?.target.chatId).toBe('chat-2')
    expect(runner.cache.keys()).not.toContain(removedKey)
    await runner.stop()
  })

  it('wires /new to an append-only replacement session for the same channel route', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    await runner.start()

    adapter.emit({ ...inboundMessage, text: '/new' })

    await vi.waitFor(() => expect(client.calls.some((call) => call.method === 'session.new')).toBe(true))
    const active = await runner.cache.get('agnes:tenant:agent:fake:group:chat-1')
    expect(active.session.id).toMatch(/^agnes:tenant:agent:fake:group:chat-1:thread:[0-9a-f-]{36}$/)
    expect(adapter.sent[0]?.msg.blocks).toEqual([{ kind: 'text', markdown: '已开始新会话' }])
    await runner.stop()
  })

  it.each([undefined, 'web-session'])(
    'registers participants in the resolved session (%s)',
    async (boundSession) => {
      const client = createFakeClient({
        apis: {
          families: [
            {
              name: 'session',
              methods: ['_agnes/v1/session.attach', '_agnes/v1/participant.join'],
              guidance: '',
            },
          ],
        },
      })
      const call = vi.fn(async () => ({ seq: 1 })) as unknown as Client['call']
      const clientWithCall = Object.assign(client, { call })
      const adapter = new FakeChannel()
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client: clientWithCall,
        ...(boundSession
          ? { bindings: { resolve: () => ({ sessionId: boundSession, afterSeq: 0 }), observe: () => {} } }
          : {}),
        log: logger(),
      })
      await runner.start()

      adapter.emit(inboundMessage)
      await vi.waitFor(() => expect(call).toHaveBeenCalled())

      expect(call).toHaveBeenCalledWith('_agnes/v1/participant.join', {
        sessionId: boundSession ?? 'agnes:tenant:agent:fake:group:chat-1',
        credential: expect.objectContaining({
          kind: 'channel',
          userId: 'user-1',
          raw: { staffId: 'staff-1' },
        }),
      })
      await runner.stop()
    },
  )

  it('wires session events through projectUI and gap recovery without duplicate sends', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    const key = 'agnes:tenant:agent:fake:group:chat-1'
    await runner.start()

    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(client.calls.some((call) => call.method === 'followUp')).toBe(true))
    client.setTimeline(key, {
      sessionId: key,
      upto: 2,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'assistant-1', seq: 2, text: 'done' }],
    })
    client.pushEvent(key, ledgerEvent(2, 'assistant/message'))
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))

    const before = client.calls.filter((call) => call.method === 'projectUI').length
    client.emit('gap', { sessionId: key, earliestSeq: 1 })
    await vi.waitFor(() => {
      expect(client.calls.filter((call) => call.method === 'projectUI').length).toBeGreaterThan(before)
    })
    expect(adapter.sent).toHaveLength(1)
    await runner.stop()
  })

  it('records capability degradation in status without writing it to the session', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel({ caps: { card: false } })
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    const key = 'agnes:tenant:agent:fake:group:chat-1'
    await runner.start()

    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(client.calls.some((call) => call.method === 'followUp')).toBe(true))
    client.setTimeline(key, {
      sessionId: key,
      upto: 2,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        {
          kind: 'slot',
          id: 'notification-1',
          seq: 2,
          fill: {
            slot: 'notification',
            extId: 'reports',
            payload: { title: '日报', body: '完成' },
          },
        },
      ],
    })
    client.pushEvent(key, ledgerEvent(2, 'ext/ui'))
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))

    expect(runner.status().degraded).toEqual([`${key}:card`])
    expect(client.calls.some((call) => call.method === 'steer')).toBe(false)
    await runner.stop()
  })

  it('fails closed and cleans up when the required attach API is absent', async () => {
    const client = createFakeClient({
      apis: { families: [{ name: 'other', methods: [], guidance: '' }] },
    })
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })

    await expect(runner.start()).rejects.toMatchObject({ code: 'E_CAPABILITY_MISSING' })
    expect(adapter.connected).toBe(false)
    expect(client.calls.at(-1)?.method).toBe('close')
    expect(runner.status()).toMatchObject({ channel: 'stopped', daemon: 'closed' })
  })

  it('tries channel connect three times serially and never logs the backend error payload', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    let attempts = 0
    let active = 0
    let maxActive = 0
    adapter.connect = vi.fn(async () => {
      attempts++
      active++
      maxActive = Math.max(maxActive, active)
      active--
      throw new Error('app-secret from backend')
    })
    const log = logger()
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: { clientSecret: 'app-secret' },
      client,
      log,
      backoff: { baseMs: 1, maxMs: 2, jitter: () => 0.5 },
    })

    await expect(runner.start()).rejects.toMatchObject({ code: 'E_CONNECT_FAILED' })
    expect(attempts).toBe(3)
    expect(maxActive).toBe(1)
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('app-secret')
    expect(client.calls.at(-1)?.method).toBe('close')
  })

  it('cancels a retry delay promptly when stopped and never reconnects afterward', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    let attempts = 0
    adapter.connect = vi.fn(async () => {
      attempts++
      throw new Error('offline')
    })
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
      backoff: { baseMs: 10_000, maxMs: 10_000, jitter: () => 0.5 },
    })
    const started = runner.start()
    await vi.waitFor(() => expect(attempts).toBe(1))

    await runner.stop()
    await expect(started).rejects.toMatchObject({ code: 'E_CONNECT_FAILED' })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(attempts).toBe(1)
    expect(runner.status()).toMatchObject({ channel: 'stopped', daemon: 'closed' })
  })

  it('reports real-time transport state via onStateChange, sanitizes reasonCode/account, and fences stale epochs', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const callbacks: Array<NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']>> = []
    let attempt = 0
    const origConnect = adapter.connect.bind(adapter)
    adapter.connect = vi.fn(async (options) => {
      attempt++
      if (options.onStateChange) callbacks.push(options.onStateChange)
      if (attempt === 1) throw new Error('transient network failure')
      await origConnect(options)
    })
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log: logger(),
      backoff: { baseMs: 1, maxMs: 2, jitter: () => 0.5 },
    })
    await runner.start()
    expect(callbacks).toHaveLength(2)
    const [staleCallback, activeCallback] = callbacks as [
      NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']>,
      NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']>,
    ]

    // Stale callback from failed attempt 1 must be ignored.
    staleCallback({ status: 'reconnecting', code: 'ws-drop' })
    staleCallback({ status: 'auth-expired', code: 'token-revoked' })
    expect(runner.status()).toMatchObject({ channel: 'connected' })
    expect(runner.status().reasonCode).toBeUndefined()

    // Active callback updates state & sanitized reasonCode immediately.
    activeCallback({ status: 'reconnecting', code: 'ws-drop' })
    expect(runner.status()).toMatchObject({ channel: 'reconnecting', reasonCode: 'ws-drop' })

    activeCallback({ status: 'degraded', code: 'poll-lag', accountId: 'bot-42', displayName: 'Ops Bot' })
    expect(runner.status()).toMatchObject({
      channel: 'degraded',
      reasonCode: 'poll-lag',
      account: { accountId: 'bot-42', displayName: 'Ops Bot' },
    })

    // Malformed reasonCode values (whitespace/tokens/uppercase/oversized) must be stripped.
    for (const bad of ['secret token=xyz', 'BAD CODE', 'UPPER', 'a'.repeat(49), 'a'.repeat(100), 'a\nb']) {
      activeCallback({ status: 'reconnecting', code: bad })
      expect(runner.status().channel).toBe('reconnecting')
      expect(runner.status().reasonCode).toBeUndefined()
    }

    // Malformed account fields (control chars / oversized) must be stripped while valid status applies.
    activeCallback({
      status: 'connected',
      accountId: 'bad\naccount',
      displayName: 'x'.repeat(200),
    })
    expect(runner.status()).toMatchObject({ channel: 'connected' })
    expect(runner.status().reasonCode).toBeUndefined()

    await runner.stop()
    expect(runner.status().channel).toBe('stopped')

    // Stale callback after runner.stop() must be ignored.
    activeCallback({ status: 'connected', code: 'late' })
    activeCallback({ status: 'reconnecting', code: 'late' })
    expect(runner.status().channel).toBe('stopped')
    expect(runner.status().reasonCode).toBeUndefined()
  })

  it('transitions to auth-expired, halts retries, aborts transport, ignores teardown clobber, and rejects outbound sends', async () => {
    // 1. Auth-expired during initial connect halts retry loop after attempt 1 without waiting on backoff.
    vi.useFakeTimers()
    try {
      const client1 = createFakeClient()
      const adapter1 = new FakeChannel()
      let connectCalls = 0
      adapter1.connect = vi.fn(async (options) => {
        connectCalls++
        options.onStateChange?.({ status: 'auth-expired', code: 'token-revoked' })
        throw new Error('401 Unauthorized')
      })
      const runner1 = createRunner({
        adapter: adapter1,
        cfg: config,
        secrets: {},
        client: client1,
        log: logger(),
        backoff: { baseMs: 1_000, maxMs: 5_000, jitter: () => 0.5 },
      })
      await runner1.start()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(connectCalls).toBe(1)
      expect(runner1.status()).toMatchObject({ channel: 'auth-expired', reasonCode: 'token-revoked' })
      await expect(
        runner1.sendDirect({ chatId: 'chat-1' }, { kind: 'text', markdown: 'hi' }, 'dk-1'),
      ).rejects.toThrow(/auth/i)
      await expect(
        runner1.sendMessage({ chatId: 'chat-1' }, { blocks: [{ kind: 'text', markdown: 'hi' }] }, 'dk-2'),
      ).rejects.toThrow(/auth/i)
      expect(adapter1.sent).toHaveLength(0)
      await runner1.stop()
    } finally {
      vi.useRealTimers()
    }

    // 2. Auth-expired during live connected runtime disconnects cleanly, preserves auth-expired against teardown updates, and rejects outbound sends.
    const client2 = createFakeClient()
    const adapter2 = new FakeChannel()
    let onState: import('../src/adapter.js').ConnectOptions['onStateChange']
    let connectSignal: AbortSignal | undefined
    const origConnect2 = adapter2.connect.bind(adapter2)
    adapter2.connect = vi.fn(async (options) => {
      onState = options.onStateChange
      connectSignal = options.signal
      await origConnect2(options)
    })
    const origDisconnect2 = adapter2.disconnect.bind(adapter2)
    adapter2.disconnect = vi.fn(async () => {
      // Simulate an adapter reporting disconnected inside disconnect(); must not clobber auth-expired.
      onState?.({ status: 'disconnected', code: 'closed' })
      await origDisconnect2()
    })
    const runner2 = createRunner({
      adapter: adapter2,
      cfg: config,
      secrets: {},
      client: client2,
      log: logger(),
    })
    await runner2.start()
    expect(runner2.status().channel).toBe('connected')

    onState?.({ status: 'auth-expired', code: 'token-revoked' })
    expect(connectSignal?.aborted).toBe(true)
    expect(runner2.status()).toMatchObject({ channel: 'auth-expired', reasonCode: 'token-revoked' })
    await vi.waitFor(() => expect(adapter2.disconnect).toHaveBeenCalled())
    expect(runner2.status()).toMatchObject({ channel: 'auth-expired', reasonCode: 'token-revoked' })

    await expect(
      runner2.sendDirect({ chatId: 'chat-1' }, { kind: 'text', markdown: 'blocked' }, 'dk-3'),
    ).rejects.toThrow(/auth/i)
    await expect(
      runner2.sendMessage({ chatId: 'chat-1' }, { blocks: [{ kind: 'text', markdown: 'blocked' }] }, 'dk-4'),
    ).rejects.toThrow(/auth/i)
    await expect(
      runner2.updateDirect({ chatId: 'chat-1', messageId: 'm1' }, { kind: 'text', markdown: 'blocked' }),
    ).rejects.toThrow(/auth/i)
    expect(adapter2.sent).toHaveLength(0)
    expect(adapter2.updates).toHaveLength(0)
    await runner2.stop()
  })

  it('suppresses platform echoes of assistant replies and daemon notices even without sender.kind = bot', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    const key = 'agnes:tenant:agent:fake:group:chat-1'
    await runner.start()

    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(1))

    // Deliver assistant reply via deliverNode and daemon notice via sendNotice.
    client.setTimeline(key, {
      sessionId: key,
      upto: 2,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'a-echo', seq: 2, text: 'hello back' }],
    })
    client.pushEvent(key, ledgerEvent(2, 'turn/end'))
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
    const replyRef = adapter.sent[0]!.ref

    client.emitNotice({ kind: 'overloaded', detail: {}, at: '2026-09-12T00:00:01.000Z' })
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(2), { timeout: 1_500 })
    const noticeRef = adapter.sent[1]!.ref

    // Echo both messages back as non-bot senders -> MUST be suppressed.
    adapter.emit({
      ...inboundMessage,
      eventId: 'echo-reply-ev',
      messageId: replyRef.messageId,
      text: '@bot hello back',
    })
    adapter.emit({
      ...inboundMessage,
      eventId: 'echo-notice-ev',
      messageId: noticeRef.messageId,
      text: '@bot notice echo',
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(client.calls.filter((call) => call.method === 'followUp' || call.method === 'steer')).toHaveLength(
      1,
    )
    await runner.stop()
  })

  it('blocks all four auth-expired circuit-breaker bypasses (Outbound.halt sticky, in-flight awaits, stop drain, Approval/Inbound sends)', async () => {
    // 1. Outbound.halt() is sticky: attach() refuses new lanes and sends/updates reject.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
      const { session } = await cache.get('k-halt')
      const refs = new RefStore(':memory:')
      const outbound = new Outbound({
        adapter,
        refs,
        cache,
        cfg: { outbound: { costLine: false } },
        caps: adapter.capabilities(),
        limits: FAKE_MANIFEST.limits,
        log: logger(),
      })
      outbound.halt()
      outbound.attach('k-halt', session, { chatId: 'chat-1' })
      expect(outbound.keys()).toEqual([])
      await expect(
        outbound.sendDirect({ chatId: 'chat-1' }, { kind: 'text', markdown: 'no' }, 'dk-h1'),
      ).rejects.toThrow()
      await expect(
        outbound.updateDirect({ chatId: 'chat-1', messageId: 'm1' }, { kind: 'text', markdown: 'no' }),
      ).rejects.toThrow()
      await outbound.stop()
      refs.close()
    }

    // 2. Transport assertSendable() stays throwing after markStopped() once authExpired is true.
    {
      const transport = createTransportController({ onAuthExpired() {} })
      const handle = transport.beginAttempt(new AbortController().signal)
      handle.onStateChange({ status: 'auth-expired', code: 'token-revoked' })
      transport.markStopped()
      expect(() => transport.assertSendable()).toThrow(/auth/i)
    }

    // 3. In-flight activate(), watchManaged(), onNewSession, and onSession never attach lanes or send after auth-expired.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let onState: import('../src/adapter.js').ConnectOptions['onStateChange']
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        onState = options.onStateChange
        await origConnect(options)
      }
      let releaseAttach!: () => void
      const attachGate = new Promise<void>((resolve) => {
        releaseAttach = resolve
      })
      let gatedAttach = false
      const origAttach = client.session.attach.bind(client.session)
      client.session.attach = async (id, opts) => {
        if (gatedAttach) await attachGate
        return origAttach(id, opts)
      }
      const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
      await runner.start()

      const key = 'agnes:tenant:agent:fake:group:chat-1'
      client.setTimeline(key, {
        sessionId: key,
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [{ kind: 'assistant', id: 'a-1', seq: 1, text: 'must not send' }],
      })

      gatedAttach = true
      const activating = runner.activate(key, { chatId: 'chat-1' })
      const watching = runner.watchManaged(
        'managed-key',
        'managed-session',
        { chatId: 'chat-2' },
        async () => {},
      )
      onState?.({ status: 'auth-expired', code: 'revoked' })
      releaseAttach()
      await expect(activating).rejects.toThrow(/auth/i)
      await expect(watching).rejects.toThrow(/auth/i)
      expect(adapter.sent).toHaveLength(0)
      await runner.stop()
      expect(adapter.sent).toHaveLength(0)
    }

    // 4. Approval withdrawal update, Approval ask/notice, and Inbound /new, slash commands, refuseHistory never call adapter after auth-expired.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let onState: import('../src/adapter.js').ConnectOptions['onStateChange']
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        onState = options.onStateChange
        await origConnect(options)
      }
      const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
      await runner.start()

      // Establish a session and trigger an active approval card before auth-expired.
      adapter.emit(inboundMessage)
      const key = 'agnes:tenant:agent:fake:group:chat-1'
      await vi.waitFor(() => expect(runner.cache.current(key)).toBeDefined())
      const session = runner.cache.current(key) as unknown as {
        permissionHandler?: (
          req: { toolCall: { name: string }; options: { kind: 'allow_once' }[] },
          ctx: { signal: AbortSignal },
        ) => Promise<unknown>
      }
      const pendingApproval = session.permissionHandler!(
        { toolCall: { name: 'bash' }, options: [{ kind: 'allow_once' }] },
        { signal: new AbortController().signal },
      )
      await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
      const sentBefore = adapter.sent.length
      const updatesBefore = adapter.updates.length

      // Gate session.new so an in-flight /new command completes after auth-expired.
      let releaseNew!: () => void
      const newGate = new Promise<void>((resolve) => {
        releaseNew = resolve
      })
      const origNew = client.session.new.bind(client.session)
      client.session.new = async (opts) => {
        await newGate
        return origNew(opts)
      }
      const slashCmd = runner.inbound.handle({
        ...inboundMessage,
        eventId: 'ev-new-race',
        messageId: 'msg-new-race',
        text: '@bot /new',
      })
      await new Promise((resolve) => setTimeout(resolve, 20))

      // Trigger auth-expired while approval is pending and /new is awaiting renew.
      onState?.({ status: 'auth-expired', code: 'token-revoked' })
      await expect(pendingApproval).resolves.toEqual({ unanswered: 'detached' })
      releaseNew()
      await slashCmd

      // Subsequent slash command reply and Inbound.refuseHistory after auth-expired must send nothing.
      await runner.inbound.handle({
        ...inboundMessage,
        eventId: 'ev-help-after-expired',
        messageId: 'msg-help-after-expired',
        text: '@bot /help',
      })
      const notice = sessionVersionNotice('corrupt', {
        sessionId: key,
        ledgerPath: '/private/history.db',
      })
      await runner.inbound.refuseHistory(
        key,
        { chatId: 'chat-1' },
        new JsonRpcError(
          rpcError('SEMANTIC_REJECTED', {
            code: notice.code,
            issue: notice.issue,
            actions: notice.actions,
            localized: notice.message,
          }),
        ),
      )

      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(adapter.updates).toHaveLength(updatesBefore)
      expect(adapter.sent).toHaveLength(sentBefore)
      await runner.stop()
      expect(adapter.updates).toHaveLength(updatesBefore)
      expect(adapter.sent).toHaveLength(sentBefore)

      // Direct Approval.ask and Approval.notice calls with auth-expired assertSendable send zero messages.
      const approvalAdapter = new FakeChannel()
      const approvalClient = createFakeClient()
      const expiredApproval = new Approval({
        adapter: approvalAdapter,
        client: approvalClient,
        cfg: { allowFrom: [] },
        log: logger(),
        assertSendable: () => {
          throw new Error('auth expired')
        },
      })
      const approvalSession = await approvalClient.session.attach('s-exp')
      const disposeWatch = expiredApproval.watch('s-exp', approvalSession, { chatId: 'chat-exp' }, () => 'u1')
      await expect(
        approvalSession.permissionHandler!(
          {
            sessionId: 's-exp',
            toolCall: { name: 'bash' },
            options: [{ optionId: 'o1', name: 'Allow once', kind: 'allow_once' }],
          },
          { signal: new AbortController().signal },
        ),
      ).resolves.toEqual({ unanswered: 'transport' })
      await expiredApproval.handleAction({
        kind: 'cardAction',
        eventId: 'ca-exp',
        accountId: 'acct',
        at: '2026-12-03T00:00:00Z',
        chat: { id: 'chat-exp', type: 'group' },
        sender: { userId: 'u1', raw: {} },
        cardBizId: 'cb-1',
        value: 'appr:#999:allow_once',
      })
      disposeWatch()
      expect(approvalAdapter.sent).toHaveLength(0)
      expect(approvalAdapter.updates).toHaveLength(0)
    }
  })

  it('runner.unlink drains cleanly and evicts cache despite throttled AbortError or prior inbound/outbound failures', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
    const key = 'agnes:tenant:agent:fake:group:chat-1'
    await runner.start()

    // Activate lane and send one message so its per-session token bucket (1/sec) is empty.
    client.setTimeline(key, {
      sessionId: key,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'a-1', seq: 1, text: 'first' }],
    })
    await runner.activate(key, { chatId: 'chat-1' })
    expect(adapter.sent).toHaveLength(1)
    expect(runner.cache.current(key)).toBeDefined()

    // Queue a second assistant reply that blocks waiting on the 1/sec throttle bucket, AND a failing inbound task.
    client.setTimeline(key, {
      sessionId: key,
      upto: 2,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        { kind: 'assistant', id: 'a-1', seq: 1, text: 'first' },
        { kind: 'assistant', id: 'a-2', seq: 2, text: 'second throttled' },
      ],
    })
    client.pushEvent(key, ledgerEvent(2, 'turn/end'))
    let releaseInbound!: () => void
    const inboundGate = new Promise<void>((resolve) => {
      releaseInbound = resolve
    })
    const boundSession = runner.cache.current(key)!
    boundSession.followUp = async () => {
      await inboundGate
      throw new Error('transient inbound failure')
    }
    const failingInbound = runner.inbound.handle({
      ...inboundMessage,
      eventId: 'ev-unlink-fail',
      messageId: 'msg-unlink-fail',
      text: '@bot fail before unlink',
    })
    // Observe rejection cleanly so vitest does not report unhandled rejection while unlink runs.
    void failingInbound.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const unlinking = runner.unlink(key)
    releaseInbound()
    await expect(unlinking).resolves.toBeUndefined()
    expect(runner.cache.current(key)).toBeUndefined()
    await runner.stop()
  })

  it('tracks Inbound and Approval adapter.send refs in sentEchoes and blocks auth-expired ack microtask and refused-lane un-refusal', async () => {
    // Part A: Inbound (/help, /new on refused, history refusal) and Approval (ask + plan + notice) all suppress non-bot echoes.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log: logger() })
      const key = 'agnes:tenant:agent:fake:group:chat-1'
      await runner.start()

      // Establish session with one real inbound message.
      adapter.emit(inboundMessage)
      await vi.waitFor(() =>
        expect(
          client.calls.filter((call) => call.method === 'followUp' || call.method === 'steer'),
        ).toHaveLength(1),
      )

      // 1) Inbound /help command sends a reply via adapter.send.
      adapter.emit({
        ...inboundMessage,
        eventId: 'ev-help',
        messageId: 'msg-help',
        text: '@bot /help',
      })
      await vi.waitFor(() => expect(adapter.sent.length).toBeGreaterThanOrEqual(1))
      const helpRef = adapter.sent.at(-1)!.ref

      // 2) Approval ask (with plan text chunk + approval card) and Approval notice (unknown card action).
      const session = runner.cache.current(key) as unknown as {
        permissionHandler?: (
          req: {
            toolCall: { name: string; rawInput?: { plan: string } }
            options: { kind: 'allow_once' }[]
          },
          ctx: { signal: AbortSignal },
        ) => Promise<unknown>
      }
      const approvalPromise = session.permissionHandler!(
        {
          toolCall: { name: 'bash', rawInput: { plan: 'Step 1: run checks' } },
          options: [{ kind: 'allow_once' }],
        },
        { signal: new AbortController().signal },
      )
      await vi.waitFor(() => expect(adapter.sent.length).toBeGreaterThanOrEqual(3))
      const planRef = adapter.sent.at(-2)!.ref
      const cardRef = adapter.sent.at(-1)!.ref

      adapter.emit({
        kind: 'cardAction',
        eventId: 'ev-stale-card',
        accountId: 'acct',
        at: '2026-09-12T00:00:01.000Z',
        chat: { id: 'chat-1', type: 'group' },
        sender: { userId: 'user-1', raw: {} },
        cardBizId: 'unknown-card',
        value: 'appr:#99999:allow_once',
      })
      await vi.waitFor(() => expect(adapter.sent.length).toBeGreaterThanOrEqual(4))
      const noticeRef = adapter.sent.at(-1)!.ref

      // 3) Inbound history refusal notice + /new reply on refused lane.
      const notice = sessionVersionNotice('corrupt', {
        sessionId: key,
        ledgerPath: '/private/history.db',
      })
      await runner.inbound.refuseHistory(
        key,
        { chatId: 'chat-1', accountId: 'acct', chatType: 'group' },
        new JsonRpcError(
          rpcError('SEMANTIC_REJECTED', {
            code: notice.code,
            issue: notice.issue,
            actions: notice.actions,
            localized: notice.message,
          }),
        ),
      )
      const refusalRef = adapter.sent.at(-1)!.ref
      adapter.emit({
        ...inboundMessage,
        eventId: 'ev-new-after-refuse',
        messageId: 'msg-new-after-refuse',
        text: '@bot /new',
      })
      await vi.waitFor(() => expect(adapter.sent.length).toBeGreaterThanOrEqual(6))
      const newSessionRef = adapter.sent.at(-1)!.ref
      await approvalPromise

      // Echo ALL 6 sent refs back as non-bot user messages -> ZERO new prompts must be submitted!
      const promptsBefore = client.calls.filter(
        (call) => call.method === 'followUp' || call.method === 'steer',
      ).length
      for (const [idx, ref] of [helpRef, planRef, cardRef, noticeRef, refusalRef, newSessionRef].entries()) {
        adapter.emit({
          ...inboundMessage,
          eventId: `echo-inbound-approval-${idx}`,
          messageId: ref.messageId,
          chat: { id: ref.chatId, type: 'group' },
          text: `@bot echo ${idx}`,
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(
        client.calls.filter((call) => call.method === 'followUp' || call.method === 'steer'),
      ).toHaveLength(promptsBefore)
      await runner.stop()
    }

    // Part B: Inbound acknowledge microtask re-checks canSendAdapter() and refused-lane /new keeps refusal on auth-expired.
    {
      const client = createFakeClient()
      let sendable = true
      const reactCalls: unknown[] = []
      const adapter = new FakeChannel({ caps: { reactions: true } })
      adapter.react = async (ref, emoji) => {
        reactCalls.push({ ref, emoji })
      }
      const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
      let releaseNew!: () => void
      const newGate = new Promise<void>((resolve) => {
        releaseNew = resolve
      })
      const inbound = new Inbound({
        adapter,
        claim: client.claim,
        cache,
        config: { ...config, ackReaction: 'all' },
        log: logger(),
        assertSendable: () => {
          if (!sendable) throw new Error('auth expired')
        },
        onNewSession: async () => {
          await newGate
        },
      })
      // 1) Microtask ack reaction race: auth expires synchronously after acknowledge() schedules microtask.
      let claimResolve!: (v: boolean) => void
      const origOnce = client.claim.once.bind(client.claim)
      client.claim.once = async (kind, value) => {
        if (value.endsWith(':ev-ack-race')) {
          return await new Promise<boolean>((resolve) => {
            claimResolve = resolve
          })
        }
        return origOnce(kind, value)
      }
      const ackHandling = inbound.handle({
        ...inboundMessage,
        eventId: 'ev-ack-race',
        messageId: 'msg-ack-race',
      })
      await vi.waitFor(() => expect(claimResolve).toBeDefined())
      // Resolve claim -> process() calls acknowledge() (schedules Promise.resolve().then(react)) and then awaits cache.get().
      // Flip sendable = false in the next microtask before acknowledge's microtask executes react? Even stronger: flip inside cache.get!
      const origGet = cache.get.bind(cache)
      cache.get = async (k) => {
        sendable = false
        return origGet(k)
      }
      claimResolve(true)
      await ackHandling
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(reactCalls).toHaveLength(0)

      // 2) Refused lane /new when auth expires during onNewSession MUST NOT delete refused marker!
      sendable = true
      cache.get = origGet
      const key = 'agnes:tenant:agent:fake:group:chat-1'
      const notice = sessionVersionNotice('corrupt', { sessionId: key, ledgerPath: '/private/h.db' })
      await inbound.refuseHistory(
        key,
        { chatId: 'chat-1' },
        new JsonRpcError(
          rpcError('SEMANTIC_REJECTED', {
            code: notice.code,
            issue: notice.issue,
            actions: notice.actions,
            localized: notice.message,
          }),
        ),
      )
      const newHandling = inbound.handle({
        ...inboundMessage,
        eventId: 'ev-new-expired',
        messageId: 'msg-new-expired',
        text: '@bot /new',
      })
      await new Promise((resolve) => setTimeout(resolve, 15))
      sendable = false
      releaseNew()
      await newHandling

      // Re-enable sendable to observe whether refused marker is still intact: a normal message MUST remain ignored!
      sendable = true
      const callsBefore = client.calls.filter((call) => call.method === 'followUp').length
      await inbound.handle({
        ...inboundMessage,
        eventId: 'ev-after-failed-new',
        messageId: 'msg-after-failed-new',
        text: '@bot should stay refused',
      })
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(callsBefore)
    }
  })

  it('never falls back to unmanaged outbound when managed binding disappears during activate or onSession, and disconnects on start auth-expired microtask race', async () => {
    const key = 'agnes:tenant:agent:fake:group:chat-1'

    // Part A: Binding becomes undefined while activate() is suspended in cache.get() -> ZERO pre-binding history flushed, cache evicted.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let resolved:
        | { sessionId: string; afterSeq: number; mode?: 'sync' | 'notify-approve' | 'context-only' }
        | undefined = { sessionId: 'sess-bound', afterSeq: 10, mode: 'sync' }
      client.setTimeline('sess-bound', {
        sessionId: 'sess-bound',
        upto: 10,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [{ kind: 'assistant', id: 'pre-1', seq: 1, text: 'secret pre-binding history' }],
      })
      let releaseAttach!: () => void
      let markEntered!: () => void
      const attachEntered = new Promise<void>((resolve) => {
        markEntered = resolve
      })
      const origAttach = client.session.attach.bind(client.session)
      client.session.attach = async (id, opts) => {
        markEntered()
        await new Promise<void>((resolve) => {
          releaseAttach = resolve
        })
        return origAttach(id, opts)
      }
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) => (route === key ? resolved : undefined),
          observe() {},
        },
      })
      await runner.start()

      const activating = runner.activate(key, { chatId: 'chat-1' })
      await attachEntered
      // Binding becomes disallowed / pending while activate() is awaiting cache.get().
      resolved = undefined
      releaseAttach()
      await activating

      expect(adapter.sent).toHaveLength(0)
      expect(runner.cache.current(key)).toBeUndefined()
      // Pushing a subsequent turn/end must also produce ZERO sends (no unmanaged outbound lane attached).
      client.setTimeline('sess-bound', {
        sessionId: 'sess-bound',
        upto: 11,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [
          { kind: 'assistant', id: 'pre-1', seq: 1, text: 'secret pre-binding history' },
          { kind: 'assistant', id: 'post-11', seq: 11, text: 'post event' },
        ],
      })
      client.pushEvent('sess-bound', ledgerEvent(11, 'turn/end'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(adapter.sent).toHaveLength(0)
      await runner.stop()
    }

    // Part B: Binding becomes undefined before onSession() runs after inbound cache.get() -> ZERO unmanaged outbound attached.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let resolved:
        | { sessionId: string; afterSeq: number; mode?: 'sync' | 'notify-approve' | 'context-only' }
        | undefined = { sessionId: 'sess-inb', afterSeq: 10, mode: 'sync' }
      client.setTimeline('sess-inb', {
        sessionId: 'sess-inb',
        upto: 10,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [{ kind: 'assistant', id: 'pre-inb', seq: 1, text: 'secret pre-binding inbound history' }],
      })
      const origAttach = client.session.attach.bind(client.session)
      client.session.attach = async (id, opts) => {
        const session = await origAttach(id, opts)
        // Binding disappears right as cache.get() completes, before onSession() runs.
        resolved = undefined
        return session
      }
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) => (route === key ? resolved : undefined),
          observe() {},
        },
      })
      await runner.start()
      await runner.inbound.handle({
        ...inboundMessage,
        eventId: 'ev-onsession-race',
        messageId: 'msg-onsession-race',
      })
      client.pushEvent('sess-inb', ledgerEvent(10, 'turn/end'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(adapter.sent).toHaveLength(0)
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)
      await runner.stop()
    }

    // Part C: 1-microtask race where auth-expired fires right as connectAdapterWithRetry resolves before phase = 'running'.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let onState: import('../src/adapter.js').ConnectOptions['onStateChange']
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = vi.fn(async (options) => {
        onState = options.onStateChange
        await origConnect(options)
      })
      const disconnectSpy = vi.spyOn(adapter, 'disconnect')
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: () => undefined,
          observe() {},
          restore: async () => {
            // Queue auth-expired so it fires in the microtask between connectAdapterWithRetry() returning
            // (after handle.finishAttempt()) and startRunner() resuming at phase = 'running'.
            queueMicrotask(() => {
              onState?.({ status: 'auth-expired', code: 'microtask-revoked' })
            })
          },
        },
      })
      await runner.start()
      await vi.waitFor(() => expect(disconnectSpy).toHaveBeenCalled())
      expect(runner.status()).toMatchObject({ channel: 'auth-expired', reasonCode: 'microtask-revoked' })
      await runner.stop()
    }
  })

  it('re-checks paused state after claim.once() and cache.get() so /cancel and text approval do not run during unbind', async () => {
    const key = 'agnes:tenant:agent:fake:group:chat-1'

    // Part A: Pause while /cancel is suspended inside claim.once().
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
      let releaseClaim!: (v: boolean) => void
      let markClaimEntered!: () => void
      const claimEntered = new Promise<void>((resolve) => {
        markClaimEntered = resolve
      })
      client.claim.once = async () => {
        markClaimEntered()
        return await new Promise<boolean>((resolve) => {
          releaseClaim = resolve
        })
      }
      const inbound = new Inbound({
        adapter,
        claim: client.claim,
        cache,
        config,
        log: logger(),
      })
      const handling = inbound.handle({
        ...inboundMessage,
        eventId: 'ev-cancel-claim-pause',
        messageId: 'msg-cancel-claim-pause',
        text: '@bot /cancel',
      })
      await claimEntered
      const pausing = inbound.pause(key)
      releaseClaim(true)
      await Promise.all([handling, pausing])
      expect(client.calls.filter((call) => call.method === 'cancel')).toHaveLength(0)
      expect(adapter.sent).toHaveLength(0)
    }

    // Part B: Pause while text approval ('同意 abcdef12') is suspended inside claim.once().
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
      const handleText = vi.fn(async () => true)
      let releaseClaim!: (v: boolean) => void
      let markClaimEntered!: () => void
      const claimEntered = new Promise<void>((resolve) => {
        markClaimEntered = resolve
      })
      client.claim.once = async () => {
        markClaimEntered()
        return await new Promise<boolean>((resolve) => {
          releaseClaim = resolve
        })
      }
      const inbound = new Inbound({
        adapter,
        claim: client.claim,
        cache,
        config,
        log: logger(),
        handleText,
      })
      const handling = inbound.handle({
        ...inboundMessage,
        eventId: 'ev-approve-claim-pause',
        messageId: 'msg-approve-claim-pause',
        mentions: { bot: false, replyToBot: false, quoteBot: false },
        text: '同意 abcdef12',
      })
      await claimEntered
      const pausing = inbound.pause(key)
      releaseClaim(true)
      await Promise.all([handling, pausing])
      expect(handleText).not.toHaveBeenCalled()
      expect(adapter.sent).toHaveLength(0)
    }

    // Part C: Pause while /cancel is suspended inside cache.get().
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
      let releaseAttach!: () => void
      let markAttachEntered!: () => void
      const attachEntered = new Promise<void>((resolve) => {
        markAttachEntered = resolve
      })
      const origAttach = client.session.attach.bind(client.session)
      client.session.attach = async (id, opts) => {
        markAttachEntered()
        await new Promise<void>((resolve) => {
          releaseAttach = resolve
        })
        return origAttach(id, opts)
      }
      const inbound = new Inbound({
        adapter,
        claim: client.claim,
        cache,
        config,
        log: logger(),
      })
      const handling = inbound.handle({
        ...inboundMessage,
        eventId: 'ev-cancel-cache-pause',
        messageId: 'msg-cancel-cache-pause',
        text: '@bot /cancel',
      })
      await attachEntered
      const pausing = inbound.pause(key)
      releaseAttach()
      await Promise.all([handling, pausing])
      expect(client.calls.filter((call) => call.method === 'cancel')).toHaveLength(0)
      expect(adapter.sent).toHaveLength(0)
    }
  })

  it('rolls back activate() on failed outbound.flush() or mid-flush auth-expired without leaking lanes or resuming inbound', async () => {
    const key = 'agnes:tenant:agent:fake:group:chat-1'

    // Part A: outbound.flush() throws -> detaches outbound lane, evicts cache session, keeps inbound paused, retry succeeds.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let failProject = true
      const origAttach = client.session.attach.bind(client.session)
      client.session.attach = async (id, opts) => {
        const session = await origAttach(id, opts)
        const origProjectUI = session.projectUI.bind(session)
        session.projectUI = async (cursor, options) => {
          if (failProject) {
            failProject = false
            throw new Error('flush boom')
          }
          return origProjectUI(cursor, options)
        }
        return session
      }
      client.setTimeline('sess-act', {
        sessionId: 'sess-act',
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [{ kind: 'assistant', id: 'a-1', seq: 1, text: 'hello after retry' }],
      })
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) =>
            route === key ? { sessionId: 'sess-act', afterSeq: 0, mode: 'sync' } : undefined,
          observe() {},
        },
      })
      await runner.start()
      await runner.inbound.pause(key)

      await expect(runner.activate(key, { chatId: 'chat-1' })).rejects.toThrow('flush boom')
      expect(runner.cache.current(key)).toBeUndefined()
      expect(adapter.sent).toHaveLength(0)

      // No leaked outbound lane: pushing a turn/end must produce zero sends.
      client.pushEvent('sess-act', ledgerEvent(2, 'turn/end'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(adapter.sent).toHaveLength(0)

      // Inbound was NOT resumed by the failed activate().
      await runner.inbound.handle({
        ...inboundMessage,
        eventId: 'ev-paused-after-fail',
        messageId: 'msg-paused-after-fail',
      })
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)

      // Retry succeeds cleanly and resumes inbound.
      await runner.activate(key, { chatId: 'chat-1' })
      expect(adapter.sent).toHaveLength(1)
      expect(runner.cache.current(key)?.id).toBe('sess-act')
      await runner.inbound.handle({
        ...inboundMessage,
        eventId: 'ev-resumed-after-retry',
        messageId: 'msg-resumed-after-retry',
      })
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(1)
      await runner.stop()
    }

    // Part B: auth-expired fires during outbound.flush() -> activate() MUST reject (not resolve silently) and evict session.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let onState: import('../src/adapter.js').ConnectOptions['onStateChange']
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        onState = options.onStateChange
        await origConnect(options)
      }
      let markProjectEntered!: () => void
      let releaseProject!: () => void
      const projectEntered = new Promise<void>((resolve) => {
        markProjectEntered = resolve
      })
      const origAttach = client.session.attach.bind(client.session)
      client.session.attach = async (id, opts) => {
        const session = await origAttach(id, opts)
        const origProjectUI = session.projectUI.bind(session)
        session.projectUI = async (cursor, options) => {
          markProjectEntered()
          await new Promise<void>((resolve) => {
            releaseProject = resolve
          })
          return origProjectUI(cursor, options)
        }
        return session
      }
      client.setTimeline('sess-auth-flush', {
        sessionId: 'sess-auth-flush',
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [{ kind: 'assistant', id: 'a-auth', seq: 1, text: 'must not send' }],
      })
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) =>
            route === key ? { sessionId: 'sess-auth-flush', afterSeq: 0, mode: 'sync' } : undefined,
          observe() {},
        },
      })
      await runner.start()
      await runner.inbound.pause(key)

      const activating = runner.activate(key, { chatId: 'chat-1' })
      await projectEntered
      onState?.({ status: 'auth-expired', code: 'flush-revoked' })
      releaseProject()

      await expect(activating).rejects.toThrow(/auth/i)
      expect(runner.cache.current(key)).toBeUndefined()
      expect(adapter.sent).toHaveLength(0)
      await runner.stop()
    }
  })

  it('prevents stale receive() races across notify-approve and session rebinds, short-circuits non-cardAction interactions, and keeps notify-approve inbound paused', async () => {
    const key = 'agnes:tenant:agent:fake:group:chat-1'

    // Part A: handleInteraction short-circuits non-cardAction events before awaiting outbound.flush().
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let projectCalls = 0
      let holdSecondProject = false
      let releaseSecondProject!: () => void
      const origAttach = client.session.attach.bind(client.session)
      client.session.attach = async (id, opts) => {
        const session = await origAttach(id, opts)
        const origProjectUI = session.projectUI.bind(session)
        session.projectUI = async (cursor, options) => {
          projectCalls++
          if (holdSecondProject) {
            await new Promise<void>((resolve) => {
              releaseSecondProject = resolve
            })
          }
          return origProjectUI(cursor, options)
        }
        return session
      }
      client.setTimeline('sess-hi', {
        sessionId: 'sess-hi',
        upto: 0,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        interactions: {
          surface: async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
          approval: async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
        },
        bindings: {
          resolve: (route) =>
            route === key ? { sessionId: 'sess-hi', afterSeq: 0, mode: 'sync' } : undefined,
          observe() {},
        },
      })
      await runner.start()
      await runner.activate(key, { chatId: 'chat-1' })
      const callsAfterActivate = projectCalls
      holdSecondProject = true
      const handled = await runner.handleInteraction(inboundMessage, [key])
      expect(handled).toBe(false)
      expect(projectCalls).toBe(callsAfterActivate)
      holdSecondProject = false
      releaseSecondProject?.()
      await runner.stop()
    }

    // Part B: receive() re-checks mode === 'sync' and expectedSessionId right before inbound.handle().
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let resolved:
        | { sessionId: string; afterSeq: number; mode?: 'sync' | 'notify-approve' | 'context-only' }
        | undefined = { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) => (route === key ? resolved : undefined),
          observe() {},
        },
      })
      await runner.start()

      // Switch sync -> notify-approve right after emit() before async dispatch reaches inbound.handle().
      adapter.emit({
        ...inboundMessage,
        eventId: 'ev-race-na',
        messageId: 'msg-race-na',
        text: '@bot stale before notify-approve',
      })
      resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'notify-approve' }
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)

      // Rebind sess-1 -> sess-2 right after emit() before async dispatch reaches inbound.handle().
      resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
      adapter.emit({
        ...inboundMessage,
        eventId: 'ev-race-rebind',
        messageId: 'msg-race-rebind',
        text: '@bot stale before rebind',
      })
      resolved = { sessionId: 'sess-2', afterSeq: 0, mode: 'sync' }
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)

      await runner.stop()
    }

    // Part C: activate() does NOT resume paused inbound in notify-approve mode, and onSession rejects notify-approve.
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let mode: 'sync' | 'notify-approve' = 'sync'
      client.setTimeline('sess-na', {
        sessionId: 'sess-na',
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) => (route === key ? { sessionId: 'sess-na', afterSeq: 0, mode } : undefined),
          observe() {},
        },
      })
      await runner.start()
      await runner.unlink(key)
      mode = 'notify-approve'
      await runner.activate(key, { chatId: 'chat-1' })

      // Inbound must remain paused after notify-approve activate().
      await runner.inbound.handle({
        ...inboundMessage,
        eventId: 'ev-na-still-paused',
        messageId: 'msg-na-still-paused',
      })
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)
      await runner.stop()
    }

    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      client.setTimeline('sess-na-onsession', {
        sessionId: 'sess-na-onsession',
        upto: 2,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [{ kind: 'assistant', id: 'na-a-1', seq: 2, text: 'assistant text' }],
      })
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) =>
            route === key
              ? { sessionId: 'sess-na-onsession', afterSeq: 0, mode: 'notify-approve' }
              : undefined,
          observe() {},
        },
      })
      await runner.start()
      await runner.inbound.handle({
        ...inboundMessage,
        eventId: 'ev-na-onsession',
        messageId: 'msg-na-onsession',
      })
      client.pushEvent('sess-na-onsession', ledgerEvent(3, 'turn/end'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(adapter.sent).toHaveLength(0)
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)
      await runner.stop()
    }
  })

  it('cancels startRunner() without running restore() or overwriting phase = running when runner.stop() runs concurrently before abort.abort()', async () => {
    const healthzConfig: RunnerConfig = { ...config, healthz: { enabled: true, port: 0 } }

    // Part A: runner.stop() called while adapter.connect() resolves before shutdown reaches abort.abort().
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      let markConnectEntered!: () => void
      let releaseConnect!: () => void
      const connectEntered = new Promise<void>((resolve) => {
        markConnectEntered = resolve
      })
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        await origConnect(options)
        markConnectEntered()
        await new Promise<void>((resolve) => {
          releaseConnect = resolve
        })
      }
      const restore = vi.fn(async () => {})
      const runner = createRunner({
        adapter,
        cfg: healthzConfig,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: () => undefined,
          observe() {},
          restore,
        },
      })

      const starting = runner.start()
      await connectEntered
      // stop() synchronously calls phase = 'stopping' & transport.markStopped(), while healthz.close() delays abort.abort().
      const stopping = runner.stop({ drainMs: 500 })
      releaseConnect()

      await expect(starting).rejects.toThrow(/cancelled/i)
      await stopping
      expect(restore).not.toHaveBeenCalled()
      expect(runner.status().channel).toBe('stopped')
      await expect(runner.start()).rejects.toThrow(/cannot restart after stop/i)
    }

    // Part B: runner.stop() called while client.initialize() resolves before abort.abort().
    {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const connectSpy = vi.spyOn(adapter, 'connect')
      let markInitEntered!: () => void
      let releaseInit!: () => void
      const initEntered = new Promise<void>((resolve) => {
        markInitEntered = resolve
      })
      const origInit = client.initialize.bind(client)
      client.initialize = async () => {
        const result = await origInit()
        markInitEntered()
        await new Promise<void>((resolve) => {
          releaseInit = resolve
        })
        return result
      }
      const runner = createRunner({
        adapter,
        cfg: healthzConfig,
        secrets: {},
        client,
        log: logger(),
      })

      const starting = runner.start()
      await initEntered
      const stopping = runner.stop({ drainMs: 500 })
      releaseInit()

      await expect(starting).rejects.toThrow(/cancelled/i)
      await stopping
      expect(connectSpy).not.toHaveBeenCalled()
      expect(runner.status().channel).toBe('stopped')
      await expect(runner.start()).rejects.toThrow(/cannot restart after stop/i)
    }
  })

  it('gates in-flight Inbound steps via canRoute on multi-binding workspace revocation while sibling dm-0 drains', async () => {
    const key0 = 'agnes:tenant:agent:fake:dm:dm-0'
    const key1 = 'agnes:tenant:agent:fake:dm:dm-1'
    function dmEvent(chatId: string, text: string, eventId: string): MessageEvent {
      return {
        kind: 'message',
        eventId,
        messageId: `msg-${eventId}`,
        accountId: 'account',
        at: '2026-09-11T00:00:00.000Z',
        text,
        attachments: [],
        chat: { id: chatId, type: 'dm' },
        sender: { userId: 'user-1', raw: { staffId: 'staff-1' } },
        mentions: { bot: false, replyToBot: false, quoteBot: false },
      }
    }

    // Part A: dm-0 is stalled in unlink(dm-0) while workspace wsA is revoked; in-flight M1 on dm-1 (NOT yet paused)
    // must NOT call handleText (approval.decide), joinParticipant, runCommand (/cancel), or followUp.
    {
      let wsAAllowed = true
      const client = createFakeClient({
        apis: {
          families: [
            {
              name: 'session',
              guidance: '',
              methods: ['_agnes/v1/session.attach', '_agnes/v1/participant.join'],
            },
          ],
        },
      })
      const callSpy = vi.fn(async () => ({ seq: 1 }))
      Object.assign(client, { call: callSpy as unknown as Client['call'] })
      client.setTimeline('sess-0', {
        sessionId: 'sess-0',
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
      client.setTimeline('sess-1', {
        sessionId: 'sess-1',
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [
          {
            kind: 'approval',
            id: 'appr-1',
            seq: 1,
            state: 'pending',
            summary: 'run tool',
            options: ['allow_once', 'reject_once'],
            decisionRef: { sessionId: 'sess-1', id: 'abcdef12', revision: 1 },
          } as never,
        ],
      })
      const adapter = new FakeChannel()
      let holdDm0Claim = false
      let markDm0InFlight!: () => void
      let releaseDm0!: () => void
      const dm0InFlight = new Promise<void>((resolve) => {
        markDm0InFlight = resolve
      })
      let holdDm1Claim = false
      let markDm1Claim!: () => void
      let releaseDm1Claim!: () => void
      const dm1ClaimEntered = new Promise<void>((resolve) => {
        markDm1Claim = resolve
      })
      const origClaimOnce = client.claim.once.bind(client.claim)
      client.claim.once = async (kind, value) => {
        if (holdDm0Claim && value.includes('ev-dm0-hold')) {
          holdDm0Claim = false
          markDm0InFlight()
          await new Promise<void>((resolve) => {
            releaseDm0 = resolve
          })
        }
        if (holdDm1Claim && value.includes('ev-dm1-claim')) {
          holdDm1Claim = false
          markDm1Claim()
          await new Promise<void>((resolve) => {
            releaseDm1Claim = resolve
          })
        }
        return origClaimOnce(kind, value)
      }

      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) => {
            if (!wsAAllowed) return undefined
            if (route === key0) return { sessionId: 'sess-0', afterSeq: 0, mode: 'sync' }
            if (route === key1) return { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
            return undefined
          },
          observe() {},
        },
      })
      await runner.start()
      await runner.activate(key0, { chatId: 'dm-0' })
      await runner.activate(key1, { chatId: 'dm-1' })

      // Stall dm-0 in-flight so unlink(dm-0) blocks draining dm-0 before unlink(dm-1) can pause dm-1.
      holdDm0Claim = true
      const dm0Work = runner.inbound.handle(dmEvent('dm-0', 'block dm0', 'ev-dm0-hold'))
      await dm0InFlight

      // Queue M1 on dm-1 (text approval) suspended at claim.once().
      holdDm1Claim = true
      const m1Claim = runner.inbound.handle(dmEvent('dm-1', '同意 abcdef12', 'ev-dm1-claim'))
      await dm1ClaimEntered

      // Workspace wsA is revoked synchronously, and sequential policy reconcile begins draining dm-0.
      wsAAllowed = false
      const unlinkingDm0 = runner.unlink(key0)
      releaseDm1Claim()
      await m1Claim
      expect(client.calls.filter((call) => call.method === 'approval.decide')).toHaveLength(0)
      expect(callSpy).not.toHaveBeenCalled()
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)

      releaseDm0()
      await Promise.all([dm0Work, unlinkingDm0])
      await runner.stop()
    }

    // Part B: dm-1 suspended in joinParticipant() before /cancel command AND suspended in steer() before followUp() fallback.
    {
      let wsAAllowed = true
      let holdJoin = false
      let markJoin!: () => void
      let releaseJoin!: () => void
      const joinEntered = new Promise<void>((resolve) => {
        markJoin = resolve
      })
      const client = createFakeClient({
        apis: {
          families: [
            {
              name: 'session',
              guidance: '',
              methods: ['_agnes/v1/session.attach', '_agnes/v1/participant.join'],
            },
          ],
        },
      })
      const callSpy = vi.fn(async (method: string) => {
        if (method === '_agnes/v1/participant.join' && holdJoin) {
          holdJoin = false
          markJoin()
          await new Promise<void>((resolve) => {
            releaseJoin = resolve
          })
        }
        return { seq: 1 }
      })
      Object.assign(client, { call: callSpy as unknown as Client['call'] })
      const adapter = new FakeChannel()
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) =>
            wsAAllowed && route === key1 ? { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' } : undefined,
          observe() {},
        },
      })
      await runner.start()
      await runner.activate(key1, { chatId: 'dm-1' })

      // 1) Revoke while /cancel is suspended inside joinParticipant() -> cancel() and adapter.send() must NOT run.
      holdJoin = true
      const cancelWork = runner.inbound.handle(dmEvent('dm-1', '/cancel', 'ev-dm1-cancel-join'))
      await joinEntered
      wsAAllowed = false
      releaseJoin()
      await cancelWork
      expect(client.calls.filter((call) => call.method === 'cancel')).toHaveLength(0)
      expect(adapter.sent).toHaveLength(0)

      // 2) Revoke while busy session is suspended inside steer() before SESSION_BUSY -> followUp() fallback must NOT run.
      wsAAllowed = true
      const session = runner.cache.current(key1)!
      let markSteer!: () => void
      let releaseSteer!: () => void
      const steerEntered = new Promise<void>((resolve) => {
        markSteer = resolve
      })
      session.steer = vi.fn(async () => {
        markSteer()
        await new Promise<void>((resolve) => {
          releaseSteer = resolve
        })
        throw new JsonRpcError(rpcError('SESSION_BUSY'))
      })
      client.pushEvent('sess-1', ledgerEvent(2, 'turn/start'))
      await vi.waitFor(() => expect(runner.cache.busy(key1)).toBe(true))

      const steerWork = runner.inbound.handle(dmEvent('dm-1', 'hello during busy', 'ev-dm1-steer'))
      await steerEntered
      wsAAllowed = false
      releaseSteer()
      await steerWork
      expect(session.steer).toHaveBeenCalledTimes(1)
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)
      await runner.stop()
    }

    // Part C: approval.handleText() suspended in session.projectUI() MUST NOT call client.approval.decide
    // when the route is revoked, downgraded, rebound, or enters auth-expired while suspended.
    {
      let resolved:
        | { sessionId: string; afterSeq: number; mode?: 'sync' | 'notify-approve' | 'context-only' }
        | undefined = { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
      const client = createFakeClient()
      client.setTimeline('sess-1', {
        sessionId: 'sess-1',
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [
          {
            kind: 'approval',
            id: 'appr-text-1',
            seq: 1,
            state: 'pending',
            summary: 'run tool',
            options: ['allow_once', 'reject_once'],
            decisionRef: { sessionId: 'sess-1', id: 'abcdef12', revision: 1 },
          } as never,
        ],
      })
      const adapter = new FakeChannel()
      let reportState: NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']> | undefined
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        reportState = options.onStateChange
        return origConnect(options)
      }
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) => (route === key1 ? resolved : undefined),
          observe() {},
        },
      })
      await runner.start()
      await runner.activate(key1, { chatId: 'dm-1' })

      const session = runner.cache.current(key1)!
      const origProjectUI = session.projectUI.bind(session)
      let holdProjectUI = false
      let markProjectUI!: () => void
      let releaseProjectUI!: () => void
      session.projectUI = async (cursor, options) => {
        if (holdProjectUI) {
          holdProjectUI = false
          markProjectUI()
          await new Promise<void>((resolve) => {
            releaseProjectUI = resolve
          })
        }
        return origProjectUI(cursor, options)
      }

      const sentBefore = adapter.sent.length
      for (const [label, mutate] of [
        ['revoked', () => (resolved = undefined)],
        ['downgraded', () => (resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'notify-approve' })],
        ['context-only', () => (resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'context-only' })],
        ['rebound', () => (resolved = { sessionId: 'sess-2', afterSeq: 0, mode: 'sync' })],
        ['auth-expired', () => reportState?.({ status: 'auth-expired', code: 'token-revoked' })],
      ] as const) {
        resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
        const projectEntered = new Promise<void>((resolve) => {
          markProjectUI = resolve
        })
        holdProjectUI = true
        const work = runner.inbound.handle(dmEvent('dm-1', '同意 abcdef12', `ev-handletext-mid-${label}`))
        await projectEntered
        mutate()
        releaseProjectUI()
        await work
      }

      expect(client.calls.filter((call) => call.method === 'approval.decide')).toHaveLength(0)
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)
      expect(adapter.sent).toHaveLength(sentBefore)
      await runner.stop()
    }

    // Part D: approval.handleText() suspended in session.projectUI() when abort.abort() fires
    // during runner.stop() (before cache.stop()) MUST NOT call client.approval.decide or leak
    // an unhandled rejection; lazy bounded() also prevents RPC dispatch on pre-aborted signals.
    {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason)
      }
      process.on('unhandledRejection', onUnhandled)
      try {
        const client = createFakeClient()
        const decideSpy = vi.fn(() => Promise.reject(new Error('daemon closing')))
        client.approval.decide = decideSpy
        client.setTimeline('sess-1', {
          sessionId: 'sess-1',
          upto: 1,
          generation: 1,
          opState: null,
          turns: [],
          nodes: [
            {
              kind: 'approval',
              id: 'appr-text-stop',
              seq: 1,
              state: 'pending',
              summary: 'run tool',
              options: ['allow_once', 'reject_once'],
              decisionRef: { sessionId: 'sess-1', id: 'abcdef12', revision: 1 },
            } as never,
          ],
        })
        const adapter = new FakeChannel()
        const runner = createRunner({
          adapter,
          cfg: config,
          secrets: {},
          client,
          log: logger(),
          inboundSettleMs: 5,
          bindings: {
            resolve: (route) =>
              route === key1 ? { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' } : undefined,
            observe() {},
          },
        })
        await runner.start()
        await runner.activate(key1, { chatId: 'dm-1' })

        const session = runner.cache.current(key1)!
        const origProjectUI = session.projectUI.bind(session)
        let projectCallCount = 0
        let markHandleTextProject!: () => void
        let releaseHandleTextProject!: () => void
        let markFlushProject!: () => void
        let releaseFlushProject!: () => void
        const handleTextProjectEntered = new Promise<void>((resolve) => {
          markHandleTextProject = resolve
        })
        const flushProjectEntered = new Promise<void>((resolve) => {
          markFlushProject = resolve
        })
        session.projectUI = async (cursor, options) => {
          projectCallCount++
          if (projectCallCount === 1) {
            markHandleTextProject()
            await new Promise<void>((resolve) => {
              releaseHandleTextProject = resolve
            })
            return origProjectUI(cursor, options)
          }
          if (projectCallCount === 2) {
            markFlushProject()
            await new Promise<void>((resolve) => {
              releaseFlushProject = resolve
            })
          }
          return origProjectUI(cursor, options)
        }

        // Emit via adapter so receive() tracks pendingInbound for runner.stop().
        adapter.emit(dmEvent('dm-1', '同意 abcdef12', 'ev-handletext-stop'))
        await handleTextProjectEntered

        // Start runner.stop(): inbound grace expires -> abort.abort() fires BEFORE outbound.flush() and cache.stop().
        const stopping = runner.stop()
        // Wait until outbound.flush() enters projectUI (strictly after abort.abort() and strictly before cache.stop()).
        await flushProjectEntered
        expect(runner.cache.current(key1)).toBe(session)

        // Release handleText's suspended projectUI while cache.current(key1) is still live and abort.signal is aborted.
        releaseHandleTextProject()
        await new Promise((resolve) => setTimeout(resolve, 25))
        releaseFlushProject()
        await stopping
        await new Promise((resolve) => setTimeout(resolve, 10))

        expect(decideSpy).not.toHaveBeenCalled()
        expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)
        expect(unhandled).toEqual([])

        // Direct Approval check: pre-aborted signal MUST NOT invoke client.approval.decide or client.call
        // or leak unhandled rejections from their lazy factories.
        const abortedController = new AbortController()
        abortedController.abort()
        const directDecide = vi.fn(() => Promise.reject(new Error('should not dispatch decide')))
        const directCall = vi.fn(() => Promise.reject(new Error('should not dispatch slot')))
        const directApproval = new Approval({
          adapter: new FakeChannel(),
          client: {
            approval: { decide: directDecide },
            claim: { once: vi.fn(async () => true) },
            call: directCall as unknown as Client['call'],
          },
          cfg: { allowFrom: [] },
          log: logger(),
          signal: abortedController.signal,
          validateSlotAction: vi.fn(async () => 'sess-1'),
        })
        expect(
          await directApproval.handleText(
            key1,
            {
              projectUI: async () =>
                ({
                  upto: 1,
                  generation: 1,
                  opState: null,
                  turns: [],
                  nodes: [
                    {
                      kind: 'approval',
                      id: 'a',
                      seq: 1,
                      state: 'pending',
                      summary: 'x',
                      options: ['allow_once'],
                      decisionRef: { sessionId: 'sess-1', id: 'abcdef12', revision: 1 },
                    },
                  ],
                }) as never,
            },
            dmEvent('dm-1', '同意 abcdef12', 'ev-direct-text-aborted'),
          ),
        ).toBe(true)
        await expect(
          directApproval.handleAction({
            kind: 'cardAction',
            eventId: 'ev-direct-action-aborted',
            accountId: 'account',
            at: '2026-09-11T00:00:00.000Z',
            chat: { id: 'dm-1', type: 'dm' },
            sender: { userId: 'user-1', raw: {} },
            cardBizId: 'card-1',
            value: 'appr:sess-1/abcdef12/1:allow_once',
          }),
        ).rejects.toThrow('channel action cancelled')
        await expect(
          directApproval.handleSlotAction(key1, {
            kind: 'cardAction',
            eventId: 'ev-direct-slot-aborted',
            accountId: 'account',
            at: '2026-09-11T00:00:00.000Z',
            chat: { id: 'dm-1', type: 'dm' },
            sender: { userId: 'user-1', raw: {} },
            cardBizId: 'card-1',
            value: 'slot:7:export',
          }),
        ).rejects.toThrow('channel action cancelled')
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(directDecide).not.toHaveBeenCalled()
        expect(directCall).not.toHaveBeenCalled()
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    }
  })

  it('re-checks bindings.resolve before admitting cardAction interactions, approvals, and slot actions across revoked, context-only, and rebound states', async () => {
    const key = 'agnes:tenant:agent:fake:group:chat-1'
    function cardEvent(value: string, eventId: string, cardBizId: string): CardActionEvent {
      return {
        kind: 'cardAction',
        eventId,
        accountId: 'account',
        at: '2026-09-11T00:00:00.000Z',
        chat: { id: 'chat-1', type: 'group' },
        sender: { userId: 'user-1', raw: {} },
        cardBizId,
        value,
      }
    }

    // Part A: receive() re-checks binding before handleInteraction / approval.handleAction / approval.handleSlotAction.
    {
      let resolved:
        | { sessionId: string; afterSeq: number; mode?: 'sync' | 'notify-approve' | 'context-only' }
        | undefined = { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
      const client = createFakeClient()
      const callSpy = vi.fn(async () => ({ seq: 1 }))
      Object.assign(client, { call: callSpy as unknown as Client['call'] })
      const surfaceAdmit = vi.fn(
        async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
      )
      const approvalAdmit = vi.fn(
        async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
      )
      const adapter = Object.assign(new FakeChannel(), {
        onSurfaceAction: (event: ChannelEvent) =>
          event.kind === 'cardAction' && event.value === 'surface:q:submit'
            ? {
                sessionId: 'sess-1',
                surfaceId: 'q',
                revision: 1,
                actionId: 'submit',
                input: { answers: { pick: 'A' } },
                selection: {},
              }
            : null,
      })
      client.setSurfaces('sess-1', {
        sessionId: 'sess-1',
        lastSeq: 1,
        actions: [],
        surfaces: [
          {
            surface: choiceSurface('q'),
            status: 'open',
            owner: 'agnes/intelligent-ui',
            lane: 'main',
            taskId: 'task',
            createdSeq: 1,
            updatedSeq: 1,
          },
        ],
      })
      client.setTimeline('sess-1', {
        sessionId: 'sess-1',
        upto: 2,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [
          {
            kind: 'slot',
            id: 'slot-node-1',
            seq: 2,
            fill: {
              slot: 'tool.card.inline',
              extId: 'ext',
              requestSeq: 7,
              payload: { title: 'Panel', body: 'Body', actions: [{ id: 'export', label: 'Export' }] },
            },
          } as never,
        ],
      })

      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        interactions: { surface: surfaceAdmit, approval: approvalAdmit },
        bindings: {
          resolve: (route) => (route === key ? resolved : undefined),
          observe() {},
        },
      })
      await runner.start()
      await runner.activate(key, { chatId: 'chat-1', accountId: 'account', chatType: 'group' })
      const surfaceRef = adapter.sent.find((s) => s.msg.blocks[0]?.kind === 'surface')!.ref
      const slotRef = adapter.sent.find((s) => s.msg.blocks[0]?.kind === 'card')!.ref
      const parkedKey = 'sess-1/appr-parked/1'

      for (const [label, nextState] of [
        ['revoked', undefined],
        ['context-only', { sessionId: 'sess-1', afterSeq: 0, mode: 'context-only' as const }],
        ['rebound', { sessionId: 'sess-2', afterSeq: 0, mode: 'notify-approve' as const }],
      ] as const) {
        resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'notify-approve' }
        adapter.emit(cardEvent('surface:q:submit', `ev-surf-${label}`, surfaceRef.messageId))
        adapter.emit(cardEvent(`appr:${parkedKey}:allow_once`, `ev-appr-${label}`, surfaceRef.messageId))
        adapter.emit(cardEvent('slot:7:export', `ev-slot-${label}`, slotRef.messageId))
        // Mutate binding synchronously right after emit() before receive()'s queued microtask executes.
        resolved = nextState
        await new Promise((resolve) => setTimeout(resolve, 40))
      }

      expect(surfaceAdmit).not.toHaveBeenCalled()
      expect(approvalAdmit).not.toHaveBeenCalled()
      expect(client.calls.filter((call) => call.method === 'approval.decide')).toHaveLength(0)
      expect(callSpy).not.toHaveBeenCalled()

      // Part B: runner.handleInteraction() re-checks bindings.resolve AFTER outbound.flush() completes for non-managed keys,
      // while watchManaged keys still admit interactions even when bindings.resolve returns undefined.
      let holdFlush = false
      let markFlush!: () => void
      let releaseFlush!: () => void
      const origProject = runner.cache.current(key)!.projectUI.bind(runner.cache.current(key)!)
      runner.cache.current(key)!.projectUI = async (cursor, options) => {
        if (holdFlush) {
          holdFlush = false
          markFlush()
          await new Promise<void>((resolve) => {
            releaseFlush = resolve
          })
        }
        return origProject(cursor, options)
      }

      for (const [label, nextState] of [
        ['revoked', undefined],
        ['context-only', { sessionId: 'sess-1', afterSeq: 0, mode: 'context-only' as const }],
        ['rebound', { sessionId: 'sess-2', afterSeq: 0, mode: 'sync' as const }],
      ] as const) {
        resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
        const flushEntered = new Promise<void>((resolve) => {
          markFlush = resolve
        })
        holdFlush = true
        const handling = runner.handleInteraction(
          cardEvent('surface:q:submit', `ev-hi-${label}`, surfaceRef.messageId),
          [key],
        )
        await flushEntered
        resolved = nextState
        releaseFlush()
        await handling
      }
      expect(surfaceAdmit).not.toHaveBeenCalled()

      // Managed route (watchManaged) must still admit surface interactions even though bindings.resolve(managedKey) is undefined.
      const managedKey = 'managed:pair-1'
      client.setSurfaces('sess-managed', {
        sessionId: 'sess-managed',
        lastSeq: 1,
        actions: [],
        surfaces: [
          {
            surface: choiceSurface('q'),
            status: 'open',
            owner: 'agnes/intelligent-ui',
            lane: 'main',
            taskId: 'task',
            createdSeq: 1,
            updatedSeq: 1,
          },
        ],
      })
      const unwatch = await runner.watchManaged(
        managedKey,
        'sess-managed',
        { chatId: 'chat-1', accountId: 'account', chatType: 'group' },
        async () => {},
      )
      const managedRef = adapter.sent.at(-1)!.ref
      adapter.onSurfaceAction = (event) =>
        event.kind === 'cardAction' && event.value === 'surface:managed:submit'
          ? {
              sessionId: 'sess-managed',
              surfaceId: 'q',
              revision: 1,
              actionId: 'submit',
              input: { answers: { pick: 'A' } },
              selection: {},
            }
          : null
      await runner.handleInteraction(
        cardEvent('surface:managed:submit', 'ev-hi-managed', managedRef.messageId),
        [managedKey],
      )
      expect(surfaceAdmit).toHaveBeenCalledTimes(1)
      unwatch()

      // Part C: validateSlotAction re-checks bindings.resolve AFTER session.projectUI() completes.
      adapter.onSurfaceAction = () => null
      for (const [label, nextState] of [
        ['revoked', undefined],
        ['context-only', { sessionId: 'sess-1', afterSeq: 0, mode: 'context-only' as const }],
        ['rebound', { sessionId: 'sess-2', afterSeq: 0, mode: 'sync' as const }],
      ] as const) {
        resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' }
        const flushEntered = new Promise<void>((resolve) => {
          markFlush = resolve
        })
        // First projectUI is inside handleInteraction's outbound.flush (skipped since interactions has no surface/approval match?
        // Actually runner.handleInteraction runs outbound.flush FIRST, then validateSlotAction runs session.projectUI!).
        // Suspend the SECOND projectUI call (inside validateSlotAction).
        let seen = 0
        runner.cache.current(key)!.projectUI = async (cursor, options) => {
          seen++
          if (seen === 2) {
            markFlush()
            await new Promise<void>((resolve) => {
              releaseFlush = resolve
            })
          }
          return origProject(cursor, options)
        }
        adapter.emit(cardEvent('slot:7:export', `ev-slot-mid-${label}`, slotRef.messageId))
        await flushEntered
        resolved = nextState
        releaseFlush()
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      expect(callSpy).not.toHaveBeenCalled()

      await runner.stop()
    }

    // Part D: Without `interactions` configured, receive() re-checks bindings.resolve before approval.handleAction (`client.approval.decide`).
    {
      let resolved:
        | { sessionId: string; afterSeq: number; mode?: 'sync' | 'notify-approve' | 'context-only' }
        | undefined = { sessionId: 'sess-1', afterSeq: 0, mode: 'notify-approve' }
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) => (route === key ? resolved : undefined),
          observe() {},
        },
      })
      await runner.start()
      const parkedKey = 'sess-1/appr-direct/1'
      for (const [label, nextState] of [
        ['revoked', undefined],
        ['context-only', { sessionId: 'sess-1', afterSeq: 0, mode: 'context-only' as const }],
        ['rebound', { sessionId: 'sess-2', afterSeq: 0, mode: 'notify-approve' as const }],
      ] as const) {
        resolved = { sessionId: 'sess-1', afterSeq: 0, mode: 'notify-approve' }
        adapter.emit(cardEvent(`appr:${parkedKey}:allow_once`, `ev-direct-appr-${label}`, 'card-1'))
        resolved = nextState
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      expect(client.calls.filter((call) => call.method === 'approval.decide')).toHaveLength(0)

      // Already-rebound / cross-session decisionKey MUST NOT call client.approval.decide or fall through to inbound.
      for (const mode of ['notify-approve', 'sync'] as const) {
        resolved = { sessionId: 'sess-2', afterSeq: 0, mode }
        adapter.emit(cardEvent(`appr:${parkedKey}:allow_once`, `ev-direct-appr-cross-${mode}`, 'card-old'))
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      expect(client.calls.filter((call) => call.method === 'approval.decide')).toHaveLength(0)
      expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)

      // Matching bound session decisionKey is still admitted cleanly.
      resolved = { sessionId: 'sess-2', afterSeq: 0, mode: 'notify-approve' }
      adapter.emit(cardEvent('appr:sess-2/appr-direct-ok/1:allow_once', 'ev-direct-appr-ok', 'card-ok'))
      await vi.waitFor(() =>
        expect(client.calls.filter((call) => call.method === 'approval.decide')).toHaveLength(1),
      )
      await runner.stop()
    }
    // E1: handleInteraction() + receive() suspended in outbound.flush() -> auth-expired blocks surface/approval admission and fallback approval.handleAction.
    for (const actionCase of ['surface', 'approval'] as const) {
      const client = createFakeClient()
      const surfaceAdmit = vi.fn(
        async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
      )
      const approvalAdmit = vi.fn(
        async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
      )
      let reportState: NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']> | undefined
      const adapter = Object.assign(new FakeChannel(), {
        onSurfaceAction: (event: ChannelEvent) =>
          event.kind === 'cardAction' && event.value === 'surface:q:submit'
            ? {
                sessionId: 'sess-1',
                surfaceId: 'q',
                revision: 1,
                actionId: 'submit',
                input: { answers: { pick: 'A' } },
                selection: {},
              }
            : null,
      })
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        reportState = options.onStateChange
        return origConnect(options)
      }
      client.setSurfaces('sess-1', {
        sessionId: 'sess-1',
        lastSeq: 1,
        actions: [],
        surfaces: [
          {
            surface: choiceSurface('q'),
            status: 'open',
            owner: 'agnes/intelligent-ui',
            lane: 'main',
            taskId: 'task',
            createdSeq: 1,
            updatedSeq: 1,
          },
        ],
      })
      client.setTimeline('sess-1', {
        sessionId: 'sess-1',
        upto: 2,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [
          {
            kind: 'approval',
            id: 'appr-parked-auth',
            seq: 2,
            state: 'pending',
            summary: 'run tool',
            options: ['allow_once', 'reject_once'],
            decisionRef: { sessionId: 'sess-1', id: 'appr-parked-auth', revision: 1 },
          } as never,
        ],
      })
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        interactions: { surface: surfaceAdmit, approval: approvalAdmit },
        bindings: {
          resolve: (route) =>
            route === key ? { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' } : undefined,
          observe() {},
        },
      })
      await runner.start()
      await runner.activate(key, { chatId: 'chat-1', accountId: 'account', chatType: 'group' })
      const surfaceRef = adapter.sent.find((s) => s.msg.blocks[0]?.kind === 'surface')!.ref
      const approvalRef = adapter.sent.find((s) => s.msg.blocks[0]?.kind === 'approval')!.ref

      const session = runner.cache.current(key)!
      const origProject = session.projectUI.bind(session)
      let markFlush!: () => void
      let releaseFlush!: () => void
      const flushEntered = new Promise<void>((resolve) => {
        markFlush = resolve
      })
      let held = false
      session.projectUI = async (cursor, options) => {
        if (!held) {
          held = true
          markFlush()
          await new Promise<void>((resolve) => {
            releaseFlush = resolve
          })
        }
        return origProject(cursor, options)
      }

      if (actionCase === 'surface') {
        const handling = runner.handleInteraction(
          cardEvent('surface:q:submit', 'ev-auth-surf', surfaceRef.messageId),
          [key],
        )
        await flushEntered
        reportState?.({ status: 'auth-expired', code: 'token-revoked' })
        releaseFlush()
        expect(await handling).toBe(false)
      } else {
        // Emit through receive() so a false return from handleInteraction also proves approval.handleAction is blocked.
        adapter.emit(
          cardEvent('appr:sess-1/appr-parked-auth/1:allow_once', 'ev-auth-appr', approvalRef.messageId),
        )
        await flushEntered
        reportState?.({ status: 'auth-expired', code: 'token-revoked' })
        releaseFlush()
        await new Promise((resolve) => setTimeout(resolve, 40))
      }

      expect(surfaceAdmit).not.toHaveBeenCalled()
      expect(approvalAdmit).not.toHaveBeenCalled()
      expect(client.calls.filter((call) => call.method === 'approval.decide')).toHaveLength(0)
      await runner.stop()
    }

    // E2: createSlotActionValidator() suspended in session.projectUI() -> auth-expired blocks ext.ui.response.
    {
      const client = createFakeClient()
      const callSpy = vi.fn(async () => ({ seq: 1 }))
      Object.assign(client, { call: callSpy as unknown as Client['call'] })
      let reportState: NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']> | undefined
      const adapter = new FakeChannel()
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        reportState = options.onStateChange
        return origConnect(options)
      }
      client.setTimeline('sess-1', {
        sessionId: 'sess-1',
        upto: 1,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [
          {
            kind: 'slot',
            id: 'slot-node-auth',
            seq: 1,
            fill: {
              slot: 'tool.card.inline',
              extId: 'ext',
              requestSeq: 7,
              payload: { title: 'Panel', body: 'Body', actions: [{ id: 'export', label: 'Export' }] },
            },
          } as never,
        ],
      })
      const runner = createRunner({
        adapter,
        cfg: config,
        secrets: {},
        client,
        log: logger(),
        bindings: {
          resolve: (route) =>
            route === key ? { sessionId: 'sess-1', afterSeq: 0, mode: 'sync' } : undefined,
          observe() {},
        },
      })
      await runner.start()
      await runner.activate(key, { chatId: 'chat-1', accountId: 'account', chatType: 'group' })
      const slotRef = adapter.sent.find((s) => s.msg.blocks[0]?.kind === 'card')!.ref

      const session = runner.cache.current(key)!
      const origProject = session.projectUI.bind(session)
      let markSlot!: () => void
      let releaseSlot!: () => void
      const slotEntered = new Promise<void>((resolve) => {
        markSlot = resolve
      })
      let held = false
      session.projectUI = async (cursor, options) => {
        if (!held) {
          held = true
          markSlot()
          await new Promise<void>((resolve) => {
            releaseSlot = resolve
          })
        }
        return origProject(cursor, options)
      }

      adapter.emit(cardEvent('slot:7:export', 'ev-auth-slot', slotRef.messageId))
      await slotEntered
      reportState?.({ status: 'auth-expired', code: 'token-revoked' })
      releaseSlot()
      await new Promise((resolve) => setTimeout(resolve, 40))

      expect(callSpy).not.toHaveBeenCalled()
      await runner.stop()
    }
  })
})
