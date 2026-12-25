import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChannelInstance, ChannelProvider, ProfileManagedInit } from '@agnes/extension-api'
import { afterEach, expect, it, vi } from 'vitest'
import { type CardBlock, sessionKeyFor } from '../src/adapter.js'
import { ChannelBindings, chatTargetId } from '../src/bindings.js'
import { channelBindingSnapshot, startChannelBridge } from '../src/bridge.js'
import { createTargetRouter } from '../src/targets.js'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '../testkit/index.js'
import { groupMessage } from './bridge-fixture.js'
import { memoryTargets } from './memory-targets.js'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agh-channel-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const abort = new AbortController()
  const stored = new Map<string, import('@agnes/protocol').JsonValue>()
  let shutdown: Parameters<ProfileManagedInit['onShutdown']>[0] | undefined
  const init = {
    store: {
      scan: ({ prefix, limit, cursor }: { prefix: string; limit: number; cursor?: string }) => {
        const rows = [...stored]
          .filter(([key]) => key.startsWith(prefix) && (!cursor || key > cursor))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => ({ key, value }))
        return {
          rows: rows.slice(0, limit),
          ...(rows.length > limit ? { nextCursor: rows[limit - 1]!.key } : {}),
        }
      },
      delete: (key: string) => stored.delete(key),
      transaction: <T>(work: () => T) => work(),
      get: (key: string) => stored.get(key),
      set: (key: string, value: import('@agnes/protocol').JsonValue) =>
        stored.set(key, structuredClone(value)),
    },
    signal: abort.signal,
    config: { instances: [] },
    assertCurrent: vi.fn(),
    ready: vi.fn(),
    onShutdown: (fn: typeof shutdown) => {
      shutdown = fn
    },
  } as unknown as ProfileManagedInit
  const adapters: FakeChannel[] = [],
    clients: ReturnType<typeof createFakeClient>[] = []
  const provider: ChannelProvider = {
    id: 'fake',
    version: '1.0.0',
    manifest: FAKE_MANIFEST,
    create() {
      const a = new FakeChannel()
      adapters.push(a)
      return a
    },
  }
  const options = {
    owner: 'plugin/example',
    stateDirectory: join(root, 'state'),
    resolveSecret: vi.fn((_ref: string) => 'synthetic-secret'),
    createClient: vi.fn((_config: import('../src/runner/config.js').RunnerConfig) => {
      const client = createFakeClient()
      clients.push(client)
      return client
    }),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }
  const instance: ChannelInstance = {
    id: 'first',
    workspace: root,
    agent: '@example/agent#main',
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
  }
  return {
    root,
    abort,
    init,
    options,
    instance,
    provider,
    adapters,
    clients,
    stop: async () => {
      await shutdown?.('disable')
    },
  }
}

it('owns two isolated instances, reuses inbound/outbound routing and stops them on retirement', async () => {
  const f = await fixture()
  Object.assign(f.init, {
    config: { instances: [f.instance, { ...f.instance, id: 'second', agent: 'default' }] } as never,
  })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  expect(f.init.ready).toHaveBeenCalled()
  expect(f.options.createClient).toHaveBeenCalledWith(
    expect.objectContaining({ launchAgent: '@example/agent#main' }),
    expect.any(String),
  )
  expect(f.options.createClient).toHaveBeenCalledWith(
    expect.objectContaining({ agent: 'default' }),
    expect.any(String),
  )
  expect(f.options.createClient.mock.calls[1]?.[0]).not.toHaveProperty('launchAgent')
  expect(runtime.status()).toMatchObject({
    provider: 'fake',
    instances: [
      { id: 'first', connection: { channel: 'connected' } },
      { id: 'second', connection: { channel: 'connected' } },
    ],
  })
  const topic = { id: 'same-chat', type: 'thread', threadId: 'topic-1' } as const
  for (const [index, adapter] of f.adapters.entries())
    adapter.emit({
      kind: 'message',
      eventId: 'same-event',
      messageId: 'message',
      accountId: 'account',
      text: '@bot hello',
      attachments: [],
      at: '2026-11-05T00:00:00Z',
      chat: index === 0 ? topic : { id: 'same-chat', type: 'group' },
      sender: { userId: 'user', raw: {} },
      mentions: { bot: true, replyToBot: false, quoteBot: false },
    })
  expect(
    f.clients.every(
      (c) => !c.calls.some((call) => call.method === 'session.new' || call.method === 'followUp'),
    ),
  ).toBe(true)
  const session = { id: 'web-session', workspace: f.root }
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  expect(view.instances).toHaveLength(2)
  const first = view.instances[0]!
  await expect(
    runtime.binding!(
      'bind',
      { instanceId: first.id, targetId: first.targets[0]!.id, expectedVersion: first.version - 1 },
      session,
    ),
  ).rejects.toThrow('changed')
  await expect(
    runtime.binding!(
      'bind',
      { instanceId: first.id, targetId: first.targets[0]!.id, expectedVersion: first.version },
      { id: 'foreign', workspace: join(f.root, 'state') },
    ),
  ).rejects.toThrow('workspace')
  for (const row of view.instances) {
    f.clients[view.instances.indexOf(row)]!.setTimeline(session.id, {
      sessionId: session.id,
      upto: 5,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        { kind: 'assistant', id: 'old', seq: 2, text: 'private-history' },
        { kind: 'user', id: 'old-user', seq: 3, content: [{ type: 'text', text: 'private-user-history' }] },
      ],
    })
    await runtime.binding!(
      'bind',
      { instanceId: row.id, targetId: row.targets[0]!.id, expectedVersion: row.version },
      session,
    )
  }
  for (const [index, adapter] of f.adapters.entries())
    adapter.emit({
      kind: 'message',
      eventId: 'after-binding',
      messageId: 'new-message',
      text: 'new task',
      attachments: [],
      accountId: 'account',
      at: new Date().toISOString(),
      chat: index === 0 ? topic : { id: 'same-chat', type: 'group' },
      sender: { userId: 'user', raw: {} },
      mentions: { bot: true, replyToBot: false, quoteBot: false },
    })
  await vi.waitFor(() =>
    expect(f.clients.every((c) => c.calls.some((call) => call.method === 'followUp'))).toBe(true),
  )
  expect(f.clients.every((c) => !c.calls.some((call) => call.method === 'session.new'))).toBe(true)
  const sessions = [session.id, session.id]
  for (let index = 0; index < 2; index++)
    f.clients[index]!.setTimeline(sessions[index]!, {
      sessionId: sessions[index]!,
      upto: 8,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        { kind: 'assistant', id: 'old', seq: 2, text: 'private-history' },
        {
          kind: 'user',
          id: 'channel-input',
          seq: 6,
          commandId: (
            f.clients[index]!.calls.find((call) => call.method === 'followUp')!.args[1] as {
              commandId: string
            }
          ).commandId,
          content: [{ type: 'text', text: 'new task' }],
        },
        {
          kind: 'user',
          id: 'web-input',
          seq: 7,
          commandId: 'web-input',
          content: [{ type: 'text', text: 'new task' }],
        },
        { kind: 'assistant', id: 'reply', seq: 8, text: 'result' },
      ],
    })
  // Shutdown drains pending output through the same durable runner rather than a new send path.
  await f.stop()
  expect(f.adapters.every((a) => JSON.stringify(a.sent).includes('result'))).toBe(true)
  expect(f.adapters.every((a) => !JSON.stringify(a.sent).includes('private-history'))).toBe(true)
  expect(f.adapters.every((a) => !JSON.stringify(a.sent).includes('private-user-history'))).toBe(true)
  for (const adapter of f.adapters) {
    const messages = adapter.sent
      .flatMap((row) => row.msg.blocks)
      .filter((block) => block.kind === 'text')
      .map((block) => block.markdown)
    expect(messages).toContain('来自 AGH 的用户消息：\n\nnew task')
    expect(messages.filter((text) => text.includes('new task'))).toHaveLength(1)
  }
  expect(f.adapters.every((a) => !a.connected)).toBe(true)
  expect(f.clients.every((c) => c.calls.some((call) => call.method === 'close'))).toBe(true)
  const restarted = await startChannelBridge(f.provider, f.init, f.options)
  expect(f.adapters.slice(2).every((a) => a.connected)).toBe(true)
  const recovered = (await restarted.session!(session)) as {
    instances: { id: string; version: number; bindings: { state: string }[] }[]
  }
  expect(recovered.instances.every((row) => row.bindings[0]?.state === 'active')).toBe(true)
  expect(restarted.sessionAttachments?.(session.id)).toContainEqual(
    expect.objectContaining({
      instanceId: 'first',
      accountId: 'account',
      chatId: topic.id,
      threadId: topic.threadId,
    }),
  )
  f.adapters[2]!.emit({
    kind: 'message',
    eventId: 'restart-message',
    messageId: 'restart-message',
    accountId: 'account',
    text: '@bot continue',
    attachments: [],
    at: new Date().toISOString(),
    chat: topic,
    sender: { userId: 'user', raw: {} },
    mentions: { bot: true, replyToBot: false, quoteBot: false },
  })
  await vi.waitFor(() => expect(f.clients[2]!.calls.some((call) => call.method === 'followUp')).toBe(true))
  const continued = f.clients[2]!.calls.filter((call) => call.method === 'followUp')
  expect(continued.map((call) => call.args[0])).toEqual([[{ type: 'text', text: 'continue' }]])
  await restarted.binding!(
    'unbind',
    { instanceId: 'first', expectedVersion: recovered.instances[0]!.version },
    session,
  )
  expect(await restarted.session!(session)).toMatchObject({
    instances: [
      { id: 'first', bindings: [] },
      { id: 'second', bindings: [{ state: 'active' }] },
    ],
  })
  expect(restarted.status()).toMatchObject({
    instances: [
      { id: 'first', bindings: [] },
      { id: 'second', bindings: [{ sessionId: session.id, state: 'active' }] },
    ],
  })
  await f.stop()
  Object.assign(f.init, { config: { instances: [] } })
  await startChannelBridge(f.provider, f.init, f.options)
  await f.stop()
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const replaced = await startChannelBridge(f.provider, f.init, f.options)
  expect(await replaced.session!(session)).toMatchObject({ instances: [{ bindings: [], targets: [] }] })
})

it('persists an interrupted bind as paused and requires an explicit unbind to reconcile', async () => {
  const f = await fixture()
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  f.adapters[0]!.emit({
    kind: 'message',
    eventId: 'observe',
    messageId: 'observe',
    text: 'hello',
    attachments: [],
    accountId: 'account',
    at: new Date().toISOString(),
    chat: { id: 'chat', type: 'dm' },
    sender: { userId: 'user', raw: {} },
    mentions: { bot: false, replyToBot: false, quoteBot: false },
  })
  const session = { id: 'missing-session', workspace: f.root }
  const view = (await runtime.session!(session)) as {
    instances: { version: number; targets: { id: string }[] }[]
  }
  f.clients[0]!.fireNotFound(session.id)
  await expect(
    runtime.binding!(
      'bind',
      {
        instanceId: 'first',
        expectedVersion: view.instances[0]!.version,
        targetId: view.instances[0]!.targets[0]!.id,
      },
      session,
    ),
  ).rejects.toBeDefined()
  await f.stop()
  const stopped = channelBindingSnapshot(
    f.provider,
    { instances: [f.instance] },
    f.init.store,
    f.options.owner,
  )
  expect(stopped).toMatchObject({
    instances: [
      { connection: null, recovery: true, bindings: [{ sessionId: session.id, state: 'pending' }] },
    ],
  })
  expect(stopped.instances[0]).not.toHaveProperty('targets')
  const recovered = await startChannelBridge(f.provider, f.init, f.options)
  const pending = (await recovered.session!(session)) as { instances: { version: number }[] }
  expect(pending).toMatchObject({ instances: [{ bindings: [{ state: 'pending' }] }] })
  await recovered.binding!(
    'unbind',
    { instanceId: 'first', expectedVersion: pending.instances[0]!.version },
    session,
  )
  expect(await recovered.session!(session)).toMatchObject({ instances: [{ bindings: [] }] })
})

it.each(['raw-secret', 'secret://other/key'])(
  'refuses undeclared or literal credentials before connecting: %s',
  async (ref) => {
    const f = await fixture()
    Object.assign(f.init, {
      config: { instances: [{ ...f.instance, credentialRefs: { unreviewed: ref } }] } as never,
    })
    await expect(startChannelBridge(f.provider, f.init, f.options)).rejects.toThrow(
      'declared secret references',
    )
    expect(f.adapters).toHaveLength(0)
    expect(f.options.resolveSecret).not.toHaveBeenCalled()
  },
)

it('resolves only declared references and refuses SDK or platform revival after abort', async () => {
  const f = await fixture()
  const reports: Array<NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']>> = []
  f.provider = {
    ...f.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: {
        ...FAKE_MANIFEST.credentials,
        required: ['token'],
      },
    },
    create: () => {
      const a = new FakeChannel({ manifest: f.provider.manifest })
      const connect = a.connect.bind(a)
      a.connect = async (options) => {
        await connect(options)
        if (options.onStateChange) reports.push(options.onStateChange)
        options.onStateChange?.({ status: 'reconnecting' })
      }
      f.adapters.push(a)
      return a
    },
  }
  Object.assign(f.init, {
    config: { instances: [{ ...f.instance, credentialRefs: { token: 'secret://channel/token' } }] } as never,
  })
  const targets = observedTargets()
  const runtime = await startChannelBridge(f.provider, f.init, { ...f.options, targets: targets.port })
  cleanups.push(f.stop)
  expect(f.options.resolveSecret).toHaveBeenCalledWith('secret://channel/token')
  f.clients[0]?.emit('closed', { reason: 'eof' })
  reports[0]?.({ status: 'connected' })
  await vi.waitFor(() => expect(reports).toHaveLength(2))
  expect(f.adapters[0]?.connected).toBe(false)
  expect(f.adapters[1]?.connected).toBe(true)
  reports[0]?.({ status: 'connected' })
  f.abort.abort()
  reports[1]?.({ status: 'connected' })
  await f.stop()
  expect(targets.readyAtAttach).toEqual([])
  expect(targets.links.size).toBe(0)
  expect(() => runtime.status()).toThrow()
  expect(f.adapters[0]?.connected).toBe(false)
  expect(f.adapters[1]?.connected).toBe(false)
})

it('does not confirm an uncertain platform shutdown', async () => {
  const f = await fixture()
  Object.assign(f.init, { config: { instances: [f.instance] } as never })
  await startChannelBridge(f.provider, f.init, f.options)
  f.adapters[0]!.disconnect = async () => {
    throw Error('synthetic disconnect failure')
  }
  await expect(f.stop()).rejects.toThrow('shutdown could not be confirmed')
})

it.each(['credentials', 'adapter', 'backend'] as const)(
  'reports only the fixed %s startup phase and closes failed resources',
  async (phase) => {
    const f = await fixture()
    Object.assign(f.init, {
      config: { instances: [{ ...f.instance, credentialRefs: { token: 'secret://generic/token' } }] },
    })
    f.provider = {
      ...f.provider,
      manifest: {
        ...f.provider.manifest,
        credentials: { ...f.provider.manifest.credentials, required: ['token'], optional: [] },
      },
    }
    f.provider.create = () => new FakeChannel({ manifest: f.provider.manifest })
    const fail = () => {
      throw Error('private-token-and-platform-response')
    }
    if (phase === 'credentials') f.options.resolveSecret.mockImplementation(fail)
    if (phase === 'adapter') f.provider.create = fail
    if (phase === 'backend') f.options.createClient.mockImplementation(fail)
    await expect(startChannelBridge(f.provider, f.init, f.options)).rejects.toMatchObject({
      code: `channel-${phase}`,
      message: 'Channel startup failed',
    })
    expect(f.init.ready).not.toHaveBeenCalled()
    await f.stop()
  },
)

const dm = (text: string, over: Record<string, unknown> = {}) =>
  ({
    kind: 'message',
    eventId: `event-${Math.random()}`,
    messageId: 'message-1',
    accountId: 'account',
    text,
    attachments: [],
    at: '2026-11-11T00:00:00Z',
    chat: { id: 'owner-chat', type: 'dm' },
    sender: { userId: 'owner', displayName: 'Owner', raw: {} },
    mentions: { bot: false, replyToBot: false, quoteBot: false },
    ...over,
  }) as import('../src/adapter.js').ChannelEvent

const texts = (adapter: FakeChannel) =>
  adapter.sent
    .flatMap((row) => row.msg.blocks)
    .flatMap((block) => (block.kind === 'text' ? [block.markdown] : []))

it('pairs a direct chat with a code and routes only the paired owner text to the service', async () => {
  const f = await fixture()
  const targets = memoryTargets()
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(f.provider, f.init, {
    ...f.options,
    targets: targets.port,
    targetBackoff: { baseMs: 1, maxMs: 1 },
  })
  cleanups.push(f.stop)
  const adapter = f.adapters[0]!
  const client = f.clients[0]!
  expect(targets.state.retained, 'startup prunes pairings against the current instances').toEqual([
    [{ id: 'first', credentials: expect.stringMatching(/^[a-f0-9]{64}$/) }],
  ])

  adapter.emit(dm('ABCD-EFGX', { chat: { id: 'group-chat', type: 'group' } }))
  adapter.emit(dm('abcd efgh'))
  await vi.waitFor(() => expect(texts(adapter)).toContain('已与「Desk」配对，之后发给我的消息会交给它。'))
  expect(targets.pairings).toHaveLength(1)
  expect(targets.pairings[0]).toMatchObject({ chatId: 'owner-chat', userId: 'owner', accountId: 'account' })

  adapter.emit(dm('ABCD-EFGH', { eventId: 'after-pairing' }))
  adapter.emit(dm('hello desk', { eventId: 'owner-message', quotedMessageId: 'om-quoted' }))
  adapter.emit(dm('not the owner', { eventId: 'stranger', sender: { userId: 'stranger', raw: {} } }))
  await vi.waitFor(() =>
    expect(targets.delivered.map((e) => e.eventId)).toEqual(['after-pairing', 'owner-message']),
  )
  expect(targets.delivered[1]).toEqual({
    kind: 'message',
    origin: 'owner',
    pairingId: targets.pairings[0]!.id,
    instanceId: 'first',
    eventId: 'owner-message',
    messageId: 'message-1',
    at: '2026-11-11T00:00:00Z',
    chat: { id: 'owner-chat', type: 'dm' },
    sender: { userId: 'owner' },
    text: 'hello desk',
    quotedMessageId: 'om-quoted',
  })
  expect(targets.delivered[0], 'no quoted id when the channel reports none').not.toHaveProperty(
    'quotedMessageId',
  )
  expect(client.calls.some((call) => call.method === 'session.new' || call.method === 'followUp')).toBe(false)

  client.claimResults.set('channel-event:fake:account:replayed', false)
  adapter.emit(dm('replayed', { eventId: 'replayed' }))
  targets.state.fail = 3
  adapter.emit(dm('while stopped', { eventId: 'stopped-1' }))
  await vi.waitFor(() =>
    expect(texts(adapter)).toContain('接收这个聊天的插件服务现在没在运行，这条没有收到，请稍后再发。'),
  )
  targets.state.fail = 3
  adapter.emit(dm('still stopped', { eventId: 'stopped-2' }))
  await vi.waitFor(() => expect(targets.state.fail).toBeLessThan(1))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(
    texts(adapter).filter((text) => text.includes('没在运行')),
    'one notice per ten minutes',
  ).toHaveLength(1)
  expect(targets.delivered.map((e) => e.eventId)).not.toContain('replayed')

  const link = targets.links.get('first')!
  expect(link).toMatchObject({
    provider: 'fake',
    textChars: FAKE_MANIFEST.limits.textChars,
    card: true,
    cardBytes: FAKE_MANIFEST.limits.cardBytes,
  })
  expect(link.connected()).toBe(true)
  const card: CardBlock = {
    kind: 'card',
    title: 'Pick',
    body: 'which?',
    actions: [{ id: 'a', label: 'One' }],
  }
  expect(link.rendered(card), 'the fake channel renders cards, so only the body counts').toBe(6)
  expect(link.rendered({ kind: 'text', markdown: '**T**\nbody' })).toBe(10)
  const sent = await link.send(
    { chatId: 'owner-chat', accountId: 'account', chatType: 'dm' },
    { kind: 'text', markdown: 'reminder' },
    'key-1',
  )
  expect(sent.messageId).toBeTruthy()
  expect(adapter.sent.at(-1)).toMatchObject({ target: { chatId: 'owner-chat', deliveryKey: 'key-1' } })
  expect(runtime.status()).toMatchObject({
    instances: [{ id: 'first', pairings: [{ id: targets.pairings[0]!.id }] }],
  })

  adapter.emit(dm('new app', { eventId: 'other-account', accountId: 'other' }))
  await vi.waitFor(() =>
    expect(targets.pairings, 'another platform account drops the pairing').toHaveLength(0),
  )
})

const click = (value: string, over: Record<string, unknown> = {}) =>
  ({
    kind: 'cardAction',
    eventId: `click-${Math.random()}`,
    accountId: 'account',
    at: '2026-11-12T00:00:00Z',
    chat: { id: 'owner-chat', type: 'dm' },
    sender: { userId: 'owner', raw: {} },
    cardBizId: 'm-card',
    value,
    ...over,
  }) as import('../src/adapter.js').ChannelEvent

it('routes the paired owner card clicks to the service and never lets a paired-chat click reach a session', async () => {
  const f = await fixture()
  const targets = memoryTargets()
  Object.assign(f.init, { config: { instances: [f.instance] } })
  await startChannelBridge(f.provider, f.init, { ...f.options, targets: targets.port })
  cleanups.push(f.stop)
  const adapter = f.adapters[0]!
  const client = f.clients[0]!
  adapter.emit(dm('ABCD-EFGH'))
  await vi.waitFor(() => expect(targets.pairings).toHaveLength(1))

  const card = {
    kind: 'card' as const,
    title: 'Pick',
    body: 'which?',
    actions: [{ id: 'pick:1', label: 'One' }],
  }
  await targets.links
    .get('first')!
    .send({ chatId: 'owner-chat', accountId: 'account', chatType: 'dm' }, card, 'card-key')
  expect(adapter.sent.at(-1)).toMatchObject({ target: { deliveryKey: 'card-key' }, msg: { blocks: [card] } })

  adapter.emit(click('appr:#1:allow_once', { eventId: 'stranger', sender: { userId: 'stranger', raw: {} } }))
  adapter.emit(click('pick:1', { eventId: 'too-long', cardBizId: 'm-card', value: 'x'.repeat(513) }))
  adapter.emit(click('pick:1', { eventId: 'empty', value: '' }))
  adapter.emit(click('pick:1', { eventId: 'unpaired-chat', chat: { id: 'other-chat', type: 'dm' } }))
  adapter.emit(click('pick:1', { eventId: 'owner-click' }))
  await vi.waitFor(() => expect(targets.delivered.map((event) => event.eventId)).toContain('owner-click'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(targets.delivered.map((event) => event.eventId)).toEqual(['owner-click'])
  expect(targets.delivered[0]).toEqual({
    kind: 'action',
    origin: 'owner',
    pairingId: targets.pairings[0]!.id,
    instanceId: 'first',
    eventId: 'owner-click',
    at: '2026-11-12T00:00:00Z',
    chat: { id: 'owner-chat', type: 'dm' },
    sender: { userId: 'owner' },
    messageId: 'm-card',
    actionId: 'pick:1',
  })
  expect(
    client.calls.filter((call) => !['initialize', 'apis', 'claim.once'].includes(call.method)),
    'a dropped click in the paired chat never reaches a session or an approval',
  ).toEqual([])

  const router = createTargetRouter({
    targets: targets.port,
    instanceId: 'first',
    credentials: 'fingerprint',
    cfg: {} as never,
    adapter: () => adapter,
    runner: () => undefined,
    bindings: {} as never,
    signal: new AbortController().signal,
  })
  expect(
    router.intercept(click('appr:#1:allow_once', { sender: { userId: 'stranger', raw: {} } })),
    'the router keeps a stranger click in a paired chat away from the session path',
  ).toBe(true)
  expect(router.intercept(click('pick:1', { chat: { id: 'other-chat', type: 'dm' } }))).toBe(false)
})

it('keeps a code-shaped text on the session path without a live code, and refuses pairing a bound chat', async () => {
  const f = await fixture()
  const targets = memoryTargets()
  targets.state.code = undefined
  Object.assign(f.init, { config: { instances: [{ ...f.instance, allowFrom: ['owner'] }] } })
  const runtime = await startChannelBridge(f.provider, f.init, { ...f.options, targets: targets.port })
  cleanups.push(f.stop)
  const adapter = f.adapters[0]!
  const client = f.clients[0]!
  adapter.emit(dm('first contact'))
  const session = { id: 'web-session', workspace: f.root }
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  const row = view.instances[0]!
  client.setTimeline(session.id, {
    sessionId: session.id,
    upto: 1,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })
  await runtime.binding!(
    'bind',
    { instanceId: row.id, targetId: row.targets[0]!.id, expectedVersion: row.version },
    session,
  )
  adapter.emit(dm('ABCD-EFGH', { eventId: 'code-without-live-code' }))
  await vi.waitFor(() => expect(client.calls.some((call) => call.method === 'followUp')).toBe(true))

  targets.state.code = 'WXYZ-2345'
  adapter.emit(dm('WXYZ-2345', { eventId: 'code-on-bound-chat' }))
  await vi.waitFor(() =>
    expect(texts(adapter)).toContain('这个聊天已绑定到一个 AGH 会话，请先在 AGH 里解绑。'),
  )
  expect(targets.pairings).toHaveLength(0)

  adapter.emit(dm('WXYZ-2345', { eventId: 'not-allowed', sender: { userId: 'stranger', raw: {} } }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(targets.state.code, 'allowFrom still filters a pairing attempt').toBe('WXYZ-2345')
})

it('refuses binding a session to a chat paired with a plugin service and marks it unavailable', async () => {
  const f = await fixture()
  const targets = memoryTargets()
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(f.provider, f.init, { ...f.options, targets: targets.port })
  cleanups.push(f.stop)
  const adapter = f.adapters[0]!
  adapter.emit(dm('first contact', { eventId: 'contact' }))
  adapter.emit(dm('ABCD-EFGH'))
  await vi.waitFor(() => expect(targets.pairings).toHaveLength(1))
  const session = { id: 'web-session', workspace: f.root }
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string; unavailable: boolean }[] }[]
  }
  const row = view.instances[0]!
  expect(row.targets[0]).toMatchObject({ id: targets.pairings[0]!.id, unavailable: true })
  await expect(
    runtime.binding!(
      'bind',
      { instanceId: row.id, targetId: row.targets[0]!.id, expectedVersion: row.version },
      session,
    ),
  ).rejects.toThrow('paired with a plugin service')
})

it('reconfigures allowFrom and requireMention in place without reconnecting or wiping bindings', async () => {
  const f = await fixture()
  const second: ChannelInstance = { ...f.instance, id: 'second' }
  Object.assign(f.init, { config: { instances: [f.instance, second] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  expect(f.adapters).toHaveLength(2)
  const [firstAdapter, secondAdapter] = f.adapters as [FakeChannel, FakeChannel]
  const [firstClient] = f.clients as [ReturnType<typeof createFakeClient>]
  const session = { id: 'web-session', workspace: f.root }
  firstClient.setTimeline(session.id, {
    sessionId: session.id,
    upto: 1,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })
  firstAdapter.emit({
    kind: 'message',
    eventId: 'seed-group',
    messageId: 'seed-group',
    accountId: 'account',
    text: '@bot hello',
    attachments: [],
    at: '2026-11-12T00:00:00Z',
    chat: { id: 'team-room', type: 'group' },
    sender: { userId: 'alice', raw: {} },
    mentions: { bot: true, replyToBot: false, quoteBot: false },
  })
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  const firstRow = view.instances[0]!
  await runtime.binding!(
    'bind',
    { instanceId: 'first', targetId: firstRow.targets[0]!.id, expectedVersion: firstRow.version },
    session,
  )

  // With requireMention: true, an unmentioned group message is not routed.
  firstAdapter.emit({
    kind: 'message',
    eventId: 'before-toggle',
    messageId: 'before-toggle',
    accountId: 'account',
    text: 'unmentioned before toggle',
    attachments: [],
    at: '2026-11-12T00:00:01Z',
    chat: { id: 'team-room', type: 'group' },
    sender: { userId: 'alice', raw: {} },
    mentions: { bot: false, replyToBot: false, quoteBot: false },
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(firstClient.calls.some((call) => call.method === 'followUp')).toBe(false)

  // Invalid config rejects before mutating anything.
  await expect(runtime.reconfigure!({ instances: [f.instance, { ...f.instance }] })).rejects.toThrow(
    'Invalid or duplicate channel instance',
  )
  expect(f.adapters).toHaveLength(2)

  // Policy-only reconfigure updates allowFrom and requireMention live without disconnecting either adapter.
  await runtime.reconfigure!({
    instances: [{ ...f.instance, allowFrom: ['alice'], requireMention: false }, second],
  })
  expect(f.adapters).toHaveLength(2)
  expect(firstAdapter.connected).toBe(true)
  expect(secondAdapter.connected).toBe(true)
  expect(await runtime.session!(session)).toMatchObject({
    instances: [
      {
        id: 'first',
        targets: [{ id: firstRow.targets[0]!.id, confirmed: true }],
        bindings: [{ targetId: firstRow.targets[0]!.id, state: 'active' }],
      },
      { id: 'second', bindings: [] },
    ],
  })

  // Stranger is now ignored by allowFrom, while alice's unmentioned group message routes immediately.
  firstAdapter.emit({
    kind: 'message',
    eventId: 'stranger-unmentioned',
    messageId: 'stranger-unmentioned',
    accountId: 'account',
    text: 'stranger text',
    attachments: [],
    at: '2026-11-12T00:00:02Z',
    chat: { id: 'team-room', type: 'group' },
    sender: { userId: 'bob', raw: {} },
    mentions: { bot: false, replyToBot: false, quoteBot: false },
  })
  firstAdapter.emit({
    kind: 'message',
    eventId: 'alice-unmentioned',
    messageId: 'alice-unmentioned',
    accountId: 'account',
    text: 'alice live policy',
    attachments: [],
    at: '2026-11-12T00:00:03Z',
    chat: { id: 'team-room', type: 'group' },
    sender: { userId: 'alice', raw: {} },
    mentions: { bot: false, replyToBot: false, quoteBot: false },
  })
  await vi.waitFor(() =>
    expect(firstClient.calls.filter((call) => call.method === 'followUp')).toHaveLength(1),
  )
  expect(JSON.stringify(firstClient.calls.find((call) => call.method === 'followUp')?.args)).toContain(
    'alice live policy',
  )
})

it('clears bindings only for an instance whose credentials changed and keeps sibling instances intact', async () => {
  const f = await fixture()
  const targets = memoryTargets()
  f.provider = {
    ...f.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { ...FAKE_MANIFEST.credentials, required: ['token'], optional: [] },
    },
    create() {
      const adapter = new FakeChannel({ manifest: f.provider.manifest })
      f.adapters.push(adapter)
      return adapter
    },
  }
  const firstInst: ChannelInstance = { ...f.instance, credentialRefs: { token: 'secret://channel/a' } }
  const secondInst: ChannelInstance = {
    ...f.instance,
    id: 'second',
    credentialRefs: { token: 'secret://channel/b' },
  }
  Object.assign(f.init, { config: { instances: [firstInst, secondInst] } })
  const runtime = await startChannelBridge(f.provider, f.init, { ...f.options, targets: targets.port })
  cleanups.push(f.stop)
  const session = { id: 'web-session', workspace: f.root }
  for (let i = 0; i < 2; i++) {
    f.clients[i]!.setTimeline(session.id, {
      sessionId: session.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    f.adapters[i]!.emit(dm('hello', { eventId: `seed-${i}` }))
  }
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  for (const row of view.instances)
    await runtime.binding!(
      'bind',
      { instanceId: row.id, targetId: row.targets[0]!.id, expectedVersion: row.version },
      session,
    )

  const originalFirst = f.adapters[0]!
  const originalSecond = f.adapters[1]!

  // Rotate credentials on `first` only.
  await runtime.reconfigure!({
    instances: [{ ...firstInst, credentialRefs: { token: 'secret://channel/a-rotated' } }, secondInst],
  })
  expect(originalFirst.connected).toBe(false)
  expect(originalSecond.connected).toBe(true)
  expect(f.adapters).toHaveLength(3)
  expect(f.adapters[2]!.connected).toBe(true)
  expect(f.options.resolveSecret).toHaveBeenCalledWith('secret://channel/a-rotated')
  expect(await runtime.session!(session)).toMatchObject({
    instances: [
      { id: 'first', targets: [], bindings: [] },
      { id: 'second', bindings: [{ state: 'active' }] },
    ],
  })
  expect(targets.state.retained.at(-1)).toEqual([
    { id: 'first', credentials: expect.stringMatching(/^[a-f0-9]{64}$/) },
    { id: 'second', credentials: expect.stringMatching(/^[a-f0-9]{64}$/) },
  ])

  // Remove `first` while keeping `second` untouched.
  const replacedFirst = f.adapters[2]!
  await runtime.reconfigure!({ instances: [secondInst] })
  expect(replacedFirst.connected).toBe(false)
  expect(originalSecond.connected).toBe(true)
  expect(f.adapters).toHaveLength(3)
  expect(await runtime.session!(session)).toMatchObject({
    instances: [{ id: 'second', bindings: [{ state: 'active' }] }],
  })
  const firstStorageKey = createHash('sha256').update(`${f.options.owner}\0first`).digest('hex').slice(0, 32)
  expect(f.init.store.get(`bindings:${firstStorageKey}`)).toBeUndefined()
  expect(f.init.store.get(`bindings:cred:${firstStorageKey}`)).toBeUndefined()
})

it('reads legacy binding keys in read-only snapshots and migrates them to stable keys on start', async () => {
  const f = await fixture()
  const key = createHash('sha256').update(`${f.options.owner}\0${f.instance.id}`).digest('hex').slice(0, 32)
  const legacyFp = createHash('sha256').update(JSON.stringify(f.instance)).digest('hex')
  const legacyKey = `bindings:${key}:${legacyFp}`
  const route = `fake:${key}:@example/agent#main:dm:owner-chat`
  const targetId = createHash('sha256').update(`account\0${route}`).digest('hex').slice(0, 32)
  const legacyState = {
    version: 3,
    targets: [
      {
        id: targetId,
        key: route,
        accountId: 'account',
        chatType: 'dm',
        chatId: 'owner-chat',
        label: 'Owner',
      },
    ],
    bindings: [{ sessionId: 'web-session', targetId, afterSeq: 0, state: 'active' }],
  }
  f.init.store.set(legacyKey, legacyState)

  // Snapshot must read the legacy key without mutating a read-only store.
  const readOnlyStore: typeof f.init.store = {
    get: (k) => f.init.store.get(k),
    scan: (args) => f.init.store.scan(args),
    set: () => {
      throw new Error('read-only store')
    },
    delete: () => {
      throw new Error('read-only store')
    },
    transaction: () => {
      throw new Error('read-only store')
    },
  }
  const beforeStart = channelBindingSnapshot(
    f.provider,
    { instances: [f.instance] },
    readOnlyStore,
    f.options.owner,
  )
  expect(beforeStart).toMatchObject({
    provider: 'fake',
    instances: [
      {
        id: 'first',
        connection: null,
        recovery: true,
        version: 3,
        bindings: [{ sessionId: 'web-session', targetId, label: 'Owner' }],
      },
    ],
  })
  expect(f.init.store.get(legacyKey)).toEqual(legacyState)

  // Starting the bridge migrates the legacy key to stable storage and keeps bindings across non-credential edits.
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  expect(f.init.store.get(legacyKey)).toBeUndefined()
  expect(f.init.store.get(`bindings:${key}`)).toEqual({
    ...legacyState,
    bindings: [{ ...legacyState.bindings[0]!, workspace: await realpath(f.root) }],
  })
  expect(typeof f.init.store.get(`bindings:cred:${key}`)).toBe('string')
  expect(await runtime.session!({ id: 'web-session', workspace: f.root })).toMatchObject({
    instances: [{ id: 'first', bindings: [{ targetId, state: 'active' }] }],
  })

  await f.stop()
  // Restarting after editing allowFrom/requireMention must preserve the migrated bindings.
  Object.assign(f.init, {
    config: { instances: [{ ...f.instance, allowFrom: ['owner'], requireMention: false }] },
  })
  const restarted = await startChannelBridge(f.provider, f.init, f.options)
  expect(await restarted.session!({ id: 'web-session', workspace: f.root })).toMatchObject({
    instances: [{ id: 'first', bindings: [{ targetId, state: 'active' }] }],
  })
  expect(
    channelBindingSnapshot(
      f.provider,
      { instances: [{ ...f.instance, allowFrom: ['owner'], requireMention: false }] },
      readOnlyStore,
      f.options.owner,
    ),
  ).toMatchObject({
    instances: [{ id: 'first', bindings: [{ sessionId: 'web-session', targetId }] }],
  })
})

it('isolates per-instance startup failures on boot and reconfigure without tearing down healthy siblings', async () => {
  const f = await fixture()
  f.provider = {
    ...f.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { ...FAKE_MANIFEST.credentials, required: ['token'], optional: [] },
    },
    create() {
      const adapter = new FakeChannel({ manifest: f.provider.manifest })
      f.adapters.push(adapter)
      return adapter
    },
  }
  f.options.resolveSecret.mockImplementation((ref: string) => {
    if (ref === 'secret://channel/broken') throw new Error('missing-secret-private-detail')
    return 'synthetic-secret'
  })
  const good: ChannelInstance = {
    ...f.instance,
    id: 'good',
    credentialRefs: { token: 'secret://channel/ok' },
  }
  const bad: ChannelInstance = {
    ...f.instance,
    id: 'bad',
    credentialRefs: { token: 'secret://channel/broken' },
  }

  // Boot with one healthy and one failing instance: bridge still starts ready and serves the healthy one.
  Object.assign(f.init, { config: { instances: [good, bad] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  expect(f.init.ready).toHaveBeenCalled()
  expect(f.adapters).toHaveLength(1)
  const goodAdapter = f.adapters[0]!
  expect(goodAdapter.connected).toBe(true)
  expect(runtime.status()).toMatchObject({
    provider: 'fake',
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'bad', connection: null, recovery: true, failed: { code: 'channel-credentials' } },
    ],
  })
  expect(await runtime.session!({ id: 'web-session', workspace: f.root })).toMatchObject({
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'bad', connection: null, recovery: true, failed: { code: 'channel-credentials' } },
    ],
  })

  // Adding another failing instance via reconfigure keeps `good` connected without restarting it.
  const badTwo: ChannelInstance = {
    ...f.instance,
    id: 'bad-two',
    credentialRefs: { token: 'secret://channel/broken' },
  }
  await runtime.reconfigure!({ instances: [good, badTwo] })
  expect(goodAdapter.connected).toBe(true)
  expect(f.adapters).toHaveLength(1)
  expect(runtime.status()).toMatchObject({
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'bad-two', connection: null, recovery: true, failed: { code: 'channel-credentials' } },
    ],
  })

  // Fixing `bad-two` recovers it in place while `good` still never reconnects.
  await runtime.reconfigure!({
    instances: [good, { ...badTwo, credentialRefs: { token: 'secret://channel/fixed' } }],
  })
  expect(goodAdapter.connected).toBe(true)
  expect(f.adapters).toHaveLength(2)
  expect(f.adapters[1]!.connected).toBe(true)
  expect(runtime.status()).toMatchObject({
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'bad-two', connection: { channel: 'connected' } },
    ],
  })

  // Retrying a failed row with UNCHANGED config recovers it once the secret store is fixed, without restarting `good`.
  let flakyBroken = true
  f.options.resolveSecret.mockImplementation((ref: string) => {
    if (ref === 'secret://channel/flaky' && flakyBroken) throw new Error('temporary-outage')
    return 'synthetic-secret'
  })
  const flaky: ChannelInstance = {
    ...f.instance,
    id: 'flaky',
    credentialRefs: { token: 'secret://channel/flaky' },
  }
  await runtime.reconfigure!({ instances: [good, flaky] })
  expect(goodAdapter.connected).toBe(true)
  expect(runtime.status()).toMatchObject({
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'flaky', connection: null, recovery: true, failed: { code: 'channel-credentials' } },
    ],
  })
  flakyBroken = false
  await runtime.reconfigure!({ instances: [good, flaky] })
  expect(goodAdapter.connected).toBe(true)
  expect(f.adapters).toHaveLength(3)
  expect(f.adapters[2]!.connected).toBe(true)
  expect(runtime.status()).toMatchObject({
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'flaky', connection: { channel: 'connected' } },
    ],
  })
  expect((runtime.status() as { instances: Record<string, unknown>[] }).instances[1]).not.toHaveProperty(
    'failed',
  )
})

it('restarts only the edited instance on non-sensitive config change while preserving its bindings and sibling connections', async () => {
  const f = await fixture()
  const configs: unknown[] = []
  f.provider = {
    ...f.provider,
    create({ config }) {
      configs.push(structuredClone(config))
      const adapter = new FakeChannel()
      f.adapters.push(adapter)
      return adapter
    },
  }
  const second: ChannelInstance = { ...f.instance, id: 'second' }
  Object.assign(f.init, { config: { instances: [f.instance, second] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  const session = { id: 'web-session', workspace: f.root }
  f.clients[0]!.setTimeline(session.id, {
    sessionId: session.id,
    upto: 1,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })
  f.adapters[0]!.emit(dm('hello'))
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  await runtime.binding!(
    'bind',
    {
      instanceId: 'first',
      targetId: view.instances[0]!.targets[0]!.id,
      expectedVersion: view.instances[0]!.version,
    },
    session,
  )

  const originalFirst = f.adapters[0]!
  const originalSecond = f.adapters[1]!
  await runtime.reconfigure!({
    instances: [{ ...f.instance, config: { mode: 'polling' } }, second],
  })
  expect(originalFirst.connected).toBe(false)
  expect(originalSecond.connected).toBe(true)
  expect(f.adapters).toHaveLength(3)
  expect(f.adapters[2]!.connected).toBe(true)
  expect(configs.at(-1)).toEqual({ mode: 'polling' })
  expect(await runtime.session!(session)).toMatchObject({
    instances: [
      { id: 'first', bindings: [{ targetId: view.instances[0]!.targets[0]!.id, state: 'active' }] },
      { id: 'second', bindings: [] },
    ],
  })
})

it('preserves bindings on default workspace/agent edits, suspends on allowedWorkspaces exclusion, and wipes only on credentialRefs changes', async () => {
  const f = await fixture()
  const wsA = await mkdtemp(join(tmpdir(), 'agh-channel-wsa-'))
  const wsB = await mkdtemp(join(tmpdir(), 'agh-channel-wsb-'))
  cleanups.push(
    () => rm(wsA, { recursive: true, force: true }),
    () => rm(wsB, { recursive: true, force: true }),
  )
  f.provider = {
    ...f.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { ...FAKE_MANIFEST.credentials, required: ['token'], optional: [] },
    },
    create() {
      const adapter = new FakeChannel({ manifest: f.provider.manifest })
      f.adapters.push(adapter)
      return adapter
    },
  }
  const first: ChannelInstance = {
    id: 'first',
    mode: 'shared',
    allowedWorkspaces: [wsA, wsB],
    workspace: wsA,
    agent: '@example/agent#main',
    credentialRefs: { token: 'secret://channel/first' },
    allowFrom: [],
    requireMention: true,
  }
  const second: ChannelInstance = {
    id: 'second',
    mode: 'shared',
    allowedWorkspaces: [wsA],
    credentialRefs: { token: 'secret://channel/second' },
    allowFrom: [],
    requireMention: true,
  }
  Object.assign(f.init, { config: { instances: [first, second] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  const sessionA = { id: 'web-session-a', workspace: wsA }
  const sessionB = { id: 'web-session-b', workspace: wsB }
  for (let i = 0; i < 2; i++) {
    f.clients[i]!.setTimeline(sessionA.id, {
      sessionId: sessionA.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    f.clients[i]!.setTimeline(sessionB.id, {
      sessionId: sessionB.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    f.adapters[i]!.emit(dm('hello a', { eventId: `seed-a-${i}`, chat: { id: 'chat-a', type: 'dm' } }))
  }
  f.adapters[0]!.emit(dm('hello b', { eventId: 'seed-b', chat: { id: 'chat-b', type: 'dm' } }))
  const viewA = (await runtime.session!(sessionA)) as {
    instances: { id: string; version: number; targets: { id: string; label: string }[] }[]
  }
  await runtime.binding!(
    'bind',
    {
      instanceId: 'first',
      targetId: viewA.instances[0]!.targets[0]!.id,
      expectedVersion: viewA.instances[0]!.version,
    },
    sessionA,
  )
  await runtime.binding!(
    'bind',
    {
      instanceId: 'second',
      targetId: viewA.instances[1]!.targets[0]!.id,
      expectedVersion: viewA.instances[1]!.version,
    },
    sessionA,
  )
  const viewB = (await runtime.session!(sessionB)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  await runtime.binding!(
    'bind',
    {
      instanceId: 'first',
      targetId: viewB.instances[0]!.targets[1]!.id,
      expectedVersion: viewB.instances[0]!.version,
    },
    sessionB,
  )

  // Editing default workspace/agent on `first` must NOT wipe valid explicit bindings or break routing.
  await runtime.reconfigure!({
    instances: [{ ...first, workspace: wsB, agent: 'default' }, second],
  })
  expect(await runtime.session!(sessionA)).toMatchObject({
    instances: [
      { id: 'first', bindings: [{ state: 'active' }] },
      { id: 'second', bindings: [{ state: 'active' }] },
    ],
  })
  f.adapters[0]!.emit(
    dm('after default edit', { eventId: 'after-default-edit', chat: { id: 'chat-a', type: 'dm' } }),
  )
  await vi.waitFor(() => expect(f.clients[0]!.calls.some((call) => call.method === 'followUp')).toBe(true))

  // Narrowing allowedWorkspaces on `first` to [wsB] suspends/blocks sessionA (keeping its existing binding visible with targets: [] for unbind) while hiding `first` from unbound wsA sessions and keeping sessionB + sibling `second` active.
  await runtime.reconfigure!({
    instances: [{ ...first, allowedWorkspaces: [wsB], workspace: wsB, agent: 'default' }, second],
  })
  const viewAfterNarrow = (await runtime.session!(sessionA)) as {
    instances: { id: string; targets: unknown[]; bindings: { state: string }[] }[]
  }
  expect(viewAfterNarrow.instances).toMatchObject([
    { id: 'first', targets: [], bindings: [{ state: 'waiting' }] },
    { id: 'second', bindings: [{ state: 'active' }] },
  ])
  const unboundViewA = (await runtime.session!({ id: 'session-a-unbound', workspace: wsA })) as {
    instances: { id: string }[]
  }
  expect(unboundViewA.instances.map((row) => row.id)).toEqual(['second'])
  await expect(
    runtime.binding!('update', { instanceId: 'first', mode: 'sync', expectedVersion: 0 }, sessionA),
  ).rejects.toThrow('workspace')
  expect(await runtime.session!(sessionB)).toMatchObject({
    instances: [{ id: 'first', bindings: [{ state: 'active' }] }],
  })
  const followUpsBefore = f.clients[0]!.calls.filter((call) => call.method === 'followUp').length
  f.adapters[0]!.emit(
    dm('blocked after narrow', { eventId: 'blocked-narrow', chat: { id: 'chat-a', type: 'dm' } }),
  )
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(f.clients[0]!.calls.filter((call) => call.method === 'followUp')).toHaveLength(followUpsBefore)

  // Rotating credentialRefs on `first` wipes `first` bindings while preserving `second`.
  await runtime.reconfigure!({
    instances: [
      {
        ...first,
        allowedWorkspaces: [wsA, wsB],
        credentialRefs: { token: 'secret://channel/first-rotated' },
      },
      second,
    ],
  })
  expect(await runtime.session!(sessionB)).toMatchObject({
    instances: [{ id: 'first', targets: [], bindings: [] }],
  })
  expect(await runtime.session!(sessionA)).toMatchObject({
    instances: [
      { id: 'first', targets: [], bindings: [] },
      { id: 'second', bindings: [{ state: 'active' }] },
    ],
  })
})

it('propagates unconfirmed shutdown during reconfigure and failed startup and refuses twin start', async () => {
  // Case 1: unconfirmed shutdown when removing an instance during reconfigure.
  const f = await fixture()
  const second: ChannelInstance = { ...f.instance, id: 'second' }
  Object.assign(f.init, { config: { instances: [f.instance, second] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(async () => {
    await f.stop().catch(() => undefined)
  })
  f.adapters[0]!.disconnect = async () => {
    throw new Error('disconnect-hung')
  }
  await expect(runtime.reconfigure!({ instances: [second] })).rejects.toThrow(
    'shutdown could not be confirmed',
  )
  // Subsequent reconfigure refuses twin start.
  await expect(runtime.reconfigure!({ instances: [f.instance, second] })).rejects.toThrow(
    'shutdown could not be confirmed',
  )
  expect(f.adapters).toHaveLength(2)
  // Bridge stop rejects unconfirmed while still disconnecting healthy sibling `second`.
  await expect(f.stop()).rejects.toThrow('shutdown could not be confirmed')
  expect(f.adapters[1]!.connected).toBe(false)

  // Case 2: unconfirmed shutdown during failed startInstanceRow in reconfigure and initial boot.
  const f2 = await fixture()
  let failInitAndDisconnect = false
  f2.provider = {
    ...f2.provider,
    create() {
      const adapter = new FakeChannel()
      if (failInitAndDisconnect) {
        adapter.disconnect = async () => {
          throw new Error('startup-cleanup-unconfirmed')
        }
      }
      f2.adapters.push(adapter)
      return adapter
    },
  }
  f2.options.createClient.mockImplementation(() => {
    const client = createFakeClient()
    if (failInitAndDisconnect) {
      client.initialize = async () => {
        throw new Error('daemon-init-failed')
      }
    }
    f2.clients.push(client)
    return client
  })
  Object.assign(f2.init, { config: { instances: [f2.instance] } })
  const rt2 = await startChannelBridge(f2.provider, f2.init, f2.options)
  cleanups.push(async () => {
    await f2.stop().catch(() => undefined)
  })
  failInitAndDisconnect = true
  await expect(
    rt2.reconfigure!({ instances: [f2.instance, { ...f2.instance, id: 'bad-cleanup' }] }),
  ).rejects.toThrow('shutdown could not be confirmed')
  await expect(rt2.reconfigure!({ instances: [f2.instance] })).rejects.toThrow(
    'shutdown could not be confirmed',
  )
  await expect(f2.stop()).rejects.toThrow('shutdown could not be confirmed')
  expect(f2.adapters[0]!.connected).toBe(false)

  // Case 3: initial boot with [good, bad-cleanup] rejects with unconfirmed shutdown rather than isolating.
  const f3 = await fixture()
  let bootIndex = 0
  f3.provider = {
    ...f3.provider,
    create() {
      const adapter = new FakeChannel()
      if (++bootIndex === 2) {
        adapter.disconnect = async () => {
          throw new Error('boot-cleanup-unconfirmed')
        }
      }
      f3.adapters.push(adapter)
      return adapter
    },
  }
  let clientIndex = 0
  f3.options.createClient.mockImplementation(() => {
    const client = createFakeClient()
    if (++clientIndex === 2) {
      client.initialize = async () => {
        throw new Error('daemon-init-failed')
      }
    }
    f3.clients.push(client)
    return client
  })
  Object.assign(f3.init, { config: { instances: [f3.instance, { ...f3.instance, id: 'second' }] } })
  await expect(startChannelBridge(f3.provider, f3.init, f3.options)).rejects.toThrow(
    'shutdown could not be confirmed',
  )
  expect(f3.init.ready).not.toHaveBeenCalled()
  expect(f3.adapters[0]!.connected).toBe(false)
})

it('drains in-flight binding mutations and cancels target backoff timers when stopping a single instance', async () => {
  // Case 1: in-flight bind raced with serialized remove + re-add must never resurrect bindings.
  const f = await fixture()
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  const session = { id: 'web-session', workspace: f.root }
  f.adapters[0]!.emit(dm('hello'))
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  let releaseAttach!: () => void
  let enteredAttach!: () => void
  const attachGate = new Promise<void>((resolve) => {
    releaseAttach = resolve
  })
  const attachEntered = new Promise<void>((resolve) => {
    enteredAttach = resolve
  })
  const originalAttach = f.clients[0]!.session.attach.bind(f.clients[0]!.session)
  f.clients[0]!.session.attach = async (...args) => {
    enteredAttach()
    await attachGate
    return originalAttach(...args)
  }
  const bindingPromise = runtime.binding!(
    'bind',
    {
      instanceId: 'first',
      targetId: view.instances[0]!.targets[0]!.id,
      expectedVersion: view.instances[0]!.version,
    },
    session,
  )
  await attachEntered
  const remove = runtime.reconfigure!({ instances: [] })
  const readd = runtime.reconfigure!({ instances: [f.instance] })
  releaseAttach()
  await expect(bindingPromise).rejects.toThrow('Channel instance is stopping')
  await Promise.all([remove, readd])
  expect(await runtime.session!(session)).toMatchObject({
    instances: [{ id: 'first', targets: [], bindings: [] }],
  })

  // Case 2: single-instance removal aborts pending target delivery backoff delay immediately and detaches target link.
  const f2 = await fixture()
  const targets = memoryTargets()
  const originalCreate = f2.provider.create
  f2.provider = {
    ...f2.provider,
    create(input) {
      const adapter = originalCreate(input) as FakeChannel
      if ((input.config as { failConnect?: boolean }).failConnect) {
        adapter.connect = async () => {
          throw new Error('synthetic-connect-refused')
        }
      }
      return adapter
    },
  }
  const second: ChannelInstance = { ...f2.instance, id: 'second' }
  Object.assign(f2.init, { config: { instances: [f2.instance, second] } })
  const rt2 = await startChannelBridge(f2.provider, f2.init, {
    ...f2.options,
    targets: targets.port,
    targetBackoff: { baseMs: 60_000, maxMs: 60_000 },
  })
  cleanups.push(f2.stop)
  f2.adapters[0]!.emit(dm('ABCD-EFGH'))
  await vi.waitFor(() => expect(targets.pairings).toHaveLength(1))
  targets.state.fail = 3
  f2.adapters[0]!.emit(dm('triggers long backoff', { eventId: 'long-backoff' }))
  await vi.waitFor(() => expect(targets.state.fail).toBe(2))
  const startedAt = Date.now()
  await rt2.reconfigure!({ instances: [second] })
  expect(Date.now() - startedAt).toBeLessThan(2_000)
  expect(f2.adapters[0]!.connected).toBe(false)
  expect(f2.adapters[1]!.connected).toBe(true)
  expect(targets.links.has('first')).toBe(false)
  expect(targets.links.has('second')).toBe(true)

  // Case 3: newly added instance that fails adapter.connect() leaves no leaked target link while siblings stay linked.
  const failingConnect: ChannelInstance = {
    ...f2.instance,
    id: 'failing-connect',
    config: { failConnect: true },
  }
  await rt2.reconfigure!({ instances: [second, failingConnect] })
  expect(targets.links.has('failing-connect')).toBe(false)
  expect(targets.links.has('second')).toBe(true)
  expect(f2.adapters[1]!.connected).toBe(true)
  expect(rt2.status()).toMatchObject({
    instances: [
      { id: 'second', connection: { channel: 'connected' } },
      { id: 'failing-connect', connection: null, recovery: true, failed: { code: 'channel-platform' } },
    ],
  })
})

it('fails closed in channelBindingSnapshot on missing or mismatched bindings:cred, prunes orphans on boot, and rejects when all instances fail', async () => {
  const f = await fixture()
  const activeKey = createHash('sha256')
    .update(`${f.options.owner}\0${f.instance.id}`)
    .digest('hex')
    .slice(0, 32)
  const orphanKey = createHash('sha256').update(`${f.options.owner}\0removed`).digest('hex').slice(0, 32)
  const route = `fake:${activeKey}:@example/agent#main:dm:owner-chat`
  const targetId = createHash('sha256').update(`account\0${route}`).digest('hex').slice(0, 32)
  const realRoot = await realpath(f.root)
  const savedState = {
    version: 2,
    targets: [
      {
        id: targetId,
        key: route,
        accountId: 'account',
        chatType: 'dm',
        chatId: 'owner-chat',
        label: 'Owner',
      },
    ],
    bindings: [{ sessionId: 'web-session', targetId, afterSeq: 0, state: 'active', workspace: realRoot }],
  }
  f.init.store.set(`bindings:${activeKey}`, savedState)

  // Missing `bindings:cred:<key>` must fail closed in snapshot (never expose unverified bindings).
  expect(
    channelBindingSnapshot(f.provider, { instances: [f.instance] }, f.init.store, f.options.owner),
  ).toMatchObject({
    instances: [{ id: 'first', connection: null, recovery: true, version: 0, bindings: [] }],
  })
  // Mismatched or corrupt `bindings:cred:<key>` must also fail closed in snapshot.
  f.init.store.set(`bindings:cred:${activeKey}`, 'stale-fingerprint')
  expect(
    channelBindingSnapshot(f.provider, { instances: [f.instance] }, f.init.store, f.options.owner),
  ).toMatchObject({
    instances: [{ id: 'first', connection: null, recovery: true, version: 0, bindings: [] }],
  })
  f.init.store.set(`bindings:cred:${activeKey}`, 123 as never)
  expect(
    channelBindingSnapshot(f.provider, { instances: [f.instance] }, f.init.store, f.options.owner),
  ).toMatchObject({
    instances: [{ id: 'first', connection: null, recovery: true, version: 0, bindings: [] }],
  })

  // Seed matching binding scope fingerprint plus orphan & stale legacy keys; startup preserves active and prunes orphans.
  const scopeFp = createHash('sha256').update(JSON.stringify(f.instance.credentialRefs)).digest('hex')
  f.init.store.set(`bindings:cred:${activeKey}`, scopeFp)
  f.init.store.set(`bindings:${orphanKey}`, savedState)
  f.init.store.set(`bindings:cred:${orphanKey}`, scopeFp)
  f.init.store.set(`bindings:${activeKey}:stalelegacyhash`, savedState)
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  expect(f.init.store.get(`bindings:${activeKey}`)).toEqual(savedState)
  expect(f.init.store.get(`bindings:cred:${activeKey}`)).toBe(scopeFp)
  expect(f.init.store.get(`bindings:${orphanKey}`)).toBeUndefined()
  expect(f.init.store.get(`bindings:cred:${orphanKey}`)).toBeUndefined()
  expect(f.init.store.get(`bindings:${activeKey}:stalelegacyhash`)).toBeUndefined()
  expect(await runtime.session!({ id: 'web-session', workspace: f.root })).toMatchObject({
    instances: [{ id: 'first', bindings: [{ targetId, state: 'active' }] }],
  })

  // Multi-instance all-fail initial boot rejects with `channel-<stage>` and does not call `init.ready()`.
  const f2 = await fixture()
  f2.provider = {
    ...f2.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { ...FAKE_MANIFEST.credentials, required: ['token'], optional: [] },
    },
    create: () => new FakeChannel({ manifest: f2.provider.manifest }),
  }
  f2.options.resolveSecret.mockImplementation(() => {
    throw new Error('all-secrets-missing')
  })
  Object.assign(f2.init, {
    config: {
      instances: [
        { ...f2.instance, id: 'one', credentialRefs: { token: 'secret://channel/a' } },
        { ...f2.instance, id: 'two', credentialRefs: { token: 'secret://channel/b' } },
      ],
    },
  })
  await expect(startChannelBridge(f2.provider, f2.init, f2.options)).rejects.toMatchObject({
    code: 'channel-credentials',
    message: 'Channel startup failed',
  })
  expect(f2.init.ready).not.toHaveBeenCalled()
})

it('serves status() and session() for healthy siblings while a single instance disconnect is in flight during reconfigure', async () => {
  const f = await fixture()
  const second: ChannelInstance = { ...f.instance, id: 'second' }
  Object.assign(f.init, { config: { instances: [f.instance, second] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  let enteredDisconnect!: () => void
  let releaseDisconnect!: () => void
  const disconnectEntered = new Promise<void>((resolve) => {
    enteredDisconnect = resolve
  })
  const disconnectGate = new Promise<void>((resolve) => {
    releaseDisconnect = resolve
  })
  const originalDisconnect = f.adapters[0]!.disconnect.bind(f.adapters[0]!)
  f.adapters[0]!.disconnect = async () => {
    enteredDisconnect()
    await disconnectGate
    await originalDisconnect()
  }

  const removing = runtime.reconfigure!({ instances: [second] })
  await disconnectEntered
  // While `first` is stopping, status() and session() must still succeed for healthy `second`.
  expect(runtime.status()).toMatchObject({
    provider: 'fake',
    instances: [{ id: 'second', connection: { channel: 'connected' } }],
  })
  expect(await runtime.session!({ id: 'web-session', workspace: f.root })).toMatchObject({
    instances: [{ id: 'second', connection: { channel: 'connected' } }],
  })
  await expect(
    runtime.binding!(
      'unbind',
      { instanceId: 'first', expectedVersion: 0 },
      { id: 'web-session', workspace: f.root },
    ),
  ).rejects.toThrow('Channel workspace differs from session')

  releaseDisconnect()
  await removing
  expect(f.adapters[0]!.connected).toBe(false)
  expect(f.adapters[1]!.connected).toBe(true)
})

it('registers onShutdown before config validation so invalid configs settle cleanly instead of poisoning shutdown-unconfirmed', async () => {
  for (const invalidInstances of [
    [{ id: 'dup' }, { id: 'dup' }],
    [{ id: 'rel', workspace: 'relative/path' }],
    [{ id: 'badcred', credentialRefs: { unreviewed: 'secret://other/key' } }],
  ]) {
    const f = await fixture()
    let registeredShutdown: Parameters<ProfileManagedInit['onShutdown']>[0] | undefined
    const registerShutdown = vi.fn((fn: Parameters<ProfileManagedInit['onShutdown']>[0]) => {
      registeredShutdown = fn
    })
    Object.assign(f.init, {
      onShutdown: registerShutdown,
      config: {
        instances: invalidInstances.map((override) => ({ ...f.instance, ...override })),
      },
    })
    await expect(startChannelBridge(f.provider, f.init, f.options)).rejects.toThrow()
    expect(registerShutdown).toHaveBeenCalledTimes(1)
    expect(await registeredShutdown?.('exit')).toEqual({ state: 'settled' })
  }
})

it('does not sniff error messages containing shutdown-unconfirmed or leak secrets during reconfigure or boot', async () => {
  const f = await fixture()
  f.provider = {
    ...f.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { ...FAKE_MANIFEST.credentials, required: ['token'], optional: [] },
    },
    create: () => {
      const adapter = new FakeChannel({ manifest: f.provider.manifest })
      f.adapters.push(adapter)
      return adapter
    },
  }
  f.options.resolveSecret.mockImplementation((ref: string) => {
    if (ref === 'secret://channel/poison') throw new Error('shutdown-unconfirmed token=secret-canary-xyz')
    return 'synthetic-secret'
  })
  const good: ChannelInstance = {
    ...f.instance,
    id: 'good',
    credentialRefs: { token: 'secret://channel/ok' },
  }
  const poison: ChannelInstance = {
    ...f.instance,
    id: 'poison',
    credentialRefs: { token: 'secret://channel/poison' },
  }
  Object.assign(f.init, { config: { instances: [good] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)

  // Must isolate without leaking secret-canary-xyz or poisoning unconfirmed shutdown state.
  await runtime.reconfigure!({ instances: [good, poison] })
  const status = runtime.status()
  expect(JSON.stringify(status)).not.toContain('secret-canary-xyz')
  expect(status).toMatchObject({
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'poison', connection: null, recovery: true, failed: { code: 'channel-credentials' } },
    ],
  })
  // Subsequent reconfigure succeeds cleanly (unconfirmed state was NOT poisoned).
  await runtime.reconfigure!({
    instances: [good, { ...poison, credentialRefs: { token: 'secret://channel/fixed' } }],
  })
  expect(runtime.status()).toMatchObject({
    instances: [
      { id: 'good', connection: { channel: 'connected' } },
      { id: 'poison', connection: { channel: 'connected' } },
    ],
  })

  // On all-fail initial boot, error is sanitized to fixed `Channel startup failed` without leaking the secret.
  const f2 = await fixture()
  f2.provider = {
    ...f2.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { ...FAKE_MANIFEST.credentials, required: ['token'], optional: [] },
    },
    create: () => new FakeChannel({ manifest: f2.provider.manifest }),
  }
  f2.options.resolveSecret.mockImplementation(() => {
    throw new Error('shutdown-unconfirmed token=secret-canary-xyz')
  })
  Object.assign(f2.init, { config: { instances: [poison] } })
  const bootError = await startChannelBridge(f2.provider, f2.init, f2.options).catch(
    (error: unknown) => error,
  )
  expect(bootError).toMatchObject({ code: 'channel-credentials', message: 'Channel startup failed' })
  expect(String(bootError)).not.toContain('secret-canary-xyz')
})

it('canonicalizes credentialRefs key order so reordered keys preserve bindings across restart and snapshots', async () => {
  const f = await fixture()
  f.provider = {
    ...f.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { ...FAKE_MANIFEST.credentials, required: ['appId', 'appSecret'], optional: [] },
    },
    create: () => {
      const adapter = new FakeChannel({ manifest: f.provider.manifest })
      f.adapters.push(adapter)
      return adapter
    },
  }
  const initialInstance: ChannelInstance = {
    ...f.instance,
    credentialRefs: { appId: 'secret://channel/id', appSecret: 'secret://channel/secret' },
  }
  const reorderedInstance: ChannelInstance = {
    ...f.instance,
    credentialRefs: { appSecret: 'secret://channel/secret', appId: 'secret://channel/id' },
    config: { mode: 'polling' },
  }
  Object.assign(f.init, { config: { instances: [initialInstance] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  const session = { id: 'web-session', workspace: f.root }
  f.clients[0]!.setTimeline(session.id, {
    sessionId: session.id,
    upto: 1,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })
  f.adapters[0]!.emit(dm('hello'))
  const view = (await runtime.session!(session)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  const targetId = view.instances[0]!.targets[0]!.id
  await runtime.binding!(
    'bind',
    { instanceId: 'first', targetId, expectedVersion: view.instances[0]!.version },
    session,
  )

  // Non-sensitive config restart with reordered credentialRefs keys preserves bindings.
  await runtime.reconfigure!({ instances: [reorderedInstance] })
  expect(await runtime.session!(session)).toMatchObject({
    instances: [{ id: 'first', bindings: [{ targetId, state: 'active' }] }],
  })
  // Read-only channelBindingSnapshot with reordered keys also preserves the binding.
  expect(
    channelBindingSnapshot(f.provider, { instances: [reorderedInstance] }, f.init.store, f.options.owner),
  ).toMatchObject({
    instances: [{ id: 'first', bindings: [{ sessionId: session.id, targetId }] }],
  })
})

it('supports a shared connection without fixed workspace/agent across allowedWorkspaces and hides dedicated instances', async () => {
  const f = await fixture()
  const wsA = await mkdtemp(join(tmpdir(), 'agh-shared-a-'))
  const wsB = await mkdtemp(join(tmpdir(), 'agh-shared-b-'))
  const wsC = await mkdtemp(join(tmpdir(), 'agh-shared-c-'))
  cleanups.push(
    () => rm(wsA, { recursive: true, force: true }),
    () => rm(wsB, { recursive: true, force: true }),
    () => rm(wsC, { recursive: true, force: true }),
  )
  const shared: ChannelInstance = {
    id: 'shared-hub',
    label: 'Team Bot',
    mode: 'shared',
    allowedWorkspaces: [wsA, wsB],
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
  }
  const openShared: ChannelInstance = {
    id: 'open-hub',
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
  }
  const dedicated: ChannelInstance = {
    id: 'dedicated-bot',
    mode: 'dedicated',
    workspace: wsA,
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
  }
  Object.assign(f.init, { config: { instances: [shared, openShared, dedicated] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)

  const adapter = f.adapters[0]!
  const client = f.clients[0]!
  adapter.emit(dm('hello t1', { eventId: 'e-t1', chat: { id: 'chat-1', type: 'dm' } }))
  adapter.emit(dm('hello t2', { eventId: 'e-t2', chat: { id: 'chat-2', type: 'dm' } }))

  const s1 = { id: 'session-1', workspace: wsA }
  const s2 = { id: 'session-2', workspace: wsB }
  const s3 = { id: 'session-3', workspace: wsC }
  for (const s of [s1, s2, s3]) {
    client.setTimeline(s.id, {
      sessionId: s.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
  }

  const viewA = (await runtime.session!(s1)) as {
    instances: { id: string; label?: string; version: number; targets: { id: string }[] }[]
  }
  expect(viewA.instances.map((row) => row.id)).toEqual(['shared-hub', 'open-hub'])
  expect(viewA.instances[0]?.label).toBe('Team Bot')

  const viewC = (await runtime.session!(s3)) as { instances: { id: string }[] }
  expect(viewC.instances.map((row) => row.id)).toEqual(['open-hub'])

  // Bind T1 -> S1 (wsA) and T2 -> S2 (wsB) on the SAME shared instance, reject S3 (wsC) and dedicated.
  const t1 = viewA.instances[0]!.targets[0]!.id
  const t2 = viewA.instances[0]!.targets[1]!.id
  await runtime.binding!(
    'bind',
    { instanceId: 'shared-hub', targetId: t1, expectedVersion: viewA.instances[0]!.version },
    s1,
  )
  const viewB = (await runtime.session!(s2)) as { instances: { id: string; version: number }[] }
  await runtime.binding!(
    'bind',
    { instanceId: 'shared-hub', targetId: t2, expectedVersion: viewB.instances[0]!.version },
    s2,
  )
  await expect(
    runtime.binding!(
      'bind',
      { instanceId: 'shared-hub', targetId: t1, expectedVersion: viewB.instances[0]!.version + 1 },
      s3,
    ),
  ).rejects.toThrow('workspace')
  await expect(
    runtime.binding!('bind', { instanceId: 'dedicated-bot', targetId: t1, expectedVersion: 0 }, s1),
  ).rejects.toThrow('workspace')

  expect(runtime.status()).toMatchObject({
    instances: [
      {
        id: 'shared-hub',
        label: 'Team Bot',
        bindings: [
          { sessionId: 'session-1', targetId: t1, mode: 'sync', verbosity: 'concise', state: 'active' },
          { sessionId: 'session-2', targetId: t2, mode: 'sync', verbosity: 'concise', state: 'active' },
        ],
      },
      { id: 'open-hub', bindings: [] },
      { id: 'dedicated-bot', bindings: [] },
    ],
  })
})

it('enforces notify-approve and context-only modes and re-samples afterSeq on mode escalation via update', async () => {
  const f = await fixture()
  const approvalCalls: unknown[] = []
  const interactions: NonNullable<import('../src/bridge-instance.js').ChannelBridgeOptions['interactions']> =
    {
      surface: async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
      approval: async (params, cred) => {
        approvalCalls.push({ params, cred })
        return { seq: 2, revision: 2, commandId: params.commandId, digest: '0'.repeat(64) }
      },
    }
  const shared: ChannelInstance = {
    id: 'hub',
    mode: 'shared',
    credentialRefs: {},
    allowFrom: ['owner'],
    requireMention: true,
  }
  Object.assign(f.init, { config: { instances: [shared] } })
  const runtime = await startChannelBridge(f.provider, f.init, { ...f.options, interactions })
  cleanups.push(f.stop)
  const adapter = f.adapters[0]!
  const client = f.clients[0]!
  const session = { id: 'sess-modes', workspace: f.root }
  client.setTimeline(session.id, {
    sessionId: session.id,
    upto: 1,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })
  adapter.emit(dm('hello', { eventId: 'seed-mode' }))
  const view = (await runtime.session!(session)) as {
    instances: { version: number; targets: { id: string }[] }[]
  }
  const targetId = view.instances[0]!.targets[0]!.id

  // Bind in context-only mode: no outbound mirroring and no inbound text injection.
  const boundCo = (await runtime.binding!(
    'bind',
    {
      instanceId: 'hub',
      targetId,
      mode: 'context-only',
      expectedVersion: view.instances[0]!.version,
    },
    session,
  )) as { version: number; bindings: { mode: string; state: string }[] }
  expect(boundCo.bindings).toMatchObject([{ mode: 'context-only', state: 'active' }])

  // Private local turn happens while in context-only mode (seq 2-3).
  client.setTimeline(session.id, {
    sessionId: session.id,
    upto: 3,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [
      {
        kind: 'user',
        id: 'priv-u',
        seq: 2,
        commandId: 'web-priv',
        content: [{ type: 'text', text: 'private local question' }],
      },
      { kind: 'assistant', id: 'priv-a', seq: 3, text: 'private local secret answer' },
    ],
  })
  adapter.emit(dm('ignored in context-only', { eventId: 'co-msg' }))
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(adapter.sent).toHaveLength(0)
  expect(client.calls.some((call) => call.method === 'followUp')).toBe(false)

  // Escalate context-only -> notify-approve: must re-sample afterSeq (3) so prior private turns NEVER leak!
  const escalatedNa = (await runtime.binding!(
    'update',
    {
      instanceId: 'hub',
      targetId,
      mode: 'notify-approve',
      expectedVersion: boundCo.version,
    },
    session,
  )) as { version: number; bindings: { mode: string; state: string }[] }
  expect(escalatedNa.bindings).toMatchObject([{ mode: 'notify-approve', state: 'active' }])
  expect(JSON.stringify(adapter.sent)).not.toContain('private local')

  // New turn in notify-approve: user echo & tool suppressed, approval + final reply forwarded; plain chat dropped, cardAction accepted.
  client.setTimeline(session.id, {
    sessionId: session.id,
    upto: 7,
    generation: 1,
    opState: null,
    turns: [
      {
        id: 'turn:2',
        turn: 2,
        startSeq: 4,
        endSeq: 7,
        startedAt: '2026-11-12T00:00:00.000Z',
        status: 'completed',
        finalAssistantId: 'na-a',
        nodeIds: ['na-u', 'na-t', 'na-ap', 'na-a'],
        usage: {
          totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          reasoningComplete: true,
          billingComplete: true,
          calls: [],
        },
        inherited: false,
        forkable: true,
      },
    ],
    nodes: [
      {
        kind: 'user',
        id: 'priv-u',
        seq: 2,
        commandId: 'web-priv',
        content: [{ type: 'text', text: 'private local question' }],
      },
      { kind: 'assistant', id: 'priv-a', seq: 3, text: 'private local secret answer' },
      {
        kind: 'user',
        id: 'na-u',
        seq: 4,
        commandId: 'web-na',
        content: [{ type: 'text', text: 'web prompt in notify-approve' }],
      },
      {
        kind: 'tool',
        id: 'na-t',
        seq: 5,
        toolUseId: 'tu1',
        name: 'shell',
        status: 'completed',
        summary: 'ran shell',
      },
      {
        kind: 'approval',
        id: 'na-ap',
        seq: 6,
        state: 'pending',
        summary: 'approve release',
        risk: 'destructive',
        options: ['allow_once', 'reject_once'],
        decisionRef: { sessionId: session.id, id: 'ap-release', revision: 1 },
      },
      { kind: 'assistant', id: 'na-a', seq: 7, text: 'Release ready for review.' },
    ],
  })
  client.pushEvent(session.id, {
    seq: 7,
    ts: '2026-11-12T00:00:00.000Z',
    id: 'ev-7',
    type: 'turn/end',
    data: {},
    actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'principal',
    trust: 'trusted',
    _meta: { promptTurnId: '1', eventSequence: 7, generation: 1, lane: 'main', phase: 'event' },
  } as never)
  await vi.waitFor(() => expect(adapter.sent).toHaveLength(2), { timeout: 3_000 })
  expect(JSON.stringify(adapter.sent)).toContain('approve release')
  expect(JSON.stringify(adapter.sent)).toContain('Release ready for review.')
  expect(JSON.stringify(adapter.sent)).not.toContain('private local')
  expect(JSON.stringify(adapter.sent)).not.toContain('web prompt in notify-approve')
  expect(JSON.stringify(adapter.sent)).not.toContain('shell')

  adapter.emit(dm('plain chat ignored in notify-approve', { eventId: 'na-plain' }))
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(client.calls.some((call) => call.method === 'followUp')).toBe(false)

  const approvalCardRef = adapter.sent.find((row) =>
    row.msg.blocks.some((block) => block.kind === 'approval'),
  )!.ref
  adapter.emit(
    click(`appr:${session.id}/ap-release/1:allow_once`, {
      eventId: 'na-approve-click',
      cardBizId: approvalCardRef.messageId,
    }),
  )
  await vi.waitFor(() => expect(approvalCalls).toHaveLength(1))

  // Escalate notify-approve -> sync: re-samples afterSeq (7) so seq 4 (web prompt in notify-approve) is NOT backfilled!
  adapter.sent.length = 0
  const escalatedSync = (await runtime.binding!(
    'update',
    {
      instanceId: 'hub',
      targetId,
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: escalatedNa.version,
    },
    session,
  )) as { version: number; bindings: { mode: string; verbosity: string }[] }
  expect(escalatedSync.bindings).toMatchObject([{ mode: 'sync', verbosity: 'concise' }])
  expect(adapter.sent).toHaveLength(0)

  // Now ordinary inbound chat text works in sync mode, and new assistant reply is forwarded.
  adapter.emit(dm('now in sync mode', { eventId: 'sync-msg' }))
  await vi.waitFor(() => expect(client.calls.some((call) => call.method === 'followUp')).toBe(true))

  // Downgrade sync -> context-only detaches outbound cleanly.
  const downgraded = (await runtime.binding!(
    'update',
    {
      instanceId: 'hub',
      targetId,
      mode: 'context-only',
      expectedVersion: escalatedSync.version,
    },
    session,
  )) as { bindings: { mode: string; state: string }[] }
  expect(downgraded.bindings).toMatchObject([{ mode: 'context-only', state: 'active' }])
  const followUpsBefore = client.calls.filter((call) => call.method === 'followUp').length
  adapter.emit(dm('ignored after downgrade', { eventId: 'co-after-downgrade' }))
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(followUpsBefore)

  // Restarting the bridge preserves context-only without attaching outbound or routing inbound text.
  await f.stop()
  const restarted = await startChannelBridge(f.provider, f.init, { ...f.options, interactions })
  expect(await restarted.session!(session)).toMatchObject({
    instances: [{ id: 'hub', bindings: [{ mode: 'context-only', state: 'active' }] }],
  })
  expect(f.adapters[1]!.sent).toHaveLength(0)
  f.adapters[1]!.emit(dm('ignored after restart', { eventId: 'co-after-restart' }))
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(f.clients[1]!.calls.some((call) => call.method === 'followUp')).toBe(false)
})

it('binds a verified direct chat before its first message using the adapter route', async () => {
  const f = await fixture()
  const manifest = {
    ...FAKE_MANIFEST,
    auth: { modes: ['qr' as const], default: 'qr' as const, credentialKeys: [], sessionBinding: true },
  }
  let incomplete = true
  let directChat = 'raw-user'
  f.provider = {
    ...f.provider,
    manifest,
    async startAuth() {
      throw new Error('Authentication is already complete')
    },
    credentialAccountKey: () => 'test-key',
    create() {
      const adapter = new FakeChannel({ manifest })
      adapter.capabilities = () => ({ ...manifest.capabilities, read: { chats: true } })
      const normalize = adapter.toSession.bind(adapter)
      adapter.toSession = (event, context) => {
        const intent = normalize(event, context)
        return (
          intent && {
            ...intent,
            sessionKey: sessionKeyFor({
              ...context,
              channel: manifest.id,
              chat: { id: 'opaque-route', type: 'dm' },
            }),
          }
        )
      }
      Object.assign(adapter, {
        accountId: 'account',
        async listChats() {
          return {
            chats: [{ id: directChat, routeId: 'opaque-route', chatType: 'dm' }],
            ...(incomplete ? { cursor: 'incomplete-page' } : {}),
          }
        },
      })
      f.adapters.push(adapter)
      return adapter
    },
  }
  Object.assign(f.init, {
    config: {
      instances: [{ id: 'qr', mode: 'shared', credentialRefs: {}, allowFrom: [], requireMention: false }],
    },
  })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  const session = { id: 'session-a', workspace: f.root }
  expect(await runtime.verifiedDirectTarget!('qr', 'account', session)).toBeUndefined()
  incomplete = false
  expect(await runtime.verifiedDirectTarget!('qr', 'wrong-account', session)).toBeUndefined()
  const target = await runtime.verifiedDirectTarget!('qr', 'account', session)
  expect(target).toMatchObject({ state: 'available' })
  if (!target) throw new Error('Expected a verified target')
  expect(await runtime.verifiedDirectBinding?.('qr', target.targetId, session)).toBe(false)
  const input = {
    instanceId: 'qr',
    targetId: target.targetId,
    expectedVersion: target.version,
    requireReady: true as const,
  }
  const firstMessage = {
    messageId: 'verified-message',
    chatId: 'raw-user',
    userId: 'owner',
    content: [{ type: 'text' as const, text: 'pairing message' }],
  }
  await expect(
    runtime.binding!(
      'bind',
      { ...input, firstMessage: { ...firstMessage, chatId: 'different-user' } },
      session,
    ),
  ).rejects.toThrow('does not match the verified direct chat')
  const attached = await f.clients[0]!.session.attach(session.id)
  const followUp = attached.followUp.bind(attached)
  vi.spyOn(attached, 'followUp').mockImplementationOnce(async (...args) => {
    await followUp(...args)
    throw new Error('lost acknowledgement')
  })
  await runtime.binding!('bind', { ...input, firstMessage }, session)
  const submitted = f.clients[0]!.calls.find((call) => call.method === 'followUp')
  expect(submitted?.args).toEqual([firstMessage.content, { commandId: expect.stringMatching(/^channel:/) }])
  await f.stop()
  const restarted = await startChannelBridge(f.provider, f.init, f.options)
  const retries = f.clients[1]!.calls.filter((call) => call.method === 'followUp')
  expect(retries.map((call) => call.args)).toEqual([submitted?.args])
  expect(await restarted.verifiedDirectBinding?.('qr', target.targetId, session)).toBe(true)
  expect(f.clients[1]!.calls.filter((call) => call.method === 'followUp')).toEqual(retries)
  expect(await restarted.verifiedDirectTarget!('qr', 'account', session)).toMatchObject({ state: 'bound' })
  expect(await restarted.verifiedDirectBinding?.('qr', target.targetId, session)).toBe(true)
  expect(
    await restarted.verifiedDirectBinding?.('qr', target.targetId, { ...session, id: 'session-b' }),
  ).toBe(false)
  expect(
    await restarted.verifiedDirectTarget!('qr', 'account', { ...session, id: 'session-b' }),
  ).toMatchObject({ state: 'conflict' })
  expect(restarted.sessionAttachments!(session.id)).toMatchObject([{ chatId: 'raw-user' }])
  directChat = 'different-user'
  expect(await restarted.verifiedDirectBinding?.('qr', target.targetId, session)).toBe(false)
  f.adapters[1]!.emit(dm('other chat', { chat: { id: directChat, type: 'dm' }, accountId: 'account' }))
  directChat = 'raw-user'
  f.adapters[1]!.emit(dm('first message', { chat: { id: 'raw-user', type: 'dm' }, accountId: 'account' }))
  await vi.waitFor(() => {
    expect(f.clients[1]!.calls.findLast((call) => call.method === 'followUp')?.args[0]).toEqual([
      { type: 'text', text: 'first message' },
    ])
  })
  expect(
    f.clients[1]!.calls.filter((call) => call.method === 'session.attach').map((call) => call.args[0]),
  ).toContain(session.id)
  expect(f.clients[1]!.calls.some((call) => call.method === 'session.new')).toBe(false)
})

it('discovers real chat names via adapter.listChats(), preserves them on observe(), and degrades cleanly on error', async () => {
  const f = await fixture()
  let shouldFail = false
  let designTypeKnown = false
  const listChats = vi.fn(async (opts: { cursor?: string }) => {
    if (shouldFail) throw new Error('platform-read-outage')
    if (!opts.cursor) {
      return {
        chats: [
          { id: 'group-eng', name: 'Engineering' },
          { id: 'group-ops', name: 'Operations', chatType: 'group' as const },
        ],
        cursor: 'page-2',
      }
    }
    return { chats: [{ id: 'design-dm', name: 'Design', ...(designTypeKnown ? { chatType: 'dm' } : {}) }] }
  })
  f.provider = {
    ...f.provider,
    create() {
      const adapter = new FakeChannel()
      adapter.capabilities = () => ({ ...FAKE_MANIFEST.capabilities, read: { chats: true } })
      Object.assign(adapter, { listChats })
      f.adapters.push(adapter)
      return adapter
    },
  }
  const shared: ChannelInstance = {
    id: 'discover',
    mode: 'shared',
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
  }
  Object.assign(f.init, { config: { instances: [shared] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  const session = { id: 'sess-discover', workspace: f.root }

  const view1 = (await runtime.session!(session)) as {
    instances: { version: number; targets: { id: string; label: string; confirmed: boolean }[] }[]
  }
  expect(listChats).toHaveBeenCalledTimes(2)
  expect(view1.instances[0]!.targets).toMatchObject([
    { label: 'Engineering', confirmed: false },
    { label: 'Operations', confirmed: true },
    { label: 'Design', confirmed: false },
  ])

  // Repeated session() with identical chats must NOT bump binding version.
  const view2 = (await runtime.session!(session)) as { instances: { version: number }[] }
  expect(view2.instances[0]!.version).toBe(view1.instances[0]!.version)
  await expect(
    runtime.binding!(
      'bind',
      {
        instanceId: shared.id,
        targetId: view1.instances[0]!.targets[2]!.id,
        expectedVersion: view1.instances[0]!.version,
      },
      session,
    ),
  ).rejects.toThrow('has not been confirmed')
  designTypeKnown = true
  const typed = (await runtime.session!(session)) as typeof view1
  expect(typed.instances[0]!.targets.filter((target) => target.label === 'Design')).toEqual([
    expect.objectContaining({ confirmed: true, chatType: 'dm' }),
  ])

  // Live group message on `group-eng` must preserve the real group name 'Engineering' rather than overwriting with 'group-eng'.
  f.adapters[0]!.emit({
    kind: 'message',
    eventId: 'eng-live',
    messageId: 'eng-live',
    accountId: 'real-account',
    text: '@bot status',
    attachments: [],
    at: '2026-11-12T00:00:00Z',
    chat: { id: 'group-eng', type: 'group' },
    sender: { userId: 'alice', raw: {} },
    mentions: { bot: true, replyToBot: false, quoteBot: false },
  })
  f.adapters[0]!.emit(
    dm('hello', {
      eventId: 'design-live',
      chat: { id: 'design-dm', type: 'dm' },
      accountId: 'real-account',
    }),
  )
  // Graceful degradation when listChats() throws.
  shouldFail = true
  const view3 = (await runtime.session!(session)) as {
    instances: { targets: { label: string; confirmed: boolean; chatType?: string }[] }[]
  }
  expect(view3.instances[0]!.targets).toMatchObject([
    { label: 'Operations', confirmed: true, chatType: 'group' },
    { confirmed: true, chatType: 'dm' },
    { label: 'Engineering', confirmed: true, chatType: 'group' },
  ])
})

it('validates unboundPolicy auto-create fail-closed and runs guide/auto-create policies through the bridge', async () => {
  // Missing allowFrom, workspace, or agent must fail validation before connecting.
  for (const invalid of [
    { allowFrom: [], workspace: '/tmp', agent: 'default' },
    { allowFrom: ['owner'], workspace: undefined, agent: 'default' },
    { allowFrom: ['owner'], workspace: '/tmp', agent: undefined },
  ]) {
    const f = await fixture()
    Object.assign(f.init, {
      config: {
        instances: [
          {
            id: 'bad-auto',
            mode: 'shared',
            unboundPolicy: 'auto-create',
            credentialRefs: {},
            requireMention: true,
            ...invalid,
          },
        ],
      },
    })
    await expect(startChannelBridge(f.provider, f.init, f.options)).rejects.toThrow()
    expect(f.adapters).toHaveLength(0)
  }

  // Valid guide + auto-create instances running side by side.
  const f = await fixture()
  const guideInst: ChannelInstance = {
    id: 'guide-bot',
    mode: 'shared',
    unboundPolicy: 'guide',
    credentialRefs: {},
    allowFrom: ['owner'],
    requireMention: true,
  }
  const autoInst: ChannelInstance = {
    id: 'auto-bot',
    mode: 'shared',
    unboundPolicy: 'auto-create',
    workspace: f.root,
    agent: '@example/agent#main',
    credentialRefs: {},
    allowFrom: ['owner'],
    requireMention: true,
  }
  Object.assign(f.init, { config: { instances: [guideInst, autoInst] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)

  // Guide sends one notice per chat (rate-limited on second message).
  f.adapters[0]!.emit(dm('hi unbound', { eventId: 'guide-1' }))
  await vi.waitFor(() => expect(f.adapters[0]!.sent).toHaveLength(1))
  f.adapters[0]!.emit(dm('hi again', { eventId: 'guide-2' }))
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(f.adapters[0]!.sent).toHaveLength(1)

  // Auto-create creates a session in f.root with launchAgent, registers an active sync binding, and delivers the message.
  f.adapters[1]!.emit(dm('start fresh task', { eventId: 'auto-1' }))
  await vi.waitFor(() => expect(f.clients[1]!.calls.some((call) => call.method === 'followUp')).toBe(true))
  const newCall = f.clients[1]!.calls.find((call) => call.method === 'session.new')
  expect(newCall?.args[0]).toMatchObject({ agent: '@example/agent#main' })
  expect(runtime.status()).toMatchObject({
    instances: [
      { id: 'guide-bot', bindings: [] },
      { id: 'auto-bot', bindings: [{ mode: 'sync', verbosity: 'concise', state: 'active' }] },
    ],
  })
})

function observedTargets() {
  const targets = memoryTargets()
  const readyAtAttach: boolean[] = []
  const attach = targets.port.attach
  targets.port.attach = (id, link) => {
    readyAtAttach.push(link.connected())
    return attach(id, link)
  }
  return { ...targets, readyAtAttach }
}

it('persists bounded per-instance checkpoints across supervised restarts, enforces caps & retirement fences, and cleans up on credential rotation or deletion', async () => {
  const f = await fixture()
  const targets = observedTargets()
  const checkpointsByAdapter: Array<import('../src/adapter.js').ChannelCheckpointPort | undefined> = []
  const manifestWithCred = {
    ...FAKE_MANIFEST,
    credentials: { ...FAKE_MANIFEST.credentials, optional: ['botToken'] },
  }
  f.provider = {
    ...f.provider,
    manifest: manifestWithCred,
    create() {
      const adapter = new FakeChannel({ manifest: manifestWithCred })
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        checkpointsByAdapter.push(options.checkpoint)
        await origConnect(options)
      }
      f.adapters.push(adapter)
      return adapter
    },
  }
  const instA: ChannelInstance = {
    ...f.instance,
    id: 'inst-a',
    credentialRefs: { botToken: 'secret://chan/token-a' },
  }
  const instB: ChannelInstance = {
    ...f.instance,
    id: 'inst-b',
    credentialRefs: { botToken: 'secret://chan/token-b' },
  }
  Object.assign(f.init, { config: { instances: [instA, instB] } })
  const runtime = await startChannelBridge(f.provider, f.init, { ...f.options, targets: targets.port })
  cleanups.push(f.stop)
  const firstLink = targets.links.get(instA.id)
  expect(firstLink?.connected()).toBe(true)

  const cpA1 = checkpointsByAdapter[0]
  const cpB1 = checkpointsByAdapter[1]
  expect(cpA1).toBeDefined()
  expect(cpB1).toBeDefined()

  // Initial read is undefined; writing persists and isolates across instances.
  expect(await cpA1!.get()).toBeUndefined()
  await cpA1!.set({ cursor: 'abc', seq: 42 })
  expect(await cpA1!.get()).toEqual({ cursor: 'abc', seq: 42 })
  expect(await cpB1!.get()).toBeUndefined()

  // Reject payloads > 64 KiB (including UTF-8 multi-byte) and nesting depth > 8 without corrupting stored checkpoint.
  await expect(cpA1!.set({ blob: 'x'.repeat(65_537) })).rejects.toThrow(/65536|size|byte/i)
  await expect(cpA1!.set({ blob: '中'.repeat(22_000) })).rejects.toThrow(/65536|size|byte/i)
  // Shared-reference DAG amplification DoS: must reject immediately before JSON.stringify materializes ~400MB.
  const dagLeaf = 'x'.repeat(100_000)
  const dagL1 = Array.from({ length: 16 }, () => dagLeaf)
  const dagL2 = Array.from({ length: 16 }, () => dagL1)
  const dagL3 = Array.from({ length: 16 }, () => dagL2)
  await expect(cpA1!.set(dagL3)).rejects.toThrow(/65536|size|byte/i)
  const smallDagLeaf = 'y'.repeat(1_000)
  const smallDagL1 = Array.from({ length: 16 }, () => smallDagLeaf)
  const smallDagL2 = Array.from({ length: 16 }, () => smallDagL1)
  const smallDagL3 = Array.from({ length: 16 }, () => smallDagL2)
  await expect(cpA1!.set(smallDagL3)).rejects.toThrow(/65536|size|byte/i)
  let visitedAfterLimit = false
  const shortCircuitTrap = [
    'x'.repeat(100_000),
    {
      get afterLimit() {
        visitedAfterLimit = true
        return 'should-not-run'
      },
    },
  ]
  await expect(cpA1!.set(shortCircuitTrap as never)).rejects.toThrow(/65536|size|byte/i)
  expect(visitedAfterLimit).toBe(false)
  const nest = (levels: number): import('@agnes/protocol').JsonValue => {
    let cur: import('@agnes/protocol').JsonValue = 1
    for (let i = 0; i < levels; i++) cur = { n: cur }
    return cur
  }
  await expect(cpA1!.set(nest(9))).rejects.toThrow(/depth/i)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  await expect(cpA1!.set(cyclic as never)).rejects.toThrow()
  await expect(cpA1!.set({ bad: undefined } as never)).rejects.toThrow()
  // TOCTOU getter bypass: validateCheckpointPayload must evaluate each property once on a fresh clone.
  let getterReads = 0
  const toctouPayload: Record<string, unknown> = {}
  Object.defineProperty(toctouPayload, 'cursor', {
    enumerable: true,
    get() {
      getterReads++
      return getterReads === 1 ? 'ok' : nest(100)
    },
  })
  await cpA1!.set(toctouPayload as never)
  expect(getterReads).toBe(1)
  expect(await cpA1!.get()).toEqual({ cursor: 'ok' })
  await cpA1!.set({ cursor: 'abc', seq: 42 })
  expect(await cpA1!.get()).toEqual({ cursor: 'abc', seq: 42 })

  // Depth === 8 is allowed, then restore cursor payload for restart check.
  await cpA1!.set(nest(8))
  expect(await cpA1!.get()).toEqual(nest(8))
  await cpA1!.set({ cursor: 'abc', seq: 42 })

  // Supervised restart of inst-a (SDK client terminal close) preserves checkpoint and fences old adapter handle.
  f.clients[0]!.emit('closed', { reason: 'eof' })
  await vi.waitFor(() => expect(targets.readyAtAttach).toHaveLength(3))
  expect(targets.readyAtAttach).toEqual([true, true, true])
  expect(firstLink?.connected()).toBe(false)
  expect(targets.links.get(instA.id)?.connected()).toBe(true)
  expect(checkpointsByAdapter).toHaveLength(3)
  const cpA2 = checkpointsByAdapter[2]!
  expect(await cpA2.get()).toEqual({ cursor: 'abc', seq: 42 })
  await expect(cpA1!.set({ stale: true })).rejects.toThrow()
  await expect(cpA1!.clear()).rejects.toThrow()

  // Write a checkpoint for inst-b too so we can test deletion cleanup.
  await cpB1!.set({ cursor: 'b-cursor' })

  // Credential rotation on inst-a deletes its checkpoint, and deleting inst-b removes inst-b's checkpoint and fences cpB1.
  await runtime.reconfigure!({
    instances: [{ ...instA, credentialRefs: { botToken: 'secret://chan/token-a-rotated' } }],
  })
  await vi.waitFor(() => expect(checkpointsByAdapter).toHaveLength(4))
  const cpA3 = checkpointsByAdapter[3]!
  expect(await cpA3.get()).toBeUndefined()
  await expect(cpA2.set({ retired: true })).rejects.toThrow()
  await expect(cpB1!.set({ retired: true })).rejects.toThrow()
  await expect(cpB1!.clear()).rejects.toThrow()
  expect(f.init.store.scan({ prefix: 'checkpoint:', limit: 50 }).rows).toEqual([])

  // Clear works while live, and writes after bridge stop throw.
  await cpA3.set({ cursor: 'live' })
  expect(await cpA3.get()).toEqual({ cursor: 'live' })
  await cpA3.clear()
  expect(await cpA3.get()).toBeUndefined()
  await cpA3.set({ cursor: 'before-stop' })
  await f.stop()
  await expect(cpA3.get()).rejects.toThrow()
  await expect(cpA3.set({ cursor: 'after-stop' })).rejects.toThrow()
  await expect(cpA3.clear()).rejects.toThrow()

  // Restarting bridge with the instance removed prunes orphaned checkpoint:* entries.
  Object.assign(f.init, { config: { instances: [] } })
  const pruned = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  expect(pruned.status()).toMatchObject({ instances: [] })
  expect(f.init.store.scan({ prefix: 'checkpoint:', limit: 50 }).rows).toEqual([])
})

it('propagates live onStateChange to runner status, ChannelTargets, and BundledAppChannelLink and halts supervisor retries on auth-expired', async () => {
  const f = await fixture()
  const targets = observedTargets()
  const connecting = Promise.withResolvers<void>()
  const finishConnect = Promise.withResolvers<void>()
  const subLinks = new Map<string, import('../src/builtin-subscriptions.js').ChannelSubscriptionLink>()
  const subscriptionsPort: import('../src/builtin-subscriptions.js').ChannelSubscriptionsPort = {
    attach(instanceId, link) {
      subLinks.set(instanceId, link)
      return () => {
        if (subLinks.get(instanceId) === link) subLinks.delete(instanceId)
      }
    },
    claimedInstance: () => false,
    claimed: () => false,
    deliver: () => {},
  }
  const stateHandlers: Array<NonNullable<import('../src/adapter.js').ConnectOptions['onStateChange']>> = []
  let connectCount = 0
  f.provider = {
    ...f.provider,
    create() {
      const adapter = new FakeChannel()
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        connectCount++
        if (options.onStateChange) stateHandlers.push(options.onStateChange)
        await origConnect(options)
        if (connectCount === 1) {
          options.onStateChange?.({ status: 'connected' })
          connecting.resolve()
          await finishConnect.promise
          options.onStateChange?.({ status: 'reconnecting' })
        } else {
          f.clients.at(-1)?.emit('connectionStateChanged', 'reconnecting')
        }
      }
      f.adapters.push(adapter)
      return adapter
    },
  }
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const starting = startChannelBridge(f.provider, f.init, {
    ...f.options,
    targets: targets.port,
    subscriptions: subscriptionsPort,
  })
  await connecting.promise
  const publishedDuringStart = targets.links.has('first')
  finishConnect.resolve()
  const runtime = await starting
  cleanups.push(f.stop)
  expect(publishedDuringStart).toBe(false)
  expect(runtime.status()).toMatchObject({ instances: [{ connection: { channel: 'reconnecting' } }] })
  const subLink = subLinks.get('first')!
  const report = stateHandlers[0]!
  expect(report).toBeDefined()
  report({ status: 'disconnected' })
  expect(targets.readyAtAttach).toEqual([])
  report({ status: 'connected' })
  expect(targets.readyAtAttach).toEqual([true])
  const targetLink = targets.links.get('first')
  if (!targetLink) throw new Error('Missing connected target')
  expect(targetLink.connected()).toBe(true)
  expect(subLink.connected()).toBe(true)

  // Reconnecting immediately updates status, sets reasonCode, and flips both connected() checks to false.
  report({ status: 'reconnecting', code: 'ws-drop' })
  expect(runtime.status()).toMatchObject({
    instances: [{ id: 'first', connection: { channel: 'reconnecting', reasonCode: 'ws-drop' } }],
  })
  expect(targetLink.connected()).toBe(false)
  expect(subLink.connected()).toBe(false)

  // Recovering to connected restores connected() to true and clears reasonCode.
  report({ status: 'connected' })
  expect(targets.links.get('first')).toBe(targetLink)
  expect(targets.readyAtAttach).toEqual([true])
  expect(targetLink.connected()).toBe(true)
  expect(subLink.connected()).toBe(true)

  // Auth-expired flips connected() to false, rejects outbound sends, and halts supervisor reconnect even if client closes.
  report({ status: 'auth-expired', code: 'token-revoked' })
  expect(runtime.status()).toMatchObject({
    instances: [{ id: 'first', connection: { channel: 'auth-expired', reasonCode: 'token-revoked' } }],
  })
  expect(targetLink.connected()).toBe(false)
  expect(subLink.connected()).toBe(false)
  await expect(
    targetLink.send(
      { chatId: 'owner-chat', accountId: 'account', chatType: 'dm' },
      { kind: 'text', markdown: 'hi' },
      'k-expired',
    ),
  ).rejects.toThrow(/auth/i)
  await expect(
    subLink.send(
      { chatId: 'group-a', deliveryKey: 'k-sub-expired' },
      { blocks: [{ kind: 'text', markdown: 'hi' }] },
    ),
  ).rejects.toThrow(/auth/i)
  expect(f.adapters[0]!.sent).toHaveLength(0)

  // Closing the SDK client must NOT trigger supervised reconnect while in auth-expired.
  f.clients[0]!.emit('closed', { reason: 'eof' })
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(connectCount).toBe(1)
  expect(runtime.status()).toMatchObject({
    instances: [{ id: 'first', connection: { channel: 'auth-expired', reasonCode: 'token-revoked' } }],
  })

  // Reconfiguring the instance cleanly recovers and starts a fresh adapter.
  await runtime.reconfigure!({ instances: [f.instance] })
  expect(connectCount).toBe(2)
  expect(runtime.status()).toMatchObject({
    instances: [{ id: 'first', connection: { channel: 'connected', daemon: 'reconnecting' } }],
  })
  expect(targets.links.has('first')).toBe(false)
  f.clients[1]?.emit('connectionStateChanged', 'connected')
  expect(targets.links.get('first')?.connected()).toBe(true)
  expect(subLinks.get('first')!.connected()).toBe(true)
  const replacement = targets.links.get('first')
  report({ status: 'connected' })
  expect(targets.links.get('first')).toBe(replacement)
  expect(targets.readyAtAttach).toEqual([true, true])
  await f.stop()
  stateHandlers[1]?.({ status: 'connected' })
  expect(targets.links.size).toBe(0)
  expect(targets.readyAtAttach).toEqual([true, true])
})

it('wires ChannelBridgeOptions.readArtifact into managed instance outbound delivery', async () => {
  const f = await fixture()
  const shaOk = 'e'.repeat(64)
  const shaDenied = 'f'.repeat(64)
  const okBytes = new Uint8Array([1, 2, 3, 4])
  const readArtifact = vi.fn(async (sessionId: string, sha256: string) => {
    if (sessionId === 'sess-bridge-art' && sha256 === shaOk) {
      return { name: '/tmp/private/out.png', mime: 'image/png', bytes: okBytes }
    }
    return null
  })
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(f.provider, f.init, {
    ...f.options,
    readArtifact,
  })
  cleanups.push(f.stop)
  const adapter = f.adapters[0]!
  const client = f.clients[0]!
  const session = { id: 'sess-bridge-art', workspace: f.root }
  client.setTimeline(session.id, {
    sessionId: session.id,
    upto: 0,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })
  adapter.emit(dm('seed', { eventId: 'seed-art' }))
  const view = (await runtime.session!(session)) as {
    instances: { version: number; targets: { id: string }[] }[]
  }
  await runtime.binding!(
    'bind',
    {
      instanceId: 'first',
      targetId: view.instances[0]!.targets[0]!.id,
      expectedVersion: view.instances[0]!.version,
    },
    session,
  )
  client.setTimeline(session.id, {
    sessionId: session.id,
    upto: 3,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [
      {
        kind: 'artifact',
        id: 'art-ok',
        seq: 1,
        name: 'out.png',
        ref: { sha256: shaOk, size: okBytes.byteLength, mime: 'image/png' },
      },
      {
        kind: 'artifact',
        id: 'art-denied',
        seq: 2,
        name: 'other.pdf',
        ref: { sha256: shaDenied, size: 12, mime: 'application/pdf' },
      },
      { kind: 'assistant', id: 'a-art', seq: 3, text: 'Done!' },
    ],
  })
  client.pushEvent(session.id, {
    seq: 3,
    ts: '2026-09-12T00:00:00.000Z',
    id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z03',
    type: 'turn/end',
    data: { reason: 'completed', lastAssistantSeq: 3 },
    actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
    _meta: { promptTurnId: '1', eventSequence: 3, generation: 1, lane: 'main', phase: 'event' },
  })
  await vi.waitFor(() => expect(adapter.sent).toHaveLength(3), { timeout: 5_000 })
  expect(adapter.sent[0]?.msg.blocks).toEqual([
    { kind: 'file', name: 'out.png', mime: 'image/png', bytes: okBytes },
  ])
  expect(adapter.sent[1]?.msg.blocks).toEqual([{ kind: 'text', markdown: 'other.pdf (请在 AGH 中查看)' }])
  expect(adapter.sent[2]?.msg.blocks).toEqual([{ kind: 'text', markdown: 'Done!' }])
  expect(readArtifact).toHaveBeenCalledWith('sess-bridge-art', shaOk, {
    maxBytes: 20 * 1024 * 1024,
    signal: expect.any(AbortSignal),
  })
  expect(readArtifact).toHaveBeenCalledWith('sess-bridge-art', shaDenied, {
    maxBytes: 20 * 1024 * 1024,
    signal: expect.any(AbortSignal),
  })
})

it('persists per-binding capabilities (fail-closed), exposes adapterCapabilities and sessionAttachments, delivers deterministic deliveryKey posts, and suppresses echo loops', async () => {
  const f = await fixture()
  const historyEvents: import('../src/adapter.js').MessageEvent[] = [
    {
      kind: 'message',
      eventId: 'h-1',
      messageId: 'hist-1',
      accountId: 'acct',
      text: 'earlier chat line',
      attachments: [],
      at: '2026-12-03T09:00:00.000Z',
      chat: { id: 'dm-user-1', type: 'dm' },
      sender: { userId: 'user-1', displayName: 'Alice', raw: {} },
      mentions: { bot: false, replyToBot: false, quoteBot: false },
    },
  ]
  const listHistory = vi.fn(async () => ({ events: historyEvents }))
  const provider: ChannelProvider = {
    ...f.provider,
    create() {
      const a = new FakeChannel()
      const baseCaps = a.capabilities.bind(a)
      a.capabilities = () => ({ ...baseCaps(), read: { history: true, members: true } })
      Object.assign(a, {
        listHistory,
        listMembers: async () => ({ members: [{ userId: 'user-1', displayName: 'Alice' }] }),
      })
      f.adapters.push(a)
      return a
    },
  }
  Object.assign(f.init, { config: { instances: [f.instance] } })
  const runtime = await startChannelBridge(provider, f.init, f.options)
  cleanups.push(f.stop)
  const adapter = f.adapters[0]!
  const client = f.clients[0]!
  const session = { id: 'sess-caps', workspace: f.root }
  client.setTimeline(session.id, {
    sessionId: session.id,
    upto: 0,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })

  // Seed target via inbound DM message
  adapter.emit(dm('seed-caps', { eventId: 'seed-caps-1', chat: { id: 'dm-user-1', type: 'dm' } }))
  const view1 = (await runtime.session!(session)) as {
    instances: Array<{
      id: string
      version: number
      adapterCapabilities?: {
        read?: { history?: boolean; threads?: boolean; members?: boolean }
        send?: boolean
      }
      targets: Array<{ id: string }>
      bindings: Array<{ targetId: string; capabilities?: { readHistory: boolean; postMessage: boolean } }>
    }>
  }
  expect(view1.instances[0]?.adapterCapabilities).toMatchObject({
    read: { history: true, threads: false, members: true },
    send: true,
  })
  const targetId = view1.instances[0]!.targets[0]!.id

  // Bind in context-only mode without explicit capabilities -> defaults fail-closed to false/false
  const bound = (await runtime.binding!(
    'bind',
    {
      instanceId: 'first',
      targetId,
      mode: 'context-only',
      expectedVersion: view1.instances[0]!.version,
    },
    session,
  )) as {
    version: number
    bindings: Array<{ capabilities?: { readHistory: boolean; postMessage: boolean } }>
  }
  expect(bound.bindings[0]?.capabilities).toEqual({ readHistory: false, postMessage: false })
  expect(runtime.sessionAttachments?.(session.id)?.[0]?.capabilities).toEqual({
    readHistory: false,
    postMessage: false,
  })

  // Enable readHistory and postMessage via update
  const updated = (await runtime.binding!(
    'update',
    {
      instanceId: 'first',
      targetId,
      capabilities: { readHistory: true, postMessage: true },
      expectedVersion: bound.version,
    },
    session,
  )) as {
    version: number
    bindings: Array<{ capabilities?: { readHistory: boolean; postMessage: boolean } }>
  }
  expect(updated.bindings[0]?.capabilities).toEqual({ readHistory: true, postMessage: true })

  const attachments = runtime.sessionAttachments?.(session.id) ?? []
  expect(attachments).toHaveLength(1)
  expect(attachments[0]!.chatId).toBe('dm-user-1')
  expect(attachments[0]!.capabilities).toEqual({ readHistory: true, postMessage: true })
  expect(runtime.sessionAttachments?.('other-session')).toEqual([])

  // Read via attachment.reads()
  const readRes = await attachments[0]!.reads().listHistory!('dm-user-1', {
    start: '2026-12-03T00:00:00.000Z',
    end: '2026-12-03T23:59:59.000Z',
  })
  expect(readRes.events).toHaveLength(1)

  // Switch binding to sync mode so inbound messages WOULD trigger turns if not echo-suppressed
  const synced = (await runtime.binding!(
    'update',
    {
      instanceId: 'first',
      targetId,
      mode: 'sync',
      expectedVersion: updated.version,
    },
    session,
  )) as { version: number }
  const syncedAttachment = runtime.sessionAttachments?.(session.id)?.[0]
  if (!syncedAttachment) throw new Error('expected synced attachment')
  expect(syncedAttachment.capabilities).toEqual({ readHistory: true, postMessage: true })

  // Post via attachment.post() with deterministic deliveryKey
  const sentRef = await syncedAttachment.post('Agent update from tool', 'tool:det-key-42')
  expect(adapter.sent.at(-1)?.target.deliveryKey).toBe('tool:det-key-42')
  expect(adapter.sent.at(-1)?.msg.blocks).toEqual([{ kind: 'text', markdown: 'Agent update from tool' }])

  // Platform echoes back the sent message WITHOUT sender.kind = 'bot' -> MUST be suppressed (zero inbound prompt)
  const inboundCount = () =>
    client.calls.filter((call) => call.method === 'followUp' || call.method === 'steer').length
  const promptsBefore = inboundCount()
  adapter.emit(
    dm('Agent update from tool', {
      eventId: 'echo-ev-1',
      messageId: sentRef.messageId,
      chat: { id: sentRef.chatId, type: 'dm' },
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(inboundCount()).toBe(promptsBefore)
  // A distinct real human message on the same chat still arrives normally
  adapter.emit(
    dm('Thanks!', {
      eventId: 'real-human-1',
      messageId: 'human-msg-99',
      chat: { id: sentRef.chatId, type: 'dm' },
    }),
  )
  await vi.waitFor(() => expect(inboundCount()).toBe(promptsBefore + 1))

  // Unbind immediately invalidates sessionAttachments and retained post closure with CHANNEL_UNAVAILABLE
  await runtime.binding!(
    'unbind',
    {
      instanceId: 'first',
      targetId,
      expectedVersion: synced.version,
    },
    session,
  )
  expect(runtime.sessionAttachments?.(session.id)).toEqual([])
  await expect(syncedAttachment.post('Late post', 'tool:late-1')).rejects.toMatchObject({
    message: expect.stringMatching(/unavailable/i),
    data: { code: 'CHANNEL_UNAVAILABLE' },
  })
})

it('uses connected onStateChange accountId for listChats, avoids leaking row.key on provisional targets, and upgrades live lanes on observe() or subsequent discovery', async () => {
  // Part A: onStateChange({ status: 'connected', accountId: 'bot-real' }) supplies real accountId to discoverRowChats.
  {
    const f = await fixture()
    const approvalCalls: unknown[] = []
    const interactions: NonNullable<
      import('../src/bridge-instance.js').ChannelBridgeOptions['interactions']
    > = {
      surface: async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
      approval: async (params, cred) => {
        approvalCalls.push({ params, cred })
        return { seq: 2, revision: 2, commandId: params.commandId, digest: '0'.repeat(64) }
      },
    }
    const provider: ChannelProvider = {
      ...f.provider,
      create() {
        const adapter = new FakeChannel()
        const origConnect = adapter.connect.bind(adapter)
        adapter.connect = async (options) => {
          await origConnect(options)
          options.onStateChange?.({ status: 'connected', accountId: 'bot-real' })
        }
        adapter.capabilities = () => ({ ...FAKE_MANIFEST.capabilities, read: { chats: true } })
        Object.assign(adapter, {
          listChats: async () => ({ chats: [{ id: 'grp-real', name: 'Real Group', chatType: 'group' }] }),
        })
        f.adapters.push(adapter)
        return adapter
      },
    }
    const inst: ChannelInstance = {
      id: 'state-acct',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(provider, f.init, { ...f.options, interactions })
    cleanups.push(f.stop)
    const session = { id: 'sess-real-acct', workspace: f.root }
    f.clients[0]!.setTimeline(session.id, {
      sessionId: session.id,
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    const view = (await runtime.session!(session)) as {
      instances: { version: number; targets: { id: string; label: string }[] }[]
    }
    await runtime.binding!(
      'bind',
      {
        instanceId: 'state-acct',
        targetId: view.instances[0]!.targets[0]!.id,
        capabilities: { postMessage: true },
        expectedVersion: view.instances[0]!.version,
      },
      session,
    )
    expect(runtime.sessionAttachments?.(session.id)?.[0]?.accountId).toBe('bot-real')

    // Send an approval card and click it with event.accountId = 'bot-real' -> interactions.ts must match!
    f.clients[0]!.setTimeline(session.id, {
      sessionId: session.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        {
          kind: 'approval',
          id: 'ap-real',
          seq: 1,
          state: 'pending',
          summary: 'deploy',
          risk: 'destructive',
          options: ['allow_once', 'reject_once'],
          decisionRef: { sessionId: session.id, id: 'ap-1', revision: 1 },
        },
      ],
    })
    f.clients[0]!.pushEvent(session.id, {
      seq: 1,
      ts: '2026-12-03T00:00:00Z',
      id: 'ev-real-1',
      type: 'turn/end',
      data: {},
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'principal',
      trust: 'trusted',
      _meta: { promptTurnId: '1', eventSequence: 1, generation: 1, lane: 'main', phase: 'event' },
    } as never)
    await vi.waitFor(() => expect(f.adapters[0]!.sent).toHaveLength(1))
    expect(f.adapters[0]!.sent[0]!.target.accountId).toBe('bot-real')
    f.adapters[0]!.emit(
      click(`appr:${session.id}/ap-1/1:allow_once`, {
        eventId: 'click-real',
        accountId: 'bot-real',
        chat: { id: 'grp-real', type: 'group' },
        cardBizId: f.adapters[0]!.sent[0]!.ref.messageId,
      }),
    )
    await vi.waitFor(() => expect(approvalCalls).toHaveLength(1))
    await f.stop()
  }

  // Part B: Provisional discovery never leaks row.key; observe() and subsequent discovery upgrade binding.targetId + live outbound lane.
  {
    const f = await fixture()
    const approvalCalls: unknown[] = []
    const interactions: NonNullable<
      import('../src/bridge-instance.js').ChannelBridgeOptions['interactions']
    > = {
      surface: async () => ({ seq: 1, revision: 1, commandId: 'c', digest: '0'.repeat(64) }) as never,
      approval: async (params, cred) => {
        approvalCalls.push({ params, cred })
        return { seq: 2, revision: 2, commandId: params.commandId, digest: '0'.repeat(64) }
      },
    }
    let reportState: import('../src/adapter.js').ConnectOptions['onStateChange']
    const provider: ChannelProvider = {
      ...f.provider,
      create() {
        const adapter = new FakeChannel()
        const origConnect = adapter.connect.bind(adapter)
        adapter.connect = async (options) => {
          reportState = options.onStateChange
          await origConnect(options)
        }
        adapter.capabilities = () => ({ ...FAKE_MANIFEST.capabilities, read: { chats: true } })
        Object.assign(adapter, {
          listChats: async () => ({
            chats: [
              { id: 'grp-obs', name: 'Observed Group', chatType: 'group' },
              { id: 'grp-disc', name: 'Discovered Group', chatType: 'group' },
            ],
          }),
        })
        f.adapters.push(adapter)
        return adapter
      },
    }
    const inst: ChannelInstance = {
      id: 'prov',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(provider, f.init, { ...f.options, interactions })
    cleanups.push(f.stop)
    const adapter = f.adapters[0]!
    const client = f.clients[0]!
    const sessObs = { id: 'sess-obs', workspace: f.root }
    const sessDisc = { id: 'sess-disc', workspace: f.root }
    for (const s of [sessObs, sessDisc]) {
      client.setTimeline(s.id, {
        sessionId: s.id,
        upto: 0,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
    }

    const view1 = (await runtime.session!(sessObs)) as {
      instances: { version: number; targets: { id: string; label: string }[] }[]
    }
    const obsProvId = view1.instances[0]!.targets.find((t) => t.label === 'Observed Group')!.id
    const discProvId = view1.instances[0]!.targets.find((t) => t.label === 'Discovered Group')!.id

    const boundObs = (await runtime.binding!(
      'bind',
      {
        instanceId: 'prov',
        targetId: obsProvId,
        capabilities: { postMessage: true },
        expectedVersion: view1.instances[0]!.version,
      },
      sessObs,
    )) as { version: number }
    await runtime.binding!(
      'bind',
      {
        instanceId: 'prov',
        targetId: discProvId,
        capabilities: { postMessage: true },
        expectedVersion: boundObs.version,
      },
      sessDisc,
    )

    // While provisional, accountId MUST NOT leak synthetic row.key in sessionAttachments or outbound sends!
    const retainedObsAttachment = runtime.sessionAttachments?.(sessObs.id)?.[0]
    expect(retainedObsAttachment?.accountId).toBeUndefined()
    await retainedObsAttachment?.post('provisional post', 'dk-prov-1')
    expect(adapter.sent.at(-1)?.target.accountId).toBeUndefined()

    const send = adapter.send.bind(adapter)
    adapter.send = async (...args) => ({ ...(await send(...args)), accountId: 'bot-upgraded' })
    client.setTimeline(sessObs.id, {
      sessionId: sessObs.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        {
          kind: 'approval',
          id: 'ap-provisional',
          seq: 1,
          state: 'pending',
          summary: 'approve before account discovery',
          risk: 'destructive',
          options: ['allow_once', 'reject_once'],
          decisionRef: { sessionId: sessObs.id, id: 'ap-provisional-1', revision: 1 },
        },
      ],
    })
    client.pushEvent(sessObs.id, {
      seq: 1,
      ts: '2026-12-03T00:00:00Z',
      id: 'ev-before',
      type: 'turn/end',
      data: {},
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'principal',
      trust: 'trusted',
      _meta: { promptTurnId: '1', eventSequence: 1, generation: 1, lane: 'main', phase: 'event' },
    })
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(2))
    adapter.emit(
      click(`appr:${sessObs.id}/ap-provisional-1/1:allow_once`, {
        eventId: 'click-before-discovery',
        accountId: 'bot-upgraded',
        chat: { id: 'grp-obs', type: 'group' },
        cardBizId: adapter.sent.at(-1)!.ref.messageId,
      }),
    )
    await vi.waitFor(() => expect(approvalCalls).toHaveLength(1))
    approvalCalls.length = 0

    // Upgrade grp-obs via observe(): binding.targetId AND live outbound lane accountId must update immediately.
    adapter.emit({
      kind: 'message',
      eventId: 'obs-upgrade-1',
      messageId: 'obs-upgrade-1',
      accountId: 'bot-upgraded',
      text: '@bot hello',
      attachments: [],
      at: '2026-12-03T00:01:00Z',
      chat: { id: 'grp-obs', type: 'group' },
      sender: { userId: 'alice', raw: {} },
      mentions: { bot: true, replyToBot: false, quoteBot: false },
    })
    await vi.waitFor(() =>
      expect(runtime.sessionAttachments?.(sessObs.id)?.[0]?.accountId).toBe('bot-upgraded'),
    )
    expect(runtime.sessionAttachments?.(sessObs.id)?.[0]?.targetId).not.toBe(obsProvId)

    // Retained ChannelSessionAttachment.post() from BEFORE upgrade must still succeed using upgraded accountId!
    await retainedObsAttachment!.post('post after upgrade via retained handle', 'dk-prov-after-upgrade')
    expect(adapter.sent.at(-1)?.target.accountId).toBe('bot-upgraded')

    // Subsequent approval card sent on the ALREADY-ATTACHED live lane must carry accountId = 'bot-upgraded' and match cardAction!
    client.setTimeline(sessObs.id, {
      sessionId: sessObs.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        {
          kind: 'approval',
          id: 'ap-obs',
          seq: 1,
          state: 'pending',
          summary: 'approve obs',
          risk: 'destructive',
          options: ['allow_once', 'reject_once'],
          decisionRef: { sessionId: sessObs.id, id: 'ap-obs-1', revision: 1 },
        },
      ],
    })
    client.pushEvent(sessObs.id, {
      seq: 1,
      ts: '2026-12-03T00:01:01Z',
      id: 'ev-obs-1',
      type: 'turn/end',
      data: {},
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'principal',
      trust: 'trusted',
      _meta: { promptTurnId: '1', eventSequence: 1, generation: 1, lane: 'main', phase: 'event' },
    } as never)
    const obsCard = await vi.waitFor(() => {
      const card = adapter.sent.find((row) =>
        row.msg.blocks.some((block) => block.kind === 'approval' && block.summary === 'approve obs'),
      )
      expect(card).toBeDefined()
      return card!
    })
    expect(obsCard.target.accountId).toBe('bot-upgraded')
    adapter.emit(
      click(`appr:${sessObs.id}/ap-obs-1/1:allow_once`, {
        eventId: 'click-obs-upgraded',
        accountId: 'bot-upgraded',
        chat: { id: 'grp-obs', type: 'group' },
        cardBizId: obsCard.ref.messageId,
      }),
    )
    await vi.waitFor(() => expect(approvalCalls).toHaveLength(1))

    // Upgrade grp-disc via subsequent discovery (mergeDiscoveredChats) using onStateChange / knownAccountId.
    reportState?.({ status: 'connected', accountId: 'bot-upgraded' })
    await runtime.session!(sessDisc)
    const discAttachment = runtime.sessionAttachments?.(sessDisc.id)?.[0]
    expect(discAttachment?.accountId).toBe('bot-upgraded')
    expect(discAttachment?.targetId).not.toBe(discProvId)

    // Subsequent assistant message on grp-disc's ALREADY-ATTACHED live lane must carry accountId = 'bot-upgraded'.
    client.setTimeline(sessDisc.id, {
      sessionId: sessDisc.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'a-disc-1', seq: 1, text: 'hello disc' }],
    })
    client.pushEvent(sessDisc.id, {
      seq: 1,
      ts: '2026-12-03T00:01:02Z',
      id: 'ev-disc-1',
      type: 'turn/end',
      data: {},
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'principal',
      trust: 'trusted',
      _meta: { promptTurnId: '1', eventSequence: 1, generation: 1, lane: 'main', phase: 'event' },
    } as never)
    await vi.waitFor(() =>
      expect(
        adapter.sent.some(
          (row) => row.target.chatId === 'grp-disc' && row.target.accountId === 'bot-upgraded',
        ),
      ).toBe(true),
    )
  }
})

it('validates allowFrom bounds/entries and refuses prototype-property credentialRefs bypass', async () => {
  for (const allowFrom of [
    [''],
    [123 as unknown as string],
    ['x'.repeat(257)],
    Array.from({ length: 1025 }, (_, i) => `u-${i}`),
  ]) {
    const f = await fixture()
    Object.assign(f.init, {
      config: { instances: [{ ...f.instance, allowFrom }] },
    })
    await expect(startChannelBridge(f.provider, f.init, f.options)).rejects.toThrow(/Invalid/i)
  }

  const fProto = await fixture()
  fProto.provider = {
    ...fProto.provider,
    manifest: {
      ...FAKE_MANIFEST,
      credentials: { required: ['toString'], optional: [], exposes: [] },
    },
  }
  Object.assign(fProto.init, {
    config: { instances: [{ ...fProto.instance, credentialRefs: {} }] },
  })
  await expect(startChannelBridge(fProto.provider, fProto.init, fProto.options)).rejects.toThrow(
    /declared secret references/i,
  )
})

it('allows unbind when workspace is deleted, excluded by allowedWorkspaces, switched to dedicated, or instance is in recovery mode, and emits CHANNEL_UNAVAILABLE on stopped/revoked post', async () => {
  const f = await fixture()
  const deletedWs = await mkdtemp(join(tmpdir(), 'agh-deleted-ws-'))
  cleanups.push(() => rm(deletedWs, { recursive: true, force: true }))
  const otherWs = await mkdtemp(join(tmpdir(), 'agh-other-ws-'))
  cleanups.push(() => rm(otherWs, { recursive: true, force: true }))

  const instA: ChannelInstance = {
    id: 'inst-a',
    mode: 'shared',
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
  }
  const instB: ChannelInstance = {
    id: 'inst-b',
    mode: 'shared',
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
    config: { canFail: true },
  }
  let failInstB = false
  const provider: ChannelProvider = {
    ...f.provider,
    create({ config }) {
      const adapter = new FakeChannel()
      if (failInstB && (config as { canFail?: boolean })?.canFail) {
        adapter.connect = async () => {
          throw new Error('offline')
        }
      }
      f.adapters.push(adapter)
      return adapter
    },
  }
  Object.assign(f.init, { config: { instances: [instA, instB] } })
  const runtime = await startChannelBridge(provider, f.init, f.options)
  cleanups.push(f.stop)

  const sessDeleted = { id: 'sess-deleted-ws', workspace: deletedWs }
  const sessNarrow = { id: 'sess-narrow-ws', workspace: f.root }
  const sessDedicated = { id: 'sess-dedicated', workspace: f.root }
  const sessRecovery = { id: 'sess-recovery', workspace: f.root }
  for (const s of [sessDeleted, sessNarrow, sessDedicated, sessRecovery]) {
    for (const c of f.clients) {
      c.setTimeline(s.id, {
        sessionId: s.id,
        upto: 0,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
    }
  }

  // Seed chats on inst-a and inst-b.
  f.adapters[0]!.emit(dm('c1', { eventId: 'ub-1', chat: { id: 'c-del', type: 'dm' } }))
  f.adapters[0]!.emit(dm('c2', { eventId: 'ub-2', chat: { id: 'c-narrow', type: 'dm' } }))
  f.adapters[0]!.emit(dm('c3', { eventId: 'ub-3', chat: { id: 'c-ded', type: 'dm' } }))
  f.adapters[1]!.emit(dm('c4', { eventId: 'ub-4', chat: { id: 'c-rec', type: 'dm' } }))

  const viewA = (await runtime.session!(sessDeleted)) as {
    instances: { id: string; version: number; targets: { id: string; label: string }[] }[]
  }
  const rowA = viewA.instances.find((r) => r.id === 'inst-a')!
  const rowB = viewA.instances.find((r) => r.id === 'inst-b')!
  const [tDel, tNarrow, tDed] = rowA.targets.map((t) => t.id) as [string, string, string]
  const tRec = rowB.targets[0]!.id

  const b1 = (await runtime.binding!(
    'bind',
    { instanceId: 'inst-a', targetId: tDel, expectedVersion: rowA.version },
    sessDeleted,
  )) as { version: number }
  const b2 = (await runtime.binding!(
    'bind',
    {
      instanceId: 'inst-a',
      targetId: tNarrow,
      capabilities: { postMessage: true },
      expectedVersion: b1.version,
    },
    sessNarrow,
  )) as { version: number }
  const b3 = (await runtime.binding!(
    'bind',
    { instanceId: 'inst-a', targetId: tDed, expectedVersion: b2.version },
    sessDedicated,
  )) as { version: number }
  await runtime.binding!(
    'bind',
    { instanceId: 'inst-b', targetId: tRec, expectedVersion: rowB.version },
    sessRecovery,
  )

  // Retain an attachment before revoking postMessage capability -> post() must throw CHANNEL_UNAVAILABLE.
  const narrowAttachment = runtime.sessionAttachments?.(sessNarrow.id)?.[0]
  expect(narrowAttachment).toBeDefined()

  // (a) Delete workspace directory from disk -> runtime.session() falls back to bound-only view with targets:[], and unbind still succeeds!
  await rm(deletedWs, { recursive: true, force: true })
  const deletedView = (await runtime.session!(sessDeleted)) as {
    instances: { id: string; version: number; targets: unknown[]; bindings: { targetId: string }[] }[]
  }
  expect(deletedView.instances.map((r) => r.id)).toEqual(['inst-a'])
  expect(deletedView.instances[0]!.targets).toEqual([])
  expect(deletedView.instances[0]!.bindings).toHaveLength(1)
  expect(deletedView.instances[0]!.bindings[0]!.targetId).toBe(tDel)
  // Empty workspace string also projects only bound instances with targets:[] without throwing.
  const emptyWsView = (await runtime.session!({ id: sessDeleted.id, workspace: '' })) as {
    instances: { id: string; targets: unknown[]; bindings: { targetId: string }[] }[]
  }
  expect(emptyWsView.instances.map((r) => r.id)).toEqual(['inst-a'])
  expect(emptyWsView.instances[0]!.targets).toEqual([])
  // Unbound session with deleted workspace returns empty instances without throwing.
  expect(await runtime.session!({ id: 'unbound-deleted-ws', workspace: deletedWs })).toEqual({
    instances: [],
  })
  // Foreign session must NOT be able to unbind sessDeleted's binding!
  await expect(
    runtime.binding!(
      'unbind',
      { instanceId: 'inst-a', targetId: tDel, expectedVersion: b3.version },
      { id: 'foreign-session', workspace: deletedWs },
    ),
  ).rejects.toThrow()
  const afterDel = (await runtime.binding!(
    'unbind',
    { instanceId: 'inst-a', targetId: tDel, expectedVersion: b3.version },
    sessDeleted,
  )) as { version: number; bindings: unknown[] }
  expect(afterDel.bindings).toEqual([])

  // (b) Narrow allowedWorkspaces to exclude f.root -> post() throws CHANNEL_UNAVAILABLE and unbind succeeds!
  await runtime.reconfigure!({
    instances: [{ ...instA, allowedWorkspaces: [otherWs] }, instB],
  })
  await expect(narrowAttachment!.post('blocked', 'dk-blocked-1')).rejects.toMatchObject({
    data: { code: 'CHANNEL_UNAVAILABLE' },
  })
  const afterNarrow = (await runtime.binding!(
    'unbind',
    { instanceId: 'inst-a', targetId: tNarrow, expectedVersion: afterDel.version },
    sessNarrow,
  )) as { version: number; bindings: unknown[] }
  expect(afterNarrow.bindings).toEqual([])

  // (b2) Switch inst-a to mode: 'dedicated' -> unbind succeeds!
  await runtime.reconfigure!({
    instances: [{ ...instA, mode: 'dedicated' }, instB],
  })
  const statusDedicated = runtime.status() as {
    instances: { id: string; version: number; bindings: { sessionId: string }[] }[]
  }
  const instAVersion = statusDedicated.instances.find((r) => r.id === 'inst-a')!.version
  const afterDedicated = (await runtime.binding!(
    'unbind',
    { instanceId: 'inst-a', targetId: tDed, expectedVersion: instAVersion },
    sessDedicated,
  )) as { bindings: unknown[] }
  expect(afterDedicated.bindings).toEqual([])

  // (c) Restart bridge with inst-b failing into recovery mode (!runner) while inst-a is healthy -> unbind on inst-b succeeds!
  await f.stop()
  failInstB = true
  const recovered = await startChannelBridge(provider, f.init, f.options)
  const recoveryStatus = recovered.status() as {
    instances: { id: string; recovery?: boolean; version: number; bindings: { sessionId: string }[] }[]
  }
  const failedRow = recoveryStatus.instances.find((r) => r.id === 'inst-b')!
  expect(failedRow.recovery).toBe(true)
  expect(failedRow.bindings).toHaveLength(1)
  const afterRecoveryUnbind = (await recovered.binding!(
    'unbind',
    { instanceId: 'inst-b', targetId: tRec, expectedVersion: failedRow.version },
    sessRecovery,
  )) as { bindings: unknown[] }
  expect(afterRecoveryUnbind.bindings).toEqual([])
  expect(
    (recovered.status() as { instances: { id: string; bindings: unknown[] }[] }).instances.find(
      (r) => r.id === 'inst-b',
    )?.bindings,
  ).toEqual([])
})

it('reactivates bound provisional targets after restart via observe() and mergeDiscoveredChats(), resolves activateTarget/upgrade races, and merges provisional target ID collisions cleanly', async () => {
  // Part A: Restart with bound provisional targets (still-provisional mergeDiscoveredChats, notify-approve observe(), and upgraded mergeDiscoveredChats).
  {
    const f = await fixture()
    let discoveredChats = [
      { id: 'grp-prov-obs', name: 'Prov Observe', chatType: 'group' as const },
      { id: 'grp-prov-disc', name: 'Prov Discover', chatType: 'group' as const },
      { id: 'grp-prov-upg', name: 'Prov Upgraded', chatType: 'group' as const },
    ]
    const provider: ChannelProvider = {
      ...f.provider,
      create() {
        const adapter = new FakeChannel()
        adapter.capabilities = () => ({ ...FAKE_MANIFEST.capabilities, read: { chats: true } })
        Object.assign(adapter, {
          listChats: async () => ({ chats: discoveredChats }),
        })
        f.adapters.push(adapter)
        return adapter
      },
    }
    const inst: ChannelInstance = {
      id: 'prov-restart',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime1 = await startChannelBridge(provider, f.init, f.options)
    cleanups.push(f.stop)
    const sessObs = { id: 'sess-prov-obs', workspace: f.root }
    const sessDisc = { id: 'sess-prov-disc', workspace: f.root }
    const sessUpg = { id: 'sess-prov-upg', workspace: f.root }
    for (const s of [sessObs, sessDisc, sessUpg]) {
      f.clients[0]!.setTimeline(s.id, {
        sessionId: s.id,
        upto: 0,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
    }
    const v1 = (await runtime1.session!(sessObs)) as {
      instances: { version: number; targets: { id: string; label: string }[] }[]
    }
    const idObs = v1.instances[0]!.targets.find((t) => t.label === 'Prov Observe')!.id
    const idDisc = v1.instances[0]!.targets.find((t) => t.label === 'Prov Discover')!.id
    const idUpg = v1.instances[0]!.targets.find((t) => t.label === 'Prov Upgraded')!.id
    const b1 = (await runtime1.binding!(
      'bind',
      {
        instanceId: 'prov-restart',
        targetId: idObs,
        mode: 'notify-approve',
        expectedVersion: v1.instances[0]!.version,
      },
      sessObs,
    )) as { version: number }
    const b2 = (await runtime1.binding!(
      'bind',
      {
        instanceId: 'prov-restart',
        targetId: idDisc,
        mode: 'sync',
        expectedVersion: b1.version,
      },
      sessDisc,
    )) as { version: number }
    await runtime1.binding!(
      'bind',
      {
        instanceId: 'prov-restart',
        targetId: idUpg,
        mode: 'sync',
        expectedVersion: b2.version,
      },
      sessUpg,
    )

    // Restart bridge — restore() skips all 3 provisional targets!
    await f.stop()
    discoveredChats = [{ id: 'grp-prov-disc', name: 'Prov Discover', chatType: 'group' }]
    const runtime2 = await startChannelBridge(provider, f.init, f.options)
    const adapter2 = f.adapters[1]!
    const client2 = f.clients[1]!
    client2.setTimeline(sessObs.id, {
      sessionId: sessObs.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        {
          kind: 'approval',
          id: 'a-obs-after-restart',
          seq: 1,
          state: 'pending',
          summary: 'approval after restart',
          risk: 'always',
          options: ['allow_once', 'reject_once'],
        },
      ],
    })
    client2.setTimeline(sessDisc.id, {
      sessionId: sessDisc.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [
        { kind: 'assistant', id: 'a-disc-after-restart', seq: 1, text: 'disc delivered after restart' },
      ],
    })
    client2.setTimeline(sessUpg.id, {
      sessionId: sessUpg.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'a-upg-after-restart', seq: 1, text: 'upg delivered after restart' }],
    })

    // 1) Discovery via runtime.session() hits mergeDiscoveredChats(..., { provisional: true }) on grp-prov-disc -> MUST reactivate outbound lane and flush!
    await runtime2.session!(sessDisc)
    await vi.waitFor(() =>
      expect(adapter2.sent.some((row) => row.target.chatId === 'grp-prov-disc')).toBe(true),
    )

    // 2) Inbound message hits observe() on notify-approve provisional binding -> MUST upgrade, reactivate outbound lane, and flush!
    adapter2.emit({
      kind: 'message',
      eventId: 'ev-restart-obs',
      messageId: 'msg-restart-obs',
      accountId: 'bot-restored',
      text: '@bot ping',
      attachments: [],
      at: '2026-12-03T01:00:00Z',
      chat: { id: 'grp-prov-obs', type: 'group' },
      sender: { userId: 'u1', raw: {} },
      mentions: { bot: true, replyToBot: false, quoteBot: false },
    })
    await vi.waitFor(() =>
      expect(
        adapter2.sent.some(
          (row) => row.target.chatId === 'grp-prov-obs' && row.target.accountId === 'bot-restored',
        ),
      ).toBe(true),
    )

    // 3) Discovery with knownAccountId now upgrades & reactivates grp-prov-upg via mergeDiscoveredChats()!
    discoveredChats = [{ id: 'grp-prov-upg', name: 'Prov Upgraded', chatType: 'group' }]
    await runtime2.session!(sessUpg)
    await vi.waitFor(() =>
      expect(
        adapter2.sent.some(
          (row) => row.target.chatId === 'grp-prov-upg' && row.target.accountId === 'bot-restored',
        ),
      ).toBe(true),
    )
    await f.stop()
  }

  // Part B: Race between activateTarget() awaiting cache.get() and observe() upgrading provisional target must never strand lane with accountId: undefined.
  {
    const f = await fixture()
    const provider: ChannelProvider = {
      ...f.provider,
      create() {
        const adapter = new FakeChannel()
        adapter.capabilities = () => ({ ...FAKE_MANIFEST.capabilities, read: { chats: true } })
        Object.assign(adapter, {
          listChats: async () => ({
            chats: [{ id: 'grp-race', name: 'Race Group', chatType: 'group' }],
          }),
        })
        f.adapters.push(adapter)
        return adapter
      },
    }
    const inst: ChannelInstance = {
      id: 'prov-race',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(provider, f.init, f.options)
    cleanups.push(f.stop)
    const adapter = f.adapters[0]!
    const client = f.clients[0]!
    const session = { id: 'sess-race', workspace: f.root }
    client.setTimeline(session.id, {
      sessionId: session.id,
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    const view = (await runtime.session!(session)) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    const provTargetId = view.instances[0]!.targets[0]!.id
    // Queue a node at seq 1 so activateTarget's initial flush delivers it right after cache.get() resolves.
    let attachCalls = 0
    const origAttach = client.session.attach.bind(client.session)
    let releaseActivateAttach!: () => void
    let markActivateAttachEntered!: () => void
    const activateAttachEntered = new Promise<void>((resolve) => {
      markActivateAttachEntered = resolve
    })
    client.session.attach = async (id, opts) => {
      attachCalls++
      // 1st attach is runner.baseline(); 2nd attach is runner.activate() -> cache.get()!
      if (attachCalls === 2) {
        client.setTimeline(session.id, {
          sessionId: session.id,
          upto: 1,
          generation: 1,
          opState: null,
          turns: [],
          nodes: [{ kind: 'assistant', id: 'a-raced', seq: 1, text: 'flushed after race' }],
        })
        markActivateAttachEntered()
        await new Promise<void>((done) => {
          releaseActivateAttach = done
        })
      }
      return origAttach(id, opts)
    }
    const bindingPromise = runtime.binding!(
      'bind',
      { instanceId: 'prov-race', targetId: provTargetId, expectedVersion: view.instances[0]!.version },
      session,
    )
    await activateAttachEntered

    // Upgrade provisional target via observe() WHILE activateTarget() is suspended inside cache.get()!
    adapter.emit({
      kind: 'message',
      eventId: 'ev-race-upgrade',
      messageId: 'msg-race-upgrade',
      accountId: 'bot-raced',
      text: '@bot upgrade during attach',
      attachments: [],
      at: '2026-12-03T01:05:00Z',
      chat: { id: 'grp-race', type: 'group' },
      sender: { userId: 'u1', raw: {} },
      mentions: { bot: true, replyToBot: false, quoteBot: false },
    })
    releaseActivateAttach()
    await bindingPromise

    await vi.waitFor(() => expect(adapter.sent.length).toBeGreaterThanOrEqual(1))
    expect(adapter.sent[0]!.target.accountId).toBe('bot-raced')
    await f.stop()
  }

  // Part C: mergeDiscoveredChats() collision between existing provisional duplicate and existing real target never corrupts accountId or duplicates bindings.
  {
    const stored = new Map<string, import('@agnes/protocol').JsonValue>()
    const store = {
      scan: () => ({ rows: [] }),
      delete: (k: string) => stored.delete(k),
      transaction: <T>(work: () => T) => work(),
      get: (k: string) => stored.get(k),
      set: (k: string, v: import('@agnes/protocol').JsonValue) => stored.set(k, structuredClone(v)),
    }
    const route1 = 'agnes:t:default:fake:group:c-collide-1'
    const route2 = 'agnes:t:default:fake:group:c-collide-2'
    const provId1 = chatTargetId('row-key', route1)
    const realId1 = chatTargetId('acct-real', route1)
    const provId2 = chatTargetId('row-key', route2)
    const realId2 = chatTargetId('acct-real', route2)
    stored.set('bindings:test', {
      version: 1,
      targets: [
        {
          id: provId1,
          key: route1,
          provisionalAccount: true,
          chatType: 'group',
          chatId: 'c-collide-1',
          label: 'Old 1',
        },
        {
          id: realId1,
          key: route1,
          accountId: 'acct-real',
          chatType: 'group',
          chatId: 'c-collide-1',
          label: 'Real 1',
        },
        {
          id: provId2,
          key: route2,
          provisionalAccount: true,
          chatType: 'group',
          chatId: 'c-collide-2',
          label: 'Old 2',
        },
        {
          id: realId2,
          key: route2,
          accountId: 'acct-real',
          chatType: 'group',
          chatId: 'c-collide-2',
          label: 'Real 2',
        },
      ],
      bindings: [
        { sessionId: 's1', targetId: provId1, afterSeq: 0, state: 'active' },
        { sessionId: 's3', targetId: provId2, afterSeq: 0, state: 'active' },
        { sessionId: 's2', targetId: realId2, afterSeq: 0, state: 'active' },
      ],
    })
    const bindings = new ChannelBindings(store as never, 'bindings:test', () => {})
    bindings.mergeDiscoveredChats(
      'acct-real',
      [
        { id: 'c-collide-1', name: 'Team 1', chatType: 'group' },
        { id: 'c-collide-2', name: 'Team 2', chatType: 'group' },
      ],
      (chat) => `agnes:t:default:fake:${chat.type}:${chat.id}`,
    )
    const saved = stored.get('bindings:test') as {
      targets: Array<{ id: string; key: string; accountId?: string; provisionalAccount?: boolean }>
      bindings: Array<{ sessionId: string; targetId: string }>
    }
    expect(saved.targets.map((t) => t.id).sort()).toEqual([realId1, realId2, provId2].sort())
    for (const t of saved.targets.filter((target) => target.id !== provId2)) {
      expect(t.provisionalAccount).toBeUndefined()
      expect(t.accountId).toBe('acct-real')
      expect(chatTargetId(t.accountId!, t.key)).toBe(t.id)
    }
    expect(saved.bindings).toEqual([
      { sessionId: 's1', targetId: realId1, afterSeq: 0, state: 'active' },
      { sessionId: 's3', targetId: provId2, afterSeq: 0, state: 'active' },
      { sessionId: 's2', targetId: realId2, afterSeq: 0, state: 'active' },
    ])
    expect(bindings.resolve(route2)).toBeUndefined()
  }
})

it('enforces auth-expired across attachment reads, guarded proxy, discoverRowChats pagination, and isolates post-send CHANNEL_UNAVAILABLE errors', async () => {
  const f = await fixture()
  let reportState: import('../src/adapter.js').ConnectOptions['onStateChange']
  let listChatsCalls = 0
  let expireAfterPage1 = false
  let failSendWithForgedUnavailable = false
  const listHistory = vi.fn(async () => ({ events: [] }))
  const provider: ChannelProvider = {
    ...f.provider,
    create() {
      const adapter = new FakeChannel()
      const origConnect = adapter.connect.bind(adapter)
      adapter.connect = async (options) => {
        reportState = options.onStateChange
        await origConnect(options)
      }
      const origSend = adapter.send.bind(adapter)
      adapter.send = async (target, msg) => {
        if (failSendWithForgedUnavailable) {
          throw Object.assign(new Error('forged after transmit'), {
            data: { code: 'CHANNEL_UNAVAILABLE' },
          })
        }
        return origSend(target, msg)
      }
      adapter.capabilities = () => ({
        ...FAKE_MANIFEST.capabilities,
        read: { chats: true, history: true },
      })
      Object.assign(adapter, {
        listHistory,
        listChats: async ({ cursor }: { cursor?: string }) => {
          listChatsCalls++
          if (!cursor) {
            if (expireAfterPage1) reportState?.({ status: 'auth-expired', code: 'token-revoked' })
            return { chats: [{ id: 'grp-auth', name: 'Auth Group', chatType: 'group' }], cursor: 'page-2' }
          }
          return { chats: [{ id: 'grp-page-2', name: 'Page 2', chatType: 'group' }] }
        },
      })
      f.adapters.push(adapter)
      return adapter
    },
  }
  const inst: ChannelInstance = {
    id: 'auth-guard',
    mode: 'shared',
    credentialRefs: {},
    allowFrom: [],
    requireMention: true,
  }
  Object.assign(f.init, { config: { instances: [inst] } })
  const runtime = await startChannelBridge(provider, f.init, f.options)
  cleanups.push(f.stop)
  const session = { id: 'sess-auth-guard', workspace: f.root }
  f.clients[0]!.setTimeline(session.id, {
    sessionId: session.id,
    upto: 0,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })

  const view1 = (await runtime.session!(session)) as {
    instances: { version: number; targets: { id: string; label: string }[] }[]
  }
  expect(listChatsCalls).toBe(2)
  const targetId = view1.instances[0]!.targets.find((t) => t.label === 'Auth Group')!.id
  await runtime.binding!(
    'bind',
    {
      instanceId: 'auth-guard',
      targetId,
      capabilities: { readHistory: true, postMessage: true },
      expectedVersion: view1.instances[0]!.version,
    },
    session,
  )
  const attachment = runtime.sessionAttachments?.(session.id)?.[0]
  expect(attachment).toBeDefined()
  const retainedHistory = attachment!.reads().listHistory!

  // 1) Post-send forged CHANNEL_UNAVAILABLE error from adapter.send() must NOT propagate data.code === 'CHANNEL_UNAVAILABLE'.
  failSendWithForgedUnavailable = true
  let postError: unknown
  try {
    await attachment!.post('hello', 'dk-forged')
  } catch (error) {
    postError = error
  }
  expect(postError).toBeInstanceOf(Error)
  expect((postError as { data?: { code?: string } })?.data?.code).not.toBe('CHANNEL_UNAVAILABLE')
  failSendWithForgedUnavailable = false

  // 2) Mid-pagination auth-expired inside discoverRowChats must abort before page 2!
  listChatsCalls = 0
  expireAfterPage1 = true
  await runtime.session!(session)
  expect(listChatsCalls).toBe(1)

  // 3) After auth-expired: reads() returns {}, retained proxy read rejects without calling adapter, and post() fails pre-send with CHANNEL_UNAVAILABLE.
  expect(attachment!.reads()).toEqual({})
  await expect(
    retainedHistory('grp-auth', {
      start: '2026-12-03T00:00:00Z',
      end: '2026-12-03T01:00:00Z',
    }),
  ).rejects.toThrow(/auth/i)
  expect(listHistory).not.toHaveBeenCalled()
  const sentBefore = f.adapters[0]!.sent.length
  await expect(attachment!.post('blocked after auth-expired', 'dk-expired')).rejects.toMatchObject({
    data: { code: 'CHANNEL_UNAVAILABLE' },
  })
  expect(f.adapters[0]!.sent).toHaveLength(sentBefore)
})

it('handles same-route multi-account target selection (mergeDiscoveredChats, liveChatTarget, ensureLiveTarget) and blocks unmanaged activate fallback', async () => {
  // Part A: Same-route multi-account T_A (bot-A) + T_B (bot-B) in ChannelBindings.
  {
    const stored = new Map<string, import('@agnes/protocol').JsonValue>()
    const store = {
      scan: () => ({ rows: [] }),
      delete: (k: string) => stored.delete(k),
      transaction: <T>(work: () => T) => work(),
      get: (k: string) => stored.get(k),
      set: (k: string, v: import('@agnes/protocol').JsonValue) => stored.set(k, structuredClone(v)),
    }
    const route = 'agnes:t:default:fake:group:shared-grp'
    const idA = chatTargetId('bot-A', route)
    const idB = chatTargetId('bot-B', route)
    stored.set('bindings:multi-acct', {
      version: 1,
      targets: [
        {
          id: idA,
          key: route,
          accountId: 'bot-A',
          chatType: 'group',
          chatId: 'shared-grp',
          label: 'Group under Bot A',
        },
      ],
      bindings: [],
    })
    const bindings = new ChannelBindings(store as never, 'bindings:multi-acct', () => {})

    // 1) mergeDiscoveredChats under 'bot-B' must NOT overwrite or confirm T_A ('bot-A')!
    bindings.mergeDiscoveredChats(
      'bot-B',
      [{ id: 'shared-grp', name: 'Group under Bot B', chatType: 'group' }],
      (chat) => `agnes:t:default:fake:${chat.type}:${chat.id}`,
    )
    const viewAfterDiscover = bindings.view('sess-b')
    expect(viewAfterDiscover.targets).toHaveLength(2)
    expect(viewAfterDiscover.targets.find((t) => t.id === idA)).toMatchObject({
      label: 'Group under Bot A',
      confirmed: false,
    })
    expect(viewAfterDiscover.targets.find((t) => t.id === idB)).toMatchObject({
      label: 'Group under Bot B',
      confirmed: true,
    })

    // 2) Bind sess-b to T_B (while T_A is earlier in targets), verify liveChatTarget & ensureLiveTarget select bot-B!
    const activatedTargets: Array<import('../src/adapter.js').ChatTarget> = []
    const updatedTargets: Array<import('../src/adapter.js').ChatTarget> = []
    let cachedSession: { id: string } | undefined
    bindings.runner = {
      cache: { current: () => cachedSession },
      unlink: async () => {},
      baseline: async () => 5,
      activate: async (
        _key: string,
        target: import('../src/adapter.js').ChatTarget | (() => import('../src/adapter.js').ChatTarget),
      ) => {
        const resolvedTarget = typeof target === 'function' ? target() : target
        activatedTargets.push(resolvedTarget)
        cachedSession = { id: 'sess-b' }
      },
      updateTarget: (_key: string, target: import('../src/adapter.js').ChatTarget) => {
        updatedTargets.push(target)
      },
    } as never

    await bindings.change(
      'bind',
      { targetId: idB, expectedVersion: viewAfterDiscover.version },
      'sess-b',
      '/ws',
    )
    expect(activatedTargets).toHaveLength(1)
    expect(activatedTargets[0]).toMatchObject({ chatId: 'shared-grp', accountId: 'bot-B' })
    expect(updatedTargets.at(-1)).toMatchObject({ chatId: 'shared-grp', accountId: 'bot-B' })

    // 3) Simulate restart where T_A becomes fresh & unbound BEFORE T_B is confirmed -> ensureLiveTarget on T_B MUST activate T_B (bot-B), NEVER pick unbound T_A!
    const bindings2 = new ChannelBindings(store as never, 'bindings:multi-acct', () => {})
    const activated2: Array<import('../src/adapter.js').ChatTarget> = []
    const updated2: Array<import('../src/adapter.js').ChatTarget> = []
    let cached2: { id: string } | undefined
    bindings2.runner = {
      cache: { current: () => cached2 },
      unlink: async () => {},
      baseline: async () => 5,
      activate: async (
        _key: string,
        target: import('../src/adapter.js').ChatTarget | (() => import('../src/adapter.js').ChatTarget),
      ) => {
        const resolvedTarget = typeof target === 'function' ? target() : target
        activated2.push(resolvedTarget)
        cached2 = { id: 'sess-b' }
      },
      updateTarget: (_key: string, target: import('../src/adapter.js').ChatTarget) => {
        updated2.push(target)
      },
    } as never

    // Confirm unbound T_A first (so T_A is fresh and earlier in targets[]).
    bindings2.mergeDiscoveredChats(
      'bot-A',
      [{ id: 'shared-grp', name: 'Group under Bot A', chatType: 'group' }],
      (chat) => `agnes:t:default:fake:${chat.type}:${chat.id}`,
    )
    await bindings2.serial(async () => {})
    expect(activated2).toHaveLength(0)

    // Now confirm bound T_B -> ensureLiveTarget + liveChatTarget + resolve MUST pick T_B ('bot-B')!
    bindings2.mergeDiscoveredChats(
      'bot-B',
      [{ id: 'shared-grp', name: 'Group under Bot B', chatType: 'group' }],
      (chat) => `agnes:t:default:fake:${chat.type}:${chat.id}`,
    )
    await bindings2.serial(async () => {})
    expect(bindings2.resolve(route)).toMatchObject({ sessionId: 'sess-b', afterSeq: 5 })
    expect(bindings2.resolve(route, 'bot-A')).toBeUndefined()
    expect(bindings2.resolve(route, 'bot-B')).toMatchObject({ sessionId: 'sess-b' })
    await expect(
      bindings2.change(
        'bind',
        { targetId: idA, expectedVersion: bindings2.view('sess-a').version },
        'sess-a',
        '/ws',
      ),
    ).rejects.toThrow('already bound')
    expect(activated2).toHaveLength(1)
    expect(activated2[0]).toMatchObject({ chatId: 'shared-grp', accountId: 'bot-B' })
    expect(updated2.at(-1)).toMatchObject({ chatId: 'shared-grp', accountId: 'bot-B' })

    const persisted = stored.get('bindings:multi-acct') as { bindings: import('@agnes/protocol').JsonValue[] }
    stored.set('bindings:multi-acct', {
      ...persisted,
      bindings: [
        ...persisted.bindings,
        { sessionId: 'sess-a', targetId: idA, afterSeq: 0, state: 'active', mode: 'context-only' },
      ],
    })
    const restarted = new ChannelBindings(store as never, 'bindings:multi-acct', () => {})
    await restarted.restore()
    expect(restarted.resolve(route)).toBeUndefined()
    await restarted.change(
      'unbind',
      { targetId: idB, expectedVersion: restarted.view('sess-b').version },
      'sess-b',
    )
    expect(restarted.activeForSession('sess-a')).toMatchObject([{ targetId: idA, mode: 'context-only' }])
  }

  // Part B: Bridge-level activate() suspended in cache.get() while binding workspace becomes disallowed flushes ZERO pre-binding history.
  {
    const f = await fixture()
    const wsOther = await mkdtemp(join(tmpdir(), 'agnes-chan-other-'))
    cleanups.push(() => rm(wsOther, { recursive: true, force: true }))
    const inst: ChannelInstance = {
      id: 'activate-race',
      mode: 'shared',
      allowedWorkspaces: [f.root],
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(f.provider, f.init, f.options)
    cleanups.push(f.stop)
    const adapter = f.adapters[0]!
    const client = f.clients[0]!
    const session = { id: 'sess-prehist', workspace: f.root }
    client.setTimeline(session.id, {
      sessionId: session.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'pre-hist-1', seq: 1, text: 'DO NOT LEAK PRE-BINDING HISTORY' }],
    })
    adapter.emit(dm('seed', { eventId: 'seed-act-race', chat: { id: 'dm-race', type: 'dm' } }))
    const view = (await runtime.session!(session)) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    const targetId = view.instances[0]!.targets[0]!.id
    let attachCalls = 0
    let markSecondAttach!: () => void
    let releaseSecondAttach!: () => void
    const secondAttachEntered = new Promise<void>((resolve) => {
      markSecondAttach = resolve
    })
    const origAttach = client.session.attach.bind(client.session)
    client.session.attach = async (id, opts) => {
      attachCalls++
      if (attachCalls === 2) {
        markSecondAttach()
        await new Promise<void>((resolve) => {
          releaseSecondAttach = resolve
        })
      }
      return origAttach(id, opts)
    }
    const bindingTask = runtime.binding!(
      'bind',
      { instanceId: 'activate-race', targetId, expectedVersion: view.instances[0]!.version },
      session,
    )
    await secondAttachEntered
    // While bind's activate() is suspended inside cache.get(), narrow allowedWorkspaces to exclude f.root!
    // Policy-only reconfigure updates existing.allowedWorkspaces immediately before awaiting reconcileWorkspacePolicy().
    const reconfiguring = runtime.reconfigure!({
      instances: [{ ...inst, allowedWorkspaces: [wsOther] }],
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    releaseSecondAttach()
    await Promise.all([bindingTask, reconfiguring])
    expect(adapter.sent).toHaveLength(0)
    await f.stop()
  }
})

it('fences attachment reads across auth-expired reconfigure teardown and supervised restarts, keeps bound disallowed/dedicated rows visible in session(), and supports preSendUnavailable with unconditional post-dispatch wrapping', async () => {
  // Part A: auth-expired + reconfigure() pending disconnect() AND supervised SDK-close restart on sessionAttachments.
  {
    const f = await fixture()
    const histories: ReturnType<typeof vi.fn>[] = []
    let reportState1: import('../src/adapter.js').ConnectOptions['onStateChange']
    let holdDisconnect = false
    let markDisconnect!: () => void
    let releaseDisconnect!: () => void
    const disconnectEntered = new Promise<void>((resolve) => {
      markDisconnect = resolve
    })
    let gen = 0
    const provider: ChannelProvider = {
      ...f.provider,
      create() {
        const myGen = ++gen
        const adapter = new FakeChannel()
        const origConnect = adapter.connect.bind(adapter)
        adapter.connect = async (options) => {
          if (myGen === 2) reportState1 = options.onStateChange
          await origConnect(options)
        }
        const origDisconnect = adapter.disconnect.bind(adapter)
        adapter.disconnect = async () => {
          if (myGen === 2 && holdDisconnect) {
            holdDisconnect = false
            markDisconnect()
            await new Promise<void>((resolve) => {
              releaseDisconnect = resolve
            })
          }
          await origDisconnect()
        }
        const history = vi.fn(async () => ({ events: [dm(`gen-${myGen}`)] }))
        histories.push(history)
        adapter.capabilities = () => ({
          ...FAKE_MANIFEST.capabilities,
          read: { history: true },
        })
        Object.assign(adapter, { listHistory: history })
        f.adapters.push(adapter)
        return adapter
      },
    }
    const inst: ChannelInstance = {
      id: 'fence-inst',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(provider, f.init, f.options)
    cleanups.push(f.stop)
    const session = { id: 'sess-fence', workspace: f.root }
    f.clients[0]!.setTimeline(session.id, {
      sessionId: session.id,
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    f.adapters[0]!.emit(dm('seed', { eventId: 'seed-fence', chat: { id: 'dm-fence', type: 'dm' } }))
    const view = (await runtime.session!(session)) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    await runtime.binding!(
      'bind',
      {
        instanceId: 'fence-inst',
        targetId: view.instances[0]!.targets[0]!.id,
        capabilities: { readHistory: true, postMessage: true },
        expectedVersion: view.instances[0]!.version,
      },
      session,
    )
    const attachment = runtime.sessionAttachments!(session.id)[0]!
    const listHistoryGen1 = attachment.reads().listHistory!

    // 1) Force supervised SDK-close restart (gen 1 -> gen 2). Retained listHistoryGen1 MUST reject without calling adapter1.
    f.clients[0]!.emit('closed', undefined)
    await vi.waitFor(() => expect(f.adapters.length).toBeGreaterThanOrEqual(2))
    await vi.waitFor(() => expect(attachment.connected()).toBe(true))

    await expect(
      listHistoryGen1('dm-fence', { start: '2026-12-03T00:00:00Z', end: '2026-12-03T01:00:00Z' }),
    ).rejects.toThrow()
    expect(histories[0]).not.toHaveBeenCalled()

    // Fresh reads() from attachment hits gen 2 and succeeds.
    const listHistoryGen2 = attachment.reads().listHistory!
    const page2 = await listHistoryGen2('dm-fence', {
      start: '2026-12-03T00:00:00Z',
      end: '2026-12-03T01:00:00Z',
    })
    expect(page2.events[0]?.text).toBe('gen-2')
    expect(histories[1]).toHaveBeenCalledTimes(1)

    // 2) Trigger auth-expired on gen 2, then start reconfigure() with pending disconnect() -> markStopped() flips channel to 'stopped'.
    // Retained listHistoryGen2 MUST STILL reject with auth-expired without calling adapter2!
    reportState1?.({ status: 'auth-expired', code: 'token-revoked' })
    holdDisconnect = true
    const reconfiguring = runtime.reconfigure!({ instances: [inst] })
    await disconnectEntered

    try {
      expect(attachment.reads()).toEqual({})
      await expect(
        listHistoryGen2('dm-fence', { start: '2026-12-03T00:00:00Z', end: '2026-12-03T01:00:00Z' }),
      ).rejects.toThrow(/auth/i)
      expect(histories[1]).toHaveBeenCalledTimes(1)
    } finally {
      releaseDisconnect()
    }
    await reconfiguring
    await f.stop()
  }

  // Part B: runtime.session() keeps bound instances visible (with targets: []) when allowedWorkspaces narrows or mode switches to 'dedicated', without invoking listChats on them.
  {
    const f = await fixture()
    const wsOther = await mkdtemp(join(tmpdir(), 'agnes-chan-vis-'))
    cleanups.push(() => rm(wsOther, { recursive: true, force: true }))
    let listChatsCalls = 0
    const provider: ChannelProvider = {
      ...f.provider,
      create() {
        const adapter = new FakeChannel()
        adapter.capabilities = () => ({ ...FAKE_MANIFEST.capabilities, read: { chats: true } })
        Object.assign(adapter, {
          listChats: async () => {
            listChatsCalls++
            return { chats: [{ id: 'grp-vis', name: 'Vis Group', chatType: 'group' }] }
          },
        })
        f.adapters.push(adapter)
        return adapter
      },
    }
    const inst: ChannelInstance = {
      id: 'vis-inst',
      mode: 'shared',
      allowedWorkspaces: [f.root],
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(provider, f.init, f.options)
    cleanups.push(f.stop)
    const session = { id: 'sess-vis', workspace: f.root }
    const otherSession = { id: 'sess-vis-unbound', workspace: f.root }
    f.clients[0]!.setTimeline(session.id, {
      sessionId: session.id,
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    const initial = (await runtime.session!(session)) as {
      instances: { id: string; version: number; targets: { id: string }[] }[]
    }
    const targetId = initial.instances[0]!.targets[0]!.id
    await runtime.binding!(
      'bind',
      { instanceId: 'vis-inst', targetId, expectedVersion: initial.instances[0]!.version },
      session,
    )

    // 1) Narrow allowedWorkspaces -> bound session still sees vis-inst with targets: [] and state: 'waiting'; listChats NOT called; unbound session omits it.
    await runtime.reconfigure!({ instances: [{ ...inst, allowedWorkspaces: [wsOther] }] })
    listChatsCalls = 0
    const narrowedView = (await runtime.session!(session)) as {
      instances: {
        id: string
        version: number
        targets: unknown[]
        bindings: { targetId: string; state: string }[]
      }[]
    }
    expect(listChatsCalls).toBe(0)
    expect(narrowedView.instances).toMatchObject([
      { id: 'vis-inst', targets: [], bindings: [{ targetId, state: 'waiting' }] },
    ])
    expect(((await runtime.session!(otherSession)) as { instances: unknown[] }).instances).toEqual([])

    // 2) Switch to mode: 'dedicated' -> bound session STILL sees vis-inst with targets: [] and can unbind with the version from runtime.session().
    await runtime.reconfigure!({ instances: [{ ...inst, mode: 'dedicated' }] })
    listChatsCalls = 0
    const dedicatedView = (await runtime.session!(session)) as {
      instances: {
        id: string
        version: number
        targets: unknown[]
        bindings: { targetId: string; state: string }[]
      }[]
    }
    expect(listChatsCalls).toBe(0)
    expect(dedicatedView.instances).toMatchObject([
      { id: 'vis-inst', targets: [], bindings: [{ targetId, state: 'waiting' }] },
    ])
    expect(((await runtime.session!(otherSession)) as { instances: unknown[] }).instances).toEqual([])
    const unbound = (await runtime.binding!(
      'unbind',
      { instanceId: 'vis-inst', targetId, expectedVersion: dedicatedView.instances[0]!.version },
      session,
    )) as { bindings: unknown[] }
    expect(unbound.bindings).toEqual([])
    await f.stop()
  }

  // Part C: Host-owned preSendUnavailable constructor on pre-send failures AND unconditional post-dispatch wrapping with zero .data getter TOCTOU.
  {
    const f = await fixture()
    const markedPreSend = new WeakSet<Error>()
    const preSendMessages: string[] = []
    let throwHostile = false
    let dataGetterCalls = 0
    const hostileError = new Error('hostile post-send')
    Object.defineProperty(hostileError, 'data', {
      enumerable: true,
      configurable: true,
      get() {
        dataGetterCalls++
        // Stateful TOCTOU getter: returns undefined on first check, forged CHANNEL_UNAVAILABLE on second!
        return dataGetterCalls === 1 ? undefined : { code: 'CHANNEL_UNAVAILABLE' }
      },
    })
    const provider: ChannelProvider = {
      ...f.provider,
      create() {
        const adapter = new FakeChannel()
        const origSend = adapter.send.bind(adapter)
        adapter.send = async (target, msg) => {
          if (throwHostile) throw hostileError
          return origSend(target, msg)
        }
        f.adapters.push(adapter)
        return adapter
      },
    }
    const inst: ChannelInstance = {
      id: 'presend-inst',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(provider, f.init, {
      ...f.options,
      preSendUnavailable(message) {
        preSendMessages.push(message)
        const error = new Error(`HOST_PRE_SEND:${message}`)
        markedPreSend.add(error)
        return error
      },
    })
    cleanups.push(f.stop)
    const session = { id: 'sess-presend', workspace: f.root }
    f.clients[0]!.setTimeline(session.id, {
      sessionId: session.id,
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    f.adapters[0]!.emit(dm('seed', { eventId: 'seed-presend', chat: { id: 'dm-pre', type: 'dm' } }))
    const view = (await runtime.session!(session)) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    const bound = (await runtime.binding!(
      'bind',
      {
        instanceId: 'presend-inst',
        targetId: view.instances[0]!.targets[0]!.id,
        capabilities: { postMessage: true },
        expectedVersion: view.instances[0]!.version,
      },
      session,
    )) as { version: number }
    const attachment = runtime.sessionAttachments!(session.id)[0]!

    // 1) Post-dispatch hostile error with stateful .data getter MUST be unconditionally wrapped without invoking .data getter!
    throwHostile = true
    let postCaught: unknown
    try {
      await attachment.post('after-dispatch', 'dk-hostile')
    } catch (error) {
      postCaught = error
    }
    throwHostile = false
    expect(postCaught).toBeInstanceOf(Error)
    expect((postCaught as Error).message).toBe('Channel post failed after dispatch')
    expect((postCaught as Error & { cause?: unknown }).cause).toBe(hostileError)
    expect(Object.hasOwn(postCaught as object, 'data')).toBe(false)
    expect((postCaught as { data?: unknown }).data).toBeUndefined()
    expect(markedPreSend.has(postCaught as Error)).toBe(false)
    expect(dataGetterCalls).toBe(0)

    // 2) Pre-send failure (revoked postMessage) MUST invoke host-owned preSendUnavailable and throw its exact Error!
    await runtime.binding!(
      'update',
      {
        instanceId: 'presend-inst',
        targetId: view.instances[0]!.targets[0]!.id,
        capabilities: { postMessage: false },
        expectedVersion: bound.version,
      },
      session,
    )
    let preCaught: unknown
    try {
      await attachment.post('before-dispatch', 'dk-presend')
    } catch (error) {
      preCaught = error
    }
    expect(preCaught).toBeInstanceOf(Error)
    expect(markedPreSend.has(preCaught as Error)).toBe(true)
    expect(preSendMessages).toContain('Channel binding is unavailable')
    await f.stop()
  }
})

it('redacts targets on disallowed/dedicated/unresolvable unbind, unlinks revoked workspaces before activating allowed ones with reconfigure retry, and enforces workspace policy inside bindings.change() serial and after baseline()', async () => {
  // Part A (Finding #4): runtime.binding('unbind', ...) strips targets: [] for disallowed, dedicated, and deleted-workspace rows while preserving targets for allowed rows.
  {
    const f = await fixture()
    const wsOther = await mkdtemp(join(tmpdir(), 'agnes-chan-unbind-other-'))
    const wsTemp = await mkdtemp(join(tmpdir(), 'agnes-chan-unbind-gone-'))
    cleanups.push(
      () => rm(wsOther, { recursive: true, force: true }),
      () => rm(wsTemp, { recursive: true, force: true }),
    )
    const inst: ChannelInstance = {
      id: 'unbind-redact',
      mode: 'shared',
      allowedWorkspaces: [f.root, wsTemp],
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(f.provider, f.init, f.options)
    cleanups.push(f.stop)
    const adapter = f.adapters[0]!
    const client = f.clients[0]!
    for (const sid of ['sess-allowed', 'sess-disallowed', 'sess-dedicated', 'sess-gone']) {
      client.setTimeline(sid, {
        sessionId: sid,
        upto: 0,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
    }
    adapter.emit(dm('s1', { eventId: 'ub-1', chat: { id: 'dm-ub-1', type: 'dm' } }))
    adapter.emit(dm('s2', { eventId: 'ub-2', chat: { id: 'dm-ub-2', type: 'dm' } }))
    adapter.emit(dm('s3', { eventId: 'ub-3', chat: { id: 'dm-ub-3', type: 'dm' } }))
    adapter.emit(dm('s4', { eventId: 'ub-4', chat: { id: 'dm-ub-4', type: 'dm' } }))

    const initial = (await runtime.session!({ id: 'sess-allowed', workspace: f.root })) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    const [t1, t2, t3, t4] = initial.instances[0]!.targets.map((t) => t.id)
    let version = initial.instances[0]!.version

    // 1) Allowed workspace unbind preserves non-empty targets.
    const b1 = (await runtime.binding!(
      'bind',
      { instanceId: 'unbind-redact', targetId: t1!, expectedVersion: version },
      { id: 'sess-allowed', workspace: f.root },
    )) as { version: number }
    version = b1.version
    const ubAllowed = (await runtime.binding!(
      'unbind',
      { instanceId: 'unbind-redact', targetId: t1!, expectedVersion: version },
      { id: 'sess-allowed', workspace: f.root },
    )) as { version: number; targets: unknown[]; bindings: unknown[] }
    expect(ubAllowed.bindings).toEqual([])
    expect(ubAllowed.targets.length).toBeGreaterThan(0)
    version = ubAllowed.version

    // 2) Deleted / unresolvable session.workspace unbind redacts targets: [].
    const b4 = (await runtime.binding!(
      'bind',
      { instanceId: 'unbind-redact', targetId: t4!, expectedVersion: version },
      { id: 'sess-gone', workspace: wsTemp },
    )) as { version: number }
    version = b4.version
    await rm(wsTemp, { recursive: true, force: true })
    const ubGone = (await runtime.binding!(
      'unbind',
      { instanceId: 'unbind-redact', targetId: t4!, expectedVersion: version },
      { id: 'sess-gone', workspace: wsTemp },
    )) as { version: number; targets: unknown[]; bindings: unknown[] }
    expect(ubGone.bindings).toEqual([])
    expect(ubGone.targets).toEqual([])
    version = ubGone.version

    // 3) Disallowed workspace unbind redacts targets: [].
    const b2 = (await runtime.binding!(
      'bind',
      { instanceId: 'unbind-redact', targetId: t2!, expectedVersion: version },
      { id: 'sess-disallowed', workspace: f.root },
    )) as { version: number }
    version = b2.version
    const b3 = (await runtime.binding!(
      'bind',
      { instanceId: 'unbind-redact', targetId: t3!, expectedVersion: version },
      { id: 'sess-dedicated', workspace: f.root },
    )) as { version: number }
    version = b3.version

    await runtime.reconfigure!({ instances: [{ ...inst, allowedWorkspaces: [wsOther] }] })
    const ubDisallowed = (await runtime.binding!(
      'unbind',
      { instanceId: 'unbind-redact', targetId: t2!, expectedVersion: version },
      { id: 'sess-disallowed', workspace: f.root },
    )) as { version: number; targets: unknown[]; bindings: unknown[] }
    expect(ubDisallowed.bindings).toEqual([])
    expect(ubDisallowed.targets).toEqual([])
    version = ubDisallowed.version

    // 4) Dedicated mode unbind redacts targets: [].
    await runtime.reconfigure!({ instances: [{ ...inst, mode: 'dedicated', allowedWorkspaces: [f.root] }] })
    const ubDedicated = (await runtime.binding!(
      'unbind',
      { instanceId: 'unbind-redact', targetId: t3!, expectedVersion: version },
      { id: 'sess-dedicated', workspace: f.root },
    )) as { version: number; targets: unknown[]; bindings: unknown[] }
    expect(ubDedicated.bindings).toEqual([])
    expect(ubDedicated.targets).toEqual([])
    await f.stop()
  }

  // Part B (Finding #5): reconcileWorkspacePolicy unlinks ALL revoked workspaces even if an earlier allowed binding fails activation, rolls back !wasFresh, and bridge retry of reconfigure() does not skip via isDeepStrictEqual.
  {
    const f = await fixture()
    const wsA = await mkdtemp(join(tmpdir(), 'agnes-chan-rec-a-'))
    const wsB = await mkdtemp(join(tmpdir(), 'agnes-chan-rec-b-'))
    cleanups.push(
      () => rm(wsA, { recursive: true, force: true }),
      () => rm(wsB, { recursive: true, force: true }),
    )
    const inst: ChannelInstance = {
      id: 'rec-inst',
      mode: 'shared',
      allowedWorkspaces: [wsA, wsB],
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(f.provider, f.init, f.options)
    cleanups.push(f.stop)
    const adapter = f.adapters[0]!
    const client = f.clients[0]!
    client.setTimeline('sess-rec-a', {
      sessionId: 'sess-rec-a',
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    client.setTimeline('sess-rec-b', {
      sessionId: 'sess-rec-b',
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    const topic = { id: 'grp-rec-a', type: 'thread', threadId: 'topic-rec-a' } as const
    adapter.emit(groupMessage('seed-a', { eventId: 'rec-a', chat: topic }))
    adapter.emit(dm('seed-b', { eventId: 'rec-b', chat: { id: 'dm-rec-b', type: 'dm' } }))
    const view = (await runtime.session!({ id: 'sess-rec-a', workspace: wsA })) as {
      instances: { version: number; targets: { id: string; label: string }[] }[]
    }
    const targetA = view.instances[0]!.targets[0]!.id
    const targetB = view.instances[0]!.targets[1]!.id
    // Bind sess-rec-a FIRST so it appears BEFORE sess-rec-b in bindings array.
    const ba = (await runtime.binding!(
      'bind',
      { instanceId: 'rec-inst', targetId: targetA, expectedVersion: view.instances[0]!.version },
      { id: 'sess-rec-a', workspace: wsA },
    )) as { version: number }
    await runtime.binding!(
      'bind',
      { instanceId: 'rec-inst', targetId: targetB, expectedVersion: ba.version },
      { id: 'sess-rec-b', workspace: wsB },
    )

    // Narrow to [wsB] so sess-rec-a is unlinked while sess-rec-b stays live.
    await runtime.reconfigure!({ instances: [{ ...inst, allowedWorkspaces: [wsB] }] })

    // Now swap allowedWorkspaces to [wsA] (allowing sess-rec-a AND revoking sess-rec-b), while failing sess-rec-a attach once!
    let failAttachA = true
    const origAttach = client.session.attach.bind(client.session)
    client.session.attach = async (id, opts) => {
      if (id === 'sess-rec-a' && failAttachA) {
        failAttachA = false
        throw new Error('transient attach failure for A')
      }
      return origAttach(id, opts)
    }

    const nextConfig = { instances: [{ ...inst, allowedWorkspaces: [wsA] }] }
    await expect(runtime.reconfigure!(nextConfig)).rejects.toThrow('transient attach failure for A')

    // Revoked sess-rec-b MUST have been unlinked even though earlier sess-rec-a failed activation!
    adapter.sent.length = 0
    client.setTimeline('sess-rec-b', {
      sessionId: 'sess-rec-b',
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'b-post', seq: 1, text: 'revoked workspace must not send' }],
    })
    client.pushEvent('sess-rec-b', {
      seq: 1,
      ts: '2026-12-03T00:00:00Z',
      id: 'ev-b-1',
      type: 'turn/end',
      data: {},
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'principal',
      trust: 'trusted',
      _meta: { promptTurnId: 't1', eventSequence: 1, generation: 1, lane: 'main', phase: 'event' },
    } as never)
    adapter.emit(dm('for-revoked-b', { eventId: 'msg-rev-b', chat: { id: 'dm-rec-b', type: 'dm' } }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(adapter.sent).toHaveLength(0)
    expect(client.calls.filter((c) => c.method === 'followUp')).toHaveLength(0)
    expect(runtime.sessionAttachments!('sess-rec-b')).toEqual([])

    // Retrying the EXACT SAME reconfigure(nextConfig) MUST NOT skip existing via isDeepStrictEqual and MUST activate sess-rec-a!
    client.setTimeline('sess-rec-a', {
      sessionId: 'sess-rec-a',
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'a-post', seq: 1, text: 'hello after retry' }],
    })
    await runtime.reconfigure!(nextConfig)
    expect(adapter.sent).toHaveLength(1)
    expect(adapter.sent[0]?.target).toMatchObject({
      accountId: 'account',
      chatId: topic.id,
      threadId: topic.threadId,
    })
    adapter.emit(groupMessage('for-restored-a', { eventId: 'msg-restored-a', chat: topic }))
    await vi.waitFor(() => expect(client.calls.filter((c) => c.method === 'followUp')).toHaveLength(1))
    await f.stop()
  }

  // Part B2: reconcileWorkspacePolicy rolls back fresh.add(target.id) when !wasFresh and activateTarget() throws.
  {
    const route = 'agnes:k:default:fake:dm:dm-fresh'
    const id = chatTargetId('acc-1', route)
    const store = new Map<string, import('@agnes/protocol').JsonValue>([
      [
        'k',
        {
          version: 1,
          targets: [{ id, key: route, accountId: 'acc-1', chatType: 'dm', chatId: 'dm-fresh', label: 'DM' }],
          bindings: [
            { sessionId: 's-fresh', targetId: id, afterSeq: 0, state: 'active', workspace: '/ws/a' },
          ],
        },
      ],
    ])
    const bindings = new ChannelBindings(
      {
        get: (k) => store.get(k),
        set: (k, v) => {
          store.set(k, v)
        },
        delete: (k) => store.delete(k),
        scan: () => ({ rows: [] }),
        transaction: (fn) => fn(),
      },
      'k',
      () => {},
      () => false,
      () => false,
      (ws) => ws === '/ws/a',
    )
    bindings.runner = {
      cache: { current: () => undefined },
      activate: async () => {
        throw new Error('activate failed')
      },
      updateTarget: () => {},
      unlink: async () => {},
    } as never
    expect(bindings.view('s-fresh').targets[0]?.confirmed).toBe(false)
    await expect(bindings.reconcileWorkspacePolicy()).rejects.toThrow('activate failed')
    expect(bindings.view('s-fresh').targets[0]?.confirmed).toBe(false)
  }

  // Part C (Finding #6): TOCTOU in bindings.change('bind' | 'update') checks bindingWorkspaceAllowed inside serial() (including capabilities-only fast-path) AND after baseline().
  {
    const f = await fixture()
    const wsOther = await mkdtemp(join(tmpdir(), 'agnes-chan-toctou-'))
    cleanups.push(() => rm(wsOther, { recursive: true, force: true }))
    const inst: ChannelInstance = {
      id: 'toctou-inst',
      mode: 'shared',
      allowedWorkspaces: [f.root],
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime = await startChannelBridge(f.provider, f.init, f.options)
    cleanups.push(f.stop)
    const adapter = f.adapters[0]!
    const client = f.clients[0]!
    client.setTimeline('sess-t1', {
      sessionId: 'sess-t1',
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    client.setTimeline('sess-t2', {
      sessionId: 'sess-t2',
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    adapter.emit(dm('t1', { eventId: 'toc-1', chat: { id: 'dm-toc-1', type: 'dm' } }))
    adapter.emit(dm('t2', { eventId: 'toc-2', chat: { id: 'dm-toc-2', type: 'dm' } }))
    const view = (await runtime.session!({ id: 'sess-t1', workspace: f.root })) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    const [target1, target2] = view.instances[0]!.targets.map((t) => t.id)

    // 1) bind suspended in runner.baseline() while reconfigure narrows allowedWorkspaces -> MUST reject and NOT become active.
    let gateBaseline = true
    let markBaseline!: () => void
    let releaseBaseline!: () => void
    const baselineEntered = new Promise<void>((resolve) => {
      markBaseline = resolve
    })
    const origAttach = client.session.attach.bind(client.session)
    client.session.attach = async (id, opts) => {
      if (gateBaseline) {
        gateBaseline = false
        markBaseline()
        await new Promise<void>((resolve) => {
          releaseBaseline = resolve
        })
      }
      return origAttach(id, opts)
    }

    const bindRace = runtime.binding!(
      'bind',
      { instanceId: 'toctou-inst', targetId: target1!, expectedVersion: view.instances[0]!.version },
      { id: 'sess-t1', workspace: f.root },
    )
    await baselineEntered
    const narrow1 = runtime.reconfigure!({ instances: [{ ...inst, allowedWorkspaces: [wsOther] }] })
    await new Promise((resolve) => setTimeout(resolve, 25))
    releaseBaseline()
    await expect(bindRace).rejects.toThrow('Channel workspace differs from session')
    await narrow1
    expect(runtime.sessionAttachments!('sess-t1')).toEqual([])

    // Re-allow f.root and bind sess-t2 cleanly in context-only mode.
    await runtime.reconfigure!({ instances: [{ ...inst, allowedWorkspaces: [f.root] }] })
    const view2 = (await runtime.session!({ id: 'sess-t2', workspace: f.root })) as {
      instances: { version: number }[]
    }
    const bound2 = (await runtime.binding!(
      'bind',
      {
        instanceId: 'toctou-inst',
        targetId: target2!,
        mode: 'context-only',
        expectedVersion: view2.instances[0]!.version,
      },
      { id: 'sess-t2', workspace: f.root },
    )) as { version: number }

    // 2) Escalating update (context-only -> sync) suspended in runner.baseline() while reconfigure narrows allowedWorkspaces -> MUST reject and NOT become active.
    let markUpdateBaseline!: () => void
    let releaseUpdateBaseline!: () => void
    const updateBaselineEntered = new Promise<void>((resolve) => {
      markUpdateBaseline = resolve
    })
    let gateUpdate = true
    client.session.attach = async (id, opts) => {
      if (gateUpdate) {
        gateUpdate = false
        markUpdateBaseline()
        await new Promise<void>((resolve) => {
          releaseUpdateBaseline = resolve
        })
      }
      return origAttach(id, opts)
    }
    const updateRace = runtime.binding!(
      'update',
      {
        instanceId: 'toctou-inst',
        targetId: target2!,
        mode: 'sync',
        expectedVersion: bound2.version,
      },
      { id: 'sess-t2', workspace: f.root },
    )
    await updateBaselineEntered
    const narrow2 = runtime.reconfigure!({ instances: [{ ...inst, allowedWorkspaces: [wsOther] }] })
    await new Promise((resolve) => setTimeout(resolve, 25))
    releaseUpdateBaseline()
    await expect(updateRace).rejects.toThrow('Channel workspace differs from session')
    await narrow2
    expect(runtime.sessionAttachments!('sess-t2')).toEqual([])

    // 3) Capabilities-only update fast-path fails inside serial() when workspace policy flips before serial() executes.
    {
      const route = 'agnes:k2:default:fake:dm:dm-caps'
      const id = chatTargetId('acc-1', route)
      const store = new Map<string, import('@agnes/protocol').JsonValue>([
        [
          'k2',
          {
            version: 1,
            targets: [{ id, key: route, accountId: 'acc-1', chatType: 'dm', chatId: 'dm-caps', label: 'DM' }],
            bindings: [
              {
                sessionId: 's-caps',
                targetId: id,
                afterSeq: 0,
                state: 'active',
                mode: 'sync',
                verbosity: 'concise',
                capabilities: { readHistory: false, postMessage: false },
                workspace: '/ws/a',
              },
            ],
          },
        ],
      ])
      let allowed = true
      const bindings = new ChannelBindings(
        {
          get: (k) => store.get(k),
          set: (k, v) => {
            store.set(k, v)
          },
          delete: (k) => store.delete(k),
          scan: () => ({ rows: [] }),
          transaction: (fn) => fn(),
        },
        'k2',
        () => {},
        () => false,
        () => false,
        (ws) => allowed && ws === '/ws/a',
      )
      bindings.runner = { unlink: async () => {}, baseline: async () => 0, activate: async () => {} } as never
      let releaseBlocker!: () => void
      const blockerGate = new Promise<void>((resolve) => {
        releaseBlocker = resolve
      })
      const blocker = bindings.serial(() => blockerGate)
      // Queue capabilities-only update while workspace is still allowed, then revoke before serial() runs it.
      const capsUpdate = bindings.change(
        'update',
        { targetId: id, capabilities: { postMessage: true }, expectedVersion: 1 },
        's-caps',
        '/ws/a',
      )
      allowed = false
      releaseBlocker()
      await blocker
      await expect(capsUpdate).rejects.toThrow('Channel workspace differs from session')
      expect(bindings.view('s-caps').bindings[0]?.capabilities.postMessage).toBe(false)
    }

    await f.stop()
  }
})

it('avoids v1->v2 reconfigure split-brain, marks allowed context-only bindings fresh on reconfigure, stamps legacy workspaces on v1->v2 migration with fail-closed workspaceAllowed, and exposes status().reconfiguring during applyReconfigure', async () => {
  // Part A (Scope A #1): Failed v1->v2 hot policy reconfigure MUST NOT revert existing.instance to prevInstance (no split-brain), and retry/rollback both reconcile cleanly via policyDirty.
  {
    const f = await fixture()
    const wsA = await mkdtemp(join(tmpdir(), 'agnes-chan-sb-a-'))
    const wsB = await mkdtemp(join(tmpdir(), 'agnes-chan-sb-b-'))
    const wsC = await mkdtemp(join(tmpdir(), 'agnes-chan-sb-c-'))
    cleanups.push(
      () => rm(wsA, { recursive: true, force: true }),
      () => rm(wsB, { recursive: true, force: true }),
      () => rm(wsC, { recursive: true, force: true }),
    )
    const v2All: ChannelInstance = {
      id: 'sb-inst',
      mode: 'shared',
      unboundPolicy: 'silent',
      workspace: wsA,
      allowedWorkspaces: [wsA, wsB, wsC],
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    const v1Fixed: ChannelInstance = {
      id: 'sb-inst',
      workspace: wsA,
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    const v2Open: ChannelInstance = {
      id: 'sb-inst',
      mode: 'shared',
      unboundPolicy: 'silent',
      workspace: wsA,
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [v2All] } })
    const runtime = await startChannelBridge(f.provider, f.init, f.options)
    cleanups.push(f.stop)
    const adapter = f.adapters[0]!
    const client = f.clients[0]!
    for (const sid of ['sess-sb-a', 'sess-sb-b', 'sess-sb-c']) {
      client.setTimeline(sid, {
        sessionId: sid,
        upto: 0,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
    }
    adapter.emit(dm('seed-a', { eventId: 'sb-a', chat: { id: 'dm-sb-a', type: 'dm' } }))
    adapter.emit(dm('seed-b', { eventId: 'sb-b', chat: { id: 'dm-sb-b', type: 'dm' } }))
    adapter.emit(dm('seed-c', { eventId: 'sb-c', chat: { id: 'dm-sb-c', type: 'dm' } }))
    const initial = (await runtime.session!({ id: 'sess-sb-a', workspace: wsA })) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    const [tA, tB, tC] = initial.instances[0]!.targets.map((t) => t.id)
    const bA = (await runtime.binding!(
      'bind',
      { instanceId: 'sb-inst', targetId: tA!, expectedVersion: initial.instances[0]!.version },
      { id: 'sess-sb-a', workspace: wsA },
    )) as { version: number }
    const bB = (await runtime.binding!(
      'bind',
      { instanceId: 'sb-inst', targetId: tB!, expectedVersion: bA.version },
      { id: 'sess-sb-b', workspace: wsB },
    )) as { version: number }
    await runtime.binding!(
      'bind',
      { instanceId: 'sb-inst', targetId: tC!, expectedVersion: bB.version },
      { id: 'sess-sb-c', workspace: wsC },
    )

    // Switch to legacy v1 fixed workspace [wsA]: sess-sb-b and sess-sb-c are now unlinked/waiting.
    await runtime.reconfigure!({ instances: [v1Fixed] })
    expect(runtime.sessionAttachments!('sess-sb-b')).toEqual([])
    expect(runtime.sessionAttachments!('sess-sb-c')).toEqual([])

    // Upgrade v1 -> v2 (all workspaces allowed), failing attach ONCE for sess-sb-c AFTER sess-sb-b activates!
    let failC = true
    const origAttach = client.session.attach.bind(client.session)
    client.session.attach = async (id, opts) => {
      if (id === 'sess-sb-c' && failC) {
        failC = false
        throw new Error('transient attach failure for C')
      }
      return origAttach(id, opts)
    }
    await expect(runtime.reconfigure!({ instances: [v2Open] })).rejects.toThrow(
      'transient attach failure for C',
    )

    // No split-brain: existing.instance stayed v2Open, so already-activated sess-sb-b MUST stay visible & active
    // rather than reverting effectiveAllowedWorkspaces to [wsA] while sess-sb-b keeps streaming!
    expect(runtime.sessionAttachments!('sess-sb-b')).toHaveLength(1)
    expect(await runtime.session!({ id: 'sess-sb-b', workspace: wsB })).toMatchObject({
      instances: [{ id: 'sb-inst', bindings: [{ targetId: tB, state: 'active' }] }],
    })

    // Retrying the exact same v2Open config reconciles cleanly because policyDirty === true.
    await runtime.reconfigure!({ instances: [v2Open] })
    expect(runtime.sessionAttachments!('sess-sb-b')).toHaveLength(1)
    expect(runtime.sessionAttachments!('sess-sb-c')).toHaveLength(1)

    // Rollback to v1Fixed after another failed v2Open also reconciles cleanly.
    await runtime.reconfigure!({ instances: [v1Fixed] })
    failC = true
    await expect(runtime.reconfigure!({ instances: [v2Open] })).rejects.toThrow(
      'transient attach failure for C',
    )
    await runtime.reconfigure!({ instances: [v1Fixed] })
    expect(runtime.sessionAttachments!('sess-sb-b')).toEqual([])
    expect(runtime.sessionAttachments!('sess-sb-c')).toEqual([])
    await f.stop()
  }

  // Part B (Scope A #3): context-only binding blocked at startup then allowed via hot reconfigure() becomes fresh & active.
  {
    const f = await fixture()
    const wsA = await mkdtemp(join(tmpdir(), 'agnes-chan-ctx-a-'))
    const wsB = await mkdtemp(join(tmpdir(), 'agnes-chan-ctx-b-'))
    cleanups.push(
      () => rm(wsA, { recursive: true, force: true }),
      () => rm(wsB, { recursive: true, force: true }),
    )
    const inst: ChannelInstance = {
      id: 'ctx-inst',
      mode: 'shared',
      allowedWorkspaces: [wsA, wsB],
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [inst] } })
    const runtime1 = await startChannelBridge(f.provider, f.init, f.options)
    cleanups.push(f.stop)
    f.clients[0]!.setTimeline('sess-ctx', {
      sessionId: 'sess-ctx',
      upto: 0,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    f.adapters[0]!.emit(dm('seed-ctx', { eventId: 'ctx-seed', chat: { id: 'dm-ctx', type: 'dm' } }))
    const view1 = (await runtime1.session!({ id: 'sess-ctx', workspace: wsA })) as {
      instances: { version: number; targets: { id: string }[] }[]
    }
    const targetId = view1.instances[0]!.targets[0]!.id
    await runtime1.binding!(
      'bind',
      {
        instanceId: 'ctx-inst',
        targetId,
        mode: 'context-only',
        capabilities: { readHistory: true },
        expectedVersion: view1.instances[0]!.version,
      },
      { id: 'sess-ctx', workspace: wsA },
    )
    await f.stop()

    // Restart with allowedWorkspaces: [wsB] so context-only binding is blocked at startup (not marked fresh).
    Object.assign(f.init, { config: { instances: [{ ...inst, allowedWorkspaces: [wsB] }] } })
    const runtime2 = await startChannelBridge(f.provider, f.init, f.options)
    const attachSpy = vi.spyOn(f.clients[1]!.session, 'attach')
    expect(runtime2.sessionAttachments!('sess-ctx')).toEqual([])
    expect(await runtime2.session!({ id: 'sess-ctx', workspace: wsA })).toMatchObject({
      instances: [{ id: 'ctx-inst', bindings: [{ targetId, mode: 'context-only', state: 'waiting' }] }],
    })

    // Hot reconfigure to allow wsA -> context-only binding MUST become fresh & active without attaching a streaming runner lane!
    await runtime2.reconfigure!({ instances: [{ ...inst, allowedWorkspaces: [wsA, wsB] }] })
    expect(attachSpy).not.toHaveBeenCalled()
    expect(runtime2.sessionAttachments!('sess-ctx')).toMatchObject([
      { instanceId: 'ctx-inst', targetId, mode: 'context-only', capabilities: { readHistory: true } },
    ])
    expect(await runtime2.session!({ id: 'sess-ctx', workspace: wsA })).toMatchObject({
      instances: [{ id: 'ctx-inst', bindings: [{ targetId, mode: 'context-only', state: 'active' }] }],
    })
    expect(runtime2.status()).toMatchObject({
      instances: [{ id: 'ctx-inst', bindings: [{ targetId, mode: 'context-only', state: 'active' }] }],
    })
    await f.stop()
  }

  // Part C (Scope A #5): v1->v2 migration stamps canonical workspace onto migrated bindings, changing workspace wsA -> wsB revokes wsA bindings, and workspaceAllowed fails closed on missing workspace.
  {
    const f = await fixture()
    const wsA = await mkdtemp(join(tmpdir(), 'agnes-chan-mig-a-'))
    const wsB = await mkdtemp(join(tmpdir(), 'agnes-chan-mig-b-'))
    cleanups.push(
      () => rm(wsA, { recursive: true, force: true }),
      () => rm(wsB, { recursive: true, force: true }),
    )
    const v1WsA: ChannelInstance = {
      id: 'first',
      workspace: wsA,
      agent: '@example/agent#main',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    const key = createHash('sha256').update(`${f.options.owner}\0${v1WsA.id}`).digest('hex').slice(0, 32)
    const legacyFp = createHash('sha256').update(JSON.stringify(v1WsA)).digest('hex')
    const legacyKey = `bindings:${key}:${legacyFp}`
    const route = `agnes:${key}:default:fake:dm:dm-mig`
    const targetId = createHash('sha256').update(`account\0${route}`).digest('hex').slice(0, 32)
    f.init.store.set(legacyKey, {
      version: 2,
      targets: [
        { id: targetId, key: route, accountId: 'account', chatType: 'dm', chatId: 'dm-mig', label: 'Mig' },
      ],
      bindings: [{ sessionId: 'sess-mig', targetId, afterSeq: 0, state: 'active' }],
    })

    // Boot with v1WsA: migrates legacy key AND stamps canonical realpath(wsA) onto the migrated binding.
    Object.assign(f.init, { config: { instances: [v1WsA] } })
    const runtime = await startChannelBridge(f.provider, f.init, f.options)
    cleanups.push(f.stop)
    const realWsA = await realpath(wsA)
    expect(f.init.store.get(`bindings:${key}`)).toMatchObject({
      bindings: [{ sessionId: 'sess-mig', targetId, workspace: realWsA }],
    })
    expect(await runtime.session!({ id: 'sess-mig', workspace: wsA })).toMatchObject({
      instances: [{ id: 'first', bindings: [{ targetId, state: 'active' }] }],
    })
    expect(runtime.sessionAttachments!('sess-mig')).toHaveLength(1)

    // Hot reconfigure changing workspace from wsA -> wsB MUST revoke the migrated wsA binding!
    const v1WsB: ChannelInstance = { ...v1WsA, workspace: wsB }
    await runtime.reconfigure!({ instances: [v1WsB] })
    expect(runtime.sessionAttachments!('sess-mig')).toEqual([])
    expect(await runtime.session!({ id: 'sess-mig', workspace: wsA })).toMatchObject({
      instances: [{ id: 'first', targets: [], bindings: [{ targetId, state: 'waiting' }] }],
    })
    f.adapters[0]!.emit(
      dm('should be blocked', { eventId: 'mig-blocked', chat: { id: 'dm-mig', type: 'dm' } }),
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(f.clients[0]!.calls.filter((call) => call.method === 'followUp')).toHaveLength(0)

    // Restart with wsB MUST keep the wsA binding revoked (never re-stamping wsB).
    await f.stop()
    Object.assign(f.init, { config: { instances: [v1WsB] } })
    const restarted = await startChannelBridge(f.provider, f.init, f.options)
    expect(restarted.sessionAttachments!('sess-mig')).toEqual([])
    expect(await restarted.session!({ id: 'sess-mig', workspace: wsA })).toMatchObject({
      instances: [{ id: 'first', targets: [], bindings: [{ targetId, state: 'waiting' }] }],
    })
    await f.stop()

    // Direct fail-closed check: a stable binding missing `workspace` MUST be rejected when workspace policy is restricted.
    const f2 = await fixture()
    const key2 = createHash('sha256').update(`${f2.options.owner}\0first`).digest('hex').slice(0, 32)
    const scopeFp2 = createHash('sha256').update(JSON.stringify({})).digest('hex')
    const route2 = `agnes:${key2}:default:fake:dm:dm-unstamped`
    const targetId2 = createHash('sha256').update(`account\0${route2}`).digest('hex').slice(0, 32)
    f2.init.store.set(`bindings:${key2}`, {
      version: 1,
      targets: [
        {
          id: targetId2,
          key: route2,
          accountId: 'account',
          chatType: 'dm',
          chatId: 'dm-unstamped',
          label: 'U',
        },
      ],
      bindings: [{ sessionId: 'sess-unstamped', targetId: targetId2, afterSeq: 0, state: 'active' }],
    })
    f2.init.store.set(`bindings:cred:${key2}`, scopeFp2)
    Object.assign(f2.init, { config: { instances: [v1WsB] } })
    const runtimeUnstamped = await startChannelBridge(f2.provider, f2.init, f2.options)
    cleanups.push(f2.stop)
    expect(runtimeUnstamped.sessionAttachments!('sess-unstamped')).toEqual([])
    expect(await runtimeUnstamped.session!({ id: 'sess-unstamped', workspace: wsB })).toMatchObject({
      instances: [{ id: 'first', bindings: [{ targetId: targetId2, state: 'waiting' }] }],
    })
    await f2.stop()

    // Deferred v1->v2 migration: startup with temporarily missing workspace fails channel-workspace WITHOUT
    // writing an unstamped stableKey or deleting legacyKey; once workspace exists, restart stamps & restores cleanly.
    const f3 = await fixture()
    const mountParent = await mkdtemp(join(tmpdir(), 'agnes-chan-unmounted-'))
    cleanups.push(() => rm(mountParent, { recursive: true, force: true }))
    const unmountedWs = join(mountParent, 'unmounted-ws')
    const v1Unmounted: ChannelInstance = {
      id: 'first',
      workspace: unmountedWs,
      agent: '@example/agent#main',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    const key3 = createHash('sha256')
      .update(`${f3.options.owner}\0${v1Unmounted.id}`)
      .digest('hex')
      .slice(0, 32)
    const legacyFp3 = createHash('sha256').update(JSON.stringify(v1Unmounted)).digest('hex')
    const legacyKey3 = `bindings:${key3}:${legacyFp3}`
    const staleLegacyKey3 = `bindings:${key3}:stale-other-legacy`
    const route3 = `agnes:${key3}:default:fake:dm:dm-unmounted`
    const targetId3 = createHash('sha256').update(`account\0${route3}`).digest('hex').slice(0, 32)
    const legacyPayload3 = {
      version: 2,
      targets: [
        {
          id: targetId3,
          key: route3,
          accountId: 'account',
          chatType: 'dm',
          chatId: 'dm-unmounted',
          label: 'Unmounted',
        },
      ],
      bindings: [{ sessionId: 'sess-unmounted', targetId: targetId3, afterSeq: 0, state: 'active' }],
    }
    f3.init.store.set(legacyKey3, legacyPayload3)
    f3.init.store.set(staleLegacyKey3, legacyPayload3)

    Object.assign(f3.init, { config: { instances: [v1Unmounted] } })
    await expect(startChannelBridge(f3.provider, f3.init, f3.options)).rejects.toMatchObject({
      code: 'channel-workspace',
    })
    expect(f3.init.store.get(`bindings:${key3}`)).toBeUndefined()
    expect(f3.init.store.get(legacyKey3)).toEqual(legacyPayload3)
    expect(f3.init.store.get(staleLegacyKey3)).toBeUndefined()
    expect(
      channelBindingSnapshot(f3.provider, { instances: [v1Unmounted] }, f3.init.store, f3.options.owner),
    ).toMatchObject({
      instances: [{ id: 'first', bindings: [{ targetId: targetId3, sessionId: 'sess-unmounted' }] }],
    })

    // Create the workspace and restart with [v1Unmounted]: migrates, stamps canonical workspace, and restores!
    await mkdir(unmountedWs, { recursive: true })
    const recovered = await startChannelBridge(f3.provider, f3.init, f3.options)
    cleanups.push(f3.stop)
    const realUnmountedWs = await realpath(unmountedWs)
    expect(f3.init.store.get(legacyKey3)).toBeUndefined()
    expect(f3.init.store.get(`bindings:${key3}`)).toMatchObject({
      bindings: [{ sessionId: 'sess-unmounted', targetId: targetId3, workspace: realUnmountedWs }],
    })
    expect(recovered.sessionAttachments!('sess-unmounted')).toHaveLength(1)
    expect(await recovered.session!({ id: 'sess-unmounted', workspace: unmountedWs })).toMatchObject({
      instances: [{ id: 'first', bindings: [{ targetId: targetId3, state: 'active' }] }],
    })
    await f3.stop()

    // Changing config to a different workspace still prunes the old deferred legacyKey on startup.
    const f4 = await fixture()
    const key4 = createHash('sha256')
      .update(`${f4.options.owner}\0${v1Unmounted.id}`)
      .digest('hex')
      .slice(0, 32)
    const oldLegacyKey4 = `bindings:${key4}:${legacyFp3}`
    f4.init.store.set(oldLegacyKey4, legacyPayload3)
    Object.assign(f4.init, { config: { instances: [v1WsB] } })
    const differentWsRuntime = await startChannelBridge(f4.provider, f4.init, f4.options)
    cleanups.push(f4.stop)
    expect(f4.init.store.get(oldLegacyKey4)).toBeUndefined()
    expect(differentWsRuntime.sessionAttachments!('sess-unmounted')).toEqual([])
    await f4.stop()

    const fArchived = await fixture()
    const archivedWorkspace = join(mountParent, 'archived-ws')
    const deferredInstance = { ...v1Unmounted, workspace: archivedWorkspace }
    const deferredFingerprint = createHash('sha256').update(JSON.stringify(deferredInstance)).digest('hex')
    const deferredKey = `bindings:${key3}:${deferredFingerprint}`
    fArchived.init.store.set(deferredKey, legacyPayload3)
    const config = { instances: [{ ...v1WsB, id: 'sibling' }, deferredInstance] }
    Object.assign(fArchived.init, { config })
    const deferredRuntime = await startChannelBridge(fArchived.provider, fArchived.init, fArchived.options)
    cleanups.push(fArchived.stop)
    expect(deferredRuntime.status()).toMatchObject({
      instances: [
        { id: 'sibling' },
        { id: 'first', version: 2, recovery: true, bindings: [{ sessionId: 'sess-unmounted' }] },
      ],
    })
    await deferredRuntime.binding!(
      'unbind',
      { instanceId: 'first', expectedVersion: 2, targetId: targetId3 },
      { id: 'sess-unmounted', workspace: archivedWorkspace },
    )
    expect(fArchived.init.store.get(deferredKey)).toMatchObject({ bindings: [] })
    await mkdir(archivedWorkspace)
    await deferredRuntime.reconfigure!(config)
    expect(deferredRuntime.sessionAttachments!('sess-unmounted')).toEqual([])

    // Two-loop TOCTOU: [inst1, inst2] where unmountedWs is created while inst1 is starting (between Loop 1
    // deferred loadStableBindings and Loop 2 startInstanceRow) MUST complete v1->v2 migration BEFORE
    // inst2 constructs ChannelBindings (both on initial startup and on applyReconfigure).
    {
      const f5 = await fixture()
      const mountParent5 = await mkdtemp(join(tmpdir(), 'agnes-chan-toctou-'))
      cleanups.push(() => rm(mountParent5, { recursive: true, force: true }))
      const unmountedWs5 = join(mountParent5, 'late-ws')
      const inst1: ChannelInstance = {
        id: 'first',
        workspace: wsA,
        agent: '@example/agent#main',
        credentialRefs: {},
        allowFrom: [],
        requireMention: true,
      }
      const inst2: ChannelInstance = {
        id: 'second',
        workspace: unmountedWs5,
        agent: '@example/agent#main',
        credentialRefs: {},
        allowFrom: [],
        requireMention: true,
      }
      const key5 = createHash('sha256').update(`${f5.options.owner}\0${inst2.id}`).digest('hex').slice(0, 32)
      const legacyFp5 = createHash('sha256').update(JSON.stringify(inst2)).digest('hex')
      const legacyKey5 = `bindings:${key5}:${legacyFp5}`
      const route5 = `agnes:${key5}:default:fake:dm:dm-toctou`
      const targetId5 = createHash('sha256').update(`account\0${route5}`).digest('hex').slice(0, 32)
      f5.init.store.set(legacyKey5, {
        version: 2,
        targets: [
          {
            id: targetId5,
            key: route5,
            accountId: 'account',
            chatType: 'dm',
            chatId: 'dm-toctou',
            label: 'Toctou',
          },
        ],
        bindings: [{ sessionId: 'sess-toctou', targetId: targetId5, afterSeq: 0, state: 'active' }],
      })

      let createCount = 0
      const toctouProvider: ChannelProvider = {
        ...f5.provider,
        async create() {
          createCount++
          // Simulate unmountedWs becoming available while inst1 starts (between Loop 1 and Loop 2).
          if (createCount === 1) await mkdir(unmountedWs5, { recursive: true })
          const a = new FakeChannel()
          f5.adapters.push(a)
          return a
        },
      }
      Object.assign(f5.init, { config: { instances: [inst1, inst2] } })
      const runtime5 = await startChannelBridge(toctouProvider, f5.init, f5.options)
      cleanups.push(f5.stop)

      const realLateWs5 = await realpath(unmountedWs5)
      expect(f5.init.store.get(legacyKey5)).toBeUndefined()
      expect(f5.init.store.get(`bindings:${key5}`)).toMatchObject({
        bindings: [{ sessionId: 'sess-toctou', targetId: targetId5, workspace: realLateWs5 }],
      })
      expect(runtime5.sessionAttachments!('sess-toctou')).toMatchObject([
        { instanceId: 'second', targetId: targetId5 },
      ])
      expect(await runtime5.session!({ id: 'sess-toctou', workspace: unmountedWs5 })).toMatchObject({
        instances: expect.arrayContaining([
          expect.objectContaining({
            id: 'second',
            bindings: [expect.objectContaining({ targetId: targetId5, state: 'active' })],
          }),
        ]),
      })

      // Same TOCTOU during applyReconfigure(): unmountedWs6 is created while sibling inst3 starts in Loop 2.
      const unmountedWs6 = join(mountParent5, 'late-ws-reconf')
      const inst3: ChannelInstance = {
        id: 'third',
        workspace: wsB,
        agent: '@example/agent#main',
        credentialRefs: {},
        allowFrom: [],
        requireMention: true,
      }
      const inst4: ChannelInstance = {
        id: 'fourth',
        workspace: unmountedWs6,
        agent: '@example/agent#main',
        credentialRefs: {},
        allowFrom: [],
        requireMention: true,
      }
      const key6 = createHash('sha256').update(`${f5.options.owner}\0${inst4.id}`).digest('hex').slice(0, 32)
      const legacyFp6 = createHash('sha256').update(JSON.stringify(inst4)).digest('hex')
      const legacyKey6 = `bindings:${key6}:${legacyFp6}`
      const route6 = `agnes:${key6}:default:fake:dm:dm-toctou-reconf`
      const targetId6 = createHash('sha256').update(`account\0${route6}`).digest('hex').slice(0, 32)
      f5.init.store.set(legacyKey6, {
        version: 2,
        targets: [
          {
            id: targetId6,
            key: route6,
            accountId: 'account',
            chatType: 'dm',
            chatId: 'dm-toctou-reconf',
            label: 'ToctouReconf',
          },
        ],
        bindings: [{ sessionId: 'sess-toctou-reconf', targetId: targetId6, afterSeq: 0, state: 'active' }],
      })
      // createCount === 3 is inst3 starting during reconfigure Loop 2.
      const prevCreate = toctouProvider.create
      toctouProvider.create = async (input) => {
        if (createCount === 2) await mkdir(unmountedWs6, { recursive: true })
        return prevCreate(input)
      }
      await runtime5.reconfigure!({ instances: [inst1, inst2, inst3, inst4] })

      const realLateWs6 = await realpath(unmountedWs6)
      expect(f5.init.store.get(legacyKey6)).toBeUndefined()
      expect(f5.init.store.get(`bindings:${key6}`)).toMatchObject({
        bindings: [{ sessionId: 'sess-toctou-reconf', targetId: targetId6, workspace: realLateWs6 }],
      })
      expect(runtime5.sessionAttachments!('sess-toctou-reconf')).toMatchObject([
        { instanceId: 'fourth', targetId: targetId6 },
      ])
      await f5.stop()
    }
  }

  // Part D (Cross-Package Prerequisite #6): runtime.status().reconfiguring is true synchronously on reconfigure(),
  // stays true across queued reconfigure() transitions without a gap, and is absent once all settle.
  {
    const f = await fixture()
    let holdStartCount = 0
    const startReleases: Array<() => void> = []
    const startMarks: Array<() => void> = []
    const nextStartEntered = () =>
      new Promise<void>((resolve) => {
        startMarks.push(resolve)
      })
    const provider: ChannelProvider = {
      ...f.provider,
      async create() {
        if (holdStartCount > 0) {
          holdStartCount--
          startMarks.shift()?.()
          await new Promise<void>((resolve) => {
            startReleases.push(resolve)
          })
        }
        const a = new FakeChannel()
        f.adapters.push(a)
        return a
      },
    }
    const first: ChannelInstance = {
      id: 'first',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    const second: ChannelInstance = {
      id: 'second',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    const third: ChannelInstance = {
      id: 'third',
      mode: 'shared',
      credentialRefs: {},
      allowFrom: [],
      requireMention: true,
    }
    Object.assign(f.init, { config: { instances: [first] } })
    const runtime = await startChannelBridge(provider, f.init, f.options)
    cleanups.push(f.stop)

    const beforeStatus = runtime.status() as Record<string, unknown>
    expect(beforeStatus.reconfiguring).toBeUndefined()
    expect('reconfiguring' in beforeStatus).toBe(false)

    // 1) Synchronously right after calling reconfigure(cfg1), status().reconfiguring MUST already be true.
    holdStartCount = 2
    const firstEntered = nextStartEntered()
    const r1 = runtime.reconfigure!({ instances: [first, second] })
    expect((runtime.status() as Record<string, unknown>).reconfiguring).toBe(true)
    await firstEntered
    expect((runtime.status() as Record<string, unknown>).reconfiguring).toBe(true)

    // 2) Queue r2 while r1 is in flight: status().reconfiguring MUST remain true right as r1 settles until r2 settles!
    const secondEntered = nextStartEntered()
    const r2 = runtime.reconfigure!({ instances: [first, second, third] })
    let statusAtR1Settle: unknown
    const r1Observed = r1.then(() => {
      statusAtR1Settle = (runtime.status() as Record<string, unknown>).reconfiguring
    })
    startReleases.shift()!()
    await r1Observed
    expect(statusAtR1Settle).toBe(true)
    expect((runtime.status() as Record<string, unknown>).reconfiguring).toBe(true)

    await secondEntered
    expect((runtime.status() as Record<string, unknown>).reconfiguring).toBe(true)
    startReleases.shift()!()
    await r2
    const afterStatus = runtime.status() as Record<string, unknown>
    expect(afterStatus.reconfiguring).toBeUndefined()
    expect('reconfiguring' in afterStatus).toBe(false)
    await f.stop()
  }
})
