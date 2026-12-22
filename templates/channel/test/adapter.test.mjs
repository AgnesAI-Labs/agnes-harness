import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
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

  // Already-aborted signal rejects with an abort error instead of resolving as connected.
  const preAborted = new AbortController()
  preAborted.abort()
  const preAdapter = await createChannelProvider(gateway).create({ config: {} })
  await assert.rejects(
    preAdapter.connect({
      credentials: { botToken: 'pre-abort-tok' },
      signal: preAborted.signal,
      onEvent() {},
      log: { info() {}, warn() {}, error() {} },
    }),
    (error) => error?.name === 'AbortError',
  )
  assert.equal(getEventListeners(preAborted.signal, 'abort').length, 0)

  // Aborting while gateway.connect() is in flight closes late connection, rejects with abort error, and never causes unhandled rejections.
  let lateAbortClosed = 0
  let releaseAbortConnect
  let markAbortEntered
  const abortConnectEntered = new Promise((resolve) => {
    markAbortEntered = resolve
  })
  const abortSlowGateway = {
    async connect() {
      markAbortEntered()
      await new Promise((resolve) => {
        releaseAbortConnect = resolve
      })
      return {
        async sendText(target) {
          return { chatId: target.chatId, messageId: 'late-abort-1' }
        },
        close() {
          lateAbortClosed += 1
        },
      }
    },
  }
  const abortAdapter = await createChannelProvider(abortSlowGateway).create({ config: {} })
  const inFlightAbort = new AbortController()
  const abortConnecting = abortAdapter.connect({
    credentials: { botToken: 'in-flight-abort-tok' },
    signal: inFlightAbort.signal,
    onEvent() {},
    log: { info() {}, warn() {}, error() {} },
  })
  await abortConnectEntered
  inFlightAbort.abort()
  releaseAbortConnect()
  await assert.rejects(abortConnecting, (error) => error?.name === 'AbortError')
  assert.equal(lateAbortClosed, 1)
  assert.equal(getEventListeners(inFlightAbort.signal, 'abort').length, 0)

  // Rejecting gateway.connect() removes its abort listener from options.signal (no listener leak).
  const failingGateway = {
    async connect() {
      throw new Error('gateway connect failed')
    },
  }
  const failingAdapter = await createChannelProvider(failingGateway).create({ config: {} })
  const leakSignal = new AbortController()
  await assert.rejects(
    failingAdapter.connect({
      credentials: { botToken: 'fail-tok' },
      signal: leakSignal.signal,
      onEvent() {},
      log: { info() {}, warn() {}, error() {} },
    }),
    /gateway connect failed/,
  )
  assert.equal(getEventListeners(leakSignal.signal, 'abort').length, 0)

  // Aborting an active connection whose close() rejects must not emit an unhandled rejection.
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const throwingCloseGateway = {
      async connect() {
        return {
          async sendText(target) {
            return { chatId: target.chatId, messageId: 'ok-1' }
          },
          async close() {
            throw new Error('close boom')
          },
        }
      },
    }
    const closeAdapter = await createChannelProvider(throwingCloseGateway).create({ config: {} })
    const closeAc = new AbortController()
    await closeAdapter.connect({
      credentials: { botToken: 'close-boom-tok' },
      signal: closeAc.signal,
      onEvent() {},
      log: { info() {}, warn() {}, error() {} },
    })
    closeAc.abort()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
