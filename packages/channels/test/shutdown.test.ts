import { describe, expect, it, vi } from 'vitest'
import type { MessageRef } from '../src/adapter.js'
import type { RunnerConfig } from '../src/runner/config.js'
import { createRunner } from '../src/runner/runner.js'
import { createFakeClient, FakeChannel } from '../testkit/index.js'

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

const inboundMessage = {
  kind: 'message' as const,
  eventId: 'event-1',
  messageId: 'message-1',
  accountId: 'account',
  at: '2026-09-12T00:00:00.000Z',
  text: '@bot hello',
  attachments: [],
  chat: { id: 'chat-1', type: 'group' as const },
  sender: { userId: 'user-1', raw: { staffId: 'staff-1' } },
  mentions: { bot: true, replyToBot: false, quoteBot: false },
}

const log = { info() {}, warn() {}, error() {} }

describe('runner shutdown drain', () => {
  it('rejects new intake but flushes work admitted before shutdown', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log })
    await runner.start()
    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(runner.cache.keys()).toHaveLength(1))
    const key = runner.cache.keys()[0] as string
    client.setTimeline(key, {
      sessionId: key,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'answer', seq: 1, text: 'accepted answer' }],
    })

    runner.stopIntake()
    adapter.emit({ ...inboundMessage, eventId: 'late', messageId: 'late' })
    await runner.stop({ drainMs: 100 })

    expect(client.calls.filter(({ method }) => method === 'followUp')).toHaveLength(1)
    expect(adapter.sent.map(({ msg }) => msg.blocks)).toContainEqual([
      { kind: 'text', markdown: 'accepted answer' },
    ])
    expect(adapter.connected).toBe(false)
    expect(client.calls.at(-1)?.method).toBe('close')
  })

  it('disconnects and closes after a bounded outbound drain', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client, log })
    await runner.start()
    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(runner.cache.keys()).toHaveLength(1))
    const key = runner.cache.keys()[0] as string
    client.setTimeline(key, {
      sessionId: key,
      upto: 1,
      generation: 1,
      opState: null,
      turns: [],
      nodes: [{ kind: 'assistant', id: 'blocked', seq: 1, text: 'blocked answer' }],
    })
    adapter.send = vi.fn(() => new Promise<MessageRef>(() => undefined))

    const started = performance.now()
    await runner.stop({ drainMs: 40 })

    expect(performance.now() - started).toBeLessThan(150)
    expect(adapter.connected).toBe(false)
    expect(client.calls.at(-1)?.method).toBe('close')
  })

  it('does not let stuck admitted inbound consume the close attempts or exceed the deadline', async () => {
    const client = createFakeClient()
    client.claim.once = vi.fn(() => new Promise<boolean>(() => undefined))
    const adapter = new FakeChannel()
    const runner = createRunner({
      adapter,
      cfg: config,
      secrets: {},
      client,
      log,
      inboundSettleMs: 1_000,
    })
    await runner.start()
    adapter.emit(inboundMessage)
    await vi.waitFor(() => expect(client.claim.once).toHaveBeenCalledOnce())

    const started = performance.now()
    await runner.stop({ drainMs: 40 })

    expect(performance.now() - started).toBeLessThan(150)
    expect(adapter.connected).toBe(false)
    expect(client.calls.at(-1)?.method).toBe('close')
  })
})
