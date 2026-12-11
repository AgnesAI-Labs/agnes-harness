import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ConnectOptions, MessageEvent } from '../src/adapter.js'
import type { RunnerConfig } from '../src/runner/config.js'
import { createRunner } from '../src/runner/runner.js'
import { createFakeClient, FakeChannel } from '../testkit/index.js'

const config: RunnerConfig = {
  channel: 'fake',
  connect: { kind: 'unix', path: '/tmp/agnes.sock' },
  tenant: 'tenant',
  agent: 'agent',
  credentialsFile: '/dev/null',
  workspace: '/workspace',
  allowFrom: [],
  requireMention: false,
  ackReaction: 'off',
  outbound: { costLine: false },
  directory: { sync: false },
  healthz: { enabled: false, port: 9877 },
}
const message: MessageEvent = {
  kind: 'message',
  accountId: 'account',
  eventId: 'event',
  messageId: 'message',
  at: '2026-01-01T00:00:00Z',
  chat: { id: 'chat', type: 'dm' },
  sender: { userId: 'owner', raw: {} },
  text: 'hello',
  attachments: [],
  mentions: { bot: false, replyToBot: false, quoteBot: false },
}

it('acknowledges only durable inbound delivery and retries once after backend loss', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'channel-receipt-'))
  const committed: string[] = []
  const claimed = new Set<string>()
  const offline = new Error('backend disconnected before committing the inbox')
  let receive!: ConnectOptions['onEvent']

  const start = async (available: boolean) => {
    const adapter = new FakeChannel()
    const connect = adapter.connect.bind(adapter)
    adapter.connect = async (options) => {
      receive = options.onEvent
      await connect(options)
    }
    const client = createFakeClient()
    client.claim.once = async (_kind, key) => {
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    }
    const attach = client.session.attach.bind(client.session)
    client.session.attach = async (...args) => {
      const session = await attach(...args)
      session.followUp = async (_input, options) => {
        if (!available) throw offline
        committed.push(options?.commandId ?? '')
        return 1
      }
      return session
    }
    const runner = createRunner({
      cfg: config,
      adapter,
      client,
      secrets: {},
      refsPath: join(dir, 'refs.sqlite'),
      log: { info() {}, warn() {}, error() {} },
    })
    await runner.start()
    return runner
  }

  let runner: Awaited<ReturnType<typeof start>> | undefined
  const acknowledged: string[] = []
  const deliver = async (event: MessageEvent) => {
    await receive(event)
    acknowledged.push(event.eventId)
  }
  try {
    runner = await start(false)
    await expect(deliver(message)).rejects.toBe(offline)
    expect(acknowledged).toEqual([])
    await runner.stop()
    runner = await start(true)
    await deliver(message)
    expect(acknowledged).toEqual(['event'])
    expect(committed).toHaveLength(1)
    await runner.stop()

    runner = await start(true)
    await deliver(message)
    expect(acknowledged).toEqual(['event', 'event'])
    expect(committed).toHaveLength(1)
  } finally {
    await runner?.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
