import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ChannelCapabilities,
  type EventEnvelope,
  type HarnessMeta,
  rpcError,
  type SessionDeliverableSource,
  type UITimeline,
} from '@agnes/protocol'
import { JsonRpcError } from '@agnes/sdk'
import { describe, expect, it, vi } from 'vitest'
import type { ApprovalBlock, ChannelAdapter, ChannelMessage, MessageRef } from '../src/adapter.js'
import type { ReadChannelArtifact } from '../src/artifact-delivery.js'
import { contentHash } from '../src/runner/draw.js'
import { Outbound } from '../src/runner/outbound.js'
import { RefStore } from '../src/runner/ref-store.js'
import { SessionCache } from '../src/runner/session-cache.js'
import { chunkText } from '../src/runner/throttle.js'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '../testkit/index.js'

const log = { info() {}, warn() {}, error() {} }
const meta: HarnessMeta = {
  promptTurnId: '1',
  eventSequence: 1,
  generation: 1,
  lane: 'main',
  phase: 'event',
}

function event(seq: number, type: string, data: unknown = {}): EventEnvelope & { _meta: HarnessMeta } {
  return {
    seq,
    ts: '2026-09-12T00:00:00.000Z',
    id: `event-${seq}`,
    type,
    data,
    actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'principal',
    trust: 'trusted',
    _meta: { ...meta, eventSequence: seq },
  } as EventEnvelope & { _meta: HarnessMeta }
}

function timeline(nodes: UITimeline['nodes'], upto = 1, generation = 1): UITimeline {
  return { sessionId: 'k', upto, generation, opState: null, nodes, turns: [] }
}

const channelCommand = (hex: string) => `channel:${hex.repeat(64)}`
const userNode = (seq: number, commandId: string, text: string): UITimeline['nodes'][number] => ({
  kind: 'user',
  id: `u${seq}`,
  seq,
  commandId,
  content: [{ type: 'text', text }],
})
const assistantNode = (seq: number, text: string): UITimeline['nodes'][number] => ({
  kind: 'assistant',
  id: `a${seq}`,
  seq,
  text,
  streaming: false,
})
const completedTurn = (
  startSeq: number,
  finalSeq: number,
  nodeIds: string[],
): UITimeline['turns'][number] => ({
  id: `turn:${startSeq}`,
  turn: startSeq,
  startSeq,
  startedAt: '2026-12-01T00:00:00.000Z',
  endSeq: finalSeq + 1,
  status: 'completed',
  nodeIds,
  finalAssistantId: `a${finalSeq}`,
  inherited: false,
  forkable: true,
  usage: {
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    calls: [],
    reasoningComplete: true,
    billingComplete: true,
  },
})

async function setup(
  options: {
    refsPath?: string
    nativeInteractions?: boolean
    readArtifact?: ReadChannelArtifact
    caps?: Partial<ChannelCapabilities>
    textChars?: number
    debounceMs?: number
    stopSettleMs?: number
    sessionPerSec?: number
    perAccountPerSec?: number
    maxDetachedWork?: number
    reconcileMs?: number
    noticeRetry?: { attempts?: number; baseMs?: number; maxMs?: number; jitter?: () => number }
    onHistoryRefused?: (key: string, error: unknown) => Promise<boolean>
  } = {},
) {
  const client = createFakeClient()
  const manifest = {
    ...FAKE_MANIFEST,
    limits: {
      ...FAKE_MANIFEST.limits,
      textChars: options.textChars ?? FAKE_MANIFEST.limits.textChars,
      ...(options.perAccountPerSec === undefined
        ? {}
        : { rate: { perAccountPerSec: options.perAccountPerSec } }),
    },
  }
  const adapter = new FakeChannel({
    manifest,
    ...(options.caps === undefined ? {} : { caps: options.caps }),
  })
  if (options.nativeInteractions) Object.assign(adapter, { onSurfaceAction: () => null })
  const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
  const { session } = await cache.get('k')
  const refs = new RefStore(options.refsPath ?? ':memory:')
  const outbound = new Outbound({
    adapter,
    refs,
    cache,
    cfg: { outbound: { costLine: true } },
    caps: adapter.capabilities(),
    limits: manifest.limits,
    log,
    debounceMs: options.debounceMs ?? 5,
    ...(options.nativeInteractions ? { nativeInteractions: true } : {}),
    ...(options.readArtifact ? { readArtifact: options.readArtifact } : {}),
    ...(options.reconcileMs === undefined ? {} : { reconcileMs: options.reconcileMs }),
    rates: {
      sessionPerSec: options.sessionPerSec ?? 10_000,
    },
    ...(options.stopSettleMs === undefined ? {} : { stopSettleMs: options.stopSettleMs }),
    ...(options.maxDetachedWork === undefined ? {} : { maxDetachedWork: options.maxDetachedWork }),
    ...(options.noticeRetry === undefined ? {} : { noticeRetry: options.noticeRetry }),
    ...(options.onHistoryRefused === undefined ? {} : { onHistoryRefused: options.onHistoryRefused }),
  })
  outbound.attach('k', session, { chatId: 'chat-1' })
  return { adapter, cache, client, outbound, refs, session }
}

it('publishes recovered surfaces through the existing outbound dedupe without creating a channel action', async () => {
  const { adapter, client, session, outbound } = await setup()
  const { choiceSurface } = await import('../testkit/choice-surface.js')
  client.setSurfaces(session.id, {
    sessionId: session.id,
    lastSeq: 1,
    actions: [],
    surfaces: [
      {
        surface: choiceSurface('q'),
        status: 'open',
        owner: 'agnes/intelligent-ui',
        lane: 'main',
        taskId: 'task',
        createdSeq: 1,
        updatedSeq: 1,
      },
    ],
  })
  try {
    await outbound.flush('k')
    const count = adapter.sent.length
    await outbound.flush('k')
    expect(adapter.sent.length).toBe(count)
    expect(JSON.stringify(adapter.sent)).toContain('surface=q')
    expect(client.calls.some((call) => call.method === 'ui.respond')).toBe(false)
  } finally {
    await outbound.stop()
  }
})

it('sends passive replies only for complete, unedited single-input channel turns with their original message IDs', async () => {
  const { adapter, client, session, outbound } = await setup()
  const chat = { chatId: 'chat-1', chatType: 'dm' as const, accountId: 'bot' }
  const anchors = new Map<string, [string, string]>([
    [channelCommand('a'), ['one', 'msg-one']],
    [channelCommand('b'), ['two', 'msg-two']],
    [channelCommand('c'), ['before edit', 'msg-old']],
    [channelCommand('d'), ['failed original', 'msg-failed']],
  ])
  const renderPassiveReply = vi.fn<NonNullable<ChannelAdapter['renderPassiveReply']>>((node, source) => {
    const anchor = anchors.get(source.commandId)
    if (!anchor || source.content[0]?.type !== 'text' || source.content[0].text !== anchor[0]) return null
    return { blocks: [{ kind: 'text', markdown: node.text }], replyTo: { ...chat, messageId: anchor[1] } }
  })
  Object.assign(adapter, { renderPassiveReply })
  const projection = timeline(
    [
      userNode(1, channelCommand('a'), 'one'),
      assistantNode(3, 'intermediate'),
      assistantNode(4, 'first final'),
      userNode(6, 'web-command', 'web'),
      assistantNode(8, 'web final'),
      userNode(10, channelCommand('b'), 'two'),
      assistantNode(12, 'second final'),
      userNode(14, channelCommand('c'), 'after edit'),
      assistantNode(16, 'edited final'),
      userNode(18, channelCommand('a'), 'one'),
      userNode(20, 'web-steer', 'mixed'),
      assistantNode(21, 'mixed final'),
      userNode(23, channelCommand('a'), 'one'),
      assistantNode(25, 'inherited final'),
      userNode(27, channelCommand('d'), 'failed original'),
      userNode(30, channelCommand('d'), 'failed original'),
      assistantNode(32, 'replayed failed original'),
      userNode(34, channelCommand('a'), 'one'),
      assistantNode(36, 'replayed delivered original'),
    ],
    37,
  )
  projection.turns = [
    completedTurn(2, 4, ['u1', 'a3', 'a4']),
    completedTurn(7, 8, ['u6', 'a8']),
    completedTurn(11, 12, ['u10', 'a12']),
    completedTurn(15, 16, ['u14', 'a16']),
    completedTurn(19, 21, ['u18', 'u20', 'a21']),
    { ...completedTurn(24, 25, ['u23', 'a25']), inherited: true },
    { ...completedTurn(28, 28, ['u27']), status: 'failed' },
    completedTurn(31, 32, ['u30', 'a32']),
    completedTurn(35, 36, ['u34', 'a36']),
  ]
  client.setTimeline('k', projection)
  outbound.detach('k')
  outbound.attach('k', session, chat, 0)
  try {
    await outbound.sendNotice('k', { blocks: [{ kind: 'text', markdown: 'daemon notice' }] }, 'notice')
    await outbound.flush('k')
    await outbound.flush('k')
    expect(adapter.sent.map(({ msg }) => msg)).toEqual([
      { blocks: [{ kind: 'text', markdown: 'first final' }], replyTo: { ...chat, messageId: 'msg-one' } },
      { blocks: [{ kind: 'text', markdown: 'second final' }], replyTo: { ...chat, messageId: 'msg-two' } },
    ])
  } finally {
    await outbound.stop()
  }
})

it.each(['replayable', 'expired', 'terminal refusal', 'previous recipient'] as const)(
  'continues after a %s passive send intent without changing either reply anchor',
  async (state) => {
    const { adapter, client, session, outbound, refs } = await setup()
    const chat = { chatId: 'chat-1', chatType: 'dm' as const, accountId: 'bot' }
    const earlierChat = state === 'previous recipient' ? { ...chat, chatId: 'before-reauth' } : chat
    const first = {
      blocks: [{ kind: 'text' as const, markdown: 'first' }],
      replyTo: { ...earlierChat, messageId: 'first-id' },
    }
    const next = {
      blocks: [{ kind: 'text' as const, markdown: 'next' }],
      replyTo: { ...chat, messageId: 'next-id' },
    }
    let expired = state === 'expired'
    const canSendPassiveReply: ChannelAdapter['canSendPassiveReply'] = (_target, { replyTo }) =>
      replyTo?.messageId !== 'first-id' || !expired
    const renderPassiveReply: ChannelAdapter['renderPassiveReply'] = (node) =>
      node.id === 'a3' ? first : next
    Object.assign(adapter, { renderPassiveReply, canSendPassiveReply })
    const send = adapter.send.bind(adapter)
    const sent = vi.spyOn(adapter, 'send').mockImplementation(async (target, message) => {
      if (state === 'terminal refusal' && message.replyTo?.messageId === 'first-id') {
        expired = true
        throw new Error('Platform definitively refused this anchor')
      }
      return send(target, message)
    })

    const projection = timeline(
      [
        userNode(1, channelCommand('a'), 'request one'),
        assistantNode(3, 'first'),
        userNode(6, channelCommand('b'), 'request two'),
        assistantNode(8, 'next'),
      ],
      9,
    )
    projection.turns = [completedTurn(2, 3, ['u1', 'a3']), completedTurn(7, 8, ['u6', 'a8'])]
    client.setTimeline('k', projection)
    refs.putIntent('k', session.id, {
      nodeId: 'a3',
      deliveryEpoch: 'live',
      hash: contentHash(first),
      index: 0,
      pieceHash: contentHash(first),
      piece: first,
      target: earlierChat,
      parts: [],
      isUpdate: false,
    })
    outbound.detach('k')
    outbound.attach('k', session, chat, 0, false, undefined, { deliveryEpoch: 'live' })
    try {
      await outbound.flush('k')
      await outbound.flush('k')
      expect(adapter.sent.map(({ msg }) => msg)).toEqual(state === 'replayable' ? [first, next] : [next])
      expect(refs.intents('k', session.id)).toEqual([])
      expect(sent.mock.calls.map(([, msg]) => msg.replyTo?.messageId)).toEqual(
        state === 'replayable' || state === 'terminal refusal' ? ['first-id', 'next-id'] : ['next-id'],
      )
    } finally {
      await outbound.stop()
    }
  },
)

it('delivers registered post-binding files as native attachments and skips their Web surfaces', async () => {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const artifact = { sha256: 'a'.repeat(64), size: bytes.length, mime: 'image/png' }
  const name = 'generated-image-1.png'
  const readArtifact = vi.fn<ReadChannelArtifact>(async () => ({ name, mime: artifact.mime, bytes }))
  const { adapter, client, session, outbound } = await setup({ readArtifact })
  const source: SessionDeliverableSource = {
    callSeq: 9,
    resultSeq: 10,
    toolUseId: 'generate',
    structured: {
      surfaceId: 'generated-file',
      laneId: 'main',
      owner: 'agnes/media-gen',
      deliverables: [{ name, description: 'Generated image', ref: artifact }],
    },
  }
  const items = [{ ...source, callSeq: 1, resultSeq: 2, toolUseId: 'old' }, source]
  const deliverables = vi.fn(async ({ afterSeq = 0 }: { afterSeq?: number } = {}) => ({
    sessionId: session.id,
    upto: 10,
    items: items.filter((item) => item.resultSeq > afterSeq),
  }))
  Object.assign(session, {
    deliverables,
    readToolDetail: vi.fn(async () => ({
      call: { name: 'generate_image', toolUseId: source.toolUseId },
      result: { isError: false, toolUseId: source.toolUseId },
    })),
  })
  client.setTimeline('k', timeline([], 10))
  client.setSurfaces(session.id, {
    sessionId: session.id,
    lastSeq: 10,
    actions: [],
    surfaces: [
      {
        surface: {
          id: 'generated-file',
          revision: 1,
          title: 'Generated image',
          placement: { inline: true, workbench: true },
          components: [{ id: 'file', kind: 'artifact-file', dataKey: 'file' }],
          data: {},
          actions: [],
        },
        status: 'open',
        owner: 'agnes/intelligent-ui',
        lane: 'main',
        taskId: 'task',
        createdSeq: 9,
        updatedSeq: 9,
      },
    ],
  })
  outbound.detach('k')
  outbound.attach('k', session, { chatId: 'chat-1' }, 5)
  try {
    await outbound.flush('k')
    await outbound.flush('k')
    expect(adapter.sent.map((send) => send.msg.blocks)).toEqual([
      [{ kind: 'file', name, mime: artifact.mime, bytes }],
    ])
    expect(readArtifact).toHaveBeenCalledWith(
      session.id,
      artifact.sha256,
      expect.objectContaining({
        deliverable: { name, artifact },
      }),
    )
  } finally {
    await outbound.stop()
  }
})

it('limits Feishu private deliverables across flushes, revised sources and restarts, and resets the budget for a new turn', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feishu-output-budget-'))
  const path = join(directory, 'refs.sqlite')
  const client = createFakeClient()
  const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
  const { session } = await cache.get('k')
  const manifest = {
    ...FAKE_MANIFEST,
    id: 'feishu',
    limits: {
      ...FAKE_MANIFEST.limits,
      maxAttachmentBytes: 30_000_000,
      allowedAttachmentMimes: ['application/pdf'],
      rate: { perAccountPerSec: 10_000 },
    },
  }
  const adapter = new FakeChannel({ manifest })
  const source = (callSeq: number, sizes: number[], mime = 'application/pdf'): SessionDeliverableSource => ({
    callSeq,
    resultSeq: callSeq + 1,
    toolUseId: `generate-${callSeq}`,
    structured: {
      laneId: 'main',
      owner: 'agnes/media-gen',
      deliverables: sizes.map((size, index) => ({
        name: `${callSeq}-${index}.pdf`,
        description: 'Generated fixture',
        ref: {
          sha256: (callSeq * 100 + index).toString(16).padStart(64, '0'),
          size,
          mime,
        },
      })),
    },
  })
  const retained = source(5, [1])
  let sources = [source(3, [30_000_000]), retained]
  const turn = (startSeq: number, endSeq?: number): UITimeline['turns'][number] => ({
    id: `turn:${startSeq}`,
    turn: startSeq,
    startSeq,
    ...(endSeq === undefined ? {} : { endSeq }),
    startedAt: '2026-09-12T00:00:00.000Z',
    status: endSeq === undefined ? 'running' : 'completed',
    nodeIds: [],
    usage: {
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      reasoningComplete: true,
      billingComplete: true,
      calls: [],
    },
    inherited: false,
    forkable: true,
  })
  Object.assign(session, {
    deliverables: async ({ afterSeq = 0 } = {}) => ({
      sessionId: session.id,
      upto: 28,
      items: sources.filter(({ resultSeq }) => resultSeq > afterSeq),
    }),
    readToolDetail: async () => ({ call: { name: 'generate_image' }, result: { isError: false } }),
  })
  const readArtifact = vi.fn<ReadChannelArtifact>(async (_sessionId, _sha256, { deliverable }) => {
    if (!deliverable) throw new Error('missing registered artifact')
    return { name: deliverable.name, mime: deliverable.artifact.mime, bytes: new Uint8Array([1]) }
  })
  const start = () => {
    const refs = new RefStore(path)
    const outbound = new Outbound({
      adapter,
      refs,
      cache,
      cfg: { outbound: { costLine: false } },
      caps: adapter.capabilities(),
      limits: manifest.limits,
      log,
      readArtifact,
      rates: { sessionPerSec: 10_000 },
    })
    outbound.attach('k', session, { chatId: 'chat-1', chatType: 'dm' }, 0, false, undefined, {
      deliveryEpoch: 'binding',
    })
    return { refs, outbound }
  }
  const names = () =>
    adapter.sent.flatMap(({ msg }) =>
      msg.blocks.flatMap((block) => (block.kind === 'file' ? [block.name] : [])),
    )
  const notices = () => adapter.sent.flatMap(({ msg }) => msg.blocks.filter((block) => block.kind === 'text'))
  let active = start()
  try {
    client.setTimeline('k', { ...timeline([], 6), turns: [turn(2)] })
    await active.outbound.flush('k')
    expect(names()).toEqual(['3-0.pdf', '5-0.pdf'])
    await active.outbound.stop()
    active.refs.close()

    // The projection replaces the earlier tool result. Its already delivered bytes still count.
    sources = [retained, source(7, [1], 'image/svg+xml'), source(9, [30_000_000, 19_999_999, 1, 30_000_001])]
    client.setTimeline('k', { ...timeline([], 11), turns: [turn(2, 11)] })
    active = start()
    await active.outbound.flush('k')
    await active.outbound.flush('k')
    expect(names()).toEqual(['3-0.pdf', '5-0.pdf', '9-0.pdf', '9-1.pdf'])
    expect(readArtifact).toHaveBeenCalledTimes(4)
    expect(notices()).toEqual([{ kind: 'text', markdown: expect.stringContaining('请在 AGH 中查看') }])

    sources.push(source(13, Array<number>(16).fill(1)))
    client.setTimeline('k', { ...timeline([], 14), turns: [turn(2, 11), turn(12)] })
    await active.outbound.flush('k')
    sources.push(source(15, [1]))
    client.setTimeline('k', { ...timeline([], 17), turns: [turn(2, 11), turn(12, 17)] })
    await active.outbound.flush('k')
    expect(names()).toEqual([
      '3-0.pdf',
      '5-0.pdf',
      '9-0.pdf',
      '9-1.pdf',
      ...Array.from({ length: 16 }, (_, i) => `13-${i}.pdf`),
    ])
    expect(notices()).toHaveLength(2)
  } finally {
    await active.outbound.stop()
    active.refs.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each([
  { edit: false, state: 'decided', verdict: 'allowed-once', markdown: '已批准 by Owner' },
  { edit: true, state: 'decided', verdict: 'allowed-once', markdown: '已批准 by Owner' },
  { edit: true, state: 'decided', verdict: 'rejected', markdown: '已拒绝 by Owner' },
  { edit: true, state: 'expired', markdown: '审批已超时' },
] as const)('closes only a delivered approval card ($edit, $markdown)', async (scenario) => {
  const { edit, markdown } = scenario
  const { adapter, client, outbound, refs, session } = await setup({
    caps: { card: edit, edit },
    textChars: 64,
  })
  const pending: Extract<UITimeline['nodes'][number], { kind: 'approval' }> = {
    kind: 'approval',
    id: 'existing',
    seq: 2,
    state: 'pending',
    summary: 'Approve output',
    risk: 'destructive',
    options: ['allow_once', 'reject_once'],
    decisionRef: { sessionId: 'k', id: 'decision', revision: 1 },
    subjectText: 'Review the plan.\n'.repeat(10),
  }
  const settled =
    scenario.state === 'decided'
      ? {
          ...pending,
          state: scenario.state,
          decision: { verdict: scenario.verdict, via: 'human' as const, byLabel: 'Owner' },
        }
      : { ...pending, state: scenario.state }

  try {
    client.setTimeline('k', timeline([pending], 2))
    await outbound.flush('k')
    const sent = adapter.sent.length
    const previous = refs.getState('k', pending.id, session.id)
    const card = adapter.sent.at(-1)
    const result = { ref: card?.ref, msg: { blocks: [{ kind: 'text', markdown }] } }
    expect(sent).toBeGreaterThan(2)
    expect(previous?.complete).toBe(true)
    expect(card?.msg.blocks[0]?.kind).toBe(edit ? 'approval' : 'text')

    refs.putIntent('k', session.id, {
      nodeId: 'already-approved',
      hash: 'settled-approval',
      index: 0,
      pieceHash: 'settled-approval',
      piece: { blocks: [{ kind: 'text', markdown: '已批准 by Owner' }] },
      target: { chatId: 'chat-1', deliveryKey: 'unconfirmed-approval' },
      parts: [],
      isUpdate: false,
    })
    client.setTimeline(
      'k',
      timeline(
        [
          { ...settled, id: 'already-approved', seq: 1 },
          settled,
          { ...pending, id: 'already-expired', seq: 3, state: 'expired' },
          { kind: 'assistant', id: 'answer', seq: 4, text: 'The presentation is ready.' },
        ],
        4,
      ),
    )
    if (edit && markdown === '已批准 by Owner') {
      const putProgress = refs.putProgress.bind(refs)
      const fail = vi.spyOn(refs, 'putProgress').mockImplementation((...args) => {
        if (args[2] === pending.id && args[5]) throw new Error('approval receipt unavailable')
        return putProgress(...args)
      })
      await expect(outbound.flush('k')).rejects.toThrow('approval receipt unavailable')
      fail.mockRestore()
      expect(adapter.updates).toEqual([result])
      expect(refs.getState('k', pending.id, session.id)).toEqual(previous)
      adapter.updates.length = 0
    }
    await outbound.flushSession(session.id, 'gap')
    await outbound.flushSession(session.id, 'generationChanged')

    expect(adapter.sent.slice(sent).map((message) => message.msg.blocks)).toEqual([
      [{ kind: 'text', markdown: 'The presentation is ready.' }],
    ])
    expect(adapter.updates).toEqual(edit ? [result] : [])
    if (edit) {
      const current = refs.getState('k', pending.id, session.id)
      expect(current?.complete).toBe(true)
      expect(current?.parts.slice(0, -1)).toEqual(previous?.parts.slice(0, -1))
      expect(current?.parts.at(-1)?.ref).toEqual(card?.ref)
      expect(current?.parts.at(-1)?.subject).toBeUndefined()
      expect(current?.parts.at(-1)?.closedApproval).toBe('k/decision/1')
    }
  } finally {
    await outbound.stop()
    refs.close()
  }
})

describe('Outbound', () => {
  it('forwards bound AGH input once, suppresses channel input across recovery, and keeps the history floor', async () => {
    vi.useFakeTimers()
    try {
      const { adapter, client, outbound, refs, session, cache } = await setup({ reconcileMs: 20 })
      outbound.detach('k')
      outbound.attach('k', session, { chatId: 'chat-1' }, 5)
      client.setTimeline(
        'k',
        timeline(
          [
            { kind: 'user', id: 'old', seq: 4, content: [{ type: 'text', text: 'private history' }] },
            {
              kind: 'user',
              id: 'legacy-after-binding',
              seq: 6,
              content: [{ type: 'text', text: 'private legacy input after binding' }],
            },
            {
              kind: 'user',
              id: 'incoming',
              seq: 7,
              commandId: `channel:${'a'.repeat(64)}`,
              content: [{ type: 'text', text: 'same text' }],
            },
            {
              kind: 'user',
              id: 'web',
              seq: 8,
              commandId: 'web-7',
              content: [{ type: 'text', text: 'same text' }],
            },
            { kind: 'assistant', id: 'answer', seq: 9, text: 'answer' },
          ],
          9,
        ),
      )
      // No live events arrive: the bound-session reconciliation must still deliver both nodes.
      await vi.advanceTimersByTimeAsync(25)
      expect(adapter.sent).toHaveLength(2)
      expect(adapter.sent.map((row) => row.msg.blocks)).toEqual([
        [{ kind: 'text', markdown: '来自 AGH 的用户消息：\n\nsame text' }],
        [{ kind: 'text', markdown: 'answer' }],
      ])
      await outbound.stop()
      const recovered = new Outbound({
        adapter,
        refs,
        cache,
        cfg: { outbound: { costLine: true } },
        caps: adapter.capabilities(),
        limits: adapter.manifest.limits,
        log,
        rates: { sessionPerSec: 10000 },
      })
      try {
        recovered.attach('k', session, { chatId: 'chat-1' }, 5)
        await recovered.flush('k')
        expect(adapter.sent).toHaveLength(2)
      } finally {
        await recovered.stop()
        refs.close()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('publishes the complete durable plan before its approval card, including markup and the tail', async () => {
    const { adapter, client, session, outbound } = await setup({ textChars: 256 })
    const plan = 'review正文\n'.repeat(1000) + '<script>EXACT-TAIL</script>'
    client.setTimeline(
      session.id,
      timeline([
        {
          kind: 'approval',
          id: 'review',
          seq: 1,
          state: 'pending',
          summary: 'Review exact plan',
          risk: 'always',
          options: ['allow_once', 'reject_once'],
          decisionRef: { sessionId: session.id, id: 'decision', revision: 1 },
          subjectText: plan,
        },
      ]),
    )
    try {
      await outbound.flush('k')
      const delivered = adapter.sent.flatMap((row) => row.msg.blocks)
      const card = delivered.findIndex((block) => block.kind === 'approval')
      expect(card).toBeGreaterThan(0)
      const full = delivered
        .slice(0, card)
        .flatMap((block) => (block.kind === 'text' ? [block.markdown] : []))
        .join('')
      expect(full).toContain('EXACT-TAIL')
      expect(full).toContain('script')
      expect(full.match(/review正文/g)).toHaveLength(1000)
      expect(delivered.slice(card + 1)).toEqual([])
      expect(adapter.sent.at(-1)?.msg.blocks).toHaveLength(1)
    } finally {
      await outbound.stop()
    }
  })

  it('retries a failed notice in its lane with one stable delivery identity', async () => {
    const { adapter, outbound } = await setup({
      noticeRetry: { attempts: 3, baseMs: 1, maxMs: 1, jitter: () => 0.5 },
    })
    const realSend = adapter.send.bind(adapter)
    const deliveryKeys: Array<string | undefined> = []
    let calls = 0
    adapter.send = vi.fn(async (target, message) => {
      deliveryKeys.push(target.deliveryKey)
      if (++calls === 1) throw new Error('transient')
      return realSend(target, message)
    })

    await outbound.sendNotice('k', { blocks: [{ kind: 'text', markdown: 'maintenance' }] }, 'stable-notice')

    expect(adapter.send).toHaveBeenCalledTimes(2)
    expect(deliveryKeys).toEqual(['stable-notice', 'stable-notice'])
  })

  it('keeps multipart posts together in a chat while other chats can progress', async () => {
    const { adapter, outbound, refs } = await setup({ textChars: 2 })
    const blocked = Promise.withResolvers<void>()
    const send = adapter.send.bind(adapter)
    adapter.send = async (target, message) => {
      if (target.deliveryKey === 'first') await blocked.promise
      return send(target, message)
    }
    const post = (key: string, chatId = 'a') =>
      outbound.sendMessage({ chatId }, { blocks: [{ kind: 'text', markdown: 'abcd' }] }, key)
    try {
      const first = post('first')
      const second = post('second')
      await post('third', 'b')
      const keys = () => adapter.sent.map(({ target }) => target.deliveryKey)
      expect(keys()).toEqual(['third', 'third:1'])
      blocked.resolve()
      await Promise.all([first, second])
      expect(keys().slice(2)).toEqual(['first', 'first:1', 'second', 'second:1'])
    } finally {
      blocked.resolve()
      await outbound.stop()
      refs.close()
    }
  })

  it('checks current authorization after throttling a direct post', async () => {
    vi.useFakeTimers()
    const { adapter, outbound, refs } = await setup({ sessionPerSec: 1 })
    const target = { chatId: 'chat-1' }
    const message = { blocks: [{ kind: 'text' as const, markdown: 'update' }] }
    try {
      await outbound.sendMessage(target, message, 'first')
      let allowed = true
      const pending = outbound.sendMessage(target, message, 'second', () => {
        if (!allowed) throw new Error('binding unavailable')
        return target
      })
      const rejected = expect(pending).rejects.toThrow('binding unavailable')
      allowed = false
      await vi.advanceTimersByTimeAsync(1_000)
      await rejected
      expect(adapter.sent.map(({ target }) => target.deliveryKey)).toEqual(['first'])
    } finally {
      await outbound.stop()
      refs.close()
      vi.useRealTimers()
    }
  })

  it('bounds permanently failing notice retries', async () => {
    const { adapter, outbound } = await setup({
      noticeRetry: { attempts: 3, baseMs: 1, maxMs: 1, jitter: () => 0.5 },
    })
    adapter.send = vi.fn(async () => {
      throw new Error('permanent')
    })

    await expect(
      outbound.sendNotice('k', { blocks: [{ kind: 'text', markdown: 'maintenance' }] }, 'stable-notice'),
    ).rejects.toThrow('permanent')
    expect(adapter.send).toHaveBeenCalledTimes(3)
  })

  it('degrades direct cards and clears chat and account waits on stop', async ({ onTestFinished }) => {
    const card = {
      kind: 'card' as const,
      title: 'Pick',
      body: 'which?',
      actions: [
        { id: 'pick:1', label: 'One' },
        { id: 'pick:2', label: 'Two' },
      ],
    }
    const plain = await setup({ caps: { card: false }, sessionPerSec: 100 })
    await plain.outbound.sendDirect({ chatId: 'owner-chat' }, card, 'card-1')
    expect(plain.adapter.sent.at(-1)?.msg.blocks).toEqual([
      { kind: 'text', markdown: '【Pick】\nwhich?\n1. One\n2. Two\n回复 1 / 2 选择' },
    ])
    await plain.outbound.stop()

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const { adapter, outbound } = await setup({ sessionPerSec: 1, perAccountPerSec: 2 })
    await outbound.sendDirect({ chatId: 'card-chat' }, card, 'card-2')
    expect(adapter.sent.at(-1)?.msg.blocks, 'a card-capable channel keeps the card').toEqual([card])
    const ref = await outbound.sendDirect(
      { chatId: 'owner-chat' },
      { kind: 'text', markdown: 'reminder' },
      'direct-1',
    )
    expect(adapter.sent.at(-1)).toMatchObject({
      target: { chatId: 'owner-chat', deliveryKey: 'direct-1' },
      msg: { blocks: [{ kind: 'text', markdown: 'reminder' }] },
      ref,
    })
    const queued = ['owner-chat', 'owner-chat', 'other-chat', 'third-chat'].map((chatId, index) =>
      outbound.sendDirect({ chatId }, { kind: 'text', markdown: 'queued' }, `direct-${index + 2}`),
    )
    const results = Promise.allSettled(queued)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(2)
    await outbound.stop()
    for (const result of await results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    }
    expect(vi.getTimerCount()).toBe(0)
    await expect(
      outbound.sendDirect({ chatId: 'owner-chat' }, { kind: 'text', markdown: 'late' }, 'direct-3'),
    ).rejects.toThrow('stopped')
    expect(adapter.sent.map((row) => row.target.deliveryKey)).toEqual(['card-2', 'direct-1'])
  })

  it('cancels a notice retry backoff on stop', async () => {
    const { adapter, outbound } = await setup({
      stopSettleMs: 100,
      noticeRetry: { attempts: 3, baseMs: 60_000, maxMs: 60_000, jitter: () => 0.5 },
    })
    adapter.send = vi.fn(async () => {
      throw new Error('offline')
    })
    const sending = outbound.sendNotice(
      'k',
      { blocks: [{ kind: 'text', markdown: 'maintenance' }] },
      'stable-notice',
    )
    await vi.waitFor(() => expect(adapter.send).toHaveBeenCalledOnce())

    await outbound.stop()

    await expect(sending).rejects.toMatchObject({ name: 'AbortError' })
    expect(adapter.send).toHaveBeenCalledOnce()
  })

  it('sends a new node once, updates changed content, and serializes concurrent flushes', async () => {
    const { adapter, client, outbound } = await setup()
    client.setTimeline(
      'k',
      timeline([
        {
          kind: 'tool',
          id: 'tool-1',
          seq: 2,
          toolUseId: 'x',
          name: 'query',
          status: 'running',
          summary: '',
        },
      ]),
    )
    await Promise.all([outbound.flush('k'), outbound.flush('k')])
    expect(adapter.sent).toHaveLength(1)
    expect(adapter.sent[0]?.msg.blocks[0]).toMatchObject({ markdown: '⚙ query · 运行中' })

    client.setTimeline(
      'k',
      timeline(
        [
          {
            kind: 'tool',
            id: 'tool-1',
            seq: 2,
            toolUseId: 'x',
            name: 'query',
            status: 'completed',
            summary: '',
          },
        ],
        3,
      ),
    )
    await outbound.flush('k')
    await outbound.flush('k')
    expect(adapter.sent).toHaveLength(1)
    expect(adapter.updates).toHaveLength(1)
    expect(adapter.updates[0]?.msg.blocks[0]).toMatchObject({ markdown: '⚙ query · 完成' })
  })

  it('does not resend an unchanged active timeline after the retention horizon', async () => {
    const { adapter, client, outbound, refs } = await setup()
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'stable', seq: 2, text: 'same' }], 2))
    await outbound.flush('k')
    expect(refs.gc(Date.now() + 31 * 24 * 60 * 60 * 1_000)).toBe(0)
    await outbound.flush('k')
    expect(adapter.sent).toHaveLength(1)
  })

  it('re-sends without edit capability and reports each degraded capability once', async () => {
    const { adapter, client, outbound } = await setup({ caps: { edit: false } })
    const degraded: string[] = []
    outbound.onDegraded = (key, capability) => degraded.push(`${key}:${capability}`)

    for (const [index, text] of ['v1', 'v2', 'v3'].entries()) {
      client.setTimeline('k', timeline([{ kind: 'assistant', id: 'assistant-1', seq: 2, text }], index + 2))
      await outbound.flush('k')
    }

    expect(adapter.sent.map((sent) => sent.msg.blocks[0])).toEqual([
      { kind: 'text', markdown: 'v1' },
      { kind: 'text', markdown: '（更新）v2' },
      { kind: 'text', markdown: '（更新）v3' },
    ])
    expect(degraded).toEqual(['k:edit'])
  })

  it.each([4, 8, 256, 4000])(
    'preserves every character and the first reference at limit %i',
    async (limit) => {
      const { adapter, client, outbound, refs } = await setup({ textChars: limit })
      const text =
        limit === 8 ? `alpha\n\nbeta\nline-two\n\n${'x'.repeat(17)}` : `${'中'.repeat(limit - 1)}😀结束`
      client.setTimeline('k', timeline([assistantNode(1, text)]))
      try {
        await outbound.flush('k')
        const pieces = adapter.sent.map(({ msg }) => {
          const piece = msg.blocks
            .map((block) => {
              if (block.kind !== 'text') throw new Error('expected text chunk')
              expect(block.markdown).not.toMatch(/[\uD800-\uDFFF]/u)
              expect(Buffer.from(block.markdown).toString('utf8')).toBe(block.markdown)
              return block.markdown
            })
            .join('')
          expect(piece.length).toBeLessThanOrEqual(limit)
          return piece
        })
        expect(pieces.join('')).toBe(text)
        expect(refs.get('k', 'a1')?.ref).toEqual(adapter.sent[0]?.ref)
      } finally {
        await outbound.stop()
        refs.close()
      }
    },
  )

  it.each(['text', 'approval'] as const)(
    'rejects an impossible %s limit before sending and retries intact',
    async (kind) => {
      const { adapter, outbound, refs } = await setup({ textChars: 1 })
      const limits = adapter.manifest.limits
      const first: ChannelMessage['blocks'] = [
        { kind: 'text', markdown: '中' },
        { kind: 'text', markdown: '' },
        { kind: 'file', name: 'a.txt', mime: 'text/plain', bytes: new Uint8Array([65]) },
        { kind: 'text', markdown: '文A' },
      ]
      const groups: ChannelMessage['blocks'][] = [first, [{ kind: 'text', markdown: '😀结束' }]]
      if (kind === 'approval') {
        limits.cardBytes = 1036
        groups.push([
          { kind: 'approval', title: 'Review', summary: 'Plan', risk: 'always', options: ['allow_once'] },
        ])
      }
      groups.push(
        [
          {
            kind: 'surface',
            sessionId: 'k',
            surfaceId: 'q',
            revision: 1,
            title: 'Form',
            fallbackUrl: '/q',
            form: { state: 'closed', summary: 'Done' },
          },
        ],
        [{ kind: 'text', markdown: '尾' }],
      )
      const message = { blocks: structuredClone(groups.flat()), ephemeral: true }
      const send = () => outbound.sendMessage({ chatId: 'chat-1' }, message, 'post')
      try {
        await expect(send()).rejects.toThrow(/UTF-16/)
        expect(adapter.sent).toEqual([])
        expect(message.blocks).toEqual(groups.flat())
        limits.textChars = 4
        limits.cardBytes = FAKE_MANIFEST.limits.cardBytes
        await send()
        expect(adapter.sent.map(({ msg, target }) => [msg, target.deliveryKey])).toEqual(
          groups.map((blocks, i) => [{ blocks, ephemeral: true }, i === 0 ? 'post' : `post:${i}`]),
        )
      } finally {
        await outbound.stop()
        refs.close()
      }
    },
  )

  it('shows malformed UTF-16 as replacement characters on chunked, direct and edited output', async () => {
    const { adapter, client, outbound, refs } = await setup({ textChars: 4, sessionPerSec: 200 })
    const text = 'A\ud800😀\udc00B'
    const chat = { chatId: 'direct' }
    try {
      client.setTimeline('k', timeline([assistantNode(1, text)]))
      await outbound.flush('k')
      const chunked = adapter.sent.flatMap(({ msg }) => msg.blocks)
      expect(chunked).toEqual([
        { kind: 'text', markdown: 'A�😀' },
        { kind: 'text', markdown: '�B' },
      ])
      const block = { kind: 'text' as const, markdown: 'C\ud800D' }
      const ref = await outbound.sendDirect(chat, block, 'malformed')
      expect(adapter.sent.at(-1)?.msg.blocks).toEqual([{ kind: 'text', markdown: 'C�D' }])
      await outbound.updateDirect(ref, { kind: 'text', markdown: '\udc00😀' })
      expect(adapter.updates.at(-1)?.msg.blocks).toEqual([{ kind: 'text', markdown: '�😀' }])
      expect(block.markdown).toBe('C\ud800D')

      const approval: ApprovalBlock = {
        kind: 'approval',
        title: 'Review',
        summary: 'Plan',
        risk: 'always',
        options: ['allow_once'],
      }
      for (const bytes of [1024, 1036, 1047, 1048]) {
        adapter.manifest.limits.cardBytes = bytes
        const priorParts = adapter.sent.length
        await outbound.sendMessage(chat, { blocks: [{ kind: 'text', markdown: '\ud800😀' }, approval] })
        expect(adapter.sent.slice(priorParts).map(({ msg }) => msg.blocks)).toEqual([
          [{ kind: 'text', markdown: '�' }],
          [{ kind: 'text', markdown: '😀' }],
          [approval],
        ])
      }
    } finally {
      await outbound.stop()
      refs.close()
    }
  })

  it('limits cumulative text per payload across text, table, and card degradation on update retry', async () => {
    const { adapter, client, outbound } = await setup({
      textChars: 12,
      caps: { card: false, edit: false },
    })
    const node = (status: 'running' | 'completed'): UITimeline['nodes'][number] => ({
      kind: 'tool' as const,
      id: 'mixed',
      seq: 2,
      toolUseId: 'mixed-tool',
      name: 'long-tool',
      status,
      summary: '',
      slots: [
        {
          slot: 'tool.card.inline',
          extId: 'reports',
          payload: {
            title: 'table-title',
            table: { columns: ['alpha', 'beta'], rows: [['one', 'two']] },
            chart: { kind: 'bar' },
            actions: [{ id: 'open', label: 'open-report' }],
          },
        },
      ],
    })
    client.setTimeline('k', timeline([node('running')], 2))
    await outbound.flush('k')
    const initialCount = adapter.sent.length

    const realSend = adapter.send.bind(adapter)
    let updateSends = 0
    adapter.send = vi.fn(async (target, message) => {
      updateSends++
      if (updateSends === 2) throw new Error('mixed retry')
      return realSend(target, message)
    })
    client.setTimeline('k', timeline([node('completed')], 3))
    await expect(outbound.flush('k')).rejects.toThrow('mixed retry')
    await outbound.flush('k')

    expect(adapter.sent.length).toBeGreaterThan(initialCount)
    for (const { msg } of adapter.sent) {
      const cumulative = msg.blocks.reduce(
        (sum, block) => sum + (block.kind === 'text' ? block.markdown.length : 0),
        0,
      )
      expect(cumulative).toBeLessThanOrEqual(12)
    }
  })

  it('ignores stale projections while preserving refs across a generation change', async () => {
    const { adapter, client, outbound } = await setup()
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'new' }], 10, 2))
    await outbound.flush('k', { reason: 'generationChanged' })

    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'old' }], 99, 1))
    await outbound.flush('k')
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'older' }], 9, 2))
    await outbound.flush('k')

    expect(adapter.sent).toHaveLength(1)
    expect(adapter.updates).toHaveLength(0)
  })

  it('tracks turn state from the real event iterator and flushes turn/end immediately', async () => {
    const { adapter, cache, client } = await setup({ debounceMs: 60_000 })
    client.pushEvent('k', event(1, 'turn/start'))
    await vi.waitFor(() => expect(cache.busy('k')).toBe(true))

    client.setTimeline(
      'k',
      timeline([{ kind: 'cost', id: 'cost', seq: 2, credits: 3, source: 'estimated' }], 2),
    )
    client.pushEvent('k', event(2, 'turn/end', { reason: 'completed', lastAssistantSeq: null }))
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
    expect(cache.busy('k')).toBe(false)
  })

  it('detaches cleanly and makes later recovery flushes inert', async () => {
    const onHistoryRefused = vi.fn(async () => true)
    const { adapter, client, outbound, session } = await setup({ onHistoryRefused })
    let refuse!: (error: unknown) => void
    const projection = vi.spyOn(session, 'projectUI').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          refuse = reject
        }),
    )
    const pending = outbound.flush('k')
    await vi.waitFor(() => expect(projection).toHaveBeenCalledOnce())
    outbound.detach('k')
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'ignored' }]))
    await outbound.flush('k', { reason: 'gap' })
    expect(adapter.sent).toHaveLength(0)

    const replacement = await client.session.attach('replacement')
    outbound.attach('k', replacement, { chatId: 'chat-1' })
    refuse(new JsonRpcError(rpcError('SEMANTIC_REJECTED', { code: 'E_SESSION_CORRUPT' })))
    await pending
    expect(onHistoryRefused).not.toHaveBeenCalled()
    client.setTimeline(
      'replacement',
      timeline([{ kind: 'assistant', id: 'new', seq: 2, text: 'new session' }]),
    )
    await outbound.flush('k')
    expect(adapter.sent[0]?.msg.blocks).toEqual([{ kind: 'text', markdown: 'new session' }])
    await outbound.stop()
  })

  it('updates multipart revisions without indefinitely appending obsolete tail chunks', async () => {
    const { adapter, client, outbound } = await setup({ textChars: 4 })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'abcdefghijkl' }], 2))
    await outbound.flush('k')
    expect(adapter.sent).toHaveLength(3)

    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'new' }], 3))
    await outbound.flush('k')
    await outbound.flush('k')
    expect(adapter.sent).toHaveLength(3)
    expect(adapter.updates).toHaveLength(3)
    expect(adapter.updates.slice(1).map((item) => item.msg.blocks[0])).toEqual([
      { kind: 'text', markdown: '↩ 内容' },
      { kind: 'text', markdown: '↩ 内容' },
    ])
    for (const { msg } of [...adapter.sent, ...adapter.updates]) {
      expect(
        msg.blocks.reduce((sum, block) => sum + (block.kind === 'text' ? block.markdown.length : 0), 0),
      ).toBeLessThanOrEqual(4)
    }
  })

  it('uses a legal one-character tombstone at the minimum text limit', async () => {
    const { adapter, client, outbound } = await setup({ textChars: 1 })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'abc' }], 2))
    await outbound.flush('k')

    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'z' }], 3))
    await outbound.flush('k')

    expect(adapter.updates.slice(1).map((item) => item.msg.blocks[0])).toEqual([
      { kind: 'text', markdown: '↩' },
      { kind: 'text', markdown: '↩' },
    ])
    for (const { msg } of [...adapter.sent, ...adapter.updates]) {
      expect(
        msg.blocks.reduce((sum, block) => sum + (block.kind === 'text' ? block.markdown.length : 0), 0),
      ).toBeLessThanOrEqual(1)
      for (const block of msg.blocks) {
        if (block.kind === 'text') expect(block.markdown).not.toMatch(/[\uD800-\uDFFF]/)
      }
    }
  })

  it.each([undefined, null])('replays the original send intent after restart (epoch %s)', async (epoch) => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-intent-'))
    const path = join(dir, 'refs.sqlite')
    const { adapter, client, cache, session, outbound, refs } = await setup({
      refsPath: path,
      nativeInteractions: true,
    })
    const send = adapter.send.bind(adapter)
    let first:
      | {
          target: Parameters<typeof adapter.send>[0]
          message: Parameters<typeof adapter.send>[1]
          ref: MessageRef
        }
      | undefined
    adapter.send = vi.fn(async (target, message) => {
      if (!first) {
        const ref = await send(target, message)
        first = { target, message, ref }
        throw new Error('crash after remote send')
      }
      expect(target.deliveryKey).toBe(first.target.deliveryKey)
      expect(message).toEqual(first.message)
      return first.ref
    })
    const { choiceSurface } = await import('../testkit/choice-surface.js')
    const record = {
      surface: choiceSurface('q'),
      status: 'open' as const,
      owner: 'agnes/intelligent-ui',
      lane: 'main',
      taskId: 'task',
      createdSeq: 1,
      updatedSeq: 1,
    }
    client.setSurfaces(session.id, { sessionId: session.id, lastSeq: 1, actions: [], surfaces: [record] })
    await expect(outbound.flush('k')).rejects.toThrow('crash after remote send')
    await outbound.stop()
    refs.close()
    client.setSurfaces(session.id, {
      sessionId: session.id,
      lastSeq: 2,
      actions: [],
      surfaces: [{ ...record, status: 'closed', updatedSeq: 2 }],
    })
    const recoveredRefs = new RefStore(path)
    const recovered = new Outbound({
      adapter,
      refs: recoveredRefs,
      cache,
      cfg: { outbound: { costLine: true } },
      caps: adapter.capabilities(),
      limits: FAKE_MANIFEST.limits,
      log,
      nativeInteractions: true,
      rates: { sessionPerSec: 10_000 },
    })
    recovered.attach('k', session, { chatId: 'chat-1' }, 0, false, undefined, {
      ...(epoch === undefined ? {} : { deliveryEpoch: epoch }),
    })
    try {
      await recovered.flush('k')
      expect(adapter.sent).toHaveLength(1)
      expect(adapter.updates).toHaveLength(1)
      expect(adapter.updates[0]?.ref).toEqual(first?.ref)
      expect(adapter.updates[0]?.msg.blocks[0]).toMatchObject({ kind: 'surface', form: { state: 'closed' } })
      expect(recoveredRefs.intents('k', session.id)).toHaveLength(0)
      await recovered.flush('k')
      client.setSurfaces(session.id, { sessionId: session.id, lastSeq: 3, actions: [], surfaces: [] })
      await recovered.flush('k')
      expect(adapter.updates).toHaveLength(1)
    } finally {
      await recovered.stop()
      recoveredRefs.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('retires pending sends from a previous delivery epoch', async () => {
    const { adapter, client, outbound, refs, session } = await setup({ textChars: 6 })
    const chat = { chatId: 'chat-1' }
    outbound.detach('k')
    outbound.attach('k', session, chat, 0, false, undefined, { deliveryEpoch: 'previous' })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a1', seq: 1, text: 'first second' }]))
    const send = adapter.send.bind(adapter)
    adapter.send = vi
      .fn(send)
      .mockImplementationOnce(send)
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
    try {
      await expect(outbound.flush('k')).rejects.toThrow('temporarily unavailable')
      outbound.detach('k')
      outbound.attach('k', session, chat, 1, false, undefined, { deliveryEpoch: 'current' })
      client.setTimeline(
        'k',
        timeline(
          [
            { kind: 'assistant', id: 'a1', seq: 1, text: 'first second' },
            { kind: 'assistant', id: 'a2', seq: 2, text: 'new' },
          ],
          2,
        ),
      )
      await outbound.flush('k')
      expect(adapter.sent.map(({ msg }) => msg.blocks)).toEqual([
        [{ kind: 'text', markdown: 'first ' }],
        [{ kind: 'text', markdown: 'new' }],
      ])
      expect(refs.intents('k', session.id)).toHaveLength(0)
    } finally {
      await outbound.stop()
      refs.close()
    }
  })

  it('persists each multipart send and resumes after an intermediate failure', async () => {
    const { adapter, client, outbound, refs } = await setup({ textChars: 4, caps: { edit: false } })
    const send = adapter.send.bind(adapter)
    const attempts = vi
      .spyOn(adapter, 'send')
      .mockImplementationOnce(send)
      .mockRejectedValueOnce(new Error('transient'))
    client.setTimeline('k', timeline([assistantNode(1, 'abc😀结束!')]))

    await expect(outbound.flush('k')).rejects.toThrow('transient')
    expect(refs.getState('k', 'a1')).toMatchObject({
      complete: false,
      parts: [{ contentHash: expect.any(String) }],
    })
    await outbound.flush('k')

    expect(attempts.mock.calls[2]).toEqual(attempts.mock.calls[1])
    expect(adapter.sent.map(({ msg }) => msg.blocks)).toEqual(
      ['abc', '😀结束', '!'].map((markdown) => [{ kind: 'text', markdown }]),
    )
    expect(refs.getState('k', 'a1')).toMatchObject({ complete: true })
  })

  it('keeps a non-edit update revision stable while resuming a failed multipart send', async () => {
    const { adapter, client, outbound } = await setup({ textChars: 4, caps: { edit: false } })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'old' }], 2))
    await outbound.flush('k')

    const realSend = adapter.send.bind(adapter)
    let revisionCalls = 0
    adapter.send = vi.fn(async (target, message) => {
      revisionCalls++
      if (revisionCalls === 2) throw new Error('middle')
      return realSend(target, message)
    })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'abcdefgh' }], 3))
    await expect(outbound.flush('k')).rejects.toThrow('middle')
    await outbound.flush('k')

    const expectedRevision = chunkText('（更新）abcdefgh', 4)
    expect(
      adapter.sent.slice(1).map((item) => {
        const block = item.msg.blocks[0]
        return block?.kind === 'text' ? block.markdown : ''
      }),
    ).toEqual(expectedRevision)
  })

  it('recovers the serialized lane after projectUI, send, and update failures', async () => {
    const { adapter, client, outbound, session } = await setup()
    const realProject = session.projectUI.bind(session)
    session.projectUI = vi.fn().mockRejectedValueOnce(new Error('projection')).mockImplementation(realProject)
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'one' }], 2))
    await expect(outbound.flush('k')).rejects.toThrow('projection')

    const realSend = adapter.send.bind(adapter)
    adapter.send = vi.fn().mockRejectedValueOnce(new Error('send')).mockImplementation(realSend)
    await expect(outbound.flush('k')).rejects.toThrow('send')
    await outbound.flush('k')

    const realUpdate = adapter.update.bind(adapter)
    adapter.update = vi.fn().mockRejectedValueOnce(new Error('update')).mockImplementation(realUpdate)
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'two' }], 3))
    await expect(outbound.flush('k')).rejects.toThrow('update')
    await outbound.flush('k')
    expect(adapter.sent).toHaveLength(1)
    expect(adapter.updates).toHaveLength(1)
  })

  it('propagates a live ref-store write failure instead of claiming completion', async () => {
    const { adapter, client, outbound, refs } = await setup()
    refs.putProgress = vi.fn(() => {
      throw new Error('sqlite disk full')
    })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'sent' }], 2))

    await expect(outbound.flush('k')).rejects.toThrow('sqlite disk full')
    expect(adapter.sent).toHaveLength(1)
    expect(refs.getState('k', 'a')).toBeUndefined()
  })

  it('bounds stop even when an adapter send never settles', async () => {
    const { adapter, client, outbound, session } = await setup({ stopSettleMs: 20 })
    adapter.send = vi.fn(() => new Promise<MessageRef>(() => undefined))
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'blocked' }], 2))
    void outbound.flush('k')
    await vi.waitFor(() => expect(adapter.send).toHaveBeenCalled())
    await expect(outbound.stop()).resolves.toBeUndefined()
    outbound.attach('after-stop', session, { chatId: 'chat-1' })
    await outbound.flush('after-stop')
    expect(outbound.keys()).toEqual([])
  })

  it('allows a late send settlement after bounded stop without writing a closed store', async () => {
    const { adapter, client, outbound, refs } = await setup({ stopSettleMs: 5 })
    let resolveSend!: (ref: { chatId: string; messageId: string }) => void
    adapter.send = vi.fn(
      () =>
        new Promise<MessageRef>((resolve) => {
          resolveSend = resolve
        }),
    )
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'blocked' }], 2))
    const flushing = outbound.flush('k')
    await vi.waitFor(() => expect(adapter.send).toHaveBeenCalled())
    await outbound.stop()
    refs.close()
    resolveSend({ chatId: 'chat-1', messageId: 'late' })
    await expect(flushing).resolves.toBeUndefined()
  })

  it('handles a late update rejection after bounded stop without a closed-store write', async () => {
    const { adapter, client, outbound, refs } = await setup({ stopSettleMs: 5 })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'one' }], 2))
    await outbound.flush('k')
    let rejectUpdate!: (error: Error) => void
    adapter.update = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectUpdate = reject
        }),
    )
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'two' }], 3))
    const flushing = outbound.flush('k')
    await vi.waitFor(() => expect(adapter.update).toHaveBeenCalled())
    await outbound.stop()
    refs.close()
    rejectUpdate(new Error('late rejection'))
    await expect(flushing).rejects.toThrow('late rejection')
  })

  it('cancels queued throttle waits on detach', async () => {
    const { adapter, client, outbound } = await setup({ textChars: 4, sessionPerSec: 1 })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'abcdefgh' }], 2))
    const flushing = outbound.flush('k')
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
    outbound.detach('k')
    await expect(flushing).rejects.toMatchObject({ name: 'AbortError' })
    expect(adapter.sent).toHaveLength(1)
  })

  it.each(['same', 'different'])('does not reuse old refs after /new when content is %s', async (variant) => {
    const { adapter, client, outbound, session: oldSession } = await setup()
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'same-node', seq: 2, text: 'old' }], 2))
    await outbound.flush('k')
    outbound.detach('k')

    const newSession = await client.session.new({
      cwd: '/workspace',
      preset: 'channel',
      sessionKey: 'new-id',
    })
    client.setTimeline('new-id', {
      ...timeline(
        [{ kind: 'assistant', id: 'same-node', seq: 2, text: variant === 'same' ? 'old' : 'new' }],
        2,
      ),
      sessionId: 'new-id',
    })
    expect(newSession.id).not.toBe(oldSession.id)
    outbound.attach('k', newSession, { chatId: 'chat-1' })
    await outbound.flush('k')

    expect(adapter.sent).toHaveLength(2)
    expect(adapter.updates).toHaveLength(0)
  })

  it('rebuilds an event iterator after it throws', async () => {
    const { adapter, client, outbound } = await setup({ debounceMs: 1 })
    outbound.detach('k')
    const session = await client.session.new({
      cwd: '/workspace',
      preset: 'channel',
      sessionKey: 'recovery-id',
    })
    const realEvents = session.events.bind(session)
    let attempts = 0
    session.events = (() => {
      attempts++
      if (attempts === 1) {
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error('stream reset')),
          }),
        }
      }
      return realEvents()
    }) as typeof session.events
    outbound.attach('k', session, { chatId: 'chat-1' })
    client.setTimeline('recovery-id', {
      ...timeline([{ kind: 'assistant', id: 'a', seq: 2, text: 'recovered' }], 2),
      sessionId: 'recovery-id',
    })
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(1))
    client.pushEvent('recovery-id', event(2, 'turn/end'))
    await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
  })

  it('calls return and wakes a never-yielding event iterator on detach', async () => {
    const { client, outbound } = await setup({ stopSettleMs: 500 })
    outbound.detach('k')
    const session = await client.session.new({
      cwd: '/workspace',
      preset: 'channel',
      sessionKey: 'blocked-id',
    })
    const returned = vi.fn(async () => ({ value: undefined, done: true as const }))
    session.events = (() => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => undefined),
        return: returned,
      }),
    })) as typeof session.events
    outbound.attach('blocked', session, { chatId: 'chat-1' })
    outbound.detach('blocked')

    await vi.waitFor(() => expect(returned).toHaveBeenCalledOnce())
  })

  it('awaits iterator return inside the bounded stop window', async () => {
    const { client, outbound } = await setup({ stopSettleMs: 500 })
    outbound.detach('k')
    const session = await client.session.new({
      cwd: '/workspace',
      preset: 'channel',
      sessionKey: 'return-id',
    })
    let releaseReturn!: () => void
    const returnGate = new Promise<void>((resolve) => {
      releaseReturn = resolve
    })
    const returned = vi.fn(async () => {
      await returnGate
      return { value: undefined, done: true as const }
    })
    session.events = (() => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => undefined),
        return: returned,
      }),
    })) as typeof session.events
    outbound.attach('returning', session, { chatId: 'chat-1' })
    let stopped = false
    const stopping = outbound.stop().then(() => {
      stopped = true
    })
    await vi.waitFor(() => expect(returned).toHaveBeenCalledOnce())
    expect(stopped).toBe(false)
    releaseReturn()
    await stopping
    expect(stopped).toBe(true)
  })

  it('caps detached work when repeated iterator return and flush operations never settle', async () => {
    const { client, outbound } = await setup({ stopSettleMs: 10, maxDetachedWork: 2 })
    outbound.detach('k')
    for (let index = 0; index < 12; index++) {
      const session = await client.session.new({
        cwd: '/workspace',
        preset: 'channel',
        sessionKey: `blocked-${index}`,
      })
      session.events = (() => ({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise(() => undefined),
          return: () => new Promise(() => undefined),
        }),
      })) as typeof session.events
      session.projectUI = vi.fn(() => new Promise(() => undefined)) as typeof session.projectUI
      outbound.attach(`blocked-${index}`, session, { chatId: 'chat-1' })
      void outbound.flush(`blocked-${index}`)
      outbound.detach(`blocked-${index}`)
    }

    const tracked = (outbound as unknown as { detachedPumps: Set<Promise<void>> }).detachedPumps
    expect(tracked.size).toBeLessThanOrEqual(2)
    await expect(outbound.stop()).resolves.toBeUndefined()
  })

  it('applies verbosity and notify-approve finalSummary filtering per attached lane', async () => {
    const { adapter, client, outbound, session } = await setup({ nativeInteractions: true })
    const { choiceSurface } = await import('../testkit/choice-surface.js')
    try {
      outbound.detach('k')
      // notify-approve lane: interactionsOnly + finalSummary forwards approvals, surfaces and final assistant replies only.
      outbound.attach('k', session, { chatId: 'chat-1' }, 0, true, undefined, {
        finalSummary: true,
        verbosity: 'concise',
      })
      client.setTimeline(
        'k',
        timeline(
          [
            {
              kind: 'user',
              id: 'u1',
              seq: 1,
              commandId: 'web-1',
              content: [{ type: 'text', text: 'local prompt' }],
            },
            {
              kind: 'tool',
              id: 't1',
              seq: 2,
              toolUseId: 'tu1',
              name: 'bash',
              status: 'completed',
              summary: 'ran bash',
            },
            { kind: 'assistant', id: 'a-stream', seq: 3, text: 'draft...', streaming: true },
            { kind: 'assistant', id: 'a-progress', seq: 3, text: 'Still working.' },
            {
              kind: 'approval',
              id: 'ap1',
              seq: 4,
              state: 'pending',
              summary: 'deploy prod',
              risk: 'destructive',
              options: ['allow_once', 'reject_once'],
              decisionRef: { sessionId: 'k', id: 'dec1', revision: 1 },
            },
            { kind: 'assistant', id: 'a-final', seq: 5, text: 'All done.' },
          ],
          5,
        ),
      )
      client.setSurfaces('k', {
        sessionId: 'k',
        lastSeq: 6,
        actions: [],
        surfaces: [
          {
            surface: choiceSurface('q-notify'),
            status: 'open',
            owner: 'agnes/intelligent-ui',
            lane: 'main',
            taskId: 'task',
            createdSeq: 6,
            updatedSeq: 6,
          },
        ],
      })
      await outbound.flush('k')
      expect(JSON.stringify(adapter.sent)).not.toContain('All done.')
      expect(JSON.stringify(adapter.sent)).not.toContain('Still working.')
      const ongoing = await session.projectUI()
      client.setTimeline('k', {
        ...ongoing,
        upto: 7,
        turns: [
          {
            id: 'turn:1',
            turn: 1,
            startSeq: 1,
            endSeq: 7,
            startedAt: '2026-09-12T00:00:00.000Z',
            status: 'completed',
            finalAssistantId: 'a-final',
            nodeIds: ongoing.nodes.map(({ id }) => id),
            usage: {
              totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
              reasoningComplete: true,
              billingComplete: true,
              calls: [],
            },
            inherited: false,
            forkable: true,
          },
        ],
      })
      await outbound.flush('k')
      const notifySent = adapter.sent.map((row) => row.msg.blocks)
      expect(notifySent.some((blocks) => blocks.some((b) => b.kind === 'approval'))).toBe(true)
      expect(notifySent.some((blocks) => blocks.some((b) => b.kind === 'surface'))).toBe(true)
      expect(
        notifySent.some((blocks) => blocks.some((b) => b.kind === 'text' && b.markdown === 'All done.')),
      ).toBe(true)
      expect(JSON.stringify(notifySent)).not.toContain('local prompt')
      expect(JSON.stringify(notifySent)).not.toContain('bash')
      expect(JSON.stringify(notifySent)).not.toContain('draft...')
      expect(JSON.stringify(notifySent)).not.toContain('Still working.')

      // sync + concise lane: suppresses plain tool status line while forwarding user echo, inline card and assistant reply.
      adapter.sent.length = 0
      outbound.detach('k', { retire: true })
      outbound.attach('k', session, { chatId: 'chat-1' }, 0, false, undefined, { verbosity: 'concise' })
      client.setSurfaces('k', { sessionId: 'k', lastSeq: 0, actions: [], surfaces: [] })
      client.setTimeline(
        'k',
        timeline(
          [
            {
              kind: 'user',
              id: 'u2',
              seq: 1,
              commandId: 'web-2',
              content: [{ type: 'text', text: 'hello from web' }],
            },
            {
              kind: 'tool',
              id: 't2',
              seq: 2,
              toolUseId: 'tu2',
              name: 'read_file',
              status: 'completed',
              summary: 'read file',
            },
            {
              kind: 'tool',
              id: 't3',
              seq: 3,
              toolUseId: 'tu3',
              name: 'chart_tool',
              status: 'completed',
              summary: 'rendered chart',
              slots: [
                {
                  slot: 'tool.card.inline',
                  extId: 'ext/chart',
                  requestSeq: 3,
                  payload: { title: 'Revenue', actions: [{ id: 'open', label: 'Open' }] },
                },
              ],
            },
            { kind: 'assistant', id: 'a2', seq: 4, text: 'Concise reply' },
          ],
          4,
        ),
      )
      await outbound.flush('k')
      expect(JSON.stringify(adapter.sent)).not.toContain('read_file')
      expect(JSON.stringify(adapter.sent)).not.toContain('⚙ chart_tool')
      expect(JSON.stringify(adapter.sent)).toContain('hello from web')
      expect(JSON.stringify(adapter.sent)).toContain('Revenue')
      expect(JSON.stringify(adapter.sent)).toContain('Concise reply')
    } finally {
      await outbound.stop()
    }
  })

  it('hydrates authorized outbound artifacts within byte and MIME limits without leaking paths or sha256', async () => {
    const sha = 'a'.repeat(64)
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const readArtifact = vi.fn(async () => ({
      name: '/var/private/dir/chart.png',
      mime: 'IMAGE/PNG; charset=binary',
      bytes: payload,
    }))
    const client = createFakeClient()
    const manifest = {
      ...FAKE_MANIFEST,
      limits: {
        ...FAKE_MANIFEST.limits,
        maxAttachmentBytes: 50 * 1024 * 1024,
        allowedAttachmentMimes: ['image/*', 'application/pdf'],
      },
    }
    const adapter = new FakeChannel({ manifest, caps: { attachment: true } })
    const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
    const { session } = await cache.get('k')
    const refs = new RefStore(':memory:')
    const outbound = new Outbound({
      adapter,
      refs,
      cache,
      cfg: { outbound: { costLine: false } },
      caps: adapter.capabilities(),
      limits: manifest.limits,
      log,
      rates: { sessionPerSec: 10_000 },
      readArtifact,
    })
    outbound.attach('k', session, { chatId: 'chat-1' })
    client.setTimeline(
      'k',
      timeline(
        [
          {
            kind: 'artifact',
            id: 'art-1',
            seq: 1,
            name: '../../tmp/chart.png',
            ref: { sha256: sha, size: payload.byteLength, mime: 'image/png' },
          },
          { kind: 'assistant', id: 'a-1', seq: 2, text: 'Chart attached.' },
        ],
        2,
      ),
    )
    try {
      await outbound.flush('k')
      await outbound.flush('k')
      expect(readArtifact).toHaveBeenCalledTimes(1)
      expect(readArtifact).toHaveBeenCalledWith(session.id, sha, {
        maxBytes: 30_000_000,
        signal: expect.any(AbortSignal),
      })
      expect(adapter.sent).toHaveLength(2)
      const fileBlock = adapter.sent[0]?.msg.blocks[0]
      expect(fileBlock).toEqual({
        kind: 'file',
        name: 'chart.png',
        mime: 'image/png',
        bytes: payload,
      })
      expect(Object.keys(fileBlock ?? {}).sort()).toEqual(['bytes', 'kind', 'mime', 'name'])
      expect(JSON.stringify(adapter.sent[0]?.msg)).not.toContain('/var/private')
      expect(JSON.stringify(adapter.sent[0]?.msg)).not.toContain(sha)
      expect(adapter.sent[1]?.msg.blocks).toEqual([{ kind: 'text', markdown: 'Chart attached.' }])
    } finally {
      await outbound.stop()
      refs.close()
    }
  })

  it('never calls readArtifact when caps.attachment is false and degrades without blocking text replies', async () => {
    const sha = 'b'.repeat(64)
    const readArtifact = vi.fn(async () => ({
      name: 'report.pdf',
      mime: 'application/pdf',
      bytes: new Uint8Array([1, 2, 3]),
    }))
    const client = createFakeClient()
    const adapter = new FakeChannel({ caps: { attachment: false } })
    const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
    const { session } = await cache.get('k')
    const refs = new RefStore(':memory:')
    const outbound = new Outbound({
      adapter,
      refs,
      cache,
      cfg: { outbound: { costLine: false } },
      caps: adapter.capabilities(),
      limits: FAKE_MANIFEST.limits,
      log,
      rates: { sessionPerSec: 10_000 },
      readArtifact,
    })
    outbound.attach('k', session, { chatId: 'chat-1' })
    client.setTimeline(
      'k',
      timeline(
        [
          {
            kind: 'artifact',
            id: 'art-no-cap',
            seq: 1,
            name: 'report.pdf',
            ref: { sha256: sha, size: 3, mime: 'application/pdf' },
          },
          { kind: 'assistant', id: 'a-no-cap', seq: 2, text: 'Summary ready.' },
        ],
        2,
      ),
    )
    try {
      await outbound.flush('k')
      expect(readArtifact).not.toHaveBeenCalled()
      expect(adapter.sent.map((row) => row.msg.blocks)).toEqual([
        [{ kind: 'text', markdown: 'report.pdf (请在 AGH 中查看)' }],
        [{ kind: 'text', markdown: 'Summary ready.' }],
      ])
    } finally {
      await outbound.stop()
      refs.close()
    }
  })

  it.each([
    {
      label: 'oversized manifest cap',
      size: 2048,
      mime: 'image/png',
      maxAttachmentBytes: 1024,
      allowedAttachmentMimes: ['image/*'],
      reader: async () => ({ name: 'big.png', mime: 'image/png', bytes: new Uint8Array(2048) }),
      expectReadCalled: false,
    },
    {
      label: 'returned bytes exceed maxBytes',
      size: 10,
      mime: 'image/png',
      maxAttachmentBytes: 16,
      allowedAttachmentMimes: ['image/*'],
      reader: async () => ({ name: 'sneaky.png', mime: 'image/png', bytes: new Uint8Array(32) }),
      expectReadCalled: true,
    },
    {
      label: 'disallowed MIME pre-flight',
      size: 10,
      mime: 'application/x-msdownload',
      maxAttachmentBytes: 1024,
      allowedAttachmentMimes: ['image/*', 'application/pdf'],
      reader: async () => ({ name: 'bad.exe', mime: 'application/x-msdownload', bytes: new Uint8Array(10) }),
      expectReadCalled: false,
    },
    {
      label: 'disallowed MIME returned by reader',
      size: 10,
      mime: 'image/png',
      maxAttachmentBytes: 1024,
      allowedAttachmentMimes: ['image/*'],
      reader: async () => ({ name: 'spoof.png', mime: 'text/html', bytes: new Uint8Array(10) }),
      expectReadCalled: true,
    },
    {
      label: 'unauthorized null result',
      size: 10,
      mime: 'application/pdf',
      maxAttachmentBytes: 1024,
      allowedAttachmentMimes: ['application/pdf'],
      reader: async () => null,
      expectReadCalled: true,
    },
    {
      label: 'reader rejection',
      size: 10,
      mime: 'application/pdf',
      maxAttachmentBytes: 1024,
      allowedAttachmentMimes: ['application/pdf'],
      reader: async () => {
        throw new Error('EACCES: /private/secret/path')
      },
      expectReadCalled: true,
    },
  ])(
    'degrades outbound artifact cleanly on $label without failing assistant text',
    async ({ size, mime, maxAttachmentBytes, allowedAttachmentMimes, reader, expectReadCalled }) => {
      const sha = 'c'.repeat(64)
      const readArtifact = vi.fn(reader)
      const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
      const client = createFakeClient()
      const manifest = {
        ...FAKE_MANIFEST,
        limits: { ...FAKE_MANIFEST.limits, maxAttachmentBytes, allowedAttachmentMimes },
      }
      const adapter = new FakeChannel({ manifest, caps: { attachment: true } })
      const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
      const { session } = await cache.get('k')
      const refs = new RefStore(':memory:')
      const outbound = new Outbound({
        adapter,
        refs,
        cache,
        cfg: { outbound: { costLine: false } },
        caps: adapter.capabilities(),
        limits: manifest.limits,
        log: {
          info() {},
          warn(message, meta) {
            warnings.push({ message, ...(meta ? { meta } : {}) })
          },
          error() {},
        },
        rates: { sessionPerSec: 10_000 },
        readArtifact,
      })
      outbound.attach('k', session, { chatId: 'chat-1' })
      client.setTimeline(
        'k',
        timeline(
          [
            {
              kind: 'artifact',
              id: 'art-degrade',
              seq: 1,
              name: '/secret/dir/file.bin',
              ref: { sha256: sha, size, mime },
            },
            { kind: 'assistant', id: 'a-after', seq: 2, text: 'Reply still delivered.' },
          ],
          2,
        ),
      )
      try {
        await outbound.flush('k')
        expect(readArtifact.mock.calls.length > 0).toBe(expectReadCalled)
        expect(adapter.sent.map((row) => row.msg.blocks)).toEqual([
          [{ kind: 'text', markdown: 'file.bin (请在 AGH 中查看)' }],
          [{ kind: 'text', markdown: 'Reply still delivered.' }],
        ])
        expect(JSON.stringify(warnings)).not.toContain('/private/secret/path')
      } finally {
        await outbound.stop()
        refs.close()
      }
    },
  )

  it('hydrates AGH stored user attachments and persists binary file delivery safely on disk RefStore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-file-ref-'))
    const sha = 'd'.repeat(64)
    const bytes = new Uint8Array([10, 20, 30, 40])
    const readArtifact = vi.fn(async () => ({
      name: '../nested/photo.png',
      mime: 'image/png',
      bytes,
    }))
    const client = createFakeClient()
    const manifest = {
      ...FAKE_MANIFEST,
      limits: { ...FAKE_MANIFEST.limits, maxAttachmentBytes: 1024, allowedAttachmentMimes: ['image/*'] },
    }
    const adapter = new FakeChannel({ manifest, caps: { attachment: true } })
    const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
    const { session } = await cache.get('k')
    const refsPath = join(dir, 'refs.sqlite')
    const refs = new RefStore(refsPath)
    const outbound = new Outbound({
      adapter,
      refs,
      cache,
      cfg: { outbound: { costLine: false } },
      caps: adapter.capabilities(),
      limits: manifest.limits,
      log,
      rates: { sessionPerSec: 10_000 },
      readArtifact,
    })
    outbound.attach('k', session, { chatId: 'chat-1' })
    client.setTimeline(
      'k',
      timeline(
        [
          {
            kind: 'user',
            id: 'u-stored',
            seq: 1,
            commandId: 'web-stored-1',
            content: [
              { type: 'text', text: 'Look at this image' },
              {
                type: 'resource_link',
                uri: `artifact://${sha}`,
                name: 'photo.png',
                mimeType: 'image/png',
                attachment: { artifact: { sha256: sha, size: bytes.byteLength, mime: 'image/png' } },
              },
            ],
          },
        ],
        1,
      ),
    )
    try {
      await outbound.flush('k')
      expect(readArtifact).toHaveBeenCalledTimes(1)
      expect(adapter.sent).toHaveLength(1)
      expect(adapter.sent[0]?.msg.blocks).toEqual([
        { kind: 'text', markdown: '来自 AGH 的用户消息：\n\nLook at this image' },
        { kind: 'file', name: 'photo.png', mime: 'image/png', bytes },
      ])
      expect(refs.intents('k', session.id)).toEqual([])
      expect(refs.getState('k', 'u-stored', session.id)?.complete).toBe(true)
    } finally {
      await outbound.stop()
      refs.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('invokes onSent for deliverNode, recoverIntent, and sendNotice so echoes are tracked', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
    const { session } = await cache.get('k')
    const refs = new RefStore(':memory:')
    const sentRefs: MessageRef[] = []
    const outbound = new Outbound({
      adapter,
      refs,
      cache,
      cfg: { outbound: { costLine: false } },
      caps: adapter.capabilities(),
      limits: FAKE_MANIFEST.limits,
      log,
      rates: { sessionPerSec: 10_000 },
      onSent: (ref) => sentRefs.push(ref),
    })
    refs.putIntent('k', session.id, {
      nodeId: 'recovered-1',
      hash: 'h-rec',
      index: 0,
      pieceHash: 'p-rec',
      piece: { blocks: [{ kind: 'text', markdown: 'recovered text' }] },
      target: { chatId: 'chat-1', deliveryKey: 'dk-rec' },
      parts: [],
      isUpdate: false,
    })
    outbound.attach('k', session, { chatId: 'chat-1' })
    client.setTimeline('k', timeline([{ kind: 'assistant', id: 'a-1', seq: 1, text: 'assistant reply' }], 1))
    try {
      await outbound.flush('k')
      await outbound.sendNotice('k', { blocks: [{ kind: 'text', markdown: 'notice text' }] }, 'dk-notice')
      expect(adapter.sent).toHaveLength(3)
      expect(sentRefs.map((ref) => ref.messageId)).toEqual(adapter.sent.map((row) => row.ref.messageId))
    } finally {
      await outbound.stop()
      refs.close()
    }
  })

  it('persists ref.accountId returned by adapter.send in deliverNode and recoverIntent when target lacks accountId', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const origSend = adapter.send.bind(adapter)
    adapter.send = async (target, msg) => {
      const ref = await origSend(target, msg)
      return { ...ref, accountId: 'acct-from-ref' }
    }
    const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
    const { session } = await cache.get('k-ref-acct')
    const refs = new RefStore(':memory:')
    const outbound = new Outbound({
      adapter,
      refs,
      cache,
      cfg: { outbound: { costLine: false } },
      caps: adapter.capabilities(),
      limits: FAKE_MANIFEST.limits,
      log,
      rates: { sessionPerSec: 10_000 },
    })
    refs.putIntent('k-ref-acct', session.id, {
      nodeId: 'rec-acct',
      hash: 'h-rec-acct',
      index: 0,
      pieceHash: 'p-rec-acct',
      piece: { blocks: [{ kind: 'text', markdown: 'recovered without lane account' }] },
      target: { chatId: 'chat-1', deliveryKey: 'dk-rec-acct' },
      parts: [],
      isUpdate: false,
    })
    outbound.attach('k-ref-acct', session, { chatId: 'chat-1' })
    client.setTimeline(
      'k-ref-acct',
      timeline([{ kind: 'assistant', id: 'a-ref-acct', seq: 1, text: 'delivered without lane account' }], 1),
    )
    try {
      await outbound.flush('k-ref-acct')
      expect(refs.getState('k-ref-acct', 'rec-acct', session.id)?.parts[0]?.accountId).toBe('acct-from-ref')
      expect(refs.getState('k-ref-acct', 'a-ref-acct', session.id)?.parts[0]?.accountId).toBe('acct-from-ref')
    } finally {
      await outbound.stop()
      refs.close()
    }
  })
})
