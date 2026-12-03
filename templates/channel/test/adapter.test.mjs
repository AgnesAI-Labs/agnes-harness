import assert from 'node:assert/strict'
import { test } from 'node:test'
import { channelConformance } from '@agnes/extension-api/testkit'
import { createChannelProvider, provider } from '../dist/index.js'

function createInMemoryGateway() {
  const activeByToken = new Map()
  const staleByToken = new Map()
  const sent = []
  let seq = 0

  const toEvent = (msg) => ({
    kind: 'message',
    eventId: msg.eventId,
    messageId: msg.messageId ?? `m-${msg.eventId}`,
    accountId: msg.accountId ?? 'acct-demo',
    at: '2026-12-01T00:00:00Z',
    chat: {
      id: msg.chatId,
      type: msg.chatType ?? 'dm',
      ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
    },
    sender: {
      userId: msg.userId ?? 'user-1',
      displayName: msg.displayName ?? 'Demo User',
      raw: { displayName: msg.displayName ?? 'Demo User', hidden: 'drop-me' },
    },
    text: msg.text,
    attachments: [],
    mentions: { bot: msg.mentionsBot ?? false, replyToBot: false, quoteBot: false },
  })

  const gateway = {
    async connect({ credentials, onMessage }) {
      const token = credentials.botToken ?? 'default'
      activeByToken.set(token, onMessage)
      return {
        async sendText(target, text) {
          const ref = { chatId: target.chatId, messageId: `sent-${++seq}` }
          sent.push({ target, text, ref })
          return ref
        },
        async listChats() {
          return { chats: [{ id: 'chat-general', name: 'General' }] }
        },
        close() {
          if (activeByToken.get(token) === onMessage) activeByToken.delete(token)
          staleByToken.set(token, onMessage)
        },
      }
    },
  }

  const fakeGateway = {
    credentials: (instanceId) => ({ botToken: ['demo', instanceId, 'tok'].join('-') }),
    emitMessage(instanceId, msg) {
      const token = ['demo', instanceId, 'tok'].join('-')
      activeByToken.get(token)?.(toEvent(msg))
    },
    emitStaleMessage(instanceId, msg) {
      const token = ['demo', instanceId, 'tok'].join('-')
      staleByToken.get(token)?.(toEvent(msg))
    },
  }

  return { gateway, fakeGateway, sent }
}

test('passes channelConformance and exposes listChats and credential field metadata', async () => {
  const { gateway, fakeGateway } = createInMemoryGateway()
  const passed = await channelConformance({
    createProvider: () => createChannelProvider(gateway),
    fakeGateway,
  })
  assert.ok(passed.includes('epoch-fencing'))
  assert.ok(passed.includes('multi-instance-isolation'))
  assert.ok(provider.manifest.credentials.fields?.botToken?.label?.en)

  const adapter = await createChannelProvider(gateway).create({ config: {} })
  await adapter.connect({
    credentials: { botToken: 'list-chats-tok' },
    signal: new AbortController().signal,
    onEvent() {},
    log: { info() {}, warn() {}, error() {} },
  })
  const listed = await adapter.listChats?.({})
  assert.deepEqual(listed, { chats: [{ id: 'chat-general', name: 'General' }] })
  await adapter.disconnect()

  // Racing disconnect() or abort() while gateway.connect() is in flight must close the late connection.
  let closedCount = 0
  let releaseConnect
  let markEntered
  const connectEntered = new Promise((resolve) => {
    markEntered = resolve
  })
  const slowGateway = {
    async connect() {
      markEntered()
      await new Promise((resolve) => {
        releaseConnect = resolve
      })
      return {
        async sendText(target) {
          return { chatId: target.chatId, messageId: 'late-1' }
        },
        close() {
          closedCount += 1
        },
      }
    },
  }
  const racingAdapter = await createChannelProvider(slowGateway).create({ config: {} })
  const ac = new AbortController()
  const connecting = racingAdapter.connect({
    credentials: { botToken: 'race-tok' },
    signal: ac.signal,
    onEvent() {},
    log: { info() {}, warn() {}, error() {} },
  })
  await connectEntered
  await racingAdapter.disconnect()
  releaseConnect()
  await connecting
  assert.equal(closedCount, 1)
  await assert.rejects(
    racingAdapter.send({ chatId: 'c1' }, { blocks: [{ kind: 'text', markdown: 'hi' }] }),
    /not connected/i,
  )
})
