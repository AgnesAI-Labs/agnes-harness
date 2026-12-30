import { crc32, deflateSync } from 'node:zlib'
import { fakeModel } from '@agnes/ai/testkit'
import { sha256Hex } from '@agnes/core-common/request/hash'
import type { EventInput } from '@agnes/core-common/types'
import { projectUI } from '@agnes/core-ledger/project/ui'
import type { ToolDef } from '@agnes/extension-api'
import type { RequestBody } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { expect, it, vi } from 'vitest'
import type { ActionReviewPort } from '../src/index.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { toolDeliveryPolicy } from '../src/request/attachment-image-policy.js'
import { computerFrames } from '../src/request/transient-computer-frames.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'
import { mediaPng } from './helpers/request-media-png.js'
import { reviewedAction } from './helpers/reviewed-action.js'

const name = 'computer_use'
const args = { method: 'screenshot', params: { appHandle: 'a', windowId: 'window' } }
const pixels = Buffer.from(mediaPng).toString('base64')

it.each<[string, Partial<EventInput>]>([
  ['wrong tool', { origin: 'tool:document_read' }],
  ['wrong trust', { trust: 'trusted' }],
  ['mixed sources', { sourceEventSeqs: [2, 3] }],
  ['duplicate source', { sourceEventSeqs: [3, 3] }],
  ['wrong call', { sourceEventSeqs: [2] }],
  ['revoked grant', {}],
])('discards a staged frame at commit for %s', async (scenario, extra) => {
  const { session } = await openSession({ provider: fakeProvider([]) })
  const settled: boolean[] = []
  let active = true
  const current = () => active
  const route = {
    key: 'test',
    target: { route: 'default', model: 'vision' },
    maxEdge: 16,
    limits: toolDeliveryPolicy(undefined, undefined, false),
    bind: () => {
      throw Error('unexpected transport')
    },
  }
  try {
    const store = computerFrames(session)
    store.stage(
      'shot',
      3,
      {
        bytes: mediaPng.slice(),
        width: 16,
        height: 16,
        frame: 'f',
        grantRevision: 1,
        until: performance.now() + 9000,
        current,
        settle: (ok) => settled.push(ok),
      },
      route,
      current,
    )
    if (scenario === 'revoked grant') active = false
    const result = session.ev(
      'tool/result',
      { toolUseId: 'shot', isError: false },
      {
        origin: 'tool:computer_use',
        trust: 'untrusted',
        sourceEventSeqs: [3],
        ...extra,
      },
    )
    store.committed([result], [4])
    expect(settled).toEqual([false])
  } finally {
    await session.close()
  }
})

/** The same square in another shade, so that every file has its own pixels. */
const picture = (shade: number) => {
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(body.length + 12)
    out.writeUInt32BE(body.length)
    out.write(type, 4)
    body.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8)
    return out
  }
  const rows = Buffer.alloc(17 * 16, shade)
  for (let row = 0; row < 16; row++) rows[row * 17] = 0
  const header = mediaPng.slice(0, 33)
  return new Uint8Array(
    Buffer.concat([header, chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]),
  )
}

async function capture(scenario: string, step = { shots: 1, reads: 0, cap: 8 }) {
  const files = Array.from({ length: step.reads }, (_, i) => picture(50 + i))
  const calls = [
    ...Array.from({ length: step.shots }, () => ({ name, args })),
    ...files.map((_, i) => ({ name: 'read', args: { file: i } })),
  ].flatMap((call, ordinal) => toolTurn(call.name, call.args, ordinal).slice(1, 2))
  const [start, , ...end] = toolTurn(name, args)
  const provider = fakeProvider([[start, ...calls, ...end] as never, textTurn('done')])
  const vision = fakeModel({
    route: 'default',
    id: 'vision',
    input: ['text', 'image'],
    ...(scenario === 'reasoning' && { thinkingLevelMap: { high: 'high' } }),
    inputLimits: { images: { maxPerRequest: step.cap } },
  })
  if (scenario === 'reasoning')
    provider.localBounds = () => ({ inputTokens: Infinity, requestBytes: 1_000_000 })
  const text = fakeModel({ ...vision, input: ['text'] })
  let model = scenario === 'text offer' ? text : vision
  let digest = 'a'.repeat(64)
  let active = true
  let duringCheck: (() => void) | undefined
  const delivered: boolean[] = []
  const received: string[] = []
  let restoreClock: (() => void) | undefined
  provider.models = () => [model]
  provider.describeRoute = () => ({
    adapter: { id: 'pi', version: '0' },
    api: model.api,
    endpointHost: null,
    routeDigest: digest,
    bindComputerFrames(wire: RequestBody, frames: { consume(): string }[]) {
      if (scenario.startsWith('redirected ')) {
        const target = {
          sessionKey: wire.sessionKey,
          slot: wire.slot,
          kind: wire.kind,
          model: wire.model,
          route: wire.route,
        }
        try {
          if (scenario === 'redirected slot') wire.slot = 'compaction'
          if (scenario === 'redirected kind') wire.kind = 'summary'
          if (scenario === 'redirected session') wire.sessionKey = 'other'
          if (scenario === 'redirected model') wire.model = 'other'
          if (scenario === 'redirected route') wire.route = 'other'
          for (const frame of frames) received.push(frame.consume())
        } finally {
          Object.assign(wire, target)
        }
        return
      }
      if (scenario === 'expired during check') {
        const now = performance.now()
        const clock = vi.spyOn(performance, 'now').mockReturnValue(now)
        duringCheck = () => clock.mockReturnValue(now + 10000)
        try {
          for (const frame of frames) received.push(frame.consume())
        } finally {
          duringCheck = undefined
          clock.mockRestore()
        }
        return
      }
      if (scenario === 'revoked then restored') {
        active = false
        for (const frame of frames) {
          try {
            received.push(frame.consume())
          } catch {
            active = true
            received.push(frame.consume())
          }
        }
        return
      }
      if (scenario === 'revoked on send') active = false
      if (scenario === 'invalid grant on send') active = '[]' as never
      for (const frame of frames) received.push(frame.consume())
      if (scenario.startsWith('slow ')) {
        const now = performance.now()
        const elapsed = scenario === 'slow timeout' ? 91_000 : 34_000
        const clock = vi.spyOn(performance, 'now').mockReturnValue(now + elapsed)
        restoreClock = () => clock.mockRestore()
        if (scenario === 'slow revoked') active = false
      }
    },
  })
  const registry = new ToolRegistry()
  const registration = reviewedAction()
  const ready = {
    kind: 'read',
    reviewId: 'r',
    subjectRevision: 's',
    actionId: 'a',
    operationId: 'op',
    cancelEpoch: 0,
    expiresAt: '2099-01-01T00:00:00Z',
  } as const
  let report: Parameters<ActionReviewPort['prepare']>[4]
  const port: ActionReviewPort = {
    ...registration.actionReview,
    textModelParameters: () => Type.Object({ method: Type.Literal('listWindows') }),
    async prepare(_id, _input, _signal, _source, progress) {
      report = progress
      if (scenario === 'invalid progress') {
        for (const value of [null, '[]', 'executing', 'settled']) await report?.(value as never, 'Forged')
      }
      if (scenario === 'retired progress') {
        dispose()
        await report?.('waiting', 'Retired')
      }
      if (scenario === 'revoked') {
        await session.revokeAutomaticPermissions()
        await report?.('waiting', 'Retired')
      }
      if (scenario.endsWith('progress')) {
        await report?.('waiting', 'Editor')
        await report?.('verifying', 'Editor')
        if (scenario === 'malformed progress') await report?.('target', ['Injected'] as never)
      }
      return ready
    },
    recheck: async () => ready,
    invocation: () => ({
      async invoke(_id, _input, signal, stage) {
        if (!stage) throw Error('missing frame sink')
        if (scenario === 'late progress') await report?.('waiting', 'Late')
        await stage(
          {
            bytes: mediaPng.slice(),
            width: 16,
            height: 16,
            frame: _id,
            grantRevision: 1,
            until: performance.now() + 9000,
            ...(scenario.startsWith('slow ') && { receiptUntil: performance.now() + 90_000 }),
            current: () => {
              duringCheck?.()
              return active
            },
            settle: (ok) => delivered.push(ok),
          },
          signal,
        )
        if (scenario === 'null read') return null
        if (scenario === 'string read') return '[]'
        return { windowId: 'window', coordinateSpace: 'screenshot-pixels' }
      },
    }),
  }
  const tool: ToolDef = readTool(async (_, ctx) => {
    if (!ctx.nativeActionInvocation) throw Error('missing reviewed call')
    await ctx.nativeActionInvocation.invoke(ctx.session.toolUseId, args, ctx.signal)
    return { content: [{ type: 'text', text: 'captured' }] }
  })
  const dispose = registry.add(
    {
      ...tool,
      name,
      parameters: Type.Object({
        method: Type.String(),
        params: Type.Object({ appHandle: Type.String(), windowId: Type.String() }),
      }),
      meta: {
        ...tool.meta,
        isOpenWorld: scenario !== 'wrong trust',
        isConcurrencySafe: false,
        replay: 'never',
        requiresApproval: 'never',
      },
    },
    { ...registration, packageIdentity: '@agnes/computer-use', actionReview: port },
  )
  registry.add(
    readTool(async (input) => {
      const bytes = files[(input as { file: number }).file] as Uint8Array
      const ref = { sha256: sha256Hex(bytes), size: bytes.length, mime: 'image/png' }
      return { content: [{ type: 'image', ref, mime: ref.mime }] } as never
    }),
    { source: 'agnes/files', trust: 'builtin' },
  )
  const { session, log } = await openSession({
    provider,
    registry,
    hostToolDispatch: { dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }) },
    requestMedia: {
      readArtifact: ({ sha256 }) => {
        const file = files.find((bytes) => sha256Hex(bytes) === sha256)
        if (!file) throw Error('unexpected artifact')
        return file
      },
      mediaLimits: {
        maxManifestEntries: 8,
        maxSelectedImages: 8,
        maxSelectedBlocks: 16,
        maxBytesPerImage: 1024,
        maxDimensionPerImage: 1456,
        maxPixelsPerImage: 1024,
        maxSelectedBytes: 4096,
        maxSelectedPixels: 4096,
      },
      surfaceLimits: {
        maxLedgerEvents: 32,
        maxSurfaceNodes: 32,
        maxContentBlocks: 32,
        maxManifestEntries: 8,
        maxCandidateBytes: 4096,
        maxCandidatePixels: 4096,
      },
      toolImages: {
        host: 'worker',
        highResolution: false,
        maxInspections: 8,
        nonRead: { maxImages: 4, maxPixels: 4096 },
        capture: { maxImagesPerModelRequest: 4, maxBytesPerImage: 1024, maxImageDimension: 1456 },
      },
    },
    imageInputTokenFallback: ({ imageCount }) => ({ tokens: 512, imageCount }),
  })
  try {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'capture' }] })
    await session.acceptInput()
    expect(await session.runInference()).toMatchObject({ phase: 'tools' })
    if (scenario === 'text offer') {
      expect(provider.requests[0]?.tools[0]?.parameters).toMatchObject({
        properties: { method: { const: 'listWindows' } },
      })
      model = vision
    }
    if (scenario === 'changed model') {
      model = { ...vision, id: 'another' }
      session.preset.model.id.primary = model.id
    }
    if (scenario === 'changed endpoint') digest = 'b'.repeat(64)
    await session.runToolsPhase()
    if (scenario === 'new instance') Object.assign(port, { instanceId: 'replacement' })
    if (scenario === 'text recipient') model = text
    if (scenario === 'withdrawn') dispose()
    if (scenario !== 'retired progress') await session.runInference()
    const rows = await log.scan({ fromSeq: 1, toSeq: log.lastSeq })
    expect(JSON.stringify([rows, provider.requests])).not.toContain(pixels)
    const progress = rows.filter((r) => r.type === 'x/core/computer-action')
    const images = provider.requests
      .at(-1)
      ?.messages.flatMap((m): { type: string }[] => m.content)
      .filter((b) => b.type === 'image').length
    return { received, delivered, progress, rows, key: session.key, images }
  } finally {
    restoreClock?.()
    await session.close()
  }
}

it.each([
  { scenario: 'success', shots: 1, cap: 8, images: 4 },
  { scenario: 'success', shots: 3, cap: 8, images: 4 },
  { scenario: 'success', shots: 3, cap: 5, images: 2 },
  { scenario: 'reasoning', shots: 1, cap: 8, images: 4 },
])(
  'keeps screenshots and images read in one step in the same request ($scenario, $shots, limit $cap)',
  async ({ scenario, shots, cap, images }) => {
    const alone = await capture(scenario, { shots, reads: 0, cap })
    const beside = await capture(scenario, { shots, reads: 4, cap })
    expect(alone.received).toHaveLength(shots)
    expect(beside.received).toEqual(alone.received)
    expect(beside.images).toBe(images)
  },
)

it.each(['slow success', 'slow revoked', 'slow timeout'])(
  'settles consumed frames after slow inference (%s)',
  async (scenario) => {
    const { received, delivered } = await capture(scenario)
    expect(received).toEqual([pixels])
    expect(delivered).toEqual([scenario === 'slow success'])
  },
)

it.each([
  'changed model',
  'changed endpoint',
  'new instance',
  'text offer',
  'text recipient',
  'wrong trust',
  'withdrawn',
  'revoked on send',
  'revoked then restored',
  'expired during check',
  'invalid grant on send',
  'redirected slot',
  'redirected kind',
  'redirected session',
  'redirected model',
  'redirected route',
])(
  'discards the one-shot image when its originating request or recipient is invalid (%s)',
  async (scenario) => {
    const result = await capture(scenario)
    expect(result.received).toEqual([])
    expect(result.delivered).toEqual([false])
  },
)

it.each(['invalid progress', 'late progress', 'malformed progress'])(
  'keeps Core in control of the action row (%s)',
  async (scenario) => {
    const { received, delivered, progress, rows, key } = await capture(scenario)
    expect(received).toEqual([pixels])
    expect(delivered).toEqual([true])
    const call = rows.find((r) => r.type === 'tool/call')
    expect(progress.map((r) => r.data)).toMatchObject(
      ['waiting', 'verifying', 'executing', 'settled'].map((phase, i) => ({
        phase,
        action: 'screenshot',
        appLabel: 'Editor',
        callSeq: call?.seq,
        revision: i + 1,
      })),
    )
    for (const event of progress) expect(event.sourceEventSeqs).toEqual([call?.seq])
    const tools = (await projectUI(rows, { sessionKey: key })).nodes.filter((node) => node.kind === 'tool')
    expect(tools).toMatchObject([
      { computerAction: { phase: 'settled', outcome: 'confirmed', appLabel: 'Editor' } },
    ])
  },
)

it('ignores a progress callback retained by a retired registration', async () => {
  const { progress, rows } = await capture('retired progress')
  expect(rows.find((r) => r.type === 'tool/result')?.data).toMatchObject({ isError: true })
  expect(progress).toEqual([])
})

it.each(['revoked', 'null read', 'string read'])(
  'does not confirm or deliver an invalid read (%s)',
  async (scenario) => {
    const { received, delivered, progress } = await capture(scenario)
    expect(progress.at(-1)?.data).toMatchObject({ phase: 'settled', outcome: 'failed' })
    expect(received).toEqual([])
    expect(delivered).toEqual([false])
    expect(JSON.stringify(progress)).not.toContain('Retired')
  },
)
