import { type ChannelProvider, splitChannelText } from '@agnes/extension-api'
import {
  type ChannelConformanceGateway,
  type ChannelConformanceInboundMessage,
  channelConformance,
} from '@agnes/extension-api/testkit'
import type { DaemonNotice, EventEnvelope, HarnessMeta, UITimeline } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { ChannelAdapter, ChannelEvent, MessageEvent } from '../src/adapter.js'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '../testkit/index.js'

const message = (text = '@bot hello'): MessageEvent => ({
  kind: 'message',
  eventId: 'e1',
  messageId: 'm1',
  accountId: 'account',
  at: '2026-09-11T00:00:00Z',
  text,
  chat: { id: 'c1', type: 'group' },
  sender: { userId: 'u1', raw: { staffId: 'u1', phone: 'secret' } },
  attachments: [],
  mentions: { bot: true, replyToBot: false, quoteBot: false },
})

describe('FakeChannel', () => {
  it('delivers inbound events, maps messages and commands, and whitelists credentials', async () => {
    const received: MessageEvent[] = []
    const channel = new FakeChannel()
    await channel.connect({
      credentials: {},
      signal: new AbortController().signal,
      onEvent: (event) => {
        if (event.kind === 'message') received.push(event)
      },
      log: { info() {}, warn() {}, error() {} },
    })
    channel.emit(message())
    expect(received).toHaveLength(1)

    const intent = channel.toSession(message(), { tenant: 'tenant', agent: 'agent' })
    expect(intent).toMatchObject({
      sessionKey: 'agnes:tenant:agent:fake:group:c1',
      kind: 'message',
      content: [{ type: 'text', text: 'hello' }],
    })
    expect(intent?.credential.raw).toEqual({ staffId: 'u1' })
    expect(
      channel.toSession(message('/help now please'), { tenant: 'tenant', agent: 'agent' }),
    ).toMatchObject({
      kind: 'command',
      command: { name: 'help', args: ['now', 'please'] },
    })
  })

  it('records send/update, exposes overridden capabilities, and stops delivery after disconnect', async () => {
    const onEvent = vi.fn()
    const channel = new FakeChannel({ caps: { edit: false, card: false } })
    await channel.connect({
      credentials: {},
      signal: new AbortController().signal,
      onEvent,
      log: { info() {}, warn() {}, error() {} },
    })
    const outbound = { blocks: [{ kind: 'text' as const, markdown: 'hi' }] }
    const ref = await channel.send({ chatId: 'c1' }, outbound)
    await channel.update(ref, outbound)
    expect(channel.sent).toEqual([{ target: { chatId: 'c1' }, msg: outbound, ref }])
    expect(channel.updates).toEqual([{ ref, msg: outbound }])
    expect(channel.capabilities()).toMatchObject({ edit: false, card: false })
    expect(channel.manifest.capabilities.edit).toBe(true)

    await channel.disconnect()
    channel.emit(message())
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('returns null for unsupported inbound shapes and malformed actions', () => {
    const channel = new FakeChannel()
    const joined = { ...message(), kind: 'groupJoin' as const }
    expect(channel.toSession(joined, { tenant: 't', agent: 'a' })).toBeNull()
    expect(
      channel.onApprovalAction({ ...message(), kind: 'cardAction', cardBizId: 'c', value: 'bad' }),
    ).toBeNull()
    expect(
      channel.onApprovalAction({
        ...message(),
        kind: 'cardAction',
        cardBizId: 'c',
        value: 'appr:#0:allow_once',
      }),
    ).toBeNull()
    expect(
      channel.onSlotAction?.({ ...message(), kind: 'cardAction', cardBizId: 'c', value: 'slot:0:accept' }),
    ).toBeNull()
  })
})

describe('createFakeClient', () => {
  it('replays SESSION_NOT_FOUND once, creates a session, and records calls', async () => {
    const client = createFakeClient()
    client.fireNotFound('k')
    await expect(client.session.attach('k')).rejects.toMatchObject({ code: -32003 })
    const session = await client.session.new({ cwd: '/workspace', preset: 'channel', sessionKey: 'k' })
    expect(session.id).toBe('k')
    await session.followUp('hello', { commandId: 'cmd-1' })
    expect(client.calls.map((call) => call.method)).toEqual(['session.attach', 'session.new', 'followUp'])
    expect((await client.session.attach('k')).id).toBe('k')
  })

  it('streams pushed events and returns scripted timelines', async () => {
    const client = createFakeClient()
    const session = await client.session.attach('k')
    const timeline: UITimeline = {
      sessionId: 'k',
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [],
    }
    client.setTimeline('k', timeline)
    expect(await session.projectUI()).toEqual(timeline)

    const iterator = session.events()[Symbol.asyncIterator]()
    client.pushEvent('k', {
      ...(event() as EventEnvelope),
      _meta: meta(),
    })
    await expect(iterator.next()).resolves.toMatchObject({ value: { seq: 1 }, done: false })
  })

  it('scripts API and approval failures, claim outcomes, notices, and records facade calls', async () => {
    const client = createFakeClient({
      apis: { families: [{ name: 'custom', methods: ['x'], guidance: 'test' }] },
      decideError: -32008,
    })
    expect((await client.apis()).families[0]?.name).toBe('custom')
    client.claimResults.set('event:e1', false)
    await expect(client.claim.once('event', 'e1')).resolves.toBe(false)
    await expect(
      client.approval.decide(
        {
          sessionId: 's',
          id: 'd',
          revision: 1,
          commandId: 'c',
          response: { option: 'allowed-once', value: null },
        },
        { sourceCredential: { kind: 'local' } },
      ),
    ).rejects.toMatchObject({
      code: -32008,
    })

    const notices: unknown[] = []
    const dispose = client.on('notice', (notice) => notices.push(notice))
    const notice: DaemonNotice = { kind: 'resumed', detail: {}, at: '2026-09-11T00:00:00Z' }
    client.emitNotice(notice)
    dispose()
    client.emitNotice(notice)
    expect(notices).toEqual([notice])
    expect(client.calls.map((call) => call.method)).toEqual(['apis', 'claim.once', 'approval.decide'])
  })
})

function event(): EventEnvelope {
  return {
    seq: 1,
    ts: '2026-09-11T00:00:00Z',
    id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
    type: 'turn/start',
    data: { turn: 1, trigger: 'prompt' },
    actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'principal',
    trust: 'trusted',
  }
}

function meta(): HarnessMeta {
  return {
    promptTurnId: 'turn-1',
    eventSequence: 1,
    generation: 1,
    lane: 'main',
    phase: 'event',
  }
}

describe('splitChannelText', () => {
  it('returns empty array for empty text and single chunk when within limit', () => {
    expect(splitChannelText('', 10)).toEqual([])
    expect(splitChannelText('hello', 5)).toEqual(['hello'])
    expect(splitChannelText('hello', 100)).toEqual(['hello'])
  })

  it('prefers paragraph, newline, and whitespace boundaries while preserving exact text', () => {
    expect(splitChannelText('para1\n\npara2\n\npara3', 10)).toEqual(['para1\n\n', 'para2\n\n', 'para3'])
    expect(splitChannelText('line1\nline2\nline3', 8)).toEqual(['line1\n', 'line2\n', 'line3'])
    expect(splitChannelText('alpha beta gamma', 10)).toEqual(['alpha ', 'beta gamma'])
    expect(splitChannelText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij'])
    expect(splitChannelText('\n\nab', 1)).toEqual(['\n', '\n', 'a', 'b'])
    expect(splitChannelText('a\n\nb', 1)).toEqual(['a', '\n', '\n', 'b'])
  })

  it('never splits surrogate pairs (emojis / astral chars), even at tight boundaries', () => {
    const cases: readonly [string, number][] = [
      ['😀😀😀', 3],
      ['😀😀😀', 2],
      ['a🙂b🙂c', 2],
      ['🙂a', 1],
      ['hello 😀 world 😀 end', 8],
    ]
    for (const [text, max] of cases) {
      const chunks = splitChannelText(text, max)
      expect(chunks.join('')).toBe(text)
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0)
        // Must be valid well-formed UTF-16 with zero lone surrogates.
        for (let i = 0; i < chunk.length; i++) {
          const code = chunk.charCodeAt(i)
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = chunk.charCodeAt(i + 1)
            expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
            i++
          } else {
            expect(code >= 0xdc00 && code <= 0xdfff).toBe(false)
          }
        }
        if (max >= 2) expect(chunk.length).toBeLessThanOrEqual(max)
      }
    }
  })

  it('rejects invalid maxChars', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => splitChannelText('hello', bad)).toThrow(RangeError)
    }
  })
})

describe('channelConformance', () => {
  function toEvent(msg: ChannelConformanceInboundMessage): MessageEvent {
    return {
      kind: 'message',
      eventId: msg.eventId,
      messageId: msg.messageId ?? `m-${msg.eventId}`,
      accountId: msg.accountId ?? 'acct-1',
      at: '2026-12-01T00:00:00Z',
      chat: {
        id: msg.chatId,
        type: msg.chatType ?? 'dm',
        ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
      },
      sender: {
        userId: msg.userId ?? 'u-1',
        ...(msg.displayName !== undefined ? { displayName: msg.displayName } : {}),
        raw: { staffId: msg.userId ?? 'u-1', disallowedPrivateField: 'must-be-dropped' },
      },
      text: msg.text,
      attachments: [],
      mentions: { bot: msg.mentionsBot ?? false, replyToBot: false, quoteBot: false },
    }
  }

  function createWellBehavedFixture(overrides?: {
    manifest?: typeof FAKE_MANIFEST
    createAdapter?: (config: unknown) => ChannelAdapter
    staleLeak?: boolean
    crossBleed?: boolean
    randomizeEventId?: boolean
    leakSecretToLog?: boolean
    leakSecretInError?: boolean
  }) {
    const manifest = overrides?.manifest ?? {
      ...FAKE_MANIFEST,
      credentials: { required: ['token'], optional: [], exposes: ['staffId'] },
    }
    const lastHandlers = new Map<ChannelAdapter, (event: ChannelEvent) => void>()
    const allLiveOnEvents = new Set<(event: ChannelEvent) => void>()
    const adaptersByToken = new Map<string, ChannelAdapter>()
    const staleHandlers = new Map<string, (event: ChannelEvent) => void>()
    const seenEventIds = new Set<string>()

    const createProvider = (): ChannelProvider => ({
      id: manifest.id,
      version: '1.0.0',
      manifest,
      create({ config }) {
        if (overrides?.createAdapter) return overrides.createAdapter(config)
        const inner = new FakeChannel({ manifest })
        let tokenValue = ''
        let liveOnEvent: ((event: ChannelEvent) => void) | undefined
        const adapter: ChannelAdapter = {
          manifest: inner.manifest,
          async connect(options) {
            tokenValue = options.credentials.token ?? ''
            liveOnEvent = options.onEvent
            if (overrides?.leakSecretToLog) {
              options.log.info(`connected using ${tokenValue}`)
            }
            const deliver = (event: ChannelEvent) => {
              let out: ChannelEvent = event
              if (overrides?.randomizeEventId && event.kind === 'message') {
                if (seenEventIds.has(event.eventId)) {
                  out = { ...event, eventId: `rand-${Math.random()}` }
                } else {
                  seenEventIds.add(event.eventId)
                }
              }
              if (overrides?.crossBleed) {
                for (const listener of allLiveOnEvents) listener(out)
              } else {
                options.onEvent(out)
              }
            }
            lastHandlers.set(adapter, deliver)
            allLiveOnEvents.add(options.onEvent)
            adaptersByToken.set(tokenValue, adapter)
            await inner.connect({
              ...options,
              onEvent: deliver,
            })
            if (overrides?.staleLeak) {
              staleHandlers.set(tokenValue, deliver)
            }
          },
          async disconnect() {
            if (liveOnEvent) allLiveOnEvents.delete(liveOnEvent)
            lastHandlers.delete(adapter)
            await inner.disconnect()
          },
          toSession: (event, ctx) => inner.toSession(event, ctx),
          resolveScope: (event) => inner.resolveScope(event),
          render: (node, ctx) => inner.render(node, ctx),
          send: async (target, msg) => {
            if (overrides?.leakSecretInError && target.chatId === 'error-chat') {
              throw new Error(`upstream rejected ${tokenValue}`)
            }
            return inner.send(target, msg)
          },
          update: (ref, msg) => inner.update(ref, msg),
          renderApproval: (req, key) => inner.renderApproval(req, key),
          onApprovalAction: (ev) => inner.onApprovalAction(ev),
          credentialOf: (ev) => inner.credentialOf(ev),
          capabilities: () => inner.capabilities(),
        }
        return adapter
      },
    })

    const fakeGateway: ChannelConformanceGateway = {
      credentials: (instanceId) => ({ token: ['tok', instanceId, 'value'].join('-') }),
      emitMessage(instanceId, msg, adapter) {
        const token = ['tok', instanceId, 'value'].join('-')
        const target = adapter ?? adaptersByToken.get(token)
        if (!target) return
        const event = toEvent(msg)
        const fake = target as unknown as { emit?: (ev: ChannelEvent) => void }
        if (typeof fake.emit === 'function') {
          fake.emit(event)
          return
        }
        // Trigger through FakeChannel inner state via registered handler only when connected,
        // or stale handler when testing staleLeak.
        const stale = staleHandlers.get(token)
        if (overrides?.staleLeak && stale) {
          stale(event)
          return
        }
        const handler = lastHandlers.get(target)
        if (handler) handler(event)
      },
      emitStaleMessage(instanceId, msg) {
        const token = ['tok', instanceId, 'value'].join('-')
        const stale = staleHandlers.get(token)
        if (stale) stale(toEvent(msg))
      },
      ...(overrides?.leakSecretInError
        ? {
            triggerSendError: async (adapter: ChannelAdapter) => {
              await adapter.send({ chatId: 'error-chat' }, { blocks: [{ kind: 'text', markdown: 'x' }] })
            },
          }
        : {}),
    }

    return { createProvider, fakeGateway }
  }

  it('passes for a well-behaved ChannelProvider and returns every completed check name', async () => {
    const passed = await channelConformance(createWellBehavedFixture())
    expect(passed).toEqual([
      'manifest',
      'manifest-identity',
      'capabilities',
      'multi-instance-isolation',
      'epoch-fencing',
      'duplicate-event-id',
      'outbound-and-safe-errors',
    ])
  })

  it('fails when adapter.manifest differs from provider.manifest', async () => {
    const base = createWellBehavedFixture({
      createAdapter: () => new FakeChannel({ manifest: { ...FAKE_MANIFEST, displayName: 'Different' } }),
    })
    await expect(channelConformance(base)).rejects.toThrow(/manifest/i)
  })

  it('fails when adapter.capabilities() exceeds provider.manifest.capabilities', async () => {
    const limited = {
      ...FAKE_MANIFEST,
      capabilities: { ...FAKE_MANIFEST.capabilities, edit: false, card: false },
      events: { supported: ['message' as const] },
      credentials: { required: ['token'], optional: [], exposes: ['staffId'] },
    }
    const base = createWellBehavedFixture({
      manifest: limited,
      createAdapter: () => new FakeChannel({ manifest: limited, caps: { edit: true } }),
    })
    await expect(channelConformance(base)).rejects.toThrow(/capabilit/i)
  })

  it('fails when an adapter leaks stale-epoch callbacks after disconnect', async () => {
    await expect(channelConformance(createWellBehavedFixture({ staleLeak: true }))).rejects.toThrow(
      /stale|epoch|disconnect/i,
    )
  })

  it('fails when concurrent instances bleed inbound events across each other', async () => {
    await expect(channelConformance(createWellBehavedFixture({ crossBleed: true }))).rejects.toThrow(
      /isolation|instance/i,
    )
  })

  it('fails when an adapter replaces duplicate eventIds with random values', async () => {
    await expect(channelConformance(createWellBehavedFixture({ randomizeEventId: true }))).rejects.toThrow(
      /eventId|duplicate/i,
    )
  })

  it('fails when an adapter leaks credential values to logs or errors', async () => {
    await expect(channelConformance(createWellBehavedFixture({ leakSecretToLog: true }))).rejects.toThrow(
      /credential|secret|leak/i,
    )
    await expect(channelConformance(createWellBehavedFixture({ leakSecretInError: true }))).rejects.toThrow(
      /credential|secret|leak/i,
    )
  })
})
