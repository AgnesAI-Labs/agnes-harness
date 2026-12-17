import { ToolRegistry } from '@agnes/core'
import type { ToolContext } from '@agnes/extension-api'
import type { ChannelCapabilities, MessageEvent } from '@agnes/extension-api/channel-contract'
import { validateAgainst } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { collectChannelPages } from '../src/profile/channel-read-helpers.js'
import {
  channelPostDeliveryKey,
  MAX_POST_TEXT,
  markPreSendUnavailable,
  type SessionChannelAttachmentRecord,
  SessionChannelHub,
} from '../src/profile/session-channel-hub.js'

const ALL_READS = { messages: true, threads: true, history: true, chats: true, members: true }

function makeMessage(id: string, chatId = 'chat-bound-1'): MessageEvent {
  return {
    kind: 'message',
    eventId: `ev-${id}`,
    messageId: id,
    accountId: 'acct-1',
    text: `msg ${id}`,
    attachments: [],
    at: '2026-12-03T10:00:00.000Z',
    chat: { id: chatId, type: 'group' },
    sender: { userId: 'u-1', displayName: 'Alice', raw: {} },
    mentions: { bot: false, replyToBot: false, quoteBot: false },
  }
}

function makeToolContext(sessionKey: string, toolUseId = 'call-1'): ToolContext {
  const abort = new AbortController()
  return {
    session: {
      key: sessionKey,
      lane: 'main',
      workspaceRoot: '/work',
      toolUseId,
      depth: 0,
      generationDepth: 0,
    },
    signal: abort.signal,
    timeoutMs: 30_000,
    outputMaxBytes: 32_768,
    progress: () => {},
    requestCompaction: () => {},
    plan: { set: async () => 1 },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    lease: {
      active: () => true,
      remainingMs: () => 30_000,
    },
  } as unknown as ToolContext
}

function makeAttachment(
  overrides: Partial<{
    attachmentId: string
    extension: string
    providerId: string
    platformName: string
    instanceId: string
    targetId: string
    chatId: string
    chatLabel: string
    mode: 'sync' | 'notify-approve' | 'context-only'
    capabilities: { readHistory: boolean; postMessage: boolean }
    readCaps: ChannelCapabilities['read']
    connected: boolean
  }> = {},
) {
  const events = Array.from({ length: 7 }, (_, i) =>
    makeMessage(`m${i + 1}`, overrides.chatId ?? 'chat-bound-1'),
  )
  const members = Array.from({ length: 4 }, (_, i) => ({ userId: `u${i + 1}`, displayName: `User ${i + 1}` }))
  const posts: Array<{ text: string; deliveryKey: string }> = []
  let isConnected = overrides.connected ?? true
  const reads = {
    listHistory: vi.fn(async (_chatId: string, opts: { start: string; end: string; cursor?: string }) => {
      const start = opts.cursor ? Number(opts.cursor.slice(1)) : 0
      const page = events.slice(start, start + 3)
      const next = start + 3
      return { events: page, ...(next < events.length ? { cursor: `c${next}` } : {}) }
    }),
    listThread: vi.fn(
      async (
        _chatId: string,
        _threadId: string,
        opts: { cursor?: string; order: 'asc' | 'desc'; pageSize: number },
      ) => {
        const start = opts.cursor ? Number(opts.cursor.slice(1)) : 0
        const page = events.slice(start, start + Math.min(3, opts.pageSize))
        const next = start + page.length
        return { events: page, ...(next < events.length ? { cursor: `t${next}` } : {}) }
      },
    ),
    listMembers: vi.fn(async (_chatId: string, opts: { cursor?: string }) => {
      const start = opts.cursor ? Number(opts.cursor.slice(1)) : 0
      const page = members.slice(start, start + 2)
      const next = start + 2
      return { members: page, ...(next < members.length ? { cursor: `u${next}` } : {}) }
    }),
  }
  const post = vi.fn(async (text: string, deliveryKey: string) => {
    posts.push({ text, deliveryKey })
    return { chatId: overrides.chatId ?? 'chat-bound-1', messageId: `sent-${posts.length}` }
  })
  const record: SessionChannelAttachmentRecord = {
    attachmentId: overrides.attachmentId ?? 'plugin/feishu:bot-1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    extension: overrides.extension ?? 'plugin/feishu',
    providerId: overrides.providerId ?? 'feishu',
    platformName: overrides.platformName ?? 'Feishu',
    instanceId: overrides.instanceId ?? 'bot-1',
    targetId: overrides.targetId ?? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    chatId: overrides.chatId ?? 'chat-bound-1',
    chatLabel: overrides.chatLabel ?? 'Product Team',
    mode: overrides.mode ?? 'context-only',
    capabilities: overrides.capabilities ?? { readHistory: false, postMessage: false },
    adapterCapabilities: {
      edit: true,
      card: true,
      thread: true,
      attachment: false,
      ...(overrides.readCaps ? { read: overrides.readCaps } : {}),
    },
    connected: () => isConnected,
    reads: () => reads,
    post,
  }
  return {
    record,
    reads,
    post,
    posts,
    setConnected(next: boolean) {
      isConnected = next
    },
  }
}

describe('SessionChannelHub', () => {
  it('exposes zero channel_* tools when no channel is attached or capabilities are disabled', () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()

    const noAttach = hub.sessionTools(base, 'sess-empty')
    expect(hub.allowedToolNames('sess-empty')).toEqual([])
    expect(noAttach.list()).toEqual([])
    expect(noAttach.resolve('channel_read_history')).toBeUndefined()
    expect(noAttach.resolve('channel_post_message')).toBeUndefined()
    expect(noAttach.snapshot(1).defs).toEqual([])

    // Attached with default fail-closed capabilities (both false) -> still zero tools
    const disabled = makeAttachment({
      capabilities: { readHistory: false, postMessage: false },
      readCaps: ALL_READS,
    })
    attachments.set('sess-disabled', [disabled.record])
    const disabledTools = hub.sessionTools(base, 'sess-disabled')
    expect(hub.allowedToolNames('sess-disabled')).toEqual([])
    expect(disabledTools.list()).toEqual([])
    expect(disabledTools.snapshot(1).defs).toEqual([])
  })

  it('exposes only adapter-supported channel_read_* tools for context-only attachment with readHistory: true, enforces additionalProperties: false, cursor advance, and taints results', async () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()

    // Adapter declares only history & members (NOT threads)
    const item = makeAttachment({
      mode: 'context-only',
      chatId: 'oc_secret_group_42',
      chatLabel: 'Engineering Room',
      capabilities: { readHistory: true, postMessage: false },
      readCaps: { history: true, members: true },
    })
    attachments.set('sess-read', [item.record])

    const tools = hub.sessionTools(base, 'sess-read')
    expect(hub.allowedToolNames('sess-read')).toEqual(['channel_read_history', 'channel_read_members'])
    expect(tools.resolve('channel_read_history')).toBeDefined()
    expect(tools.resolve('channel_read_members')).toBeDefined()
    expect(tools.resolve('channel_read_thread')).toBeUndefined()
    expect(tools.resolve('channel_post_message')).toBeUndefined()

    const readHistory = tools.resolve('channel_read_history')!
    expect(readHistory.meta.isReadOnly).toBe(true)
    expect(readHistory.meta.isOpenWorld).toBe(true)
    expect(readHistory.meta.requiresApproval).toBe('never')

    // Schema MUST reject model-supplied chatId via additionalProperties: false
    expect(validateAgainst(readHistory.parameters, { chatId: 'oc_spoofed' }).ok).toBe(false)
    expect(validateAgainst(readHistory.parameters, { start: '2026-12-03T00:00:00.000Z' }).ok).toBe(true)

    // Handler ALSO refuses spoofed chatId defensively
    const spoofed = await readHistory.execute(
      { chatId: 'oc_spoofed' } as never,
      makeToolContext('sess-read', 'call-spoof'),
    )
    expect(spoofed.isError).toBe(true)
    expect(spoofed.structured).toMatchObject({ code: 'INVALID_PARAMS' })
    expect(item.reads.listHistory).not.toHaveBeenCalled()

    // Legitimate call resolves chatId exclusively from Host attachment table and marks tainted: true
    const result = await readHistory.execute(
      { start: '2026-12-03T00:00:00.000Z', end: '2026-12-03T23:59:59.000Z' },
      makeToolContext('sess-read', 'call-hist-1'),
    )
    expect(result.isError).not.toBe(true)
    expect(item.reads.listHistory).toHaveBeenCalledWith(
      'oc_secret_group_42',
      expect.objectContaining({ start: '2026-12-03T00:00:00.000Z', end: '2026-12-03T23:59:59.000Z' }),
    )
    expect(result.structured).toMatchObject({
      tainted: true,
      platform: 'Feishu',
      chatLabel: 'Engineering Room',
      hasMore: false,
    })
    const messages = (result.structured as { messages: Array<{ messageId: string }> }).messages
    expect(messages.map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'])
    // Raw chatId is not leaked in tool output
    expect(JSON.stringify(result.structured)).not.toContain('oc_secret_group_42')

    // Stalled cursor must fail with CHANNEL_CURSOR_STALLED instead of looping
    item.reads.listHistory.mockImplementationOnce(async () => ({
      events: [makeMessage('m1', 'oc_secret_group_42')],
      cursor: 'stuck-cursor',
    }))
    item.reads.listHistory.mockImplementationOnce(async () => ({
      events: [makeMessage('m1', 'oc_secret_group_42')],
      cursor: 'stuck-cursor',
    }))
    const stalled = await readHistory.execute(
      { start: '2026-12-03T00:00:00.000Z', end: '2026-12-03T23:59:59.000Z' },
      makeToolContext('sess-read', 'call-stall'),
    )
    expect(stalled.isError).toBe(true)
    expect(stalled.structured).toMatchObject({ code: 'CHANNEL_CURSOR_STALLED' })

    // channel_read_members also marks tainted: true and scopes to bound chatId
    const readMembers = tools.resolve('channel_read_members')!
    expect(readMembers.meta.isOpenWorld).toBe(true)
    const membersRes = await readMembers.execute({}, makeToolContext('sess-read', 'call-members'))
    expect(membersRes.isError).not.toBe(true)
    expect(item.reads.listMembers).toHaveBeenCalledWith('oc_secret_group_42', {})
    expect(membersRes.structured).toMatchObject({
      tainted: true,
      members: expect.arrayContaining([{ userId: 'u1', displayName: 'User 1' }]),
    })
  })

  it('exposes channel_read_thread only when adapter declares read.threads and enforces bounded pagination', async () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()

    const item = makeAttachment({
      chatId: 'chat-thread-1',
      capabilities: { readHistory: true, postMessage: false },
      readCaps: { threads: true },
    })
    attachments.set('sess-thread', [item.record])

    const tools = hub.sessionTools(base, 'sess-thread')
    expect(hub.allowedToolNames('sess-thread')).toEqual(['channel_read_thread'])
    const readThread = tools.resolve('channel_read_thread')!
    expect(readThread.meta.isOpenWorld).toBe(true)
    expect(validateAgainst(readThread.parameters, { threadId: 'th-9', chatId: 'evil' }).ok).toBe(false)

    const res = await readThread.execute({ threadId: 'th-9' }, makeToolContext('sess-thread', 'call-th-1'))
    expect(res.isError).not.toBe(true)
    expect(item.reads.listThread).toHaveBeenCalledWith(
      'chat-thread-1',
      'th-9',
      expect.objectContaining({ order: 'asc' }),
    )
    expect(res.structured).toMatchObject({ tainted: true, threadId: 'th-9' })
  })

  it.each(['channel_read_history', 'channel_read_thread'])(
    '%s leaves an over-budget page intact for continuation and deduplicates message IDs within a window',
    async (toolName) => {
      const item = makeAttachment({
        capabilities: { readHistory: true, postMessage: false },
        readCaps: { history: true, threads: true },
      })
      const hub = new SessionChannelHub(() => [item.record])
      const read = hub.sessionTools(new ToolRegistry(), 'sess-pages').resolve(toolName)!
      const events = Array.from({ length: 52 }, (_, index) => makeMessage(`m${index + 1}`))
      const pageFor = (cursor?: string) => {
        if (cursor === 'after-first') return { events: events.slice(48, 51), cursor: 'after-overlap' }
        if (cursor === 'after-overlap')
          return { events: [{ ...makeMessage('m51'), eventId: 'overlap-delivery' }, ...events.slice(51)] }
        return { events: events.slice(0, 49), cursor: 'after-first' }
      }
      item.reads.listHistory.mockImplementation(async (_chatId, opts) => pageFor(opts.cursor))
      item.reads.listThread.mockImplementation(async (_chatId, _threadId, opts) => pageFor(opts.cursor))

      const thread = toolName === 'channel_read_thread'
      const end = '2026-12-03T23:59:59.000Z'
      const query = thread ? { threadId: 'th-1' } : { end }
      const result = await read.execute(query, makeToolContext('sess-pages'))
      const first = result.structured as {
        messages: { messageId: string }[]
        nextCursor: string
        start?: string
        end?: string
      }
      expect(result.isError).not.toBe(true)
      expect(first).toMatchObject({ hasMore: true, nextCursor: 'after-first' })
      expect(first).not.toHaveProperty('truncated')
      expect(first.messages.map((message) => message.messageId)).toEqual(
        events.slice(0, 49).map((event) => event.messageId),
      )
      const window = thread ? {} : { start: first.start, end: first.end }
      if (!thread) expect(window).toEqual({ start: '2026-12-02T23:59:59.000Z', end })
      const continued = await read.execute(
        { ...query, ...window, cursor: first.nextCursor },
        makeToolContext('sess-pages', 'call-next'),
      )
      expect(continued.isError).not.toBe(true)
      expect(continued.structured).toMatchObject({ hasMore: false })
      const second = (continued.structured as { messages: { messageId: string }[] }).messages
      expect(second.map((message) => message.messageId)).toEqual(['m49', 'm50', 'm51', 'm52'])
      if (!thread)
        expect(item.reads.listHistory).toHaveBeenLastCalledWith(item.record.chatId, {
          ...window,
          cursor: 'after-overlap',
        })
    },
  )

  it('exposes channel_post_message with outward/always approval policy, formats [platform] <chatLabel> + full body, and delivers idempotently with deterministic deliveryKey', async () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()

    const item = makeAttachment({
      platformName: 'DingTalk',
      chatId: 'cid-proj-99',
      chatLabel: 'Release War Room',
      capabilities: { readHistory: false, postMessage: true },
    })
    attachments.set('sess-post', [item.record])

    const tools = hub.sessionTools(base, 'sess-post')
    expect(hub.allowedToolNames('sess-post')).toEqual(['channel_post_message'])
    const postTool = tools.resolve('channel_post_message')!
    expect(postTool.meta).toMatchObject({
      isReadOnly: false,
      isOpenWorld: true,
      requiresApproval: 'always',
      replay: 'idempotent',
      outward: true,
    })
    // Dynamic tool description exposes the active postable attachmentId and [platform] chatLabel
    expect(postTool.description).toContain(item.record.attachmentId)
    expect(postTool.description).toContain('[DingTalk] Release War Room')

    // Schema requires BOTH attachmentId and text, rejects oversized text > MAX_POST_TEXT,
    // and rejects chatId / targetId / extension / instanceId
    for (const bad of [
      { text: 'hi' },
      { attachmentId: item.record.attachmentId, text: 'x'.repeat(MAX_POST_TEXT + 1) },
      { attachmentId: item.record.attachmentId, text: 'hi', chatId: 'other' },
      { attachmentId: item.record.attachmentId, text: 'hi', targetId: 'other' },
      { attachmentId: item.record.attachmentId, text: 'hi', extension: 'other' },
      { attachmentId: item.record.attachmentId, text: 'hi', instanceId: 'other' },
    ]) {
      expect(validateAgainst(postTool.parameters, bad).ok).toBe(false)
    }
    expect(
      validateAgainst(postTool.parameters, {
        attachmentId: item.record.attachmentId,
        text: 'x'.repeat(MAX_POST_TEXT),
      }).ok,
    ).toBe(true)

    // Pre-approval validation refuses omitted attachmentId, detached attachmentId, and oversized text
    expect(hub.validatePostCall('sess-post', { text: 'Deploy v2.4' }).ok).toBe(false)
    expect(
      hub.validatePostCall('sess-post', {
        attachmentId: item.record.attachmentId,
        text: 'x'.repeat(MAX_POST_TEXT + 1),
      }).ok,
    ).toBe(false)
    expect(
      hub.validatePostCall('sess-post', {
        attachmentId: 'unknown:attachment',
        text: 'Deploy v2.4',
      }).ok,
    ).toBe(false)
    expect(
      hub.validatePostCall('sess-post', {
        attachmentId: item.record.attachmentId,
        text: 'Deploy v2.4 completed cleanly.',
      }),
    ).toEqual({ ok: true })

    // Approval formatting requires attachmentId, never truncates body, and fits inside 4096 chars
    expect(hub.formatPostApproval('sess-post', { text: 'Deploy v2.4 completed cleanly.' })).toBeUndefined()
    expect(
      hub.formatPostApproval('sess-post', {
        attachmentId: item.record.attachmentId,
        text: 'x'.repeat(MAX_POST_TEXT + 1),
      }),
    ).toBeUndefined()
    const maxBody = 'a'.repeat(MAX_POST_TEXT)
    const maxPreview = hub.formatPostApproval('sess-post', {
      attachmentId: item.record.attachmentId,
      text: maxBody,
    })
    expect(maxPreview).toBeDefined()
    expect(maxPreview!.context.length).toBeLessThanOrEqual(4096)
    expect(maxPreview!.summary.length).toBeLessThanOrEqual(4096)
    expect(maxPreview!.context).toContain(maxBody)
    expect(maxPreview!.summary).toContain(maxBody)

    const preview = hub.formatPostApproval('sess-post', {
      attachmentId: item.record.attachmentId,
      text: 'Deploy v2.4 completed cleanly.',
    })
    expect(preview).toBeDefined()
    expect(preview?.risk).toBe('always')
    expect(preview?.summary).toContain('[DingTalk] Release War Room')
    expect(preview?.summary).toContain('Deploy v2.4 completed cleanly.')
    expect(preview?.context).toContain('[DingTalk] Release War Room')
    expect(preview?.context).toContain('Deploy v2.4 completed cleanly.')

    // Delivery uses deterministic deliveryKey derived from (sessionId, toolUseId) and dedupes retries
    const expectedKey = channelPostDeliveryKey('sess-post', 'call-post-7')
    const first = await postTool.execute(
      { attachmentId: item.record.attachmentId, text: 'Deploy v2.4 completed cleanly.' },
      makeToolContext('sess-post', 'call-post-7'),
    )
    expect(first.isError).not.toBe(true)
    expect(item.posts).toEqual([{ text: 'Deploy v2.4 completed cleanly.', deliveryKey: expectedKey }])
    expect(first.structured).toMatchObject({
      messageId: 'sent-1',
      deliveryKey: expectedKey,
      platform: 'DingTalk',
      chatLabel: 'Release War Room',
    })

    // Replaying the same toolUseId returns cached receipt without double-sending
    const replay = await postTool.execute(
      { attachmentId: item.record.attachmentId, text: 'Deploy v2.4 completed cleanly.' },
      makeToolContext('sess-post', 'call-post-7'),
    )
    expect(replay.isError).not.toBe(true)
    expect(item.posts).toHaveLength(1)
    expect(replay.structured).toEqual(first.structured)

    // Omitting attachmentId or exceeding MAX_POST_TEXT at runtime returns INVALID_PARAMS
    const missingId = await postTool.execute(
      { text: 'Should fail without attachmentId' },
      makeToolContext('sess-post', 'call-post-missing'),
    )
    expect(missingId.isError).toBe(true)
    expect(missingId.structured).toMatchObject({ code: 'INVALID_PARAMS' })
    const tooLong = await postTool.execute(
      { attachmentId: item.record.attachmentId, text: 'x'.repeat(MAX_POST_TEXT + 1) },
      makeToolContext('sess-post', 'call-post-long'),
    )
    expect(tooLong.isError).toBe(true)
    expect(tooLong.structured).toMatchObject({ code: 'INVALID_PARAMS' })
  })

  it('requires disambiguation across multiple attachments and rejects foreign attachmentId with CHANNEL_UNAVAILABLE', async () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()

    const a = makeAttachment({
      attachmentId: 'ext/feishu:bot-a:11111111111111111111111111111111',
      chatId: 'chat-a',
      chatLabel: 'Alpha',
      capabilities: { readHistory: true, postMessage: true },
      readCaps: { history: true },
    })
    const b = makeAttachment({
      attachmentId: 'ext/slack:bot-b:22222222222222222222222222222222',
      platformName: 'Slack',
      chatId: 'chat-b',
      chatLabel: 'Beta',
      capabilities: { readHistory: true, postMessage: true },
      readCaps: { history: true },
    })
    const foreign = makeAttachment({
      attachmentId: 'ext/feishu:bot-c:33333333333333333333333333333333',
      chatId: 'chat-foreign',
      chatLabel: 'Foreign',
      capabilities: { readHistory: true, postMessage: true },
      readCaps: { history: true },
    })
    attachments.set('sess-multi', [a.record, b.record])
    attachments.set('sess-other', [foreign.record])

    const tools = hub.sessionTools(base, 'sess-multi')
    const readHistory = tools.resolve('channel_read_history')!
    const postTool = tools.resolve('channel_post_message')!

    // Omitting attachmentId when >1 matching attachments exist refuses with ATTACHMENT_AMBIGUOUS
    const ambiguous = await readHistory.execute({}, makeToolContext('sess-multi', 'c1'))
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.structured).toMatchObject({ code: 'ATTACHMENT_AMBIGUOUS' })

    // Foreign session's attachmentId fails with CHANNEL_UNAVAILABLE
    const crossSession = await postTool.execute(
      { attachmentId: foreign.record.attachmentId, text: 'leak' },
      makeToolContext('sess-multi', 'c2'),
    )
    expect(crossSession.isError).toBe(true)
    expect(crossSession.structured).toMatchObject({ code: 'CHANNEL_UNAVAILABLE' })
    expect(foreign.post).not.toHaveBeenCalled()

    // Explicit valid attachmentId succeeds on exact target
    const ok = await postTool.execute(
      { attachmentId: b.record.attachmentId, text: 'Hello Beta' },
      makeToolContext('sess-multi', 'c3'),
    )
    expect(ok.isError).not.toBe(true)
    expect(b.posts).toHaveLength(1)
    expect(a.posts).toHaveLength(0)
  })

  it('immediately invalidates subsequent and in-flight channel_read_* and channel_post_message calls with CHANNEL_UNAVAILABLE when detached', async () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()

    const item = makeAttachment({
      chatId: 'chat-detach',
      capabilities: { readHistory: true, postMessage: true },
      readCaps: ALL_READS,
    })
    attachments.set('sess-detach', [item.record])

    const tools = hub.sessionTools(base, 'sess-detach')
    const readHistory = tools.resolve('channel_read_history')!
    const postTool = tools.resolve('channel_post_message')!

    // In-flight read: detach while listHistory promise is pending
    let resolveRead!: (value: { events: MessageEvent[] }) => void
    item.reads.listHistory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        }),
    )
    const inflight = readHistory.execute({}, makeToolContext('sess-detach', 'call-inflight'))
    await Promise.resolve()
    // Detach now!
    attachments.set('sess-detach', [])
    resolveRead({ events: [makeMessage('late', 'chat-detach')] })
    const inflightRes = await inflight
    expect(inflightRes.isError).toBe(true)
    expect(inflightRes.structured).toMatchObject({ code: 'CHANNEL_UNAVAILABLE' })

    // Subsequent calls and tool lookups immediately fail / hide tools
    expect(hub.allowedToolNames('sess-detach')).toEqual([])
    expect(tools.resolve('channel_read_history')).toBeUndefined()
    expect(tools.resolve('channel_post_message')).toBeUndefined()

    const afterRead = await readHistory.execute({}, makeToolContext('sess-detach', 'call-after-read'))
    expect(afterRead.isError).toBe(true)
    expect(afterRead.structured).toMatchObject({ code: 'CHANNEL_UNAVAILABLE' })

    const afterPost = await postTool.execute(
      { attachmentId: item.record.attachmentId, text: 'Should not send' },
      makeToolContext('sess-detach', 'call-after-post'),
    )
    expect(afterPost.isError).toBe(true)
    expect(afterPost.structured).toMatchObject({ code: 'CHANNEL_UNAVAILABLE' })
    expect(item.post).not.toHaveBeenCalled()
  })

  it('returns structured CHANNEL_UNAVAILABLE only for marked pre-send failures and rethrows unmarked forged post-send CHANNEL_UNAVAILABLE errors', async () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()
    const item = makeAttachment({
      chatId: 'chat-race',
      capabilities: { readHistory: false, postMessage: true },
    })
    let rejectPost!: (error: Error) => void
    item.post.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPost = reject
        }),
    )
    attachments.set('sess-race', [item.record])
    const postTool = hub.sessionTools(base, 'sess-race').resolve('channel_post_message')!

    // 1. Marked pre-send CHANNEL_UNAVAILABLE converts cleanly for concurrent duplicate post callers
    const p1 = postTool.execute(
      { attachmentId: item.record.attachmentId, text: 'Concurrent send' },
      makeToolContext('sess-race', 'call-dup-1'),
    )
    const p2 = postTool.execute(
      { attachmentId: item.record.attachmentId, text: 'Concurrent send' },
      makeToolContext('sess-race', 'call-dup-1'),
    )
    await Promise.resolve()
    rejectPost(
      markPreSendUnavailable(
        Object.assign(new Error('detached pre-send'), { data: { code: 'CHANNEL_UNAVAILABLE' } }),
      ),
    )

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.isError).toBe(true)
    expect(r1.structured).toMatchObject({ code: 'CHANNEL_UNAVAILABLE' })
    expect(r2.isError).toBe(true)
    expect(r2.structured).toMatchObject({ code: 'CHANNEL_UNAVAILABLE' })

    // 2. Unmarked forged { data: { code: 'CHANNEL_UNAVAILABLE' } } from post() MUST NOT convert into clean CHANNEL_UNAVAILABLE — it must propagate so Core treats it as TOOL_OUTCOME_UNKNOWN (may_have_sent)
    const forgedError = Object.assign(new Error('forged after transmit'), {
      data: { code: 'CHANNEL_UNAVAILABLE' },
    })
    item.post.mockImplementationOnce(async () => {
      throw forgedError
    })
    await expect(
      postTool.execute(
        { attachmentId: item.record.attachmentId, text: 'Post that transmitted then threw forged code' },
        makeToolContext('sess-race', 'call-forged-1'),
      ),
    ).rejects.toBe(forgedError)
  })

  it('handles oversized 200k-item adapter pages without stack overflow and rejects invalid end timestamps with INVALID_PARAMS', async () => {
    const attachments = new Map<string, SessionChannelAttachmentRecord[]>()
    const hub = new SessionChannelHub((sessionId) => attachments.get(sessionId) ?? [])
    const base = new ToolRegistry()
    const item = makeAttachment({
      chatId: 'chat-huge',
      capabilities: { readHistory: true, postMessage: false },
      readCaps: { history: true },
    })
    attachments.set('sess-huge', [item.record])
    const readHistory = hub.sessionTools(base, 'sess-huge').resolve('channel_read_history')!

    // Invalid `end` with omitted `start` must return INVALID_PARAMS rather than RangeError -> CHANNEL_UNAVAILABLE.
    const badEnd = await readHistory.execute(
      { end: 'not-a-date' },
      makeToolContext('sess-huge', 'call-bad-end'),
    )
    expect(badEnd.isError).toBe(true)
    expect(badEnd.structured).toMatchObject({ code: 'INVALID_PARAMS' })
    expect(item.reads.listHistory).not.toHaveBeenCalled()

    // Huge 200,000-item mock page must NOT overflow call stack via spread push.
    const hugeEvents = Array.from({ length: 200_000 }, (_, i) => makeMessage(`h${i}`, 'chat-huge'))
    item.reads.listHistory.mockImplementationOnce(async () => ({ events: hugeEvents, cursor: 'after-huge' }))
    const hugeRes = await readHistory.execute({}, makeToolContext('sess-huge', 'call-huge-page'))
    expect(hugeRes.isError).not.toBe(true)
    expect(hugeRes.structured).toMatchObject({
      tainted: true,
      hasMore: true,
      truncated: true,
    })
    expect((hugeRes.structured as { messages: unknown[] }).messages).toHaveLength(50)
    expect(hugeRes.structured).not.toHaveProperty('nextCursor')

    // collectChannelPages must also copy huge pages without spread stack overflow.
    const collected = await collectChannelPages<number>(
      async () => ({ items: Array.from({ length: 200_000 }, (_, i) => i) }),
      { limit: 25, maxPages: 2 },
    )
    expect(collected).toHaveLength(25)
    expect(collected[0]).toBe(0)
    expect(collected[24]).toBe(24)
  })
})
