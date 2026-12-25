import { MemoryStorage } from '@agnes/core'
import { fakeSeams } from '@agnes/core/testkit'
import type { ChannelTargetEvent, PersistenceMetadataNamespace } from '@agnes/extension-api'
import type { CardBlock, TextBlock } from '@agnes/extension-api/channel-contract'
import type { Actor } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { ServiceRegistry } from '../../src/ext-host/services.js'
import { ProfileActivations } from '../../src/profile/activation.js'
import { CHANNEL_PAIRING_OWNER, createChannelPairingApprovals } from '../../src/profile/channel-pairing.js'
import {
  type ChannelTargetLink,
  ChannelTargets,
  deniedChannelTargets,
} from '../../src/profile/channel-targets.js'
import { createProfileServiceRuntime } from '../../src/profile/runtime.js'

const CHANNEL = '@sample/chat#plugin/aa'
const DESK = { owner: '@sample/desk#plugin/bb', service: 'desk' }
const OTHER = { owner: '@sample/other#plugin/cc', service: 'desk' }
const PAIR_ID = 'a'.repeat(32)
const actor: Actor = { id: 'operator', org: 'local', role: 'user', deptPath: [], attrs: {} }

function namespace(): PersistenceMetadataNamespace {
  const map = new Map<string, unknown>()
  return {
    get: (key) => structuredClone(map.get(key)),
    set: (key, value) => void map.set(key, structuredClone(value)),
    delete: (key) => void map.delete(key),
    entries: () => [...map].map(([key, value]) => ({ key, value: structuredClone(value) })),
    transaction: (work) => work(),
  }
}

type Sent = {
  chatId: { chatId: string; accountId: string; chatType: 'dm' }
  block: TextBlock | CardBlock
  key: string
}

const CHANNEL_CHARS = 1000

/** What a channel without cards receives for a card: the title, body and a numbered button list. */
function cardText(block: CardBlock) {
  const lines = [block.title ? `【${block.title}】` : '', block.body]
  for (const [index, action] of (block.actions ?? []).entries()) lines.push(`${index + 1}. ${action.label}`)
  lines.push(`回复 ${block.actions?.map((_, index) => index + 1).join(' / ')} 选择`)
  return lines.filter((line, index) => index > 0 || line).join('\n')
}

function link(sent: Sent[], over: Partial<ChannelTargetLink> = {}) {
  let next = 0
  const self: ChannelTargetLink = {
    provider: 'chat',
    textChars: CHANNEL_CHARS,
    card: true,
    cardBytes: 400,
    rendered: (block) =>
      block.kind === 'text' ? block.markdown.length : (self.card ? block.body : cardText(block)).length,
    connected: () => true,
    async send(
      chatId: { chatId: string; accountId: string; chatType: 'dm' },
      block: TextBlock | CardBlock,
      key: string,
    ) {
      sent.push({ chatId, block, key })
      return { messageId: `m-${++next}` }
    },
    ...over,
  }
  return self
}

const chat = {
  id: PAIR_ID,
  accountId: 'app-1',
  credentials: 'fp-1',
  route: 'route-1',
  chatId: 'dm-1',
  userId: 'owner',
  label: 'Owner',
}
const service = (targets: ChannelTargets, target = DESK, abort = new AbortController()) => ({
  abort,
  port: targets.port({
    ...target,
    packageId: target.owner.split('#')[0]!,
    signal: abort.signal,
    assertCurrent() {},
  }),
})

function paired() {
  const store = namespace()
  const targets = new ChannelTargets(store)
  const sent: Sent[] = []
  const bridge = targets.bridge(CHANNEL)
  bridge.attach('desk-bot', link(sent))
  const desk = service(targets)
  const changed = vi.fn()
  desk.port.onPairingChange(changed)
  const { code } = targets.mint({ channel: CHANNEL, instanceId: 'desk-bot' }, DESK)
  expect(bridge.confirm('desk-bot', code.toLowerCase().replace('-', ' '), chat)).toEqual({
    label: '@sample/desk',
  })
  expect(changed).toHaveBeenCalledOnce()
  return { store, targets, bridge, desk, sent }
}

describe('channel targets', () => {
  it('refuses every call of a service without the reviewed declaration', async () => {
    await expect(deniedChannelTargets.pairing()).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    await expect(deniedChannelTargets.send(PAIR_ID, { deliveryKey: 'k', text: 't' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    expect(() => deniedChannelTargets.onEvent(async () => {})).toThrow()
  })

  it('refuses a code for an instance a bundled app claimed whole, and reports a live code as pending', () => {
    const targets = new ChannelTargets(namespace())
    const instance = { channel: CHANNEL, instanceId: 'desk-bot' }
    service(targets)
    const bridge = targets.bridge(CHANNEL)
    const state = { claimed: true }
    bridge.attach('desk-bot', link([], { claimed: () => state.claimed }))
    expect(targets.mintRefusal(instance, DESK)).toBe('CHANNEL_CLAIMED')
    expect(() => targets.mint(instance, DESK)).toThrow(
      expect.objectContaining({ data: { code: 'CHANNEL_CLAIMED' } }),
    )
    expect(bridge.pending('desk-bot')).toBe(false)
    state.claimed = false
    targets.mint(instance, DESK)
    // While the code is live, the instance cannot be claimed whole.
    expect(bridge.pending('desk-bot')).toBe(true)
    expect(bridge.pending('other-bot')).toBe(false)
  })

  it('mints a code only for a running unpaired service on a connected instance, and voids it after five misses', () => {
    const targets = new ChannelTargets(namespace())
    const instance = { channel: CHANNEL, instanceId: 'desk-bot' }
    expect(targets.mintRefusal(instance, DESK)).toBe('TARGET_UNAVAILABLE')
    service(targets)
    expect(targets.mintRefusal(instance, DESK)).toBe('CHANNEL_UNAVAILABLE')
    const bridge = targets.bridge(CHANNEL)
    bridge.attach('desk-bot', link([]))
    const { code, expiresAt } = targets.mint(instance, DESK)
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/)
    expect(expiresAt).toBeGreaterThan(Date.now())
    expect(bridge.expectsCode('desk-bot', 'hello')).toBe(false)
    expect(bridge.expectsCode('other-bot', code)).toBe(false)
    expect(bridge.expectsCode('desk-bot', code)).toBe(true)
    for (let miss = 0; miss < 5; miss++) expect(bridge.confirm('desk-bot', 'WXYZ-2345', chat)).toBeUndefined()
    expect(bridge.expectsCode('desk-bot', code), 'five misses void the code').toBe(false)
    expect(bridge.confirm('desk-bot', code, chat)).toBeUndefined()
    expect(targets.targets()).toEqual([
      { ...DESK, packageId: '@sample/desk', label: '@sample/desk', paired: false },
    ])
  })

  it('gives the paired service its pairing and owner events, and refuses another package', async () => {
    const { targets, bridge, desk } = paired()
    expect(await desk.port.pairing()).toEqual({
      id: PAIR_ID,
      instanceId: 'desk-bot',
      provider: 'chat',
      userId: 'owner',
      chatId: 'dm-1',
      label: 'Owner',
      running: true,
      textChars: 605,
    })
    const pairing = bridge.find('desk-bot', 'dm-1')!
    await expect(bridge.deliver(pairing, {} as ChannelTargetEvent)).rejects.toMatchObject({
      data: { code: 'CHANNEL_UNAVAILABLE' },
    })
    const events: ChannelTargetEvent[] = []
    desk.port.onEvent(async (event) => void events.push(event))
    await bridge.deliver(pairing, { text: 'hi' } as ChannelTargetEvent)
    expect(events).toEqual([{ text: 'hi' }])
    const other = service(targets, OTHER)
    await expect(other.port.send(PAIR_ID, { deliveryKey: 'k', text: 'x' })).rejects.toMatchObject({
      data: { code: 'NOT_PAIRED' },
    })
    await expect(other.port.delivery(PAIR_ID, 'k')).rejects.toMatchObject({ data: { code: 'NOT_PAIRED' } })
    expect(await other.port.pairing()).toBeUndefined()
    expect(targets.mintRefusal({ channel: CHANNEL, instanceId: 'desk-bot' }, DESK)).toBe('TARGET_PAIRED')
    expect(bridge.paired('desk-bot', PAIR_ID)).toBe(true)
    expect(bridge.pairings('desk-bot')).toMatchObject([
      { id: PAIR_ID, target: { packageId: '@sample/desk' }, running: true },
    ])
  })

  it('sends one message per key, records the ledger and reads it back after a restart', async () => {
    const { store, desk, sent, bridge } = paired()
    await expect(desk.port.send(PAIR_ID, { deliveryKey: 'k1', text: 'x'.repeat(606) })).rejects.toMatchObject(
      {
        data: { code: 'TOO_LARGE' },
      },
    )
    expect(await desk.port.delivery(PAIR_ID, 'k1')).toEqual({ state: 'unknown' })
    expect(await desk.port.send(PAIR_ID, { deliveryKey: 'k1', text: 'remind' })).toEqual({ messageId: 'm-1' })
    expect(await desk.port.send(PAIR_ID, { deliveryKey: 'k1', text: 'remind' })).toEqual({ messageId: 'm-1' })
    expect(sent, 'a repeated key never sends twice').toHaveLength(1)
    expect(sent[0]).toMatchObject({
      chatId: { chatId: 'dm-1', accountId: 'app-1', chatType: 'dm' },
      block: { kind: 'text', markdown: 'remind' },
      key: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(await desk.port.delivery(PAIR_ID, 'k1')).toEqual({ state: 'delivered', messageId: 'm-1' })

    let release: () => void = () => {}
    bridge.attach('desk-bot', {
      ...link(sent),
      send: () => new Promise((resolve) => (release = () => resolve({ messageId: 'm-slow' }))),
    })
    const slow = desk.port.send(PAIR_ID, { deliveryKey: 'k2', text: 'slow' })
    expect(await desk.port.delivery(PAIR_ID, 'k2')).toEqual({ state: 'pending' })

    // Another process over the same store: pairings stay, a send it did not finish reads as unknown.
    const restarted = new ChannelTargets(store)
    const again = service(restarted)
    expect(await again.port.pairing()).toMatchObject({ id: PAIR_ID, running: false, provider: 'chat' })
    expect(await again.port.delivery(PAIR_ID, 'k1')).toEqual({ state: 'delivered', messageId: 'm-1' })
    expect(await again.port.delivery(PAIR_ID, 'k2')).toEqual({ state: 'unknown' })
    await expect(again.port.send(PAIR_ID, { deliveryKey: 'k3', text: 'x' })).rejects.toMatchObject({
      data: { code: 'CHANNEL_UNAVAILABLE' },
    })
    release()
    await slow

    bridge.attach('desk-bot', {
      ...link(sent),
      send: async () => {
        throw Object.assign(new Error('token=secret body'), { code: 'TARGET_UNCONFIRMED' })
      },
    })
    await expect(desk.port.send(PAIR_ID, { deliveryKey: 'k4', text: 'x' })).rejects.toEqual(
      expect.objectContaining({ data: { code: 'TARGET_UNCONFIRMED' } }),
    )
    expect(await desk.port.delivery(PAIR_ID, 'k4')).toEqual({ state: 'unknown' })
  })

  it('composes a titled text or a card with actions, and refuses invalid actions and an oversize card', async () => {
    const { desk, sent, bridge } = paired()
    await desk.port.send(PAIR_ID, { deliveryKey: 't', text: 'body', title: 'Heads up' })
    expect(sent.at(-1)?.block).toEqual({ kind: 'text', markdown: '**Heads up**\nbody' })
    const actions = [
      { id: 'pick:1', label: 'One', style: 'primary' as const },
      { id: 'pick:new', label: 'New', style: 'default' as const },
      { id: 'drop', label: 'Drop', style: 'danger' as const },
    ]
    await desk.port.send(PAIR_ID, { deliveryKey: 'c', text: 'which?', title: 'Pick', actions })
    expect(sent.at(-1)?.block).toEqual({
      kind: 'card',
      title: 'Pick',
      body: 'which?',
      actions: [
        { id: 'pick:1', label: 'One', style: 'primary' },
        { id: 'pick:new', label: 'New' },
        { id: 'drop', label: 'Drop', style: 'danger' },
      ],
    })
    await desk.port.send(PAIR_ID, { deliveryKey: 'u', text: 'which?', actions: [{ id: 'a', label: 'A' }] })
    expect(sent.at(-1)?.block, 'a card without a title').toEqual({
      kind: 'card',
      title: '',
      body: 'which?',
      actions: [{ id: 'a', label: 'A' }],
    })

    const count = sent.length
    const invalid: unknown[] = [
      [],
      Array.from({ length: 7 }, (_, index) => ({ id: `a${index}`, label: 'A' })),
      [{ id: 'has space', label: 'A' }],
      [{ id: 'x'.repeat(65), label: 'A' }],
      [
        { id: 'same', label: 'A' },
        { id: 'same', label: 'B' },
      ],
      [{ id: 'a', label: '' }],
      [{ id: 'a', label: 'x'.repeat(41) }],
      [{ id: 'a', label: 'two\nlines' }],
      [{ id: 'a', label: 'A', style: 'loud' }],
      'pick',
    ]
    for (const bad of invalid)
      await expect(
        desk.port.send(PAIR_ID, { deliveryKey: 'bad', text: 'x', actions: bad as never }),
        JSON.stringify(bad),
      ).rejects.toMatchObject({ data: { code: 'INVALID_PARAMS' } })
    for (const title of ['', 'x'.repeat(101), 'two\nlines', 7])
      await expect(
        desk.port.send(PAIR_ID, { deliveryKey: 'bad', text: 'x', title: title as never }),
      ).rejects.toMatchObject({ data: { code: 'INVALID_PARAMS' } })
    const big = Array.from({ length: 6 }, (_, index) => ({
      id: `${'i'.repeat(60)}${index}`,
      label: 'L'.repeat(40),
    }))
    await expect(
      desk.port.send(PAIR_ID, { deliveryKey: 'big', text: 'x', actions: big }),
      'a composed card over cardBytes',
    ).rejects.toMatchObject({ data: { code: 'TOO_LARGE' } })
    expect(sent, 'nothing refused reaches the channel').toHaveLength(count)
    expect(await desk.port.delivery(PAIR_ID, 'big')).toEqual({ state: 'unknown' })

    bridge.attach('desk-bot', link(sent, { card: false }))
    await desk.port.send(PAIR_ID, { deliveryKey: 'big', text: 'x', actions: big })
    expect(sent.at(-1)?.block.kind, 'a text-only channel degrades the card instead').toBe('card')
  })

  it('keeps what the platform adds around a send inside the channel limit', async () => {
    const { desk, sent, bridge } = paired()
    const limit = (await desk.port.pairing())!.textChars
    expect(limit, 'the reserve is the worst case of a title and six buttons').toBe(CHANNEL_CHARS - 395)
    const receivedLength = (block: TextBlock | CardBlock) =>
      block.kind === 'text' ? block.markdown.length : cardText(block).length

    await desk.port.send(PAIR_ID, { deliveryKey: 'titled', text: 'x'.repeat(limit), title: 'T'.repeat(100) })
    expect(receivedLength(sent.at(-1)!.block)).toBeLessThanOrEqual(CHANNEL_CHARS)

    bridge.attach('desk-bot', link(sent, { card: false }))
    const buttons = Array.from({ length: 6 }, (_, index) => ({ id: `b${index}`, label: 'L'.repeat(40) }))
    await desk.port.send(PAIR_ID, {
      deliveryKey: 'buttons',
      text: 'x'.repeat(limit),
      title: 'T'.repeat(100),
      actions: buttons,
    })
    expect(receivedLength(sent.at(-1)!.block), 'a text-only channel also gets the button list').toBe(
      CHANNEL_CHARS,
    )

    const count = sent.length
    bridge.attach('desk-bot', link(sent, { textChars: 300 }))
    expect((await desk.port.pairing())!.textChars, 'the reserve never drops the limit below one').toBe(1)
    await expect(
      desk.port.send(PAIR_ID, { deliveryKey: 'small', text: 'xx' }),
      'text over the reported limit',
    ).rejects.toMatchObject({ data: { code: 'TOO_LARGE' } })
    bridge.attach('desk-bot', link(sent, { rendered: () => CHANNEL_CHARS + 1 }))
    await expect(
      desk.port.send(PAIR_ID, { deliveryKey: 'long', text: 'x', title: 'Heads up' }),
      'rendered text over the channel limit',
    ).rejects.toMatchObject({ data: { code: 'TOO_LARGE' } })
    expect(sent, 'nothing refused reaches the channel').toHaveLength(count)
    expect(await desk.port.delivery(PAIR_ID, 'long')).toEqual({ state: 'unknown' })
  })

  it('delivers a click only on a message this service sent, under the id its send returned', async () => {
    const { desk, bridge, targets } = paired()
    const events: ChannelTargetEvent[] = []
    desk.port.onEvent(async (event) => void events.push(event))
    bridge.attach('desk-bot', {
      ...link([]),
      send: async () => ({ messageId: 'om-1', cardBizId: 'card-1' }),
    })
    await desk.port.send(PAIR_ID, { deliveryKey: 'c', text: 'which?', actions: [{ id: 'a', label: 'A' }] })
    const pairing = bridge.find('desk-bot', 'dm-1')!
    const click = (messageId: string, eventId: string): ChannelTargetEvent => ({
      kind: 'action',
      origin: 'owner',
      pairingId: PAIR_ID,
      instanceId: 'desk-bot',
      eventId,
      at: '2026-11-12T00:00:00Z',
      chat: { id: 'dm-1', type: 'dm' },
      sender: { userId: 'owner' },
      messageId,
      actionId: 'a',
    })
    await bridge.deliver(pairing, click('card-1', 'by-card-id'))
    await bridge.deliver(pairing, click('om-1', 'by-message-id'))
    await bridge.deliver(pairing, click('om-other', 'not-ours'))
    expect(events.map((event) => event.eventId)).toEqual(['by-card-id', 'by-message-id'])
    expect(events[0]).toMatchObject({ kind: 'action', messageId: 'om-1', actionId: 'a' })

    await desk.port.unpair(PAIR_ID)
    const sibling = service(targets, { owner: DESK.owner, service: 'sibling' })
    const siblingEvents: ChannelTargetEvent[] = []
    sibling.port.onEvent(async (event) => void siblingEvents.push(event))
    const { code } = targets.mint(
      { channel: CHANNEL, instanceId: 'desk-bot' },
      { owner: DESK.owner, service: 'sibling' },
    )
    bridge.confirm('desk-bot', code, chat)
    await bridge.deliver(bridge.find('desk-bot', 'dm-1')!, click('om-1', 'earlier-service'))
    expect(
      siblingEvents,
      'a sibling service paired later never gets clicks on the earlier service message',
    ).toEqual([])
  })

  it.each([0, 1])(
    'keeps retained cleanup usable when generation %s releases and closes its storage handle',
    (retired) => {
      vi.useFakeTimers()
      const store = namespace()
      const closed = [false, false]
      const handles = closed.map((_value, index) =>
        ChannelTargets.retain(
          'retained-channel-storage',
          () =>
            new Proxy(store, {
              get(target, key) {
                const method = Reflect.get(target, key)
                return (...args: unknown[]) => {
                  if (closed[index])
                    throw Object.assign(new Error('Host persistence handle is closed'), { code: 'E_CLOSED' })
                  return Reflect.apply(method, store, args)
                }
              },
            }),
        ),
      )
      try {
        expect(handles[1]!.targets).toBe(handles[0]!.targets)
        handles[retired]!.release()
        closed[retired] = true
        expect(() => handles[1 - retired]!.targets.releasePackage('@sample/desk')).not.toThrow()
        handles[1 - retired]!.release()
        closed[1 - retired] = true
        expect(() => vi.advanceTimersByTime(3_600_000)).not.toThrow()
      } finally {
        for (const handle of handles) handle.release()
        vi.useRealTimers()
      }
    },
  )

  it('releases pairings and ledger rows when either package is removed, and retains only current instances', async () => {
    const first = paired()
    await first.desk.port.send(PAIR_ID, { deliveryKey: 'k1', text: 'x' })
    first.targets.releasePackage('@sample/desk')
    expect(await first.desk.port.pairing()).toBeUndefined()
    expect(first.store.entries().filter((row) => row.key.startsWith('d:'))).toEqual([])
    const reinstalled = service(first.targets)
    expect(
      await reinstalled.port.pairing(),
      'a reinstalled package with the same id has no pairing',
    ).toBeUndefined()

    const second = paired()
    second.targets.releasePackage('@sample/chat')
    expect(await second.desk.port.pairing()).toBeUndefined()

    const third = paired()
    third.bridge.retain([{ id: 'desk-bot', credentials: 'fp-1' }])
    expect(await third.desk.port.pairing()).toBeDefined()
    third.bridge.retain([{ id: 'desk-bot', credentials: 'fp-2' }])
    expect(await third.desk.port.pairing(), 'changed credential references end the pairing').toBeUndefined()

    const fourth = paired()
    await fourth.desk.port.unpair(PAIR_ID)
    expect(await fourth.desk.port.pairing()).toBeUndefined()
    expect(() => fourth.targets.revoke(PAIR_ID)).toThrow()
  })
})

describe('pairing code approval', () => {
  function fixture() {
    const storage = new MemoryStorage()
    let now = Date.now()
    const targets = new ChannelTargets(namespace(), () => now)
    targets.bridge(CHANNEL).attach('desk-bot', link([]))
    service(targets)
    let runtime: ReturnType<typeof createProfileServiceRuntime> | undefined
    const approvals = createChannelPairingApprovals({
      targets,
      decisions: () => runtime!.hostDecisions('human'),
      clock: () => now,
    })
    runtime = createProfileServiceRuntime({
      profileId: 'default',
      hostOwners: new Map([[CHANNEL_PAIRING_OWNER, approvals.owner]]),
      registry: new ServiceRegistry(),
      activations: new ProfileActivations(namespace()),
      storage,
      metadata: { namespace: () => namespace() },
      log: { debug() {}, info() {}, warn() {}, error() {} },
      seams: fakeSeams({
        principals: {
          resolve: async () => actor,
          authorize: async () => ({ effect: 'allow', decisionId: 'permit', reason: 'fixture' }),
        },
      }),
      clock: () => now,
      signal: new AbortController().signal,
      networkAllow: [],
      audit: () => undefined,
    })
    const request = { instance: { channel: CHANNEL, instanceId: 'desk-bot' }, target: DESK }
    const answer = async (option: string) => {
      const [snapshot] = await runtime!.listDecisions('human')
      await runtime!.answerDecision(
        {
          handle: snapshot!.handle,
          revision: snapshot!.revision,
          commandId: `a:${option}`,
          response: { option, value: null },
        },
        'human',
      )
    }
    return { runtime, approvals, request, answer, targets, time: (ms: number) => (now += ms) }
  }

  it('asks a person first and returns the code once to the approved repeat, never persisting it', async () => {
    const f = fixture()
    const first = await f.approvals.mint(f.request, 'op-1')
    expect(first.receipt).toMatchObject({ state: 'approval-required', decision: { id: expect.any(String) } })
    expect(first.code).toBeUndefined()
    const listed = await f.runtime.listDecisions('human')
    expect(listed).toHaveLength(1)
    expect(listed[0]!.request.spec.presentation).toMatchObject({
      en: { title: 'Create a channel pairing code' },
    })
    expect((await f.approvals.mint(f.request, 'op-1')).receipt.state, 'still waiting').toBe(
      'approval-required',
    )
    await expect(
      f.approvals.mint({ ...f.request, target: OTHER }, 'op-1'),
      'the same operation with other parameters conflicts',
    ).rejects.toMatchObject({ data: { code: 'ID_CONFLICT' } })

    await f.answer('allowed-once')
    const approved = await f.approvals.mint(f.request, 'op-1')
    expect(approved.receipt).toMatchObject({ state: 'completed', output: { expiresAt: expect.any(Number) } })
    expect(approved.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    const replay = await f.approvals.mint(f.request, 'op-1')
    expect(replay.code, 'one approval, one code').toBeUndefined()
    expect(replay.receipt.state).toBe('completed')
    const { journal } = await f.runtime.hostDecisions('human')
    expect(JSON.stringify([...journal.operations.values()])).not.toContain(approved.code)
    expect(await f.runtime.listDecisions('human')).toEqual([])
  })

  it('refuses a rejected request and withdraws one whose target was paired meanwhile', async () => {
    const f = fixture()
    await f.approvals.mint(f.request, 'op-1')
    await f.answer('rejected')
    expect((await f.approvals.mint(f.request, 'op-1')).receipt).toMatchObject({
      state: 'refused',
      code: 'APPROVAL_REFUSED',
    })

    await f.approvals.mint(f.request, 'op-2')
    const { code } = f.targets.mint(f.request.instance, DESK)
    f.targets.bridge(CHANNEL).confirm('desk-bot', code, chat)
    expect(await f.runtime.listDecisions('human'), 'a request for a paired target is withdrawn').toEqual([])
    expect((await f.approvals.mint(f.request, 'op-2')).receipt).toMatchObject({
      state: 'refused',
      code: 'APPROVAL_WITHDRAWN',
    })
    await expect(f.approvals.mint(f.request, 'op-3')).rejects.toMatchObject({
      data: { code: 'TARGET_PAIRED' },
    })
  })
})

it.each(['unpair', 'abort', 'replace', 'reattach'])(
  'admits only owned watches and scopes interactions and edits to the live pairing on %s',
  async (action) => {
    const { targets, bridge, desk } = paired()
    desk.abort.abort()
    let owned = true
    let hold = false
    const checking = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const abort = new AbortController()
    const port = targets.port({
      ...DESK,
      packageId: '@sample/desk',
      signal: abort.signal,
      assertCurrent() {
        abort.signal.throwIfAborted()
      },
      async assertSession(id) {
        if (!owned || (id !== 'child' && id !== 'second')) throw new Error('foreign session')
        if (hold && id === 'second') {
          hold = false
          checking.resolve()
          await finish.promise
        }
      },
    })
    const stopped: string[] = []
    const edited: unknown[] = []
    const routed: string[][] = []
    const opening = Promise.withResolvers<void>()
    const ready = Promise.withResolvers<void>()
    const transport = link([], {
      async watchSession(route) {
        opening.resolve()
        await ready.promise
        return () => {
          stopped.push(route)
        }
      },
      async interaction(_event, routes) {
        routed.push([...routes])
        return true
      },
      async update(ref, block) {
        edited.push({ ...ref, block })
      },
    })
    const detach = bridge.attach('desk-bot', transport)
    await expect(port.watchSession(PAIR_ID, 'foreign')).rejects.toThrow('foreign')
    const pending = port.watchSession(PAIR_ID, 'child')
    await opening.promise
    const pairing = bridge.find('desk-bot', 'dm-1')
    if (!pairing) throw new Error('pairing missing')
    const event = {
      kind: 'cardAction' as const,
      eventId: 'e',
      accountId: 'app-1',
      cardBizId: 'card',
      value: 'action',
      chat: { id: 'dm-1', type: 'dm' as const },
      sender: { userId: 'owner', raw: {} },
      at: new Date().toISOString(),
    }
    await bridge.interact(pairing, { ...event, sender: { userId: 'stranger', raw: {} } })
    expect(routed).toEqual([])
    await bridge.interact(pairing, event)
    expect(routed, 'opening watches do not participate in interactions').toEqual([[]])
    ready.resolve()
    await pending
    await port.watchSession(PAIR_ID, 'child')
    await bridge.interact(pairing, event)
    expect(routed.at(1)).toHaveLength(1)
    owned = false
    await expect(bridge.interact(pairing, event)).rejects.toThrow('foreign')
    owned = true
    await expect(port.update(PAIR_ID, 'not-sent', { text: 'closed' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    const sent = await port.send(PAIR_ID, {
      deliveryKey: 'q',
      text: 'question',
      actions: [{ id: 'yes', label: 'Yes' }],
    })
    await port.update(PAIR_ID, sent.messageId, { text: 'closed' })
    expect(edited).toMatchObject([
      { chatId: 'dm-1', messageId: sent.messageId, block: { kind: 'text', markdown: 'closed' } },
    ])
    detach()
    expect(stopped).toHaveLength(1)
    const detachAgain = bridge.attach('desk-bot', transport)
    await port.watchSession(PAIR_ID, 'child')
    await port.watchSession(PAIR_ID, 'second')
    hold = true
    const interaction = bridge.interact(pairing, event)
    await checking.promise
    if (action === 'unpair') await port.unpair(PAIR_ID)
    else if (action === 'abort') abort.abort()
    else {
      if (action === 'reattach') detachAgain()
      bridge.attach('desk-bot', action === 'reattach' ? transport : { ...transport })
      await port.watchSession(PAIR_ID, 'child')
      await port.watchSession(PAIR_ID, 'second')
    }
    expect(stopped).toHaveLength(3)
    finish.resolve()
    await expect(interaction).rejects.toThrow()
    expect(routed).toHaveLength(2)
    if (action === 'abort') return
    if (action !== 'unpair') await port.unpair(PAIR_ID)
    await expect(port.update(PAIR_ID, sent.messageId, { text: 'late' })).rejects.toMatchObject({
      data: { code: 'NOT_PAIRED' },
    })
  },
)

function watchingService(
  owner: ChannelTargets,
  assertSession = async (id: string) => {
    if (id !== 'child') throw new Error('foreign')
  },
) {
  const abort = new AbortController()
  const port = owner.port({
    ...DESK,
    packageId: '@sample/desk',
    signal: abort.signal,
    assertCurrent() {},
    assertSession,
  })
  return { port, abort }
}

it.each(['reject', 'resolve'])('restores a pending watch before the old link can %s', async (outcome) => {
  const { targets, bridge, desk, store } = paired()
  desk.abort.abort()
  const { port, abort } = watchingService(targets)
  const old = Promise.withResolvers<() => void>()
  const oldStop = vi.fn()
  const opening = vi.fn(() => old.promise)
  const detach = bridge.attach('desk-bot', link([], { watchSession: opening }))
  const watch = () => port.watchSession(PAIR_ID, 'child')
  const original = watch()
  await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce())
  const saved = store.entries().filter(({ key }) => key.startsWith('w:'))
  expect(saved).toHaveLength(1)

  const next = Promise.withResolvers<() => void>()
  const stop = vi.fn()
  const resume = vi.fn(() => next.promise)
  detach()
  bridge.attach('desk-bot', link([], { watchSession: resume }))
  try {
    await vi.waitFor(() =>
      expect(resume, 'automatic recovery without another request').toHaveBeenCalledOnce(),
    )
    if (outcome === 'resolve') {
      next.resolve(stop)
      await watch()
    }
  } finally {
    if (outcome === 'reject') old.reject(new Error('channel stopped'))
    else old.resolve(oldStop)
    await Promise.allSettled([original])
  }
  if (outcome === 'reject') await expect(original).rejects.toThrow('channel stopped')
  else {
    await expect(original).rejects.toMatchObject({ data: { code: 'CHANNEL_UNAVAILABLE' } })
    expect(oldStop).toHaveBeenCalledOnce()
  }
  const concurrent = Promise.all([watch(), watch()])
  next.resolve(stop)
  await concurrent
  await watch()
  expect(resume).toHaveBeenCalledOnce()
  expect(store.entries().filter(({ key }) => key.startsWith('w:'))).toEqual(saved)
  expect(stop).not.toHaveBeenCalled()
  abort.abort()
  expect(stop).toHaveBeenCalledOnce()
  expect(oldStop).toHaveBeenCalledTimes(outcome === 'resolve' ? 1 : 0)
})

it.each(['reject', 'resolve', 'deny', 'abort'])(
  'hands off a pending route between services on one link: %s',
  async (outcome) => {
    const { targets, bridge, desk } = paired()
    desk.abort.abort()
    const first = watchingService(targets)
    const old = Promise.withResolvers<() => void>()
    const oldStop = vi.fn()
    const stop = vi.fn()
    let active = true
    const open = vi.fn(async () => {
      if (!active) return stop
      return old.promise.then(() => () => {})
    })
    open.mockImplementationOnce(() => old.promise)
    bridge.attach('desk-bot', link([], { watchSession: open }))
    const original = first.port.watchSession(PAIR_ID, 'child')
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
    first.abort.abort()
    const authorized = Promise.withResolvers<void>()
    let allowed = true
    const second = watchingService(targets, async () => {
      if (!allowed) throw new Error('foreign')
      authorized.resolve()
    })
    await authorized.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (outcome === 'deny') allowed = false
    if (outcome === 'abort') second.abort.abort()
    if (outcome === 'reject') {
      active = false
      old.reject(new Error('channel stopped'))
      await expect(original).rejects.toThrow('channel stopped')
    } else {
      old.resolve(() => {
        active = false
        oldStop()
      })
      await expect(original).rejects.toMatchObject({ data: { code: 'CHANNEL_UNAVAILABLE' } })
      expect(oldStop).toHaveBeenCalledOnce()
    }
    if (outcome === 'deny' || outcome === 'abort') {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(open).toHaveBeenCalledOnce()
    } else {
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
      await second.port.watchSession(PAIR_ID, 'child')
      expect(open).toHaveBeenCalledTimes(2)
      expect(stop).not.toHaveBeenCalled()
      second.abort.abort()
      expect(stop).toHaveBeenCalledOnce()
    }
  },
)

it.each(['detach', 'disconnect', 'unpair', 'revoke', 'abort'])(
  'releases a watch on %s during final authorization',
  async (action) => {
    const { targets, bridge, desk, store } = paired()
    desk.abort.abort()
    const checking = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const stop = vi.fn()
    let connected = true
    let attached = false
    const { port, abort } = watchingService(targets, async () => {
      if (!attached) return
      checking.resolve()
      await finish.promise
    })
    const detach = bridge.attach(
      'desk-bot',
      link([], {
        connected: () => connected,
        async watchSession() {
          attached = true
          return stop
        },
      }),
    )
    const request = port.watchSession(PAIR_ID, 'child')
    await checking.promise
    if (action === 'detach') detach()
    if (action === 'disconnect') connected = false
    if (action === 'unpair') await port.unpair(PAIR_ID)
    if (action === 'revoke') targets.revoke(PAIR_ID)
    if (action === 'abort') abort.abort()
    finish.resolve()
    const removed = action === 'unpair' || action === 'revoke'
    await expect(request).rejects.toMatchObject({
      data: { code: removed ? 'NOT_PAIRED' : 'CHANNEL_UNAVAILABLE' },
    })
    expect(store.entries().filter(({ key }) => key.startsWith('w:'))).toHaveLength(removed ? 0 : 1)
    expect(stop).toHaveBeenCalledOnce()
    abort.abort()
    expect(stop).toHaveBeenCalledOnce()
  },
)

it('shares a failed opening, allows retry and restores other sessions after a refusal or failure', async () => {
  const { targets, bridge, desk } = paired()
  desk.abort.abort()
  const allowed = new Set(['revoked', 'failed', 'child'])
  const { port, abort } = watchingService(targets, async (id) => {
    if (!allowed.has(id)) throw new Error('foreign')
  })
  const opening = vi.fn(async () => () => {})
  opening.mockRejectedValueOnce(new Error('unavailable'))
  const detach = bridge.attach('desk-bot', link([], { watchSession: opening }))
  const requests = [port.watchSession(PAIR_ID, 'revoked'), port.watchSession(PAIR_ID, 'revoked')]
  await Promise.all(requests.map((request) => expect(request).rejects.toThrow('unavailable')))
  expect(opening).toHaveBeenCalledOnce()
  for (const id of allowed) await port.watchSession(PAIR_ID, id)
  expect(opening).toHaveBeenCalledTimes(4)
  detach()
  allowed.delete('revoked')
  const resumed: string[] = []
  const stop = vi.fn()
  bridge.attach(
    'desk-bot',
    link([], {
      async watchSession(_route, id) {
        resumed.push(id)
        if (id === 'failed') throw new Error('unavailable')
        return stop
      },
    }),
  )
  await vi.waitFor(() => expect(resumed).toContain('child'))
  expect(resumed.sort()).toEqual(['child', 'failed'])
  abort.abort()
  expect(stop).toHaveBeenCalledOnce()
})

it('restores watched children and message edit context without a new inbound event, then revokes both on unpair', async () => {
  const { targets, bridge, desk, store } = paired()
  desk.abort.abort()
  const watched: string[] = []
  const edited: unknown[] = []
  const transport = (stop: () => void) =>
    link([], {
      async watchSession(route) {
        watched.push(route)
        return stop
      },
      async send() {
        return { messageId: 'm-card', cardBizId: 'biz-card', accountId: 'app-1', chatType: 'dm' }
      },
      async update(ref, block) {
        edited.push({ ref, block })
      },
    })
  const firstStop = vi.fn()
  bridge.attach('desk-bot', transport(firstStop))
  const { port: first, abort } = watchingService(targets)
  await first.watchSession(PAIR_ID, 'child')
  await first.send(PAIR_ID, { deliveryKey: 'question', text: 'Pick', actions: [{ id: 'a', label: 'A' }] })
  abort.abort()
  expect(firstStop).toHaveBeenCalledOnce()
  const restored = new ChannelTargets(store)
  const restoredBridge = restored.bridge(CHANNEL)
  const secondStop = vi.fn()
  const detach = restoredBridge.attach('desk-bot', transport(secondStop))
  const { port: second } = watchingService(restored)
  await vi.waitFor(() => expect(watched).toHaveLength(2))
  expect(watched.at(0)).toBe(watched.at(1))
  const replacementStop = vi.fn()
  restoredBridge.attach('desk-bot', transport(replacementStop))
  detach()
  await vi.waitFor(() => expect(watched).toEqual(Array(3).fill(watched[0])))
  expect(secondStop).toHaveBeenCalledOnce()
  expect(replacementStop).not.toHaveBeenCalled()
  await second.update(PAIR_ID, 'm-card', { text: 'Closed' })
  expect(edited).toMatchObject([
    {
      ref: { messageId: 'm-card', cardBizId: 'biz-card', chatId: 'dm-1', accountId: 'app-1', chatType: 'dm' },
    },
  ])
  await second.unpair(PAIR_ID)
  expect(replacementStop).toHaveBeenCalledOnce()
  expect(store.entries().filter(({ key }) => key.startsWith('w:') || key.startsWith('d:'))).toEqual([])
  const { code } = restored.mint({ channel: CHANNEL, instanceId: 'desk-bot' }, DESK)
  restored.bridge(CHANNEL).confirm('desk-bot', code, chat)
  await expect(second.update(PAIR_ID, 'm-card', { text: 'Late' })).rejects.toMatchObject({
    data: { code: 'CAPABILITY_DENIED' },
  })
})
