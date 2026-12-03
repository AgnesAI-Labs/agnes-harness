import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChannelInstance, ChannelProvider, ProfileManagedInit } from '@agnes/extension-api'
import { afterEach, expect, it, vi } from 'vitest'
import type { CardBlock } from '../src/adapter.js'
import { channelBindingSnapshot, startChannelBridge } from '../src/bridge.js'
import { createTargetRouter } from '../src/targets.js'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '../testkit/index.js'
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
  for (const adapter of f.adapters)
    adapter.emit({
      kind: 'message',
      eventId: 'same-event',
      messageId: 'message',
      accountId: 'account',
      text: '@bot hello',
      attachments: [],
      at: '2026-11-05T00:00:00Z',
      chat: { id: 'same-chat', type: 'group' },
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
  for (const adapter of f.adapters)
    adapter.emit({
      kind: 'message',
      eventId: 'after-binding',
      messageId: 'new-message',
      text: 'new task',
      attachments: [],
      accountId: 'account',
      at: new Date().toISOString(),
      chat: { id: 'same-chat', type: 'group' },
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
  f.adapters[2]!.emit({
    kind: 'message',
    eventId: 'restart-message',
    messageId: 'restart-message',
    accountId: 'account',
    text: '@bot continue',
    attachments: [],
    at: new Date().toISOString(),
    chat: { id: 'same-chat', type: 'group' },
    sender: { userId: 'user', raw: {} },
    mentions: { bot: true, replyToBot: false, quoteBot: false },
  })
  await vi.waitFor(() => expect(f.clients[2]!.calls.some((call) => call.method === 'followUp')).toBe(true))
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
      f.adapters.push(a)
      return a
    },
  }
  Object.assign(f.init, {
    config: { instances: [{ ...f.instance, credentialRefs: { token: 'secret://channel/token' } }] } as never,
  })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  expect(f.options.resolveSecret).toHaveBeenCalledWith('secret://channel/token')
  f.abort.abort()
  await f.stop()
  expect(() => runtime.status()).toThrow()
  expect(f.adapters[0]?.connected).toBe(false)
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
  expect(f.init.store.get(`bindings:${key}`)).toEqual(legacyState)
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

it('invalidates bindings when workspace or agent changes while preserving sibling bindings', async () => {
  const f = await fixture()
  const otherWorkspace = await mkdtemp(join(tmpdir(), 'agh-channel-ws-'))
  cleanups.push(() => rm(otherWorkspace, { recursive: true, force: true }))
  const second: ChannelInstance = { ...f.instance, id: 'second' }
  Object.assign(f.init, { config: { instances: [f.instance, second] } })
  const runtime = await startChannelBridge(f.provider, f.init, f.options)
  cleanups.push(f.stop)
  const sessionA = { id: 'web-session-a', workspace: f.root }
  for (let i = 0; i < 2; i++) {
    f.clients[i]!.setTimeline(sessionA.id, {
      sessionId: sessionA.id,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    })
    f.adapters[i]!.emit(dm('hello', { eventId: `seed-${i}` }))
  }
  const viewA = (await runtime.session!(sessionA)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  for (const row of viewA.instances)
    await runtime.binding!(
      'bind',
      { instanceId: row.id, targetId: row.targets[0]!.id, expectedVersion: row.version },
      sessionA,
    )

  // Changing `first` workspace clears `first` bindings while keeping `second` intact.
  await runtime.reconfigure!({
    instances: [{ ...f.instance, workspace: otherWorkspace }, second],
  })
  const sessionB = { id: 'web-session-b', workspace: otherWorkspace }
  expect(await runtime.session!(sessionB)).toMatchObject({
    instances: [{ id: 'first', targets: [], bindings: [] }],
  })
  expect(await runtime.session!(sessionA)).toMatchObject({
    instances: [{ id: 'second', bindings: [{ state: 'active' }] }],
  })

  // Bind `first` in `otherWorkspace`, then change `agent` -> invalidates bindings.
  f.clients[2]!.setTimeline(sessionB.id, {
    sessionId: sessionB.id,
    upto: 1,
    generation: 1,
    opState: null,
    turns: [],
    nodes: [],
  })
  f.adapters[2]!.emit(dm('hello in b', { eventId: 'seed-b' }))
  const viewB = (await runtime.session!(sessionB)) as {
    instances: { id: string; version: number; targets: { id: string }[] }[]
  }
  await runtime.binding!(
    'bind',
    {
      instanceId: 'first',
      targetId: viewB.instances[0]!.targets[0]!.id,
      expectedVersion: viewB.instances[0]!.version,
    },
    sessionB,
  )
  await runtime.reconfigure!({
    instances: [{ ...f.instance, workspace: otherWorkspace, agent: 'default' }, second],
  })
  expect(await runtime.session!(sessionB)).toMatchObject({
    instances: [{ id: 'first', targets: [], bindings: [] }],
  })
  expect(await runtime.session!(sessionA)).toMatchObject({
    instances: [{ id: 'second', bindings: [{ state: 'active' }] }],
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
    bindings: [{ sessionId: 'web-session', targetId, afterSeq: 0, state: 'active' }],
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
  const scopeFp = createHash('sha256')
    .update(
      JSON.stringify({
        credentialRefs: f.instance.credentialRefs,
        workspace: f.instance.workspace,
        agent: f.instance.agent,
      }),
    )
    .digest('hex')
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
