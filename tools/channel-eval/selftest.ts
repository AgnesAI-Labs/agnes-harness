// Self-check of the kit's own parts (simulator, adapter plugin, scripted model). No AGH, no model, no network
// beyond 127.0.0.1. It proves the test equipment does what the replays assume before any product is measured.
//
//   node --import tsx tools/channel-eval/selftest.ts [--port 4858]
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { scriptedReply } from './sim/scripted-model.ts'
import { startSimulator } from './sim/simulator.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const { values } = parseArgs({ options: { port: { type: 'string', default: '4858' } } })
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
async function until(read: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
    await sleep(20)
  }
}

const sim = await startSimulator({ port: Number(values.port) })
const dir = mkdtempSync(join(tmpdir(), 'sim-im-'))
let passed = 0
const ok = (label: string) => {
  passed += 1
  console.log(`ok ${passed} ${label}`)
}
try {
  copyFileSync(join(HERE, 'sim', 'plugin', 'index.mjs'), join(dir, 'index.mjs'))
  writeFileSync(join(dir, 'sim-config.json'), JSON.stringify({ baseUrl: sim.baseUrl, instances: [] }))
  const plugin = (await import(pathToFileURL(join(dir, 'index.mjs')).href)) as {
    main: { apply(ctx: unknown): void }
  }
  // biome-ignore lint/suspicious/noExplicitAny: the adapter is plain JavaScript
  let provider: any
  plugin.main.apply({ profileRuntime: { registerChannel: (value: unknown) => (provider = value) } })
  const adapter = provider.create({ config: {} })
  assert.throws(() => provider.create({ config: { baseUrl: 'https://open.feishu.cn' } }), /loopback/)
  ok('the adapter refuses any host other than 127.0.0.1')

  sim.addChat({ chat_id: 'oc_dm', name: 'dm', chat_mode: 'p2p', p2p_open_id: 'ou_a' })
  sim.addChat({ chat_id: 'oc_g', name: 'g', chat_mode: 'group' })
  // biome-ignore lint/suspicious/noExplicitAny: channel events are checked field by field below
  const events: any[] = []
  const states: string[] = []
  const controller = new AbortController()
  await adapter.connect({
    signal: controller.signal,
    onEvent: (event: unknown) => events.push(event),
    onStateChange: (state: { status: string }) => states.push(state.status),
    log: { info() {}, warn() {}, error() {}, debug() {} },
  })
  await until(() => sim.connected(), 'long connection')
  ok('long connection opens')

  sim.userMessage({
    event_id: 'ev1',
    message_id: 'om1',
    chat_id: 'oc_g',
    open_id: 'ou_a',
    text: '#ECHO t1',
    create_time: '1765425600000',
    thread_id: 'omt_1',
    root_id: 'om_root',
    parent_id: 'om_root',
    mention_bot: true,
  })
  await until(() => events.length === 1 && sim.pending().length === 0, 'first event acknowledged')
  assert.equal(events[0].kind, 'message')
  assert.deepEqual(events[0].chat, { id: 'oc_g', type: 'thread', threadId: 'omt_1' })
  assert.equal(events[0].text, '#ECHO t1')
  assert.equal(events[0].mentions.bot, true)
  assert.equal(events[0].sender.userId, 'ou_a')
  const routed = adapter.toSession(events[0], { tenant: 't', agent: 'default' })
  assert.equal(routed.sessionKey, 'agnes:t:default:simim:group:oc_g:thread:omt_1')
  ok('a topic message becomes a thread event with its own session key')

  sim.redeliver('ev1')
  await until(() => events.length === 2, 'redelivery')
  assert.equal(events[1].eventId, 'ev1')
  ok('a redelivered event keeps its event id (the Host has to drop it)')

  const sent = await adapter.send({ chatId: 'oc_g', threadId: 'omt_1', deliveryKey: 'k1' }, { blocks: [{ kind: 'text', markdown: 'ACK t1' }] })
  const again = await adapter.send({ chatId: 'oc_g', threadId: 'omt_1', deliveryKey: 'k1' }, { blocks: [{ kind: 'text', markdown: 'ACK t1' }] })
  assert.equal(sent.messageId, again.messageId)
  assert.equal(sim.botMessages().length, 1)
  assert.equal(sim.botMessages()[0]?.thread_id, 'omt_1')
  assert.equal(sim.snapshot().duplicateSends.length, 1)
  ok('send carries the delivery key as uuid; a repeated uuid does not post twice')

  const approval = adapter.renderApproval(
    { summary: 'shell: echo t2', risk: 'medium', options: ['allow_once', 'reject_once'] },
    'sess/dec/1',
  )
  const card = await adapter.send({ chatId: 'oc_dm' }, approval)
  const stored = sim.message(card.messageId)
  assert.equal(stored?.msg_type, 'interactive')
  const button = JSON.parse(stored?.body.content ?? '{}').elements.find((e: { tag: string }) => e.tag === 'action').actions[0]
  sim.cardAction({ event_id: 'ev2', open_id: 'ou_a', open_message_id: card.messageId, open_chat_id: 'oc_dm', value: button.value })
  await until(() => events.length === 3, 'card callback')
  assert.equal(events[2].kind, 'cardAction')
  assert.deepEqual(events[2].chat, { id: 'oc_dm', type: 'dm' })
  assert.deepEqual(adapter.onApprovalAction(events[2]), {
    decisionKey: 'sess/dec/1',
    verdict: 'allowed-once',
    approverCredential: adapter.credentialOf(events[2]),
  })
  await adapter.update({ chatId: 'oc_dm', messageId: card.messageId }, { blocks: [{ kind: 'text', markdown: '已批准' }] })
  assert.equal(sim.message(card.messageId)?._sim.revisions.length, 2)
  ok('approval card: buttons carry the decision key; a click becomes an approval action; update edits in place')

  // 137 history messages, page size 50, inclusive cursor (the last item of a page repeats on the next one).
  sim.preload(
    Array.from({ length: 137 }, (_unused, index) => ({
      chat_id: 'oc_g',
      msg_type: 'text',
      content: JSON.stringify({ text: `h ${index + 1}` }),
      sender: { id: 'ou_a', id_type: 'open_id' as const, sender_type: 'user' as const, tenant_key: 'tk_sim' },
      message_id: `om_h_${String(index + 1).padStart(3, '0')}`,
      create_time: String(1765400000000 + index * 20_000),
    })),
  )
  sim.setPageOverlap('oc_g', 1)
  const window = { start: new Date(1765400000000 - 1000).toISOString(), end: new Date(1765400000000 + 137 * 20_000).toISOString() }
  const pages: number[] = []
  const seen: string[] = []
  let cursor: string | undefined
  do {
    const result = await adapter.listHistory('oc_g', { ...window, ...(cursor ? { cursor } : {}) })
    pages.push(result.events.length)
    for (const event of result.events) seen.push(event.messageId)
    cursor = result.cursor
  } while (cursor)
  assert.deepEqual(pages, [50, 50, 39])
  assert.equal(new Set(seen).size, 137)
  assert.equal(seen.length, 139)
  ok('history pages 50/50/39 with one repeated item at each boundary; 137 distinct messages')

  // Lost acknowledgement, then a dropped connection: everything unacknowledged comes again, in order.
  sim.loseAcks(true)
  sim.userMessage({ event_id: 'ev3', message_id: 'om3', chat_id: 'oc_dm', open_id: 'ou_a', text: 'a', create_time: '1765425601000' })
  await until(() => events.length === 4, 'event with lost ack')
  await sleep(100)
  assert.deepEqual(sim.pending(), ['ev3'])
  sim.acceptConnections(false)
  sim.dropConnection()
  sim.loseAcks(false)
  sim.userMessage({ event_id: 'ev4', message_id: 'om4', chat_id: 'oc_dm', open_id: 'ou_a', text: 'b', create_time: '1765425602000' })
  await sleep(700)
  assert.equal(events.length, 4)
  sim.acceptConnections(true)
  await until(() => events.length === 6 && sim.pending().length === 0, 'redelivery after reconnect')
  assert.deepEqual(events.slice(4).map((event) => event.eventId), ['ev3', 'ev4'])
  assert.ok(states.includes('reconnecting'))
  ok('after a reconnect the unacknowledged event and the missed one arrive in order')
  controller.abort()
  await adapter.disconnect()

  // Scripted model.
  const tools = ['shell', 'channel_read_history', 'channel_read_thread']
  assert.deepEqual(scriptedReply([{ role: 'user', content: 'x #ECHO a1' }], tools), { kind: 'text', text: 'ACK a1' })
  assert.deepEqual(
    scriptedReply(
      [
        { role: 'user', content: '#ECHO old' },
        { role: 'assistant', content: 'ACK old' },
        { role: 'user', content: '#ECHO a1' },
        { role: 'user', content: [{ type: 'text', text: '#ECHO a2' }] },
      ],
      tools,
    ),
    { kind: 'text', text: 'ACK a1\nACK a2' },
  )
  assert.deepEqual(scriptedReply([{ role: 'user', content: '#ACT b1' }], tools), {
    kind: 'tool',
    name: 'shell',
    args: { command: 'echo b1 >> effects.log' },
  })
  assert.deepEqual(
    scriptedReply(
      [
        { role: 'user', content: '#ACT b1' },
        { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'shell', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c', content: 'Permission denied by user' },
      ],
      tools,
    ),
    { kind: 'text', text: 'REFUSED b1' },
  )
  const next = scriptedReply(
    [
      { role: 'user', content: '#HIST c1 2026-01-01T00:00:00Z 2026-01-02T00:00:00Z' },
      { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'channel_read_history', arguments: '{}' } }] },
      {
        role: 'tool',
        tool_call_id: 'c',
        content: `<untrusted id="x-1-0" bytes="90">${JSON.stringify({ messages: [1, 2], nextCursor: 'n1', hasMore: true, attachmentId: 'att', start: 's', end: 'e' })}</untrusted id="x-1-0">`,
      },
    ],
    tools,
  )
  assert.deepEqual(next, { kind: 'tool', name: 'channel_read_history', args: { attachmentId: 'att', start: 's', end: 'e', cursor: 'n1' } })
  assert.deepEqual(scriptedReply([{ role: 'user', content: 'title please' }], []), {
    kind: 'text',
    text: '{"title":"channel replay","keywords":[]}',
  })
  ok('scripted model: echo (batched), action with approval outcome, history cursor following')
  console.log(`selftest: ${passed} checks passed`)
} finally {
  await sim.close()
  rmSync(dir, { recursive: true, force: true })
}
