import { expect, it, vi } from 'vitest'
import type { MessageEvent } from '../src/adapter.js'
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
  const direct = vi.fn<() => { sessionId: string; targetId: string; deliveryEpoch: string } | undefined>(
    () => ({ sessionId: 'owner-session', targetId: 'owner-dm', deliveryEpoch: 'binding' }),
  )
  const verify = vi.fn(async () => true)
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
    answer,
    credential: () => credential,
    runner: () => ({ claim, sendMessage }),
    now: () => now.getTime(),
  })
  return { run, direct, verify, answer, claim, sendMessage, credential, signal: new AbortController().signal }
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

it('refuses unverified groups, duplicate deliveries, and replies from a retired binding', async () => {
  const f = fixture()
  f.verify.mockResolvedValueOnce(false)
  await f.run(event, f.signal)
  f.claim.mockResolvedValueOnce(false)
  await f.run(event, f.signal)
  expect(f.answer).not.toHaveBeenCalled()
  f.answer.mockImplementationOnce(async () => {
    f.direct.mockReturnValue(undefined)
    return { text: 'A late answer' }
  })
  await f.run(event, f.signal)
  expect(f.answer).toHaveBeenCalledTimes(1)
  expect(f.sendMessage).not.toHaveBeenCalled()
})
