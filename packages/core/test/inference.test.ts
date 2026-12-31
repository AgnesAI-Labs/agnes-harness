import { piHttpError, windowErrorRoutes } from '@agnes/ai/testkit'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { CoreError } from '@agnes/core-common/types'
import type { HostToolDispatchPort } from '@agnes/core-effects/effects/tool-dispatch'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { ToolDef } from '@agnes/extension-api'
import type { InferenceEvent, ModelRecord, Provider, RequestBody } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { assert, describe, expect, it, vi } from 'vitest'
import { hookSurface } from '../src/execution/turn/compaction-summary.js'
import { unattendedNote } from '../src/execution/turn/inference.js'
import { mintAuxiliaryVisionProductionAdmission } from '../src/orchestrator/auxiliary-vision-assembly.js'
import { loadAuxiliaryVisionPreflight } from '../src/orchestrator/request-media-preflight.js'
import { REQUEST_MEDIA_ARTIFACT_RECLAIMED } from '../src/orchestrator/request-media-surface.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { headerEquals, type RequestHeaderData } from '../src/request/derive.js'
import { applyBeforeRequestPatches } from '../src/request/transforms.js'
import { surfaceToolCalls } from '../src/step/inference.js'
import { noopHooks } from '../src/step/session.js'
import {
  fakeProvider,
  type Script,
  sent,
  sentFor,
  textTurn,
  toolTurn,
  usage,
} from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, immediateTimers, openSession, readTool, shellTool } from './helpers/open-session.js'
import { mediaPng } from './helpers/request-media-png.js'
import { reviewedAction } from './helpers/reviewed-action.js'

async function copyLedger(opened: Awaited<ReturnType<typeof openSession>>) {
  const rows = await scanAll((query) => opened.log.scan(query), { fromSeq: 1, toSeq: opened.log.lastSeq })
  const opCells = structuredClone(opened.log.allRegisters().filter((row) => row.register === 'op.state'))
  return MemoryStorage.fromEvents('k', rows, { opCells })
}

async function primed(
  scripts: Script[],
  registry = new ToolRegistry(),
  hostToolDispatch?: HostToolDispatchPort,
) {
  const provider = fakeProvider(scripts)
  const s = await openSession({ provider, registry, ...(hostToolDispatch ? { hostToolDispatch } : {}) })
  await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
  await s.session.acceptInput()
  return { ...s, provider }
}
const readRegistry = () => {
  const r = new ToolRegistry()
  r.add(readTool(), { source: 'agnes/tools-core', trust: 'builtin' })
  return r
}

it('reuses context hooks within a turn and moves changed context to a tail note', async () => {
  const { session, provider } = await primed(
    [toolTurn('read', { path: 'a' }), toolTurn('read', { path: 'b' }), textTurn('done'), textTurn('next')],
    readRegistry(),
  )
  let calls = 0
  let contextText = 'first'
  session.hooks = {
    ...session.hooks,
    context: async (sections) => {
      calls++
      return { sections, additionalContext: contextText, untrustedContext: '' }
    },
  }
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  expect(calls).toBe(1)
  expect(provider.requests).toHaveLength(3)
  const [first, second] = provider.requests
  if (!first || !second) throw new Error('missing request')
  expect(second.system).toBe(first.system)
  expect(first.messages.at(-1)?.content).toEqual([{ type: 'text', text: '[hook context]\nfirst' }])
  contextText = 'second'
  await session.enqueue('next-turn', { content: [{ type: 'text', text: 'again' }], actor })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  expect(calls).toBe(2)
  const next = provider.requests[3]
  if (!next) throw new Error('missing next-turn request')
  expect(next.system).toBe(first.system)
  expect(next.messages.at(-1)?.content).toEqual([{ type: 'text', text: '[hook context]\nsecond' }])
})

it('writes untrustedContext once as an untrusted [hook data] row while the cached prefix is reused', async () => {
  const { session, provider } = await primed(
    [toolTurn('read', { path: 'a' }), toolTurn('read', { path: 'b' }), textTurn('done')],
    readRegistry(),
  )
  session.hooks = {
    ...session.hooks,
    context: async (sections) => ({ sections, additionalContext: '', untrustedContext: 'tainted advice' }),
  }
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  expect(provider.requests).toHaveLength(3)
  const rows = (await session.scan({ type: 'user/message', limit: 1000 })).filter((e) =>
    JSON.stringify(e.data).includes('[hook data]'),
  )
  expect(rows).toHaveLength(1)
  expect(rows[0]?.trust).toBe('untrusted')
  const text = JSON.stringify(provider.requests.at(-1)?.messages)
  expect(text).toContain('[hook data]')
  expect(text).toContain('<untrusted')
  expect(text).not.toContain('[hook context]')
})

it('recomputes the context hook when the primary model changes mid-turn', async () => {
  const { session } = await primed([toolTurn('read', { path: 'a' }), textTurn('done')], readRegistry())
  let calls = 0
  session.hooks = {
    ...session.hooks,
    beforeStep: async ({ step }) => {
      if (step === 2) session.preset.model.id.primary = 'another-model'
      return {}
    },
    context: async (sections) => {
      calls++
      return { sections, additionalContext: 'same', untrustedContext: '' }
    },
  }
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  expect(calls).toBe(2)
})

const mediaDigest = sha256Hex(mediaPng)
const mediaRuntime = {
  readArtifact: async ({ sha256 }: { sha256: string }) => {
    if (sha256 !== mediaDigest) return undefined
    return mediaPng
  },
  surfaceLimits: {
    maxLedgerEvents: 32,
    maxSurfaceNodes: 32,
    maxContentBlocks: 64,
    maxManifestEntries: 8,
    maxCandidateBytes: 4096,
    maxCandidatePixels: 4096,
  },
  mediaLimits: {
    maxManifestEntries: 8,
    maxSelectedImages: 3,
    maxSelectedBlocks: 8,
    maxBytesPerImage: 4096,
    maxDimensionPerImage: 1456,
    maxPixelsPerImage: 4096,
    maxSelectedBytes: 8192,
    maxSelectedPixels: 8192,
  },
}

function mediaRegistry(
  toolName = 'computer_use',
  bytes = mediaPng,
  mime = 'image/png',
  delay = (_path: string) => 0,
): ToolRegistry {
  const registry = new ToolRegistry()
  registry.add(
    {
      name: toolName,
      description: 'capture',
      parameters: toolName === 'read' ? Type.Object({ path: Type.String() }) : Type.Object({}),
      meta: {
        requiresImageInput: toolName === 'computer_use',
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: toolName !== 'read',
        replay: 'safe',
        costHint: undefined,
        deferLoading: undefined,
        requiresApproval: 'never',
      },
      execute: async (args: { path?: string }) => {
        const wait = delay(args.path ?? '')
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
        return {
          content: [
            { type: 'text', text: '1: Save button' },
            {
              type: 'image',
              ref: { sha256: sha256Hex(bytes), size: bytes.byteLength, mime },
              mime,
            },
          ],
        }
      },
    } as never,
    toolName === 'computer_use'
      ? {
          source: 'test/classified',
          trust: 'builtin',
          packageIdentity: '@agnes/base',
          packageVersion: '1.0.0',
          executionDomain: 'workspace',
        }
      : { source: 'agnes/test-media', trust: 'builtin' },
  )
  return registry
}

const auxiliaryMediaTool = 'test_image_capture'

const primaryModel = (input: ModelRecord['input']): ModelRecord => ({
  id: 'primary',
  name: 'primary',
  api: 'openai-completions',
  route: 'default',
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 128,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
  slot: 'primary',
})
const imageModel: ModelRecord = {
  ...primaryModel(['text', 'image']),
  id: 'vision',
  route: 'aux',
  slot: 'image',
}

describe('Inference segment', () => {
  it('captures the post-hook primary prefix for later summary requests', async () => {
    const registry = readRegistry()
    const { session, provider } = await primed([toolTurn('read', { path: 'x' })], registry)
    session.preset.model.maxTokens = 32768
    session.hooks = {
      ...session.hooks,
      beforeRequest: async (out) => {
        expect(out.request.maxTokens).toBe(32768)
        return applyBeforeRequestPatches(out, [
          { ext: 'test', patch: { maxTokens: 512, samplingParams: { temperature: 0.2 } } },
        ])
      },
    }
    await session.runInference()
    const prefix = session.turn?.lastPrefix
    expect(prefix?.samplingParams?.temperature).toBe(0.2)
    expect(prefix?.sections[0]?.id).toBe('core:untrusted-envelope')
    expect(prefix?.tools.map((tool) => tool.name)).toContain('read')
    expect(provider.requests[0]?.sampling?.maxTokens).toBe(512)
  })

  it('preflights surface artifacts and sends native images only to an image-capable primary model', async () => {
    const provider = fakeProvider([toolTurn('computer_use', {}), textTurn('done')])
    Object.assign(provider, { models: () => [primaryModel(['text', 'image'])] })
    const { session, log } = await openSession({
      provider,
      registry: mediaRegistry(),
      requestMedia: mediaRuntime,
      imageInputTokenFallback: ({ imageCount }) => ({ tokens: 128, imageCount }),
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(
      provider.requests[1]?.messages.some((message) => message.content.some((b) => b.type === 'image')),
    ).toBe(true)
    const headers = await log.scan({ type: 'request/header', limit: 10 })
    expect(headers.at(-1)?.data).toMatchObject({ media: { route: 'native-image' } })
  })

  it.each([
    { reads: 2, limit: 4, sent: 2 },
    { reads: 5, limit: 4, sent: 4 },
    { reads: 4, limit: 4, upload: true, sent: 3 },
    { reads: 5, limit: 8, sent: 5 },
    { reads: 8, limit: 8, sent: 8 },
    { reads: 8, limit: 8, modelLimit: 4, sent: 4 },
    { reads: 9, limit: 10, sent: 8 },
  ])('delivers the images one step read together ($reads reads, limit $limit, $sent sent)', async (row) => {
    let index = 0
    const batch = (size: number): Script => [
      sent(),
      ...Array.from({ length: size }, (_, ordinal) => ({
        type: 'toolcall_end' as const,
        call: { toolUseId: '', name: 'read', args: { path: `frame-${index++}.png` }, ordinal },
        via: 'native' as const,
      })),
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const provider = fakeProvider([batch(2), batch(row.reads), textTurn('done'), textTurn('again')])
    provider.models = () => [
      {
        ...primaryModel(['text', 'image']),
        contextWindow: 131072,
        inputLimits: { images: { maxPerRequest: row.modelLimit ?? row.limit } },
      },
    ]
    // The first call of a step finishes last, so its result is stored last.
    const delay = (path: string) => 80 - 6 * Number(/\d+/.exec(path)?.[0])
    const { session, log } = await openSession({
      provider,
      registry: mediaRegistry('read', mediaPng, 'image/png', delay),
      requestMedia: {
        ...mediaRuntime,
        mediaLimits: {
          ...mediaRuntime.mediaLimits,
          maxSelectedImages: row.limit,
          maxSelectedBlocks: 2 * row.limit,
        },
      },
      imageInputTokenFallback: ({ imageCount }) => ({ tokens: 128, imageCount }),
    })
    try {
      const upload = {
        type: 'image' as const,
        mimeType: 'image/png',
        data: Buffer.from(mediaPng).toString('base64'),
      }
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'compare' }, ...(row.upload ? [upload] : [])],
        actor,
      })
      const run = () => session.run({ until: 'turn-end', signal: new AbortController().signal })
      const outcome = await run()
      expect(outcome.reason, outcome.error?.message).toBe('completed')
      const images = (i: number, role: string) =>
        provider.requests[i]?.messages
          .filter((m) => m.role === role)
          .flatMap((m) => m.content.filter((b) => b.type === 'image')) ?? []
      if (row.upload) expect(images(2, 'user')).toEqual([upload])
      const results = provider.requests[2]?.messages.filter((m) => m.role === 'tool_result') ?? []
      expect(results).toHaveLength(row.reads + 2)
      expect(results.filter((m) => m.isError)).toEqual([])
      const delivered = results.filter((m) => m.content.some((b) => b.type === 'image'))
      // The newest calls of the step carry their pixels; the first ones of a larger step do not.
      expect(delivered).toEqual(results.slice(-row.sent))
      const omissions = results.filter((m) => JSON.stringify(m.content).includes('image omitted'))
      expect(omissions).toEqual(results.slice(-row.reads, -row.sent))
      const stored = await log.scan({ type: 'tool/result', limit: 100 })
      const calls = stored.slice(2).map((e) => Number(e.sourceEventSeqs?.[0]))
      expect(calls).not.toEqual(calls.toSorted((a, b) => a - b))
      // A text follow-up sends the same receipts: same pixels, same notes.
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'explain' }], actor })
      expect((await run()).reason).toBe('completed')
      expect(provider.requests[3]?.messages.filter((m) => m.role === 'tool_result')).toEqual(results)
      if (row.upload) expect(images(3, 'user')).toEqual([upload])
    } finally {
      await session.close()
    }
  })

  it.each([
    // Uploads that fill the request leave no room, and reading again would not make any.
    { reads: 1, uploads: 2, limit: 2, first: 0, later: 1, note: '[image omitted: 1]' },
    { reads: 2, uploads: 2, limit: 2, first: 0, later: 0, note: '[image omitted: 1]' },
    { reads: 2, uploads: 1, limit: 2, first: 1, later: 1, note: 'read it again on its own to see it]' },
    // Room for everything: no note.
    { reads: 1, uploads: 1, limit: 2, first: 1, later: 1, note: undefined },
  ])(
    'shares places between $uploads uploads and $reads images read (limit $limit)',
    async ({ reads, uploads, limit, first, later, note }) => {
      const provider = fakeProvider([
        [
          sent(),
          ...Array.from({ length: reads }, (_, ordinal) => ({
            type: 'toolcall_end' as const,
            call: { toolUseId: '', name: 'read', args: { path: `page-${ordinal}.png` }, ordinal },
            via: 'native' as const,
          })),
          usage(),
          { type: 'done', reason: 'toolUse' },
        ],
        textTurn('done'),
        textTurn('again'),
        textTurn('new picture'),
      ])
      provider.models = () => [
        {
          ...primaryModel(['text', 'image']),
          contextWindow: 131072,
          inputLimits: { images: { maxPerRequest: limit } },
        },
      ]
      const { session } = await openSession({
        provider,
        registry: mediaRegistry('read'),
        requestMedia: mediaRuntime,
        imageInputTokenFallback: ({ imageCount }) => ({ tokens: 128, imageCount }),
      })
      const upload = {
        type: 'image' as const,
        mimeType: 'image/png',
        data: Buffer.from(mediaPng).toString('base64'),
      }
      const turn = async (content: unknown[]) => {
        await session.enqueue('next-turn', { content, actor } as never)
        const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
        expect(outcome.reason, outcome.error?.message).toBe('completed')
      }
      const results = (i: number) => provider.requests[i]?.messages.filter((m) => m.role === 'tool_result')
      const pictures = (i: number) =>
        results(i)?.flatMap((m) => m.content.filter((b) => b.type === 'image')).length
      try {
        await turn([{ type: 'text', text: 'compare' }, ...Array.from({ length: uploads }, () => upload)])
        expect(pictures(1)).toBe(first)
        if (note) expect(JSON.stringify(results(1))).toContain(note)
        else expect(JSON.stringify(results(1))).not.toContain('image omitted')
        if (first === 0) expect(JSON.stringify(results(1))).not.toContain('read it again')
        await turn([{ type: 'text', text: 'explain' }])
        expect(pictures(2)).toBe(later)
        // A newer upload replaces the reading step as a whole: nothing to report on old receipts.
        await turn([{ type: 'text', text: 'and this' }, upload])
        expect(pictures(3)).toBe(0)
        expect(JSON.stringify(results(3))).not.toContain('image omitted')
      } finally {
        await session.close()
      }
    },
  )

  it('writes no request-media-window diagnostic when only plain messages fall outside the scan', async () => {
    const provider = fakeProvider([textTurn('one'), textTurn('two'), textTurn('three'), textTurn('four')])
    const { session, log } = await openSession({
      provider,
      requestMedia: { ...mediaRuntime, surfaceLimits: { ...mediaRuntime.surfaceLimits, maxSurfaceNodes: 2 } },
    })
    const signal = new AbortController().signal
    for (const text of ['a', 'b', 'c', 'd']) {
      await session.enqueue('next-turn', { content: [{ type: 'text', text }], actor })
      expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    }
    expect(provider.requests).toHaveLength(4)
    expect(await log.scan({ type: 'x/core/request-media-window', limit: 10 })).toEqual([])
  })

  it('writes one request-media-window diagnostic per session and reason across turns', async () => {
    const provider = fakeProvider([
      toolTurn('read', { path: 'a' }),
      textTurn('one'),
      toolTurn('read', { path: 'b' }),
      textTurn('two'),
      toolTurn('read', { path: 'c' }),
      textTurn('three'),
    ])
    const { session, log } = await openSession({
      provider,
      registry: readRegistry(),
      requestMedia: { ...mediaRuntime, surfaceLimits: { ...mediaRuntime.surfaceLimits, maxSurfaceNodes: 2 } },
    })
    const signal = new AbortController().signal
    for (const text of ['a', 'b', 'c']) {
      await session.enqueue('next-turn', { content: [{ type: 'text', text }], actor })
      expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    }
    expect(provider.requests).toHaveLength(6)
    const rows = await log.scan({ type: 'x/core/request-media-window', limit: 10 })
    expect(rows.map((row) => row.data)).toEqual([{ reason: 'surface-nodes', scannedNodes: 2, imageNodes: 0 }])
  })

  it('ends the turn when a retried request finds its selected screenshot reclaimed', async () => {
    const provider = fakeProvider([
      toolTurn('computer_use', {}),
      [
        sent('primary'),
        { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'retry', retryable: true },
      ],
      textTurn('done'),
    ])
    Object.assign(provider, { models: () => [primaryModel(['text', 'image'])] })
    let reads = 0
    let now = 1_757_203_200_000
    const { session, log } = await openSession({
      provider,
      registry: mediaRegistry(),
      requestMedia: {
        ...mediaRuntime,
        readArtifact: async ({ sha256 }: { sha256: string }) => {
          reads += 1
          if (sha256 !== mediaDigest) return undefined
          return reads === 1 ? mediaPng : REQUEST_MEDIA_ARTIFACT_RECLAIMED
        },
      },
      imageInputTokenFallback: ({ imageCount }) => ({ tokens: 128, imageCount }),
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
      timers: immediateTimers,
      clock: () => {
        now += 1_000
        return now
      },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(outcome.reason).toBe('error')
    expect(outcome.error?.message).toContain('reclaimed')
    expect(reads).toBe(2)
    const ended = await log.scan({ type: 'turn/end', limit: 10 })
    expect(ended.at(-1)?.data).toMatchObject({ reason: 'error' })
  })

  it('keeps the request-media error when writing the truncation diagnostic fails', async () => {
    const provider = fakeProvider([
      toolTurn('computer_use', {}),
      toolTurn('computer_use', {}),
      textTurn('done'),
    ])
    Object.assign(provider, { models: () => [primaryModel(['text', 'image'])] })
    let reads = 0
    const { session } = await openSession({
      provider,
      registry: mediaRegistry(),
      requestMedia: {
        ...mediaRuntime,
        surfaceLimits: { ...mediaRuntime.surfaceLimits, maxSurfaceNodes: 2 },
        readArtifact: async ({ sha256 }: { sha256: string }) => {
          reads += 1
          return reads === 1 && sha256 === mediaDigest ? mediaPng : undefined
        },
      },
      imageInputTokenFallback: ({ imageCount }) => ({ tokens: 128, imageCount }),
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    vi.spyOn(session, 'diag').mockRejectedValue(new Error('diagnostic write failed'))
    await expect(session.runInference()).rejects.toMatchObject({ code: 'ARTIFACT_BYTES_MISSING' })
  })

  it('adds no surface ledger scan to a step whose surface carries no images', async () => {
    const scansDuringSecondInference = async (withMedia: boolean) => {
      const provider = fakeProvider([toolTurn('read', { path: 'a' }), textTurn('done')])
      const { session } = await openSession({
        provider,
        registry: readRegistry(),
        ...(withMedia ? { requestMedia: mediaRuntime } : {}),
      })
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      await session.acceptInput()
      expect(await session.runInference()).toEqual({ phase: 'tools' })
      expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
      const scan = vi.spyOn(session.d.log, 'scan')
      expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
      return scan.mock.calls.map(([query]) => String(query?.type)).sort()
    }
    // The only extra read with a media runtime is the durable auxiliary preflight lookup, which does
    // not depend on the surface; the media path itself reads nothing when no image is present.
    expect(await scansDuringSecondInference(true)).toEqual(
      [...(await scansDuringSecondInference(false)), 'x/core/auxiliary-vision-preflight'].sort(),
    )
  })

  it('withholds Computer Use from a text-only primary model and refuses a stale call', async () => {
    const provider = fakeProvider([toolTurn('computer_use', {})])
    Object.assign(provider, { models: () => [primaryModel(['text'])] })
    let operationSnapshotContainsComputerUse: boolean | undefined
    const { session, log } = await openSession({
      provider,
      registry: mediaRegistry(),
      operations: [
        {
          name: 'observe-model-tools',
          slot: 'before-inference',
          replay: 'safe',
          applicable: async () => 'applied',
          run: async () => ({}),
          contribute: (ctx) => {
            operationSnapshotContainsComputerUse = ctx.snapshot.byName.has('computer_use')
            return {}
          },
        },
      ],
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).not.toContain('computer_use')
    expect(provider.requests[0]?.system).toContain('the user needs to select a model that supports images')
    expect(operationSnapshotContainsComputerUse).toBe(false)
    await expect(session.invokeTool('computer_use', {}, { depth: 1 })).rejects.toMatchObject({
      code: 'TOOL_NOT_DISCLOSED',
    })
    const result = (await log.scan({ type: 'tool/result', limit: 10 })).at(-1)
    expect(result?.data).toMatchObject({
      code: 'TOOL_NOT_DISCLOSED',
      isError: true,
      content: [{ text: expect.stringContaining('model_capability') }],
    })
  })

  it('refuses a queued Computer Use call if the primary model becomes text-only before execution', async () => {
    let input: ModelRecord['input'] = ['text', 'image']
    const provider = fakeProvider([toolTurn('computer_use', {})])
    Object.assign(provider, { models: () => [primaryModel(input)] })
    const dispatch = vi.fn(async (request: Parameters<HostToolDispatchPort['dispatch']>[0]) => ({
      phase: 'responded' as const,
      result: await request.invoke(),
    }))
    const { session, log } = await openSession({
      provider,
      registry: mediaRegistry(),
      hostToolDispatch: { dispatch },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    input = ['text']
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(dispatch).not.toHaveBeenCalled()
    const result = (await log.scan({ type: 'tool/result', limit: 10 })).at(-1)
    expect(result?.data).toMatchObject({ code: 'TOOL_NOT_DISCLOSED', isError: true })
  })

  it('discloses Computer Use to an image-capable primary model', async () => {
    const provider = fakeProvider([textTurn('done')])
    Object.assign(provider, { models: () => [primaryModel(['text', 'image'])] })
    const { session } = await openSession({ provider, registry: mediaRegistry() })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toContain('computer_use')
  })

  it('withholds native and requiresUser tools in unattended recovery, refuses user interaction and restores both when attended', async () => {
    const asked = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'shown' }] }))
    const registry = readRegistry()
    const read = readTool(asked) as ToolDef
    registry.add(
      { ...read, name: 'ask_user', meta: { ...read.meta, requiresUser: true } },
      { source: 'agnes/test-interaction', trust: 'builtin' },
    )
    registry.add(
      { ...read, name: 'trusted_action', meta: { ...read.meta, isConcurrencySafe: false, replay: 'never' } },
      reviewedAction(),
    )
    const provider = fakeProvider([toolTurn('ask_user', {}), textTurn('done'), textTurn('next')])
    const { session, log } = await openSession({ provider, registry })
    const signal = new AbortController().signal
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'recover the file' }],
      actor: { ...actor, attrs: { interaction: 'unattended' } },
    })
    await session.acceptInput()
    // Recovery rebuilds the same catalog from the trigger message, not from process memory.
    await session.rehydrateTurn(session.op() as never)
    expect(session.turn?.snapshot.byName.has('ask_user')).toBe(false)
    expect(session.turn?.snapshot.byName.has('trusted_action')).toBe(false)
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    const names = (i: number) => provider.requests[i]?.tools.map((tool) => tool.name)
    expect(names(0)).toContain('read')
    expect(names(0)).not.toContain('ask_user')
    expect(names(0)).not.toContain('trusted_action')
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain(
      JSON.stringify(unattendedNote('English', false, false)).slice(1, -1),
    )
    // The system prompt stays the attended one: the note travels as a live tail note.
    expect(provider.requests[0]?.system).not.toContain('unattended')
    expect(asked).not.toHaveBeenCalled()
    expect((await log.scan({ type: 'tool/result', limit: 1 }))[0]?.data).toMatchObject({
      code: 'TOOL_NOT_FOUND',
      isError: true,
    })

    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'and now?' }], actor })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(names(2)).toContain('ask_user')
    expect(names(2)).toContain('trusted_action')
    expect(provider.requests[2]?.system).toBe(provider.requests[0]?.system)
    const tail = JSON.stringify(provider.requests[2]?.messages.slice(-2))
    expect(tail).toContain('Unattended run\\nThis context item no longer applies.')
    expect(tail).not.toContain('Do not ask the user')
  })

  it.each([
    ['a missing model record', []],
    ['an image-only model', [primaryModel(['image'])]],
    ['duplicate matching records', [primaryModel(['text', 'image']), primaryModel(['text', 'image'])]],
  ] as const)('fails closed for Computer Use with %s', async (_case, models) => {
    const provider = fakeProvider([textTurn('done')])
    Object.assign(provider, { models: () => models })
    const { session } = await openSession({ provider, registry: mediaRegistry() })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).not.toContain('computer_use')
  })

  it('ends aborted without provider dispatch when cancellation races an artifact read', async () => {
    const provider = fakeProvider([toolTurn('computer_use', {})])
    Object.assign(provider, { models: () => [primaryModel(['text', 'image'])] })
    let started: (() => void) | undefined
    let release: (() => void) | undefined
    let readerSignal: AbortSignal | undefined
    const readStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const blockedRead = new Promise<void>((resolve) => {
      release = resolve
    })
    const { session, log } = await openSession({
      provider,
      registry: mediaRegistry(),
      requestMedia: {
        ...mediaRuntime,
        readArtifact: async ({ signal }: { signal: AbortSignal }) => {
          readerSignal = signal
          started?.()
          await blockedRead
          throw new Error('Bearer artifact-reader-secret')
        },
      },
      imageInputTokenFallback: ({ imageCount }) => ({ tokens: 128, imageCount }),
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    const inference = session.runInference()
    await readStarted
    expect(readerSignal).toBe(session.ac.signal)
    await session.abort(actor)
    release?.()
    await expect(inference).resolves.toEqual({ phase: 'terminal', reason: 'aborted' })
    expect(provider.requests).toHaveLength(1)
    const ended = await log.scan({ type: 'turn/end', limit: 10 })
    expect(ended.at(-1)?.data).toMatchObject({ reason: 'aborted' })
    expect(JSON.stringify(ended)).not.toContain('artifact-reader-secret')
  })

  it.each([
    { name: 'thinking levels', record: { reasoning: true, thinkingLevelMap: { high: 'high', max: 'max' } } },
    {
      name: 'compatibility settings',
      record: { compat: { maxTokensField: 'max_tokens', supportsStore: false } },
    },
  ])('answers an image request to a model with $name', async ({ record }) => {
    const provider = fakeProvider([toolTurn('computer_use', {}), textTurn('done')])
    Object.assign(provider, { models: () => [{ ...primaryModel(['text', 'image']), ...record }] })
    const preset = presetDefaults()
    const thinking = {
      ...preset.model.thinking,
      ...('reasoning' in record ? { primary: 'max' as const } : {}),
    }
    const { session } = await openSession({
      provider,
      preset: { ...preset, model: { ...preset.model, thinking } },
      registry: mediaRegistry(),
      requestMedia: mediaRuntime,
      imageInputTokenFallback: ({ imageCount }) => ({ tokens: 128, imageCount }),
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    await session.runInference()
    await session.runToolsPhase()
    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    const types = provider.requests[1]?.messages.flatMap((m) => m.content.map((b) => b.type))
    expect(types?.filter((type) => type === 'image')).toHaveLength(1)
  })

  it.each([undefined, 'tool_search', 'tool_describe'])(
    'names the discovery tools in the unattended note only when offered (%s), once through the closing request',
    async (name) => {
      const registry = readRegistry()
      if (name)
        registry.add({ ...(readTool() as ToolDef), name }, { source: 'agnes/mcp-search', trust: 'builtin' })
      const provider = fakeProvider([toolTurn('read', {}), textTurn('done')])
      const { session } = await openSession({ provider, registry })
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'recover the file' }],
        actor: { ...actor, attrs: { interaction: 'unattended' } },
        maxSteps: 1,
        wrapUpOnMaxSteps: true,
      })
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(provider.requests.map((request) => request.tools.map((tool) => tool.name))).toEqual([
        name ? ['read', name] : ['read'],
        [],
      ])
      const notes = provider.requests.map((request) =>
        request.messages.flatMap((message) =>
          message.content.flatMap((block) =>
            block.type === 'text' && block.text.includes('Unattended run\n') ? [block.text] : [],
          ),
        ),
      )
      expect(notes[0]).toHaveLength(1)
      expect(notes[0]?.[0]?.endsWith(`\n${unattendedNote('English', false, name !== undefined)}`)).toBe(true)
      // The closing request offers no tools at all; the note in force is not sent a second time.
      expect(notes[1]).toEqual(notes[0])
    },
  )

  it('keeps auxiliary routing closed without the private P0 admission and sends text only', async () => {
    const provider = fakeProvider([toolTurn(auxiliaryMediaTool, {}), textTurn('done')])
    Object.assign(provider, { models: () => [primaryModel(['text'])] })
    const { session, log } = await openSession({
      provider,
      registry: mediaRegistry(auxiliaryMediaTool),
      requestMedia: {
        ...mediaRuntime,
        readArtifact: () => {
          throw new Error('text-only must not read artifacts')
        },
        auxiliaryVision: {
          timeoutMs: { firstToken: 5_000, total: 30_000 },
          imageLimits: {
            maxSelectedImages: 3,
            maxBytesPerImage: 4096,
            maxDimensionPerImage: 1456,
            maxPixelsPerImage: 4096,
            maxSelectedBytes: 8192,
            maxSelectedPixels: 8192,
          },
          maxOutputTokens: 128,
        },
      },
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    await session.runInference()
    await session.runToolsPhase()
    await session.runInference()
    expect(
      provider.requests[1]?.messages.every((message) => message.content.every((b) => b.type !== 'image')),
    ).toBe(true)
    const headers = await log.scan({ type: 'request/header', limit: 10 })
    expect(headers.at(-1)?.data).toMatchObject({ media: { route: 'text-only' } })
  })

  it.each([
    ['in the envelope', undefined],
    ['plainly', false],
  ] as const)('settles auxiliary vision before the text-only request, sent %s', async (_, envelope) => {
    let now = 1_757_203_200_000
    const provider = fakeProvider([
      toolTurn(auxiliaryMediaTool, {}),
      [
        sent('vision'),
        { type: 'text_delta', delta: 'Save is visible' },
        usage(),
        { type: 'done', reason: 'stop' },
      ],
      [
        sent('primary'),
        { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'retry', retryable: true },
      ],
      textTurn('done'),
    ])
    Object.assign(provider, {
      models: () => [
        { ...primaryModel(['text']), inputLimits: { images: { resize: { maxBytes: 1 } } } },
        imageModel,
      ],
      count: async (request: RequestBody) => ({
        tokens: 64,
        source: 'provider' as const,
        boundHash: request.derivedHash,
      }),
    })
    const preset = presetDefaults()
    const { session, log } = await openSession({
      provider,
      preset: {
        ...preset,
        model: {
          ...preset.model,
          route: { ...preset.model.route, image: 'aux' },
          id: { ...preset.model.id, image: 'vision' },
          ...(envelope === false ? { untrustedEnvelope: envelope } : {}),
        },
      },
      registry: mediaRegistry(auxiliaryMediaTool),
      requestMedia: {
        ...mediaRuntime,
        auxiliaryVision: {
          productionAdmission: mintAuxiliaryVisionProductionAdmission(),
          timeoutMs: { firstToken: 5_000, total: 30_000 },
          imageLimits: {
            maxSelectedImages: 3,
            maxBytesPerImage: 4096,
            maxDimensionPerImage: 1456,
            maxPixelsPerImage: 4096,
            maxSelectedBytes: 8192,
            maxSelectedPixels: 8192,
          },
          maxOutputTokens: 128,
        },
      },
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
      clock: () => now,
      timers: immediateTimers,
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
    await session.acceptInput()
    await session.runInference()
    await session.runToolsPhase()
    expect(await session.runInference()).toEqual({ phase: 'inference' })
    now += 2_000
    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(provider.requests).toHaveLength(4)
    expect(provider.requests[1]).toMatchObject({ slot: 'image', route: 'aux', model: 'vision' })
    expect(
      provider.requests[3]?.messages.every((message) => message.content.every((b) => b.type !== 'image')),
    ).toBe(true)
    expect(JSON.stringify(provider.requests[1])).toContain('1: Save button')
    expect(JSON.stringify(provider.requests[3])).toContain('Save is visible')
    expect(JSON.stringify(provider.requests[3]).includes('<untrusted id=')).toBe(envelope !== false)
    expect(provider.requests[3]?.derivedHash).toBe(provider.requests[2]?.derivedHash)
    const headers = await log.scan({ type: 'request/header', limit: 10 })
    expect(headers.at(-1)?.data).toMatchObject({ media: { route: 'auxiliary-vision' } })
  })

  it('restores a durable auxiliary preflight across a crash before the primary header', async () => {
    const firstProvider = fakeProvider([
      toolTurn(auxiliaryMediaTool, {}),
      [
        sent('vision'),
        { type: 'text_delta', delta: 'Save survived restart' },
        usage(),
        { type: 'done', reason: 'stop' },
      ],
    ])
    Object.assign(firstProvider, {
      models: () => [primaryModel(['text']), imageModel],
      count: async (request: RequestBody) => ({
        tokens: 64,
        source: 'provider' as const,
        boundHash: request.derivedHash,
      }),
    })
    const preset = presetDefaults()
    const configuredPreset = {
      ...preset,
      model: {
        ...preset.model,
        route: { ...preset.model.route, image: 'aux' },
        id: { ...preset.model.id, image: 'vision' },
      },
    }
    const auxiliaryVision = {
      productionAdmission: mintAuxiliaryVisionProductionAdmission(),
      timeoutMs: { firstToken: 5_000, total: 30_000 },
      imageLimits: {
        maxSelectedImages: 3,
        maxBytesPerImage: 4096,
        maxDimensionPerImage: 1456,
        maxPixelsPerImage: 4096,
        maxSelectedBytes: 8192,
        maxSelectedPixels: 8192,
      },
      maxOutputTokens: 128,
    }
    const first = await openSession({
      provider: firstProvider,
      preset: configuredPreset,
      registry: mediaRegistry(auxiliaryMediaTool),
      requestMedia: { ...mediaRuntime, auxiliaryVision },
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await first.session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'capture' }],
      actor,
    })
    await first.session.acceptInput()
    await first.session.runInference()
    await first.session.runToolsPhase()
    first.session.hooks = {
      ...noopHooks,
      beforeRequest: async () => {
        throw new Error('crash cut before primary header')
      },
    }
    await expect(first.session.runInference()).rejects.toThrow('crash cut before primary header')
    const preflights = await first.log.scan({ type: 'x/core/auxiliary-vision-preflight', limit: 10 })
    const intents = await first.log.scan({ type: 'x/core/auxiliary-vision-intent', limit: 10 })
    expect(preflights).toHaveLength(1)
    expect(intents).toHaveLength(1)
    expect(preflights[0]?.seq).toBeLessThan(intents[0]?.seq ?? 0)
    expect(await first.log.scan({ type: 'x/core/auxiliary-vision-terminal', limit: 10 })).toHaveLength(1)
    expect(await first.log.scan({ type: 'request/header', limit: 10 })).toHaveLength(1)
    await first.log.close()

    const resumedProvider = fakeProvider([textTurn('done')])
    // Capability drift after the crash must not convert the already-preflighted auxiliary route
    // into a native-image request or mint a different media effect.
    Object.assign(resumedProvider, {
      models: () => [primaryModel(['text', 'image']), imageModel],
      count: async (request: RequestBody) => ({
        tokens: 64,
        source: 'provider' as const,
        boundHash: request.derivedHash,
      }),
    })
    const resumed = await openSession({
      provider: resumedProvider,
      storage: first.storage,
      key: 'k',
      writerRunId: 'r2',
      preset: configuredPreset,
      registry: mediaRegistry(auxiliaryMediaTool),
      requestMedia: { ...mediaRuntime, auxiliaryVision },
      hostToolDispatch: {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    })
    await resumed.session.resume()
    expect(await resumed.session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(resumedProvider.requests).toHaveLength(1)
    expect(
      resumedProvider.requests[0]?.messages.every((message) =>
        message.content.every((block) => block.type !== 'image'),
      ),
    ).toBe(true)
    expect(JSON.stringify(resumedProvider.requests[0])).toContain('Save survived restart')
    expect(await resumed.log.scan({ type: 'x/core/auxiliary-vision-preflight', limit: 10 })).toHaveLength(1)
    expect(await resumed.log.scan({ type: 'x/core/auxiliary-vision-intent', limit: 10 })).toHaveLength(1)
    const costs = await resumed.log.scan({ type: 'cost/ledger', limit: 10 })
    expect(costs.filter((event) => (event.data as { purpose?: unknown }).purpose === 'media')).toHaveLength(1)
  })

  it('fails closed on a malformed durable auxiliary preflight', async () => {
    const { session } = await openSession({ provider: fakeProvider([]) })
    await session.append([
      session.ev(
        'x/core/auxiliary-vision-preflight',
        { version: 1, turn: 1, step: 1, triggerSeq: 1, mediaHash: '0'.repeat(64) },
        { ignorable: true },
      ),
    ])
    await expect(
      loadAuxiliaryVisionPreflight(session, {
        sessionKey: session.key,
        lane: session.lane,
        turn: 1,
        step: 1,
        attempt: 0,
        triggerSeq: 1,
      }),
    ).rejects.toThrow('malformed auxiliary media preflight')
  })

  it('a text answer lands the whole settlement in one shape and leaves the phase at may_finish', async () => {
    const { session, log } = await primed([textTurn('hello world')])
    const out = await session.runInference()
    expect(out).toEqual({ phase: 'checkpoint' })
    const types = (await log.scan({ fromSeq: 6, limit: 50 })).map((e) => e.type)
    expect(types).toEqual([
      'x/core/context-breakdown',
      'step/start',
      // Core's intent precedes the provider's receipt, and both precede the model output they
      // explain. A replaying consumer therefore never reads an effect before either cause.
      'request/header',
      'effect/intent',
      'request/sent',
      'assistant/output',
      'assistant/message',
      'cost/ledger',
      'effect/settled',
      'step/end',
    ])
    expect(session.op()).toMatchObject({ step: 1, phase: { kind: 'checkpoint', continuation: 'may_finish' } })
    expect(session.op()?.latestAssistantSeq).toBe(12)
    // No MCP tool and no catalog search: the request does not invent an empty visibility row.
    expect(await log.scan({ type: 'x/core/mcp-catalog-baseline', limit: 5 })).toEqual([])
    const msg = (await log.scan({ type: 'assistant/message', limit: 5 }))[0]
    expect(msg?.data).toMatchObject({
      content: [{ type: 'text', text: 'hello world' }],
      stopReason: 'end_turn',
    })
    // The stream's own usage row is what is billed, not the four-chars-a-token fallback.
    const ledger = (await log.scan({ type: 'cost/ledger', limit: 5 }))[0]?.data
    expect(ledger).toMatchObject({
      tokens: { input: 10, output: 5 },
      credits: 1,
      purpose: 'inference',
    })
    // A provider that reported no response metadata leaves the row without any.
    expect(ledger).not.toHaveProperty('response')
    expect((await log.scan({ type: 'effect/settled', limit: 5 }))[0]?.data).toMatchObject({ outcome: 'ok' })
    expect(session.pendingEffects()).toEqual([])
  })

  it('records an empty MCP baseline with the request when catalog search can admit a cold server', async () => {
    const registry = new ToolRegistry()
    const base = readTool(async () => ({ content: [{ type: 'text', text: 'none' }] })) as ToolDef
    registry.add(
      {
        ...base,
        name: 'tool_search',
        description: 'Search tools',
        parameters: Type.Object(
          { query: Type.String({ minLength: 1, maxLength: 256 }) },
          { additionalProperties: false },
        ),
      },
      { source: 'agnes/mcp-search', trust: 'builtin', packageIdentity: '@agnes/base' },
    )
    const { session, log } = await primed([textTurn('hello world')], registry)
    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    const types = (await log.scan({ fromSeq: 6, limit: 20 })).map((event) => event.type)
    expect(types.slice(0, 5)).toEqual([
      'x/core/context-breakdown',
      'x/core/mcp-catalog-baseline',
      'step/start',
      'request/header',
      'effect/intent',
    ])
    expect((await log.scan({ type: 'x/core/mcp-catalog-baseline', limit: 5 }))[0]?.data).toMatchObject({
      tools: [],
    })
    await session.close()
  })

  it('persists a per-turn section token breakdown alongside the request header', async () => {
    const { session, log } = await primed([textTurn('hello world')])
    await session.runInference()
    const rows = await log.scan({ type: 'x/core/context-breakdown', limit: 5 })
    expect(rows).toHaveLength(1)
    const data = rows[0]?.data as {
      sections: Array<{ id: string; order: number; source: string; tokens: number }>
    }
    expect(data.sections.length).toBeGreaterThan(0)
    expect(data.sections.every((s) => s.tokens >= 0)).toBe(true)
    // The untrusted-envelope rule section is always prepended at order 0 (derive.ts) -- a stable
    // landmark to assert against without pinning every section id.
    expect(data.sections.some((s) => s.id === 'core:untrusted-envelope' && s.order === 0)).toBe(true)
  })

  it('a tool call answer mints ids, records the call and enters the tools phase with the step still open', async () => {
    const { session, log } = await primed([toolTurn('read', { path: 'a' })], readRegistry())
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    const calls = await log.scan({ type: 'tool/call', limit: 10 })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.data).toMatchObject({
      name: 'read',
      args: { path: 'a' },
      ordinal: 0,
      resolvedPolicy: {
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe',
        requiresApproval: 'never',
        approvalScopes: [],
        policyVersion: 'static-v1',
      },
      executionDomain: 'workspace',
      definitionFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      policyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect((calls[0]?.data as { toolUseId: string } | undefined)?.toolUseId).toMatch(/^t0-/)
    expect(session.op()?.phase).toMatchObject({
      kind: 'tools',
      batch: {
        assistantSeq: calls[0]?.seq ? calls[0].seq - 1 : 0,
        calls: [{ name: 'read', status: 'planned', replay: 'safe', ordinal: 0 }],
      },
    })
    // The batch's argsSeq must point at the tool/call row itself: the tools phase reads the
    // arguments back from there.
    const phase = session.op()?.phase as unknown as { batch: { calls: Array<{ argsSeq: number }> } }
    expect(phase.batch.calls[0]?.argsSeq).toBe(calls[0]?.seq)
    // The step belongs to the tools that follow, so it is not closed here.
    expect(await log.scan({ type: 'step/end', limit: 5 })).toHaveLength(0)
  })

  it('classifies validated args once, persists the policy, and never reclassifies before execution', async () => {
    const classify = vi.fn((args: { action: 'inspect' | 'update' }) => ({
      isReadOnly: args.action === 'inspect',
      isDestructive: args.action === 'update',
      replay: args.action === 'inspect' ? ('safe' as const) : ('never' as const),
      requiresApproval: args.action === 'inspect' ? ('never' as const) : ('destructive' as const),
      approvalScopes: args.action === 'inspect' ? [] : ['workspace:update'],
    }))
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'captured' }] }))
    const def: ToolDef = {
      name: 'classified_workspace',
      description: 'classified workspace tool',
      parameters: Type.Object(
        { action: Type.Union([Type.Literal('inspect'), Type.Literal('update')]) },
        { additionalProperties: false },
      ),
      meta: {
        requiresImageInput: true,
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
        costHint: undefined,
        deferLoading: undefined,
        requiresApproval: 'destructive',
      },
      policyVersion: 'classified-v1',
      classify: classify as NonNullable<ToolDef['classify']>,
      execute,
    }
    const registry = new ToolRegistry()
    registry.add(def, {
      source: 'test/classified',
      trust: 'builtin',
      packageIdentity: '@agnes/base',
      packageVersion: '1.0.0',
      executionDomain: 'workspace',
    })
    const { session, log, provider } = await primed(
      [toolTurn('classified_workspace', { action: 'inspect' })],
      registry,
      {
        dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
      },
    )
    Object.assign(provider, { models: () => [primaryModel(['text', 'image'])] })
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    expect(classify).toHaveBeenCalledTimes(1)
    const row = (await log.scan({ type: 'tool/call', limit: 1 }))[0]
    expect(row?.data).toMatchObject({
      resolvedPolicy: {
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe',
        requiresApproval: 'never',
        policyVersion: 'classified-v1',
      },
      executionDomain: 'workspace',
    })
    def.classify = () => {
      throw new Error('classifier was invoked twice')
    }
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(classify).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid arguments before invoking or persisting a classifier result', async () => {
    const classify = vi.fn(() => ({
      isReadOnly: true,
      isDestructive: false,
      replay: 'safe' as const,
      requiresApproval: 'never' as const,
      approvalScopes: [],
    }))
    const registry = new ToolRegistry()
    registry.add(
      {
        name: 'classified_workspace',
        description: 'classified workspace tool',
        parameters: Type.Object({ action: Type.Literal('inspect') }, { additionalProperties: false }),
        meta: {
          requiresImageInput: true,
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
          replay: 'safe',
          costHint: undefined,
          deferLoading: undefined,
          requiresApproval: undefined,
        },
        policyVersion: 'classified-v1',
        classify: classify as NonNullable<ToolDef['classify']>,
        execute: async () => ({ content: [] }),
      },
      {
        source: 'test/classified',
        trust: 'builtin',
        packageIdentity: '@agnes/base',
        packageVersion: '1.0.0',
      },
    )
    const { session, log, provider } = await primed(
      [toolTurn('classified_workspace', { action: 'update' })],
      registry,
    )
    Object.assign(provider, { models: () => [primaryModel(['text', 'image'])] })
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    expect(classify).not.toHaveBeenCalled()
    const call = (await log.scan({ type: 'tool/call', limit: 1 }))[0]
    expect(call?.data).not.toHaveProperty('resolvedPolicy')
    const result = (await log.scan({ type: 'tool/result', limit: 1 }))[0]
    expect(result?.data).toMatchObject({ code: 'TOOL_ARGS_INVALID', isError: true })
    expect(session.op()?.phase).toMatchObject({
      kind: 'tools',
      batch: { calls: [{ status: 'completed', replay: 'never' }] },
    })
  })

  it('keeps the registered definition immutable between inference and execution', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'read' }] }))
    const registry = new ToolRegistry()
    registry.add(readTool(execute), { source: 'agnes/tools-core', trust: 'builtin' })
    const { session, log } = await primed([toolTurn('read', {})], registry)
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    const registered = registry.resolve('read')
    if (!registered) throw new Error('missing tool')
    expect(() => {
      registered.definitionFingerprint = 'f'.repeat(64)
    }).toThrow(TypeError)
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await log.scan({ type: 'x/core/tool-definition-drift', limit: 5 })).toHaveLength(0)
  })

  it('resumes a query-only tool_search call and still parks an unrelated schema change', async () => {
    const meta = {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe' as const,
      costHint: {},
      deferLoading: false,
      requiresApproval: 'never' as const,
    }
    const provenance = {
      source: 'agnes/mcp-search',
      trust: 'builtin' as const,
      packageIdentity: '@agnes/base',
      packageVersion: '1.2.3',
    }
    const schema = (maxLength: number, source: boolean) =>
      Type.Object(
        {
          query: Type.String({ minLength: 1, maxLength }),
          ...(source ? { source: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) } : {}),
        },
        { additionalProperties: false },
      )
    const define = (parameters: ReturnType<typeof schema>, execute: ToolDef['execute']): ToolDef => ({
      name: 'tool_search',
      description: 'Search tools',
      parameters,
      meta,
      execute,
    })
    const legacyRegistry = new ToolRegistry()
    legacyRegistry.add(
      define(schema(256, false), async () => ({ content: [{ type: 'text', text: 'old' }] })),
      provenance,
    )
    const legacy = await primed([toolTurn('tool_search', { query: 'lookup' })], legacyRegistry)
    expect(await legacy.session.runInference()).toEqual({ phase: 'tools' })
    const saved = legacy.session.op()
    if (saved?.phase.kind !== 'tools') throw new Error('missing tools phase')
    const oldFingerprint = saved.phase.batch.calls[0]?.definitionFingerprint
    if (!oldFingerprint) throw new Error('missing fingerprint')
    const stored = await copyLedger(legacy)
    const driftedStore = await copyLedger(legacy)
    await legacy.session.close()

    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'found' }] }))
    const current = new ToolRegistry()
    current.add(define(schema(256, true), execute), provenance)
    const resumed = await openSession({
      provider: fakeProvider([textTurn('after')]),
      registry: current,
      storage: stored,
      key: 'k',
      writerRunId: 'reopened',
    })
    await resumed.session.resume()
    const resumedCall = resumed.session.op()
    if (resumedCall?.phase.kind !== 'tools') throw new Error('missing tools phase')
    expect(resumedCall.phase.batch.calls[0]?.definitionFingerprint).toBe(oldFingerprint)
    expect(current.resolve('tool_search')?.definitionFingerprint).not.toBe(oldFingerprint)
    expect(await resumed.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await resumed.log.scan({ type: 'x/core/tool-definition-drift', limit: 5 })).toHaveLength(0)
    await resumed.session.close()

    const driftedExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'no' }] }))
    const drifted = new ToolRegistry()
    drifted.add(define(schema(128, true), driftedExecute), provenance)
    const changed = await openSession({
      provider: fakeProvider([textTurn('after')]),
      registry: drifted,
      storage: driftedStore,
      key: 'k',
      writerRunId: 'drifted',
    })
    await changed.session.resume()
    expect(await changed.session.runToolsPhase()).toEqual({ phase: 'terminal', reason: 'parked' })
    expect(driftedExecute).not.toHaveBeenCalled()
    await changed.session.close()
  })

  it('parks before hooks, approval, or execution when op.state carries a coherently rehashed policy that disagrees with the ledger', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'read' }] }))
    const registry = new ToolRegistry()
    registry.add(readTool(execute), { source: 'agnes/tools-core', trust: 'builtin' })
    const { session, log } = await primed([toolTurn('read', {})], registry)
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    const op = session.op()
    if (op?.phase.kind !== 'tools') throw new Error('missing tools phase')
    const call = op.phase.batch.calls[0]
    if (!call?.resolvedPolicy) throw new Error('missing persisted policy')
    call.resolvedPolicy = { ...call.resolvedPolicy, replay: 'never' }
    call.policyHash = sha256Hex(canonicalJson(call.resolvedPolicy))
    expect(await session.runToolsPhase()).toEqual({ phase: 'terminal', reason: 'parked' })
    expect(execute).not.toHaveBeenCalled()
    expect(await log.scan({ type: 'tool/result', limit: 5 })).toHaveLength(0)
    expect(await log.scan({ type: 'approval/asked', limit: 5 })).toHaveLength(0)
    expect(await log.scan({ type: 'x/core/tool-policy-binding-refused', limit: 5 })).toHaveLength(1)
  })

  it('parks before execution when the durable tool call is not trusted model output', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'read' }] }))
    const registry = new ToolRegistry()
    registry.add(readTool(execute), { source: 'agnes/tools-core', trust: 'builtin' })
    const { session, log } = await primed([toolTurn('read', {})], registry)
    expect(await session.runInference()).toEqual({ phase: 'tools' })
    const scan = session.d.log.scan.bind(session.d.log)
    vi.spyOn(session.d.log, 'scan').mockImplementation(async (query) =>
      (await scan(query)).map((row) =>
        row.type === 'tool/call' ? { ...row, origin: 'ext:hostile', trust: 'untrusted' as const } : row,
      ),
    )
    expect(await session.runToolsPhase()).toEqual({ phase: 'terminal', reason: 'parked' })
    expect(execute).not.toHaveBeenCalled()
    expect(await log.scan({ type: 'tool/result', limit: 5 })).toHaveLength(0)
  })

  it('sends the growing surface to the model and records one request/header per distinct request', async () => {
    const { session, log, provider } = await primed([textTurn('a'), textTurn('b')])
    await session.runInference()
    await session.runInference()
    const bodies = provider.requests as RequestBody[]
    expect(bodies.map((r) => r.messages.map((m) => m.role))).toEqual([['user'], ['user', 'assistant']])
    expect(bodies[0]?.messages[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hi' }] })
    expect(bodies[1]?.messages[1]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'a' }],
    })
    // The wire body carries the flattened frame and the hash the header stamps.
    expect(bodies[0]?.system).toContain('Untrusted content.')
    expect(bodies[0]?.kind).toBe('inference')
    expect(bodies[0]?.sessionKey).toBe('k')
    const headers = (await log.scan({ type: 'request/header', limit: 10 })).map(
      (e) => e.data as RequestHeaderData,
    )
    expect(headers).toHaveLength(2)
    const [turn] = await log.scan({ type: 'turn/start', limit: 10 })
    const steps = await log.scan({ type: 'step/start', limit: 10 })
    expect(steps.map((s) => s.sourceEventSeqs)).toEqual([[turn?.seq], [turn?.seq]])
    for (const type of ['request/header', 'effect/intent']) {
      const rows = await log.scan({ type, limit: 10 })
      expect(rows.map((r) => r.sourceEventSeqs)).toEqual(steps.map((s) => [s.seq]))
    }
    expect(bodies[0]?.derivedHash).toBe(headers[0]?.derived_hash)
    expect(headerEquals(headers[0] as RequestHeaderData, headers[1] as RequestHeaderData)).toBe(false)
    expect(headerEquals(headers[0] as RequestHeaderData, headers[0] as RequestHeaderData)).toBe(true)
    expect(
      (await log.scan({ type: 'step/start', limit: 10 })).map((e) => (e.data as { step: number }).step),
    ).toEqual([1, 2])
    expect(await log.scan({ type: 'step/end', limit: 10 })).toHaveLength(2)
  })

  it('discloses the registered tools to the model as schemas', async () => {
    const { session, provider } = await primed([textTurn('a')], readRegistry())
    await session.runInference()
    expect((provider.requests[0] as RequestBody).tools).toEqual([
      { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } },
    ])
  })

  it.each([true, false])(
    'continues truncated text once and discards truncated tool calls (tool call: %s)',
    async (withCall) => {
      const script: Script = [
        sent(),
        { type: 'text_delta', delta: 'partial text' },
        ...(withCall
          ? [
              {
                type: 'toolcall_end',
                call: { toolUseId: '', name: 'read', args: {}, ordinal: 0 },
                via: 'native',
              } as const,
            ]
          : []),
        usage(),
        { type: 'done', reason: 'length' },
      ]
      const { session, log, provider, ui } = await primed([script, textTurn('continued')], readRegistry())
      if (!withCall) {
        expect(await session.runInference()).toEqual({ phase: 'inference' })
        expect(await log.scan({ type: 'x/core/output-continuation', limit: 2 })).toHaveLength(1)
        expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
          'completed',
        )
        expect(await log.scan({ type: 'cost/ledger', limit: 3 })).toHaveLength(2)
        const [first, second] = provider.requests
        if (!first || !second) throw new Error('Missing continuation request')
        expect(second.system).toBe(first.system)
        expect(second.tools).toEqual(first.tools)
        expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages)
        const assistants = (await ui.view()).nodes.filter((node) => node.kind === 'assistant')
        expect(assistants.map((node) => node.text)).toEqual(['partial text', 'continued'])
        for (const node of assistants) {
          expect(node.streaming).toBe(false)
          expect(node.lostChars).toBeUndefined()
        }
        return
      }
      expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
      expect(await log.scan({ type: 'tool/call', limit: 10 })).toHaveLength(0)
      expect(session.op()?.phase).toMatchObject({ kind: 'failure_drain', error: { code: 'OUTPUT_LIMIT' } })
      const notes = (await log.scan({ type: 'user/message', limit: 10 })).filter((e) => e.origin === 'system')
      expect(notes).toHaveLength(1)
      expect(notes[0]?.data).toMatchObject({ kind: 'runtime_context' })
      expect(JSON.stringify(notes[0]?.data)).toContain('build large files incrementally')
      expect((await log.scan({ type: 'assistant/message', limit: 5 }))[0]?.data).toMatchObject({
        stopReason: 'max_tokens',
        content: [{ type: 'text', text: 'partial text' }],
      })
      const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(outcome).toMatchObject({ reason: 'error', error: { code: 'OUTPUT_LIMIT' } })
      expect(provider.calls).toBe(1)
      expect(session.op()).toBeNull()
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'continue in smaller parts' }],
      })
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(provider.calls).toBe(2)
    },
  )

  it.each(['repeated tail', 'full context', 'spent hard cap', 'expired deadline'] as const)(
    'stops a truncated reply with %s',
    async (kind) => {
      const accounting = {
        ...usage(),
        ...(kind === 'full context'
          ? { tokens: { input: 128_000, output: 1, cacheRead: 0, cacheWrite: 0 } }
          : {}),
      } as InferenceEvent
      const script: Script = [
        sent(),
        { type: 'text_delta', delta: kind === 'repeated tail' ? 'repeat'.repeat(1000) : 'partial' },
        accounting,
        { type: 'done', reason: 'length' },
      ]
      const provider = fakeProvider([script])
      let now = 1_757_203_200_000
      if (kind === 'spent hard cap') {
        provider.models = () => [modelRecord('default', 'm')]
        provider.count = async (req) => ({ source: 'provider', tokens: 100, boundHash: req.derivedHash })
        provider.bindPricing = () => 1
      }
      const { session, log } = await openSession({ provider, clock: () => now })
      session.loopEvents.on('after_model_response', () => {
        if (kind === 'expired deadline') now += 60_000
      })
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'hi' }],
        ...(kind === 'spent hard cap' ? { budget: 1, hardBudget: true } : {}),
        ...(kind === 'expired deadline' ? { timeLimitMs: 60_000 } : {}),
      })
      await session.acceptInput()
      expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
      expect(await log.scan({ type: 'x/core/output-continuation', limit: 1 })).toHaveLength(0)
      expect(provider.requests).toHaveLength(1)
    },
  )

  it.each(['off', 'medium'] as const)(
    'recovers the single reasoning-only continuation at %s',
    async (lowest) => {
      const cut: Script = [
        sent(),
        { type: 'thinking_delta', delta: 'unfinished' },
        usage(),
        { type: 'done', reason: 'length' },
      ]
      const first = await primed([cut])
      first.session.preset.model.thinking.primary = 'high'
      expect(await first.session.runInference()).toEqual({ phase: 'inference' })
      await first.log.close()
      const provider = fakeProvider([
        [{ type: 'error', reason: 'error', code: 'TRANSPORT', message: 'fixture', retryable: true }],
        cut,
      ])
      if (lowest === 'medium')
        provider.models = () => [
          {
            ...modelRecord('default', 'm'),
            reasoning: true,
            thinkingLevelMap: { medium: 'medium', high: 'high' },
          },
        ]
      const recovered = await openSession({ storage: first.storage, provider, writerRunId: 'replacement' })
      await recovered.session.resume()
      recovered.session.preset.model.retry.baseDelayMs = 0
      expect(await recovered.session.runInference()).toEqual({ phase: 'inference' })
      expect(await recovered.session.runInference()).toEqual({ phase: 'failure_drain' })
      expect(provider.requests.map((req) => req.sampling?.thinking)).toEqual([lowest, lowest])
      expect(await recovered.log.scan({ type: 'x/core/output-continuation', limit: 2 })).toHaveLength(1)
      expect(await recovered.log.scan({ type: 'assistant/message', limit: 3 })).toHaveLength(2)
      expect(await recovered.log.scan({ type: 'cost/ledger', limit: 3 })).toHaveLength(3)
      expect(recovered.session.pendingEffects()).toEqual([])
      await recovered.log.close()
    },
  )

  it('a tool call decoded from text records a format deviation', async () => {
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'read', args: {}, ordinal: 0 },
        via: 'hermes_tool_call',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const { session, log } = await primed([script], readRegistry())
    await session.runInference()
    expect((await log.scan({ type: 'format/deviation', limit: 5 }))[0]?.data).toMatchObject({
      rule: 'hermes_tool_call',
      parserVersion: '1',
    })
  })

  it('a format deviation also fires the formatDeviation hook, and a failing hook does not stop the ledger row', async () => {
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'read', args: {}, ordinal: 0 },
        via: 'hermes_tool_call',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const { session, log } = await primed([script], readRegistry())
    const seen: unknown[] = []
    session.hooks = {
      ...session.hooks,
      formatDeviation: async (p) => {
        seen.push(p)
        throw new Error('extension exploded')
      },
    }
    await session.runInference()
    expect(seen).toEqual([{ rule: 'hermes_tool_call', model: 'default', sampleHash: expect.any(String) }])
    // The hook threw; the ledger row it sits beside must land anyway.
    expect((await log.scan({ type: 'format/deviation', limit: 5 }))[0]?.data).toMatchObject({
      rule: 'hermes_tool_call',
      parserVersion: '1',
    })
  })

  it('an unparsed deviation feeds back rather than settling the turn', async () => {
    const script: Script = [
      sent(),
      { type: 'text_delta', delta: 'read(a)' },
      { type: 'deviation', rule: 'unparsed', sampleHash: 'c'.repeat(64) },
      usage(),
      { type: 'done', reason: 'stop' },
    ]
    const { session, log } = await primed([script], readRegistry())
    await session.runInference()
    expect(session.op()?.phase).toMatchObject({ kind: 'checkpoint', continuation: 'need_assistant' })
    const notes = (await log.scan({ type: 'user/message', limit: 10 })).filter((e) => e.origin === 'system')
    const note = notes[0]?.data as { content: Array<{ text: string }> } | undefined
    expect(note?.content[0]?.text).toContain('INVALID_TOOL_CALL_FORMAT')
  })

  it('a provider error fires the requestError hook with the real attempt count, before the retry decision', async () => {
    const scripts: Script[] = [
      [sent(), { type: 'error', reason: 'error', code: 'RATE_LIMIT', message: 'slow', retryable: true }],
    ]
    const s = await openSession({ provider: fakeProvider(scripts) })
    await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await s.session.acceptInput()
    const seen: unknown[] = []
    s.session.hooks = {
      ...s.session.hooks,
      requestError: async (p) => {
        seen.push(p)
      },
    }
    expect(await s.session.runInference()).toEqual({ phase: 'inference' })
    expect(seen).toEqual([{ code: 'RATE_LIMIT', message: 'slow', attempt: 0, retryable: true }])
  })

  it('records adapter retries on the original inference for live and historical turn views', async () => {
    const { session, provider } = await primed([textTurn('done')])
    const infer = provider.infer
    const message = JSON.stringify({
      code: '',
      message: 'Rate limit exceeded. '.repeat(10),
      type: 'rate_limit',
    })
    provider.infer = async function* (req, options) {
      for (const attempt of [1, 2]) {
        options.reportRetry?.({
          attempt,
          maxRetries: 5,
          delayMs: attempt * 500,
          code: 'RATE_LIMIT',
          status: 429,
          message,
          requestId: `req_test_${attempt}`,
        })
      }
      yield* infer(req, options)
    }
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    const [turn] = (await session.projectUI()).turns
    assert.isDefined(turn)
    expect(turn.usage.calls).toHaveLength(1)
    expect(turn.modelRetries).toMatchObject([
      {
        effectId: turn.usage.calls[0]?.id,
        outcome: 'ok',
        attempts: [
          { attempt: 1, status: 429, message, requestId: 'req_test_1' },
          { attempt: 2, delayMs: 1000, requestId: 'req_test_2' },
        ],
      },
    ])
    const retry = turn.modelRetries?.[0]
    assert.isDefined(retry)
    const [scheduled] = (await session.projectUI(retry.seq)).turns
    assert.isDefined(scheduled)
    expect(scheduled.modelRetries?.[0]?.attempts).toHaveLength(1)
    expect(scheduled.modelRetries?.[0]?.outcome).toBeUndefined()
  })

  it('retryable error waits and then succeeds; a non-retryable one drains', async () => {
    let now = 1_757_203_200_000
    const scripts: Script[] = [
      [
        sent(),
        {
          type: 'error',
          reason: 'error',
          code: 'RATE_LIMIT',
          message: 'slow',
          retryable: true,
          response: { status: 429, headers: { 'retry-after': '5' }, headerNames: ['retry-after'] },
        },
      ],
      textTurn('ok'),
    ]
    const s = await openSession({ provider: fakeProvider(scripts), clock: () => now })
    await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await s.session.acceptInput()
    expect(await s.session.runInference()).toEqual({ phase: 'inference' })
    expect(s.session.op()?.phase).toMatchObject({
      kind: 'inference',
      gen: { status: 'retry_wait', attempt: 1, code: 'RATE_LIMIT' },
    })
    // The interrupted attempt is still billed, and its effect is settled rather than left pending.
    expect((await s.log.scan({ type: 'cost/ledger', limit: 5 }))[0]?.data).toMatchObject({
      interrupted: true,
      response: { status: 429, headers: { 'retry-after': '5' }, headerNames: ['retry-after'] },
    })
    expect(s.session.pendingEffects()).toEqual([])
    // Not yet due: the segment refuses to spend a second attempt before notBefore.
    expect(await s.session.runInference()).toEqual({ phase: 'inference' })
    expect(await s.log.scan({ type: 'step/start', limit: 5 })).toHaveLength(1)
    now += 5000
    expect(await s.session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(
      (await s.log.scan({ type: 'step/start', limit: 5 })).map((e) => (e.data as { step: number }).step),
    ).toEqual([1, 2])
    const fatal = await primed([
      [sent(), { type: 'error', reason: 'error', code: 'AUTH', message: 'no', retryable: false }],
    ])
    expect(await fatal.session.runInference()).toEqual({ phase: 'failure_drain' })
    expect(fatal.session.op()?.phase).toMatchObject({
      kind: 'failure_drain',
      error: { code: 'AUTH' },
      provenance: { kind: 'inference' },
    })
  })

  it.each([
    { code: 'RATE_LIMIT', hint: 2499, backoff: 1000, wait: 2499 },
    { code: 'RATE_LIMIT', hint: 2500, backoff: 1000, wait: 2500 },
    { code: 'RATE_LIMIT', hint: 2501, backoff: 1000, wait: 2501 },
    { code: 'RATE_LIMIT', hint: 1000, backoff: 2500, wait: 2500 },
    { code: 'RATE_LIMIT', hint: 1000, backoff: 2501, wait: 2501 },
    { code: 'RATE_LIMIT', hint: undefined, backoff: 2501, wait: 2501 },
    { code: 'RATE_LIMIT', hint: 0, backoff: 2501, wait: 2501 },
    { code: 'RATE_LIMIT', hint: -1, backoff: 2501, wait: 2501 },
    { code: 'RATE_LIMIT', hint: 1000.5, backoff: 2501, wait: 2501 },
    { code: 'RATE_LIMIT', hint: 2500.5, backoff: 1000, wait: 2501 },
    { code: 'TRANSPORT', hint: 2501, backoff: 1000, wait: 2501 },
  ] as const)(
    'settles $code with hint $hint ms and backoff $backoff ms independently of a 2500 ms model limit',
    async ({ code, hint, backoff, wait }) => {
      let now = 1_757_203_200_000
      const provider = fakeProvider([
        [
          sent(),
          usage(),
          {
            type: 'error',
            reason: 'error',
            code,
            message: 'busy',
            retryable: true,
            ...(hint === undefined ? {} : { retryAfterMs: hint }),
          },
        ],
        textTurn('retried'),
      ])
      const preset = presetDefaults()
      preset.model.timeoutMs = 2500
      preset.model.retry.baseDelayMs = backoff
      const { session, log } = await openSession({ provider, preset, clock: () => now })
      try {
        await session.enqueue('next-turn', {
          actor,
          content: [{ type: 'text', text: 'go' }],
          ...(wait <= 2500 ? { timeLimitMs: 2501 } : {}),
        })
        await session.acceptInput()
        expect(await session.runInference()).toEqual({ phase: 'inference' })
        const notBefore = now + wait
        expect(session.op()?.phase).toMatchObject({
          kind: 'inference',
          gen: { status: 'retry_wait', attempt: 1, notBefore: new Date(notBefore).toISOString() },
        })
        now = notBefore - 1
        await session.runInference()
        expect(provider.calls).toBe(1)
        now = notBefore
        await session.runInference()
        expect(provider.calls).toBe(2)
        expect(await log.scan({ type: 'cost/ledger', limit: 5 })).toHaveLength(2)
        expect(session.pendingEffects()).toEqual([])
      } finally {
        await session.close()
      }
    },
  )

  it.each(['resume', 'cancel'] as const)(
    'can %s a persisted rate-limit wait after reopening',
    async (mode) => {
      let now = 1_757_203_200_000
      const clock = () => now
      const billed = vi.fn(async () => undefined)
      const seams = fakeSeams({ billing: { record: billed } })
      const first = await openSession({
        provider: fakeProvider([
          [
            sent(),
            usage(),
            {
              type: 'error',
              reason: 'error',
              code: 'RATE_LIMIT',
              message: 'busy',
              retryable: true,
              retryAfterMs: 2500,
            },
          ],
        ]),
        clock,
        seams,
      })
      first.session.preset.model.timeoutMs = 2500
      try {
        await first.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
        await first.session.acceptInput()
        expect(await first.session.runInference()).toEqual({ phase: 'inference' })
      } finally {
        await first.session.close()
      }

      const provider = fakeProvider([textTurn('retried')])
      const { session, log } = await openSession({
        provider,
        storage: first.storage,
        writerRunId: 'replacement',
        clock,
        seams,
      })
      try {
        session.preset.model.timeoutMs = 1000
        await session.resume()
        now += 2499
        await session.step()
        expect(provider.calls).toBe(0)
        if (mode === 'cancel') await session.abort(actor)
        now += 1
        const signal = new AbortController().signal
        expect(await session.run({ until: 'turn-end', signal })).toMatchObject({
          reason: mode === 'resume' ? 'completed' : 'aborted',
        })
        const count = mode === 'resume' ? 1 : 0
        expect(provider.calls).toBe(count)
        expect(billed).toHaveBeenCalledTimes(count + 1)
        expect(await log.scan({ type: 'cost/ledger', limit: 5 })).toHaveLength(count + 1)
        expect(await log.scan({ type: 'effect/settled', limit: 5 })).toHaveLength(count + 1)
        expect(session.pendingEffects()).toEqual([])
      } finally {
        await session.close()
      }
    },
  )

  it.each([
    ['TIMEOUT', false],
    ['TIMEOUT', true],
    ['TRANSPORT', false],
    ['TRANSPORT', true],
    ['EOF', true],
  ] as const)(
    'recovers a mid-stream %s (visible output: %s) with feedback and no replay of partial work',
    async (code, visible) => {
      const partial: Script = [
        sent(),
        { type: 'thinking_delta', delta: 'discard this private reasoning' },
        ...(visible
          ? ([
              { type: 'text_delta', delta: 'unfinished answer' },
              {
                type: 'toolcall_end',
                call: { toolUseId: 'unfinished', name: 'read', args: { path: 'a' }, ordinal: 0 },
                via: 'native',
              },
            ] satisfies Script)
          : []),
      ]
      if (code !== 'EOF')
        partial.push({
          type: 'error',
          reason: 'error',
          code,
          message: code === 'TIMEOUT' ? 'total timeout' : 'status=?',
          retryable: true,
        })
      const { session, provider, log } = await primed([partial, textTurn('recovered')], readRegistry())
      session.preset.model.retry.baseDelayMs = 0
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(provider.requests).toHaveLength(2)
      const retry = JSON.stringify(provider.requests[1]?.messages)
      expect(retry).toContain('interrupted')
      expect(retry).toContain(code === 'EOF' ? 'TRANSPORT' : code)
      expect(retry).not.toContain('discard this private reasoning')
      expect(retry).not.toContain('unfinished answer')
      expect(await log.scan({ type: 'tool/call', limit: 10 })).toEqual([])
      expect((await log.scan({ type: 'assistant/output', limit: 10 })).map((e) => e.data)).toContainEqual(
        expect.objectContaining({ state: 'interrupted' }),
      )
      expect(await log.scan({ type: 'cost/ledger', limit: 10 })).toHaveLength(2)
      expect(session.pendingEffects()).toEqual([])
    },
  )

  it.each([true, false])(
    'tells the retry about a dropped request only when a tool call had begun: %s',
    async (begun) => {
      const { session, provider } = await primed([
        [
          sent(),
          ...(begun ? ([{ type: 'toolcall_delta', delta: '{"pa' }] satisfies Script) : []),
          { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'dropped', retryable: true },
        ],
        textTurn('recovered'),
      ])
      session.preset.model.retry.baseDelayMs = 0
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(provider.requests).toHaveLength(2)
      const retry = JSON.stringify(provider.requests[1]?.messages)
      const note =
        'The previous model request was interrupted (TRANSPORT). Its unfinished response was discarded and its tool calls were not executed.'
      if (begun) expect(retry).toContain(note)
      else expect(retry).not.toContain('interrupted')
      expect(retry).not.toContain('{\\"pa')
    },
  )

  it.each(['RATE_LIMIT', 'TIMEOUT', 'TRANSPORT'] as const)(
    'a retryable %s past maxAttempts drains instead of retrying forever',
    async (code) => {
      const err: Script = [
        sent(),
        { type: 'thinking_delta', delta: 'partial reasoning' },
        { type: 'error', reason: 'error', code, message: 'slow', retryable: true },
      ]
      let now = 1_757_203_200_000
      const provider = fakeProvider([err])
      const s = await openSession({ provider, clock: () => now })
      await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      await s.session.acceptInput()
      // The first request plus five retries; each wait is longer than the backoff before it.
      for (let request = 1; request <= 5; request++) {
        expect(await s.session.runInference()).toEqual({ phase: 'inference' })
        now += 20_000
      }
      expect(await s.session.runInference()).toEqual({ phase: 'failure_drain' })
      expect((await s.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'error',
      )
      expect(provider.requests).toHaveLength(6)
      expect((await s.log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({
        reason: 'error',
        error: { code, message: expect.stringContaining('retries exhausted after 6 attempts') },
      })
      expect(s.session.pendingEffects()).toEqual([])
    },
  )

  it.each(['budget', 'max_steps', 'abort'] as const)(
    'does not dispatch a scheduled retry after %s wins',
    async (stop) => {
      const { session, provider } = await primed([
        [
          sent(),
          { type: 'thinking_delta', delta: 'partial' },
          usage(),
          { type: 'error', reason: 'error', code: 'TIMEOUT', message: 'total timeout', retryable: true },
        ],
        textTurn('must not run'),
      ])
      session.preset.model.retry.baseDelayMs = 0
      expect(await session.runInference()).toEqual({ phase: 'inference' })
      if (stop === 'budget') {
        session.preset.budget.perRequestCap = 0
        session.preset.budget.onExceed = 'deny'
      } else if (stop === 'max_steps') session.preset.budget.maxSteps = 1
      else await session.abort(actor)
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        stop === 'abort' ? 'aborted' : stop,
      )
      expect(provider.requests).toHaveLength(1)
      expect(session.pendingEffects()).toEqual([])
    },
  )

  describe.each(windowErrorRoutes)('%s', (api, cases) => {
    it.each(cases.map(([label, error, overflow, envelope]) => ({ label, error, overflow, envelope })))(
      'handles $label from the SDK during normal inference',
      async ({ error, overflow, envelope }) => {
        const event = await piHttpError(api, error, 400, envelope)
        expect(event).toMatchObject({ code: overflow ? 'OVERFLOW' : 'FORMAT', retryable: false })
        const { session } = await primed([[sent(), event]])
        session.compaction = { shouldCompact: () => false, onOverflow: () => 'compaction' }
        expect(await session.runInference()).toEqual({ phase: overflow ? 'compaction' : 'failure_drain' })
        if (overflow) expect(session.op()?.phase).toMatchObject({ kind: 'compaction', reason: 'overflow' })
        await session.close()
      },
    )
  })

  it('an overflow becomes a compaction only when the port asks for one', async () => {
    const over: Script = [
      sent(),
      { type: 'error', reason: 'error', code: 'OVERFLOW', message: 'too big', retryable: false },
    ]
    const drain = await primed([over])
    expect(await drain.session.runInference()).toEqual({ phase: 'failure_drain' })
    const s = await openSession({ provider: fakeProvider([over]) })
    s.session.compaction = { shouldCompact: () => false, onOverflow: () => 'compaction' }
    await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await s.session.acceptInput()
    expect(await s.session.runInference()).toEqual({ phase: 'compaction' })
    expect(s.session.op()?.phase).toMatchObject({
      kind: 'compaction',
      reason: 'overflow',
      resumeAfter: { kind: 'checkpoint', continuation: 'need_assistant' },
    })

    const disabled = await openSession({ provider: fakeProvider([over]) })
    disabled.session.compaction = {
      runnable: true,
      shouldCompact: () => false,
      onOverflow: () => 'compaction',
    }
    disabled.session.preset.compaction.enabled = false
    await disabled.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await disabled.session.acceptInput()
    expect(await disabled.session.runInference()).toEqual({ phase: 'failure_drain' })
  })

  it('a blocking beforeStep hook ends the turn without spending an inference', async () => {
    const { session, provider, log } = await primed([textTurn('a')])
    session.hooks = { ...session.hooks, beforeStep: async () => ({ block: true, reason: 'nope' }) }
    expect(await session.runInference()).toEqual({ phase: 'terminal', reason: 'blocked' })
    expect(provider.calls).toBe(0)
    expect((await log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({
      reason: 'blocked',
      error: { code: 'HOOK_BLOCKED', message: 'nope' },
    })
  })

  it('ledger failure marks the turn and the next inference ends the turn with error', async () => {
    const seams = fakeSeams({
      billing: {
        record: async () => {
          throw new Error('down')
        },
        projected: async () => ({ credits: 0, creditSource: 'estimated' }),
      },
    })
    const s = await openSession({ provider: fakeProvider([textTurn('a'), textTurn('b')]), seams })
    await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await s.session.acceptInput()
    await s.session.runInference()
    expect(await s.log.scan({ type: 'x/core/seam-failed', limit: 5 })).toHaveLength(1)
    expect(await s.session.runInference()).toEqual({ phase: 'terminal', reason: 'error' })
    expect((await s.log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({
      reason: 'error',
      error: { code: 'LEDGER_FAILED' },
    })
  })

  it('C-17: a rebuilt conversation puts the tool use back beside the assistant message that asked for it', async () => {
    const { session, provider } = await primed(
      [toolTurn('read', { path: 'a' }), textTurn('done')],
      readRegistry(),
    )
    await session.runInference()
    const call = session.op() as unknown as { phase: { batch: { calls: Array<{ toolUseId: string }> } } }
    const toolUseId = call.phase.batch.calls[0]?.toolUseId as string
    // Stand in for the tools phase: the result and the step's close, written the way it writes them.
    await session.append([
      {
        type: 'tool/result',
        origin: 'tool:read',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: {
          toolUseId,
          content: [{ type: 'text', text: 'file body' }],
          isError: false,
          enforcement: { level: 'full', scope: [] },
          authz: { decisionId: 'n/a' },
        },
      },
      {
        type: 'step/end',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { turn: 1, step: 1 },
      },
    ])
    await session.transition([], {
      ...(session.op() as NonNullable<ReturnType<typeof session.op>>),
      phase: { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: 4 },
    })
    await session.runInference()
    const second = provider.requests[1] as RequestBody
    const assistant = second.messages.find((m) => m.role === 'assistant')
    expect(assistant).toMatchObject({ toolCalls: [{ toolUseId, name: 'read', args: { path: 'a' } }] })
    // And the result that follows names the same call, so nothing appears out of nowhere.
    expect(second.messages.find((m) => m.role === 'tool_result')).toMatchObject({ toolUseId })
  })

  it('C-21: a turn rehydrated after a kill re-derives the same request rather than a new nonce', async () => {
    const { session, log } = await primed([textTurn('a'), textTurn('b')])
    await session.runInference()
    const before = (await log.scan({ type: 'request/header', limit: 5 }))[0]?.data as RequestHeaderData
    const nonce = session.turn?.nonce
    expect(before.envelopeNonce).toBe(nonce)
    // Simulate the kill: the ledger survives, the in-memory turn does not.
    const op = session.op() as NonNullable<ReturnType<typeof session.op>>
    const readTurn = () => session.turn
    session.turn = null
    await session.rehydrateTurn(op)
    const rebuilt = readTurn() as NonNullable<ReturnType<typeof readTurn>>
    expect(rebuilt.nonce).toBe(nonce)
    expect(rebuilt.lastHeader).toMatchObject({ derived_hash: before.derived_hash })
    expect(rebuilt.lastHeaderSeq).toBe((await log.scan({ type: 'request/header', limit: 5 }))[0]?.seq)
  })
})

describe('Inference segment (fix round 1)', () => {
  it('streams reasoning as its own preview stream, in the order the deltas arrived', async () => {
    const script: Script = [
      sent(),
      { type: 'thinking_delta', delta: 'let me think' },
      { type: 'text_delta', delta: 'the answer' },
      usage(),
      { type: 'done', reason: 'stop' },
    ]
    const { session, log } = await primed([script])
    const seen: Array<{ stream: string; delta: string }> = []
    session.onPreview((p) => seen.push({ stream: p.stream, delta: p.delta }))
    await session.runInference()
    expect(seen.map((p) => p.stream)).toEqual(['thinking', 'text'])
    expect(seen.map((p) => p.delta)).toEqual(['let me think', 'the answer'])
    // The ledger only marks that output started; the text itself is never a row.
    const outputs = (await log.scan({ type: 'assistant/output', limit: 10 })).map((e) => e.data)
    expect(outputs).toEqual([expect.objectContaining({ state: 'started', chars: { text: 0, thinking: 12 } })])
    // The message still carries both blocks, so nothing moved out of the settled row.
    const msg = (await log.scan({ type: 'assistant/message', limit: 5 }))[0]?.data as {
      content: Array<{ type: string }>
    }
    expect(msg.content.map((b) => b.type)).toEqual(['thinking', 'text'])
  })

  it('stores the thinking signature on the assistant message', async () => {
    const run = async (signature?: string) => {
      const { session, log } = await primed([
        [
          sent(),
          { type: 'thinking_delta', delta: 'let me think' },
          { type: 'text_delta', delta: 'the answer' },
          usage(),
          { type: 'done', reason: 'stop', ...(signature ? { thinkingSignature: signature } : {}) },
        ],
      ])
      await session.runInference()
      return (await log.scan({ type: 'assistant/message', limit: 5 }))[0]?.data as {
        content: Array<Record<string, unknown>>
      }
    }
    expect((await run('reasoning_content')).content).toEqual([
      { type: 'thinking', text: 'let me think', signature: 'reasoning_content' },
      { type: 'text', text: 'the answer' },
    ])
    const bare = (await run()).content
    expect(bare[0]).toEqual({ type: 'thinking', text: 'let me think' })
    expect('signature' in (bare[0] ?? {})).toBe(false)
  })

  it('replays a signed tool turn without visible reasoning after reopening the ledger', async () => {
    const call = toolTurn('read', { path: 'a' })
    call[call.length - 1] = { type: 'done', reason: 'toolUse', thinkingSignature: 'opaque-tool-signature' }
    const first = await primed([call], readRegistry())
    await first.session.runInference()
    await first.log.close()
    const provider = fakeProvider([textTurn('done')])
    const reopened = await openSession({
      storage: first.storage,
      registry: readRegistry(),
      provider,
      writerRunId: 'replacement',
    })
    await reopened.session.resume()
    await reopened.session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(provider.requests[0]?.messages.find((m) => m.role === 'assistant')).toMatchObject({
      content: [{ type: 'thinking', text: '', signature: 'opaque-tool-signature' }],
      toolCalls: [{ name: 'read', args: { path: 'a' } }],
    })
    await reopened.session.close()
  })

  // The history goes out labelled with the request's own model, so the wire library cannot tell one
  // model's reasoning from another's. Core sends a stored signature back only to the route and model
  // that produced it, as the receipt of that message's own request recorded them.
  it('sends a stored signature back only to the model that produced it', async () => {
    const signed = (text: string): Script => [
      sent(),
      { type: 'thinking_delta', delta: `why ${text}` },
      { type: 'text_delta', delta: text },
      usage(),
      { type: 'done', reason: 'stop', thinkingSignature: 'reasoning_content' },
    ]
    const record = (route: string, id: string): ModelRecord => ({
      id,
      name: id,
      api: 'openai-completions',
      route,
      baseUrl: 'https://example.invalid/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
      toolCallFormats: ['native'],
      thinkingReplay: 'native',
      contract_id: null,
    })
    const provider = fakeProvider([signed('one'), signed('two'), signed('three'), signed('four')])
    Object.assign(provider, { models: () => [record('default', 'model-a'), record('alt', 'model-b')] })
    const { session } = await openSession({ provider })
    const turn = async (text: string) => {
      await session.enqueue('next-turn', { content: [{ type: 'text', text }], actor })
      const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(outcome.reason).toBe('completed')
    }
    const replayed = (i: number) =>
      provider.requests[i]?.messages
        .filter((m) => m.role === 'assistant')
        .map((m) => m.content.find((c) => c.type === 'thinking'))
    await turn('a')
    await turn('b')
    // The same model: its earlier answer goes back with its signature.
    expect(provider.requests[1]?.model).toBe('model-a')
    expect(replayed(1)).toEqual([{ type: 'thinking', text: 'why one', signature: 'reasoning_content' }])
    await session.setModel({ slot: 'primary', route: 'alt', model: 'model-b' })
    await turn('c')
    await turn('d')
    // After the switch, what model-a wrote goes back without its signature, model-b's own keeps it.
    expect(provider.requests[3]).toMatchObject({ route: 'alt', model: 'model-b' })
    expect(replayed(3)).toEqual([
      { type: 'thinking', text: 'why one' },
      { type: 'thinking', text: 'why two' },
      { type: 'thinking', text: 'why three', signature: 'reasoning_content' },
    ])
  })

  it('uses the prepared media-aware estimate when a visible image response is interrupted before usage', async () => {
    const { estimateRequestTokens } = await import('@agnes/extension-api/host')
    const run = async (counted?: number) => {
      const provider = fakeProvider([
        toolTurn('computer_use', {}),
        [
          sent(),
          { type: 'text_delta', delta: 'partial' },
          { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'closed', retryable: false },
        ],
      ])
      Object.assign(provider, {
        models: () => [primaryModel(['text', 'image'])],
        ...(counted !== undefined
          ? {
              count: async (wire: { derivedHash: string }) => ({
                source: 'provider' as const,
                tokens: counted,
                boundHash: wire.derivedHash,
              }),
            }
          : {}),
      })
      const { session, log } = await openSession({
        provider,
        registry: mediaRegistry(),
        requestMedia: mediaRuntime,
        imageInputTokenFallback: ({ imageCount }) => ({ tokens: 123456, imageCount }),
        hostToolDispatch: {
          dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
        },
      })
      try {
        await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
        await session.acceptInput()
        await session.runInference()
        await session.runToolsPhase()
        await session.runInference()
        const [cost] = await log.scan({ type: 'cost/ledger', order: 'desc', limit: 1 })
        return { cost: cost?.data, wire: provider.requests.at(-1)! }
      } finally {
        await session.close()
      }
    }
    const uncounted = await run()
    expect(uncounted.cost).toMatchObject({
      interrupted: true,
      tokens: { input: estimateRequestTokens(uncounted.wire) },
    })
    const counted = await run(12345)
    expect(counted.cost).toMatchObject({ interrupted: true, tokens: { input: 12345 } })
  })

  it('an interrupted spend is told to the ledger seam, so a failing ledger can still fail closed', async () => {
    const failing: Script[] = [
      [
        sent(),
        { type: 'text_delta', delta: 'half an ' },
        usage(),
        {
          type: 'error',
          reason: 'error',
          code: 'TRANSPORT',
          message: 'socket died',
          retryable: false,
        },
      ],
    ]
    const rows: Array<{ interrupted?: boolean }> = []
    const s = await openSession({
      provider: fakeProvider(failing),
      seams: fakeSeams({
        billing: {
          record: async (row) => {
            rows.push(row)
            throw new Error('ledger down')
          },
        },
      }),
    })
    await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await s.session.acceptInput()
    expect(await s.session.runInference()).toEqual({ phase: 'failure_drain' })
    // The seam heard about the spend that was interrupted, and its refusal was recorded.
    expect(rows).toHaveLength(1)
    expect(rows[0]?.interrupted).toBe(true)
    expect(s.session.turn?.ledgerFailed).toBe(true)
    expect((await s.log.scan({ type: 'x/core/seam-failed', limit: 5 }))[0]?.data).toMatchObject({
      seam: 'billing',
      op: 'record',
    })
  })

  it('run() gets through a retry backoff instead of spinning to the bound', async () => {
    const retryable: Script = [
      sent(),
      { type: 'error', reason: 'error', code: 'RATE_LIMIT', message: 'slow down', retryable: true },
    ]
    // A clock that actually moves: the backoff is a wall-clock deadline, and a frozen clock never
    // reaches it however many times the timer fires.
    let now = 1_757_203_200_000
    const { session, log } = await openSession({
      provider: fakeProvider([retryable, textTurn('second time lucky')]),
      timers: immediateTimers,
      clock: () => (now += 400),
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(out.reason).toBe('completed')
    // Two attempts, one turn, and no invariant row: the loop waited rather than burning its bound.
    expect(await log.scan({ type: 'step/start', limit: 10 })).toHaveLength(2)
    expect(await log.scan({ type: 'x/core/invariant', limit: 5 })).toHaveLength(0)
  })

  it('a wire tool call carries the ordinal its id was minted from, not an array index', async () => {
    const { session, provider } = await primed(
      [toolTurn('read', { path: 'a' }), toolTurn('read', { path: 'b' }), textTurn('done')],
      readRegistry(),
    )
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    // The third request shows both assistant turns, each with the call it made.
    const last = provider.requests.at(-1) as RequestBody
    const calls = last.messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []) : []))
    expect(calls).toHaveLength(2)
    expect(calls.map((c) => c.ordinal)).toEqual([0, 1])
    // The ordinal agrees with the one embedded in the id, which is what the pairing is read from.
    for (const c of calls) expect(c.toolUseId).toContain(`t${c.ordinal}`)
  })
})

describe('surfaceToolCalls owner attribution (C-17 producer)', () => {
  it('reads the owning assistant off the ledger, so a masked message drops its calls', async () => {
    const { session } = await primed(
      [toolTurn('read', { path: 'a' }), toolTurn('read', { path: 'b' }), textTurn('done')],
      readRegistry(),
    )
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const assistants = session.surface().filter((n) => n.kind === 'assistant')
    expect(assistants.length).toBeGreaterThanOrEqual(2)
    const middle = assistants[1]?.seq
    const all = session.surface()
    // A summary masking the middle assistant message. Its call has no landing site any more; the
    // producer must drop it rather than hand it to the survivor before it, which is the earlier
    // assistant message that asked for something else entirely.
    session.surface = () => all.filter((n) => n.seq !== middle)
    const calls = [...(await surfaceToolCalls(session))]
    expect(calls.map((c) => c.assistantSeq)).not.toContain(middle)
    expect(calls.every((c) => c.assistantSeq === assistants[0]?.seq)).toBe(true)
    expect(calls).toHaveLength(1)
    // The one that survives is the one the surviving message actually asked for.
    expect(calls[0]?.args).toEqual({ path: 'a' })
  })
})

describe('nested tool calls stay out of the model context', () => {
  const outerTool = (): ToolDef =>
    ({
      name: 'outer',
      description: 'outer',
      parameters: Type.Object({}),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe' as const,
        costHint: undefined,
        deferLoading: undefined,
        requiresApproval: undefined,
      },
      execute: async (
        _args: unknown,
        ctx: { tools: { invoke(name: string, args: unknown): Promise<unknown> } },
      ) => {
        await ctx.tools.invoke('read', { path: 'inner' })
        return { content: [{ type: 'text' as const, text: 'outer done' }] }
      },
    }) as never

  it('surfaceToolCalls skips nested calls', async () => {
    const registry = readRegistry()
    registry.add(outerTool(), { source: 's', trust: 'builtin' })
    const { session, log } = await primed([toolTurn('outer', {}), textTurn('done')], registry)
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const rows = await log.scan({ type: 'tool/call', limit: 10 })
    // The nested call is a real ledger row; it is the surface that must not carry it.
    expect(rows.map((r) => (r.data as { depth?: number }).depth ?? 0).sort()).toEqual([0, 1])
    const calls = [...(await surfaceToolCalls(session))]
    expect(calls.map((c) => c.name)).toEqual(['outer'])
  })

  it('hookSurface omits nested results', async () => {
    const registry = readRegistry()
    registry.add(outerTool(), { source: 's', trust: 'builtin' })
    const { session, log } = await primed([toolTurn('outer', {}), textTurn('done')], registry)
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const results = await log.scan({ type: 'tool/result', limit: 10 })
    expect(results).toHaveLength(2)
    const surface = session.surface()
    expect(surface.filter((n) => n.kind === 'tool_result')).toHaveLength(1)
    const listed = hookSurface(surface, new Map()).map((n) => n.seq)
    for (const r of results.slice(0, -1)) expect(listed).not.toContain(r.seq)
  })
})

describe('allowed-session grants (F17)', () => {
  it('an allowed-session grant outlives the turn it was given in', async () => {
    let asks = 0
    const seams = fakeSeams({
      approval: {
        ask: async () => {
          asks++
          return { verdict: 'allowed-session' as const, answeredBy: actor }
        },
      },
    })
    const registry = new ToolRegistry()
    registry.add(shellTool(), { source: 's', trust: 'builtin' })
    const { session } = await openSession({
      provider: fakeProvider([
        toolTurn('shell', { command: 'ls' }),
        textTurn('one'),
        toolTurn('shell', { command: 'ls' }),
        textTurn('two'),
      ]),
      registry,
      seams,
    })
    const sig = new AbortController().signal
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'a' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig })).reason).toBe('completed')
    expect(asks).toBe(1)
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'b' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig })).reason).toBe('completed')
    // A second turn asking the same question again would make it an allowed-turn grant.
    expect(asks).toBe(1)
  })
})

/**
 * A model record as the sealed registry publishes it. Only `route`, `id` and `slot` are read here;
 * the rest is filled so the shape is a real record rather than a cast over three fields.
 */
const modelRecord = (route: string, id: string, slot?: NonNullable<ModelRecord['slot']>): ModelRecord => ({
  id,
  name: id,
  api: 'openai-completions',
  route,
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 4096,
  maxTokens: 1024,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
  ...(slot ? { slot } : {}),
})

/** `fakeProvider`, plus the registry a real provider publishes. */
const providerWithModels = (scripts: Script[], models: ModelRecord[]) => {
  const p = fakeProvider(scripts)
  return Object.assign(p, { models: () => models })
}

const routedSession = async (
  scripts: Script[],
  models: ModelRecord[],
  over: { route?: string; id?: Record<string, string> } = {},
) => {
  const provider = providerWithModels(scripts, models)
  const preset = presetDefaults()
  preset.model.route = { primary: over.route ?? 'ds' }
  if (over.id) preset.model.id = over.id
  const s = await openSession({ provider, preset })
  await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
  await s.session.acceptInput()
  return { ...s, provider }
}

describe('the model id is not the route name (C-23)', () => {
  it('asks the route for the model id that route publishes, on the wire and in the header', async () => {
    const { session, log, provider } = await routedSession(
      [textTurn('ok')],
      [modelRecord('ds', 'deepseek-v3.1')],
    )
    await session.runInference()
    // The two are asserted together on purpose: equal values would let a regression that reuses the
    // route name pass, and a route name of `deepseek-v3.1` is not even expressible in a declared
    // route table (`^[a-z0-9][a-z0-9-]{0,63}$` admits no `.`).
    expect(provider.requests[0]).toMatchObject({ slot: 'primary', route: 'ds', model: 'deepseek-v3.1' })
    const header = (await log.scan({ type: 'request/header', limit: 5 }))[0]
    expect(header?.data).toMatchObject({ model: 'deepseek-v3.1' })
    // The spend is attributed to the model that was billed, not to the endpoint it went through.
    expect((await log.scan({ type: 'cost/ledger', limit: 5 }))[0]?.data).toMatchObject({
      model: 'deepseek-v3.1',
    })
  })

  it("takes the preset's pinned id over the registry, including one no route name could spell", async () => {
    const { session, provider } = await routedSession(
      [textTurn('ok')],
      [modelRecord('ds', 'deepseek-v3.1')],
      {
        id: { primary: 'anthropic/claude-3.5' },
      },
    )
    await session.runInference()
    expect(provider.requests[0]).toMatchObject({
      slot: 'primary',
      route: 'ds',
      model: 'anthropic/claude-3.5',
    })
  })

  it('prefers the record the route declares for this slot over the route’s first', async () => {
    const { session, provider } = await routedSession(
      [textTurn('ok')],
      [modelRecord('ds', 'ds-reasoner', 'verifier'), modelRecord('ds', 'ds-primary', 'primary')],
    )
    await session.runInference()
    expect(provider.requests[0]?.model).toBe('ds-primary')
  })

  it('falls back to the route name only when nothing names a model', async () => {
    const { session, provider } = await routedSession([textTurn('ok')], [])
    await session.runInference()
    expect(provider.requests[0]?.model).toBe('ds')
  })
})

describe('the request precedes what it produced (C-24)', () => {
  it('appends request/header before the first assistant/output, on a text turn and a tool turn', async () => {
    for (const script of [textTurn('hello world'), toolTurn('read', { path: 'a' })]) {
      const { session, log } = await primed([script], readRegistry())
      await session.runInference()
      const header = (await log.scan({ type: 'request/header', limit: 5 }))[0]
      const outputs = await log.scan({ type: 'assistant/output', limit: 5 })
      const message = (await log.scan({ type: 'assistant/message', limit: 5 }))[0]
      expect(header).toBeDefined()
      for (const c of outputs) expect(header?.seq).toBeLessThan(c.seq)
      expect(header?.seq).toBeLessThan(message?.seq ?? 0)
    }
  })

  it('writes the header once per turn even though two rows now try to', async () => {
    const { session, log } = await primed([textTurn('hello world')])
    await session.runInference()
    expect((await log.scan({ type: 'request/header', limit: 20 })).length).toBe(1)
  })

  it.each(['healthy', 'response', 'long-message', 'invalid-usage', 'renew', 'commit', 'refusal'] as const)(
    'preserves the step error and settles inference atomically with a %s writer',
    async (fault) => {
      const evidence: unknown[] = []
      const billing: unknown[] = []
      const script = textTurn('partial private-content-canary')
      const provider = fakeProvider([
        fault === 'invalid-usage'
          ? script.map((event) => (event.type === 'usage' ? { ...event, credits: -1 } : event))
          : script,
      ])
      const preset = presetDefaults()
      preset.treeBudgetCredits = 10
      const { gatedFake, offlineBounds, offlinePricing } = await import('./helpers/fake-provider.js')
      const { record: budgetModel } = await import('./helpers/side-call-session.js')
      provider.models = () => [budgetModel()]
      provider.localBounds = offlineBounds
      provider.catalogPricing = offlinePricing(provider)
      gatedFake(provider)
      const { session, log, storage } = await openSession({
        provider,
        preset,
        onRunFailure: (failure) => evidence.push(failure),
        seams: fakeSeams({
          billing: {
            record: async (row) => {
              billing.push(row)
            },
          },
        }),
      })
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      const original = new CoreError(
        'E_REQUEST_FROZEN',
        fault === 'long-message' ? 'x'.repeat(6000) : 'private-error-canary',
      )
      if (fault === 'response') {
        const ev = session.ev.bind(session)
        vi.spyOn(session, 'ev').mockImplementation((type, data, meta) => {
          if (type === 'assistant/message') throw original
          return ev(type, data, meta)
        })
      }
      const transition = session.transition.bind(session)
      vi.spyOn(session, 'transition').mockImplementation(async (rows, next, opts) => {
        if (
          fault !== 'invalid-usage' &&
          Array.isArray(rows) &&
          rows.some((row) => row.type === 'assistant/message')
        ) {
          if (fault === 'renew') {
            vi.spyOn(storage, 'renew').mockRejectedValue(new CoreError('E_WRITER_LEASE', 'private-renew'))
            await log.claimLease().catch(() => undefined)
          }
          throw original
        }
        return transition(rows, next, opts)
      })
      const committed: string[][] = []
      const commit = storage.commit.bind(storage)
      vi.spyOn(storage, 'commit').mockImplementation(async (key, tx) => {
        if (tx.events.some((row) => row.type === 'turn/end') && (fault === 'commit' || fault === 'refusal'))
          throw new CoreError(fault === 'refusal' ? 'E_CAS' : 'E_STORAGE_FAULT', 'private-commit')
        const result = await commit(key, tx)
        committed.push(tx.events.map((row) => row.type))
        return result
      })
      const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(out).toMatchObject({
        reason: 'error',
        error:
          fault === 'invalid-usage'
            ? { code: 'E_ENVELOPE' }
            : { code: original.code, message: original.message },
      })
      expect(provider.calls).toBe(1)
      expect(JSON.stringify(evidence)).not.toMatch(/private-/)
      if (
        fault === 'healthy' ||
        fault === 'response' ||
        fault === 'long-message' ||
        fault === 'invalid-usage'
      ) {
        expect(out.error).not.toHaveProperty('closeError')
        const ends = await log.scan({ type: 'turn/end', limit: 10 })
        expect(ends).toHaveLength(1)
        expect(ends[0]?.data).toMatchObject({
          reason: 'error',
          error: { code: fault === 'invalid-usage' ? 'E_ENVELOPE' : original.code },
        })
        if (fault === 'long-message')
          expect(
            (ends[0]?.data as { error?: { message?: string } } | undefined)?.error?.message,
          ).toHaveLength(4096)
        expect(committed.at(-1)).toEqual(
          expect.arrayContaining(['cost/ledger', 'effect/settled', 'step/end', 'turn/end']),
        )
        expect(session.op()).toBeNull()
        expect(billing).toHaveLength(1)
        const cost = (await log.scan({ type: 'cost/ledger', limit: 10 }))[0]?.data
        const [start] = await log.scan({ type: 'turn/start', limit: 1 })
        if (fault === 'invalid-usage') {
          expect(cost).toMatchObject({ interrupted: true, tokens: { input: 0 } })
          expect(cost).not.toHaveProperty('credits')
          expect(await storage.projectTree(`${session.key}:main:${start?.seq}`)).toMatchObject({
            unknownHeld: true,
          })
        } else {
          expect(cost).toMatchObject({
            tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
            credits: 1,
          })
          expect(billing[0]).toMatchObject({ tokens: { input: 10, output: 5 }, credits: 1 })
          expect(await storage.projectTree(`${session.key}:main:${start?.seq}`)).toMatchObject({
            settledMicro: 1_000_000n,
            heldMicro: 0n,
            unknownHeld: false,
          })
        }
      } else {
        expect(out.error?.closeError?.code).toBe(fault === 'refusal' ? 'E_CAS' : 'E_STORAGE_FAULT')
        expect(await storage.scan(session.key, { type: 'turn/end', limit: 10 })).toHaveLength(0)
        expect(evidence).toEqual([
          expect.objectContaining({
            code: original.code,
            phase: 'inference',
            lastSeq: log.lastSeq,
            ...(fault === 'refusal'
              ? {}
              : { fault: { reason: fault, code: fault === 'renew' ? 'E_WRITER_LEASE' : 'E_STORAGE_FAULT' } }),
          }),
        ])
        expect(log.faulted).toBe(fault !== 'refusal')
        if (log.faulted)
          await expect(
            session.append([session.ev('x/test/no-bypass', {}, { ignorable: true })]),
          ).rejects.toMatchObject({ code: 'E_STORAGE_FAULT' })
      }
      vi.mocked(storage.commit).mockRestore()
      if (fault === 'renew') vi.mocked(storage.renew).mockRestore()
      await log.close()
      const reopenedProvider = fakeProvider([])
      const reopened = await openSession({ storage, provider: reopenedProvider, writerRunId: 'reopened' })
      await reopened.session.resume({ mode: 'close' })
      const settledSeq = reopened.log.lastSeq
      expect(await reopened.session.resume({ mode: 'close' })).toEqual({ state: 'idle', actions: [] })
      expect(reopened.log.lastSeq).toBe(settledSeq)
      expect(await reopened.log.scan({ type: 'cost/ledger', limit: 10 })).toHaveLength(1)
      expect(await reopened.log.scan({ type: 'effect/settled', limit: 10 })).toHaveLength(1)
      expect(await reopened.log.scan({ type: 'turn/end', limit: 10 })).toHaveLength(1)
      expect(reopened.session.pendingEffects()).toEqual([])
      await reopened.session.exportRlaf()
      expect(reopenedProvider.calls).toBe(0)
      await reopened.log.close()
    },
  )

  it('durably appends the header before invoking a provider that throws before sending', async () => {
    let headerCommitted = false
    let headerSeenAtCall = false
    const provider: Provider = {
      models: () => [],
      infer() {
        headerSeenAtCall = headerCommitted
        throw new Error('failed before send')
      },
    }
    const preset = presetDefaults()
    preset.model.retry = { maxAttempts: 1, baseDelayMs: 1 }
    const { session, log } = await openSession({ provider, preset })
    const unobserve = log.observeCommitted(['request/header'], () => {
      headerCommitted = true
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.acceptInput()

    expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
    expect(headerSeenAtCall).toBe(true)
    expect(await log.scan({ type: 'request/header', limit: 5 })).toHaveLength(1)
    expect(await log.scan({ type: 'request/sent', limit: 5 })).toHaveLength(0)
    expect(await log.scan({ type: 'assistant/output', limit: 5 })).toHaveLength(0)
    unobserve()
  })

  it('records the provider stamp separately and before the first output', async () => {
    const script = textTurn('hello')
    const reported = script[0]
    if (reported?.type !== 'sent') throw new Error('fixture must start with sent')
    const { session, log } = await primed([script])
    await session.runInference()

    const header = (await log.scan({ type: 'request/header', limit: 5 }))[0]
    const receipt = (await log.scan({ type: 'request/sent', limit: 5 }))[0]
    const output = (await log.scan({ type: 'assistant/output', limit: 5 }))[0]
    expect(receipt?.data).toMatchObject({
      ...reported.stamp,
      derived_hash: (header?.data as RequestHeaderData | undefined)?.derived_hash,
      tool_schema_hash: (header?.data as RequestHeaderData | undefined)?.tool_schema_hash,
      model: { route: 'default', id: 'default' },
    })
    expect(header?.data).not.toHaveProperty('sent_hash')
    expect(header?.data).not.toHaveProperty('transforms')
    const intent = (await log.scan({ type: 'effect/intent', limit: 5 }))[0]
    expect(receipt?.sourceEventSeqs).toEqual([header?.seq, intent?.seq])
    expect(header?.seq).toBeLessThan(intent?.seq ?? 0)
    expect(intent?.seq).toBeLessThan(receipt?.seq ?? 0)
    expect(receipt?.seq).toBeLessThan(output?.seq ?? 0)
  })

  it('fails closed when a delta arrives before sent and writes neither receipt nor output', async () => {
    const malformed: InferenceEvent[] = [
      { type: 'text_delta', delta: 'must not escape' },
      sent(),
      usage(),
      { type: 'done', reason: 'stop' },
    ]
    const preset = presetDefaults()
    preset.model.retry = { maxAttempts: 1, baseDelayMs: 1 }
    const { session, log } = await openSession({ provider: fakeProvider([malformed]), preset })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.acceptInput()

    expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
    expect(await log.scan({ type: 'request/header', limit: 5 })).toHaveLength(1)
    expect(await log.scan({ type: 'request/sent', limit: 5 })).toHaveLength(0)
    expect(await log.scan({ type: 'assistant/output', limit: 5 })).toHaveLength(0)
  })

  it('fails closed on duplicate sent and persists at most one receipt for the dispatch', async () => {
    const malformed: InferenceEvent[] = [
      sent(),
      sent('duplicate'),
      { type: 'text_delta', delta: 'must not escape' },
      usage(),
      { type: 'done', reason: 'stop' },
    ]
    const preset = presetDefaults()
    preset.model.retry = { maxAttempts: 1, baseDelayMs: 1 }
    const { session, log } = await openSession({ provider: fakeProvider([malformed]), preset })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.acceptInput()

    expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
    expect(await log.scan({ type: 'request/sent', limit: 5 })).toHaveLength(1)
    expect(await log.scan({ type: 'assistant/output', limit: 5 })).toHaveLength(0)
  })

  it.each([
    ['empty stream', []],
    ['terminal event without sent', [{ type: 'done', reason: 'stop' }]],
  ] satisfies Array<[string, InferenceEvent[]]>)('fails closed on %s', async (_name, script) => {
    const preset = presetDefaults()
    preset.model.retry = { maxAttempts: 1, baseDelayMs: 1 }
    const { session, log } = await openSession({ provider: fakeProvider([script]), preset })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.acceptInput()

    expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
    expect(await log.scan({ type: 'request/header', limit: 5 })).toHaveLength(1)
    expect(await log.scan({ type: 'request/sent', limit: 5 })).toHaveLength(0)
    expect(await log.scan({ type: 'assistant/output', limit: 5 })).toHaveLength(0)
  })

  it('keeps a terminal pre-send provider error compatible without fabricating request/sent', async () => {
    const terminal: InferenceEvent = {
      type: 'error',
      reason: 'error',
      code: 'AUTH',
      message: 'credential unavailable',
      retryable: false,
    }
    const { session, log } = await primed([[terminal]])
    expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
    expect(await log.scan({ type: 'request/header', limit: 5 })).toHaveLength(1)
    expect(await log.scan({ type: 'request/sent', limit: 5 })).toHaveLength(0)
  })

  it.each([
    'derived_hash',
    'tool_schema_hash',
    'parser_version',
    'contract_id',
    'model.id',
    'model.route',
  ] as const)('fails closed before receipt/output when sent stamp %s drifts', async (field) => {
    const provider: Provider = {
      models: () => [],
      async *infer(req) {
        const bad = structuredClone(sentFor(req))
        if (field === 'model.id') bad.stamp.model.id = 'wrong-model'
        else if (field === 'model.route') bad.stamp.model.route = 'wrong-route'
        else if (field === 'contract_id') bad.stamp.contract_id = 'wrong-contract'
        else if (field === 'parser_version') bad.stamp.parser_version = 'wrong-parser'
        else bad.stamp[field] = 'c'.repeat(64)
        yield bad
        yield { type: 'text_delta', delta: 'must not escape' }
        yield usage()
        yield { type: 'done', reason: 'stop' }
      },
    }
    const preset = presetDefaults()
    preset.model.retry = { maxAttempts: 1, baseDelayMs: 1 }
    const { session, log } = await openSession({ provider, preset })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.acceptInput()

    expect(await session.runInference()).toEqual({ phase: 'failure_drain' })
    expect(session.op()?.phase).toMatchObject({
      kind: 'failure_drain',
      error: { code: 'CONTRACT_MISMATCH' },
    })
    expect(await log.scan({ type: 'request/sent', limit: 5 })).toHaveLength(0)
    expect(await log.scan({ type: 'assistant/output', limit: 5 })).toHaveLength(0)
  })

  it('does not compare provider contract-prefix hash with the header system-prefix hash', async () => {
    const provider: Provider = {
      models: () => [],
      async *infer(req) {
        const reported = structuredClone(sentFor(req))
        reported.stamp.prompt_prefix_hash = 'd'.repeat(64)
        yield reported
        yield { type: 'text_delta', delta: 'ok' }
        yield usage()
        yield { type: 'done', reason: 'stop' }
      },
    }
    const { session, log } = await openSession({ provider })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.acceptInput()

    expect(await session.runInference()).toEqual({ phase: 'checkpoint' })
    expect(await log.scan({ type: 'request/sent', limit: 5 })).toHaveLength(1)
    expect(await log.scan({ type: 'assistant/output', limit: 5 })).toHaveLength(1)
  })
})

describe('no empty text block leaves the harness (C-25)', () => {
  it('omits the text block when the model streamed no prose before its tool call', async () => {
    const { session, log } = await primed([toolTurn('read', { path: 'a' })], readRegistry())
    await session.runInference()
    const msg = (await log.scan({ type: 'assistant/message', limit: 5 }))[0]
    expect(msg?.data).toMatchObject({ content: [], stopReason: 'tool_use' })
    // Stated as the property rather than as the shape: any block with empty text is the defect,
    // whatever else the content grows to carry.
    const content = (msg?.data as { content?: Array<{ type: string; text: string }> })?.content ?? []
    expect(content.filter((b) => b.text === '')).toEqual([])
  })

  it('still carries the text the model did produce', async () => {
    const { session, log } = await primed([textTurn('hello world')])
    await session.runInference()
    expect((await log.scan({ type: 'assistant/message', limit: 5 }))[0]?.data).toMatchObject({
      content: [{ type: 'text', text: 'hello world' }],
    })
  })
})

it('persists reported request timing and restores the same usage details in UI projection', async () => {
  const { session, log } = await primed([
    [
      sent(),
      { type: 'text_delta', delta: 'ok' },
      {
        type: 'usage',
        tokens: { input: 10, output: 5, cacheRead: 20, cacheWrite: 0, reasoning: 2 },
        credits: 1,
        creditSource: 'estimated',
        timing: { ttftMs: 120, durationMs: 450, firstOutputMs: 150 },
        billing: { usdMicros: 250, source: 'estimated', subscription: false },
        response: { status: 200, id: 'resp-1', model: 'served-model', headerNames: ['x-litellm-call-id'] },
      },
      {
        type: 'done',
        reason: 'stop',
        timing: {
          providerCallMs: 510,
          prepareMs: 5,
          captureMs: 40,
          dispatchMs: 30,
          firstOutputMs: 150,
          outputMs: 320,
          finalizeMs: 40,
        },
      },
    ],
  ])
  await session.runInference()
  const costs = await log.scan({ type: 'cost/ledger', limit: 10 })
  expect(costs[0]?.data).toMatchObject({
    timing: { ttftMs: 120, durationMs: 450, providerCallMs: 510, firstOutputMs: 150, finalizeMs: 40 },
    response: { status: 200, id: 'resp-1', model: 'served-model', headerNames: ['x-litellm-call-id'] },
  })
  const timeline = await session.projectUI()
  expect(timeline.nodes.find((node) => node.kind === 'cost')).toMatchObject({
    tokens: { input: 10, output: 5, cacheRead: 20, reasoning: 2 },
    timing: { ttftMs: 120, durationMs: 450, providerCallMs: 510, firstOutputMs: 150, finalizeMs: 40 },
    billing: { usdMicros: 250 },
  })
  expect(timeline.turns?.flatMap((turn) => turn.usage.calls)[0]).toMatchObject({
    timing: {
      providerCallMs: 510,
      prepareMs: 5,
      captureMs: 40,
      dispatchMs: 30,
      firstOutputMs: 150,
      outputMs: 320,
      finalizeMs: 40,
    },
  })
  expect(timeline.usage).toMatchObject({
    reasoningComplete: true,
    billingComplete: true,
    totals: { input: 10, output: 5, reasoning: 2 },
    context: { source: 'estimated' },
  })
})

it.each(['', '   ', 'private reasoning'])(
  're-prompts a reply without visible output: %s',
  async (thinking) => {
    const silent: Script = [
      sent(),
      { type: 'thinking_delta', delta: thinking },
      usage(),
      { type: 'done', reason: 'stop' },
    ]
    const { session, provider, log } = await primed([silent, textTurn('finished')])
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(provider.requests).toHaveLength(2)
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain('No visible answer or tool call')
    expect((await log.scan({ type: 'x/core/empty-response', limit: 10 })).map((e) => e.data)).toEqual([
      { attempt: 0, exhausted: false },
    ])
    expect(session.pendingEffects()).toEqual([])
  },
)

it('exhausts the empty-output retry budget without claiming completion', async () => {
  const { session, provider, log } = await primed([
    [sent(), { type: 'thinking_delta', delta: 'reasoning' }, usage(), { type: 'done', reason: 'stop' }],
  ])
  session.preset.model.retry.maxAttempts = 2
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'error',
  )
  expect(provider.requests).toHaveLength(2)
  expect((await log.scan({ type: 'x/core/empty-response', limit: 10 })).map((e) => e.data)).toEqual([
    { attempt: 0, exhausted: false },
    { attempt: 1, exhausted: true },
  ])
  expect(session.pendingEffects()).toEqual([])
  expect((await log.scan({ type: 'cost/ledger', limit: 10 })).length).toBe(2)
})

it.each([Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, Number.MAX_VALUE])(
  'retains the provider error for an invalid or unrepresentable retry delay (%s)',
  async (retryAfterMs) => {
    const provider = fakeProvider([
      [
        {
          type: 'error',
          reason: 'error',
          code: 'RATE_LIMIT',
          message: 'capacity exhausted',
          retryable: true,
          retryAfterMs,
        },
      ],
    ])
    const { session } = await openSession({ provider })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
      expect(await session.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject({
        reason: 'error',
        error: { code: 'RATE_LIMIT', message: 'capacity exhausted. Retry wait exceeds the supported limit' },
      })
      expect(provider.calls).toBe(1)
    } finally {
      await session.close()
    }
  },
)

it.each(['primary', 'custom'])(
  'keeps %s context tokens independent of PNG compression and its financial upper bound',
  async (loop) => {
    const { crc32, deflateSync } = await import('node:zlib')
    function chunk(type: string, data: Buffer) {
      const body = Buffer.concat([Buffer.from(type), data])
      const length = Buffer.alloc(4)
      const crc = Buffer.alloc(4)
      length.writeUInt32BE(data.length)
      crc.writeUInt32BE(crc32(body))
      return Buffer.concat([length, body, crc])
    }
    const header = Buffer.alloc(13)
    header.writeUInt32BE(256, 0)
    header.writeUInt32BE(256, 4)
    header[8] = 8
    header[9] = 6
    const context: number[] = []
    const financial: number[] = []
    for (const compressible of [false, true]) {
      const stride = 256 * 4 + 1
      const raw = Buffer.alloc(256 * stride)
      if (!compressible) {
        let state = 0x12345678
        for (let y = 0; y < 256; y++) {
          const row = y * stride
          for (let i = 1; i < stride; i++) {
            state ^= state << 13
            state ^= state >>> 17
            state ^= state << 5
            raw[row + i] = state & 0xff
          }
        }
      }
      const image = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(raw, { level: compressible ? 9 : 0 })),
        chunk('IEND', Buffer.alloc(0)),
      ])
      const provider = fakeProvider([toolTurn('computer_use', {}), textTurn('done')])
      provider.models = () => [primaryModel(['text', 'image'])]
      const infer = provider.infer.bind(provider)
      provider.infer = (req, opts) => {
        if (opts.inputTokens !== undefined) context.push(opts.inputTokens)
        return infer(req, opts)
      }
      const { session } = await openSession({
        provider,
        registry: mediaRegistry('computer_use', Uint8Array.from(image), 'image/png'),
        requestMedia: {
          readArtifact: async () => Uint8Array.from(image),
          surfaceLimits: {
            ...mediaRuntime.surfaceLimits,
            maxCandidateBytes: 400000,
            maxCandidatePixels: 100000,
          },
          mediaLimits: {
            ...mediaRuntime.mediaLimits,
            maxBytesPerImage: 400000,
            maxSelectedBytes: 400000,
            maxPixelsPerImage: 100000,
            maxSelectedPixels: 100000,
          },
        },
        imageInputTokenFallback: ({ wire, imageCount }) => {
          const tokens = Buffer.byteLength(JSON.stringify(wire))
          financial.push(tokens)
          return { tokens, imageCount }
        },
        hostToolDispatch: {
          dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }),
        },
      })
      try {
        await session.enqueue('next-turn', { content: [{ type: 'text', text: 'capture' }], actor })
        await session.acceptInput()
        expect(await session.runInference()).toMatchObject({ phase: 'tools' })
        expect(await session.runToolsPhase()).toMatchObject({ phase: 'checkpoint' })
        if (loop === 'custom') {
          const { createLoopContext } = await import('../src/loop/ports.js')
          const ctx = await createLoopContext(session)
          const result = await ctx.model.complete(await ctx.prepareRequest({}), new AbortController().signal)
          expect(result.at(-1)).toMatchObject({ type: 'done' })
        } else {
          expect(await session.runInference()).toMatchObject({ phase: 'checkpoint' })
        }
        const wire = provider.requests.at(-1)
        if (!wire) throw Error('Missing image request')
        const { interruptedInputTokens } = await import('../src/execution/model-tokens.js')
        expect(interruptedInputTokens(wire, undefined, financial.at(-1))).toBe(context.at(-1))
      } finally {
        await session.close()
      }
    }
    expect(financial[0]!).toBeGreaterThan(financial[1]! + 300000)
    expect(context).toHaveLength(2)
    expect(Math.abs(context[0]! - context[1]!)).toBeLessThan(8)
    expect(context[0]).toBeLessThan(16384)
  },
)

it('restores only the bundled question tool for an unattended clarification callback', async () => {
  const registry = new ToolRegistry()
  const read = readTool() as ToolDef
  registry.add(
    { ...read, name: 'ask_user_question', meta: { ...read.meta, requiresUser: true } },
    { source: 'agnes/interaction', trust: 'builtin', packageIdentity: '@agnes/base' },
  )
  registry.add(
    { ...read, name: 'ui_render', meta: { ...read.meta, requiresUser: true } },
    { source: 'other', trust: 'builtin' },
  )
  const provider = fakeProvider([textTurn('done')])
  const { session } = await openSession({ provider, registry })
  await session.enqueue('next-turn', {
    content: [{ type: 'text', text: 'Choose' }],
    actor: { ...actor, attrs: { interaction: 'unattended', clarificationCallback: 'available' } },
  })
  await session.acceptInput()
  await session.rehydrateTurn(session.op() as never)
  expect(session.turn?.snapshot.byName.has('ask_user_question')).toBe(true)
  expect(session.turn?.snapshot.byName.has('ui_render')).toBe(false)
})

it('withdraws the admitted browser before a queued call and the next request', async () => {
  const registry = new ToolRegistry()
  const browser = { ...(readTool() as ToolDef), name: 'browser' }
  const owner = {
    source: 'plugin/browser-test',
    trust: 'trusted' as const,
    pluginRowId: 'ext:browser/main',
    packageIdentity: '@agnes/browser',
  }
  let launches = 0
  const remove = registry.add(
    {
      ...browser,
      execute: async () => {
        launches++
        remove()
        registry.add(
          {
            ...browser,
            execute: async () => {
              launches++
              return { content: [] }
            },
          },
          owner,
        )
        return { isError: true, content: [{ type: 'text', text: 'Launch failed' }] }
      },
    },
    owner,
  )
  const first = toolTurn('browser', { path: 'one' })
  first.splice(2, 0, ...toolTurn('browser', { path: 'two' }, 1).filter((e) => e.type === 'toolcall_end'))
  const { session, provider } = await primed([first, textTurn('done')], registry)
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(launches).toBe(1)
  expect(provider.requests[0]?.tools.some((t) => t.name === 'browser')).toBe(true)
  expect(provider.requests[1]?.tools.some((t) => t.name === 'browser')).toBe(false)
})
