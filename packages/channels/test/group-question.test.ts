import { expect, it, vi } from 'vitest'
import type { Block, MessageEvent } from '../src/adapter.js'
import { createGroupQuestionHandler } from '../src/runner/group-question.js'

const now = new Date('2026-01-01T08:00:00Z')
const event: MessageEvent = {
  kind: 'message',
  groupQuestion: true,
  accountId: 'account',
  chat: { type: 'group', id: 'group', threadId: 'topic' },
  sender: { userId: 'member', raw: {} },
  mentions: { bot: true, replyToBot: false, quoteBot: false },
  eventId: 'source',
  messageId: 'source',
  at: now.toISOString(),
  text: 'A public question',
  attachments: [],
}

function fixture() {
  const direct = vi.fn(
    (): { sessionId: string; targetId: string; routeKey: string; deliveryEpoch: string } | undefined => ({
      sessionId: 'owner-session',
      targetId: 'owner-dm',
      routeKey: 'direct',
      deliveryEpoch: 'binding',
    }),
  )
  const verify = vi.fn(async () => true)
  const context = vi.fn(async (): Promise<string[]> => [])
  const deliver = vi.fn(async (): Promise<Block[]> => [])
  const answer = vi.fn(async () => ({ text: 'A public answer' }))
  const claim = vi.fn(async () => true)
  const sendMessage = vi.fn(async () => ({ channel: 'feishu', chatId: 'group', messageId: 'reply' }))
  const credential = {
    kind: 'channel' as const,
    channel: 'feishu',
    chatType: 'group' as const,
    chatId: 'group',
    accountId: 'account',
    userId: 'member',
    raw: {},
  }
  const run = createGroupQuestionHandler({
    direct,
    verify,
    context,
    deliver,
    answer,
    credential: () => credential,
    runner: () => ({ claim, sendMessage }),
    now: () => now.getTime(),
  })
  return {
    run,
    direct,
    verify,
    context,
    deliver,
    answer,
    claim,
    sendMessage,
    credential,
    signal: new AbortController().signal,
  }
}

it('answers a verified public mention on its original topic without submitting a prompt to the owner session', async () => {
  const f = fixture()
  await f.run(event, f.signal)
  expect(f.answer).toHaveBeenCalledWith(
    { sessionId: 'owner-session', question: 'A public question' },
    f.credential,
    expect.any(AbortSignal),
  )
  expect(f.sendMessage).toHaveBeenCalledWith(
    { accountId: 'account', chatId: 'group', chatType: 'group', threadId: 'topic' },
    {
      blocks: [{ kind: 'text', markdown: 'A public answer' }],
      replyTo: { accountId: 'account', chatId: 'group', messageId: 'source' },
    },
    'group-question:account:source',
    expect.any(Function),
  )
})

it('routes /deliver to the authenticated direct binding without sending its input to the model', async () => {
  const f = fixture()
  const request = { ...event, text: '/deliver report.pdf\ncharts.zip' }
  const file = { kind: 'file' as const, name: 'report.pdf', mime: 'application/pdf', bytes: Uint8Array.of(7) }
  f.deliver.mockResolvedValueOnce([file])
  await f.run(request, f.signal)
  expect(f.deliver).toHaveBeenCalledWith(
    { sessionId: 'owner-session', targetId: 'owner-dm', routeKey: 'direct', deliveryEpoch: 'binding' },
    request,
    'report.pdf\ncharts.zip',
    expect.any(AbortSignal),
  )
  expect(f.answer).not.toHaveBeenCalled()
  expect(f.context).not.toHaveBeenCalled()
  expect(f.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ chatId: 'group', threadId: 'topic' }),
    expect.objectContaining({ blocks: [file] }),
    expect.any(String),
    expect.any(Function),
  )
})

it('refuses unverified groups, duplicate deliveries, and replies from a retired binding', async () => {
  const f = fixture()
  f.verify.mockResolvedValueOnce(false)
  await f.run(event, f.signal)
  f.claim.mockResolvedValueOnce(false)
  await f.run(event, f.signal)
  expect(f.answer).not.toHaveBeenCalled()
  const binding = f.direct()
  f.claim.mockImplementationOnce(async () => {
    f.direct.mockReturnValue(undefined)
    return true
  })
  await f.run({ ...event, text: '/deliver report.pdf' }, f.signal)
  expect(f.deliver).not.toHaveBeenCalled()
  f.direct.mockReturnValue(binding)
  f.answer.mockImplementationOnce(async () => {
    f.direct.mockReturnValue(undefined)
    return { text: 'A late answer' }
  })
  await f.run(event, f.signal)
  expect(f.answer).toHaveBeenCalledTimes(1)
  expect(f.sendMessage).not.toHaveBeenCalled()
})

it('uses only bounded same-topic context for ordinary questions and keeps explicit summaries on-message', async () => {
  const f = fixture()
  f.context.mockResolvedValueOnce(['previous public text'])
  await f.run(event, f.signal)
  expect(f.context).toHaveBeenCalledWith(event, expect.any(AbortSignal))
  expect(f.answer).toHaveBeenLastCalledWith(
    { sessionId: 'owner-session', question: expect.stringContaining('previous public text') },
    f.credential,
    expect.any(AbortSignal),
  )
  await f.run({ ...event, text: '/summarize Provided text' }, f.signal)
  expect(f.context).toHaveBeenCalledTimes(1)
  expect(f.answer).toHaveBeenLastCalledWith(
    { sessionId: 'owner-session', question: '请仅总结这条消息提供的文字：\n\nProvided text' },
    f.credential,
    expect.any(AbortSignal),
  )
})

it('replies to a verified busy topic and expired mention without running either question', async () => {
  const f = fixture()
  let finish = (_answer: { text: string }) => {}
  const firstAnswer = new Promise<{ text: string }>((resolve) => {
    finish = resolve
  })
  f.answer.mockReturnValueOnce(firstAnswer)
  const first = f.run(event, f.signal)
  await vi.waitFor(() => expect(f.answer).toHaveBeenCalledTimes(1))
  try {
    const busy = { ...event, eventId: 'busy', messageId: 'busy' }
    await f.run(busy, f.signal)
    const expired = {
      ...event,
      eventId: 'expired',
      messageId: 'expired',
      at: new Date(now.getTime() - 11 * 60_000).toISOString(),
    }
    f.verify.mockResolvedValueOnce(false)
    await f.run(expired, f.signal)
    expect(f.sendMessage).toHaveBeenCalledTimes(1)
    await f.run(expired, f.signal)
    expect(f.answer).toHaveBeenCalledTimes(1)
    expect(f.sendMessage.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [
        expect.objectContaining({ accountId: 'account', chatId: 'group', threadId: 'topic' }),
        expect.objectContaining({
          replyTo: expect.objectContaining({ messageId: 'busy' }),
          blocks: [{ kind: 'text', markdown: '正在处理其他提问，请稍后重试。' }],
        }),
      ],
      [
        expect.objectContaining({ accountId: 'account', chatId: 'group', threadId: 'topic' }),
        expect.objectContaining({
          replyTo: expect.objectContaining({ messageId: 'expired' }),
          blocks: [{ kind: 'text', markdown: '这条提问已过期，请重新发送。' }],
        }),
      ],
    ])
  } finally {
    finish({ text: 'First answer' })
    await first
  }
})
