import { deflateSync } from 'node:zlib'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ModelRecord, RequestBody } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import {
  inlineImageMediaSurface,
  KEEP_FIRST_IMAGES,
  keptImageLimits,
  toolImageDelivery,
  toolImageSurface,
} from '../src/request/inline-images.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

// Bench build, `tools.eval_tweaks` keep-first-images: the session's earliest tool images stay in
// every request where they were delivered; later ones are sent once (one-shot-images).

const u32 = (value: number) => [value >>> 24, value >>> 16, value >>> 8, value].map((byte) => byte & 0xff)
const crcTable = new Uint32Array(256)
for (let index = 0; index < crcTable.length; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  crcTable[index] = value >>> 0
}
function chunk(type: string, data: readonly number[]): number[] {
  const typed = [...Buffer.from(type, 'ascii'), ...data]
  let crc = 0xffffffff
  for (const byte of typed) crc = (crcTable[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)
  return [...u32(data.length), ...typed, ...u32((crc ^ 0xffffffff) >>> 0)]
}
/** A 16x16 grayscale PNG of one shade and no text chunks, so it is delivered as it is. */
function png(shade: number): Uint8Array {
  const raw = new Uint8Array(16 * 17)
  for (let row = 0; row < 16; row += 1) raw.fill(shade, row * 17 + 1, row * 17 + 17)
  return Uint8Array.from([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...chunk('IHDR', [...u32(16), ...u32(16), 8, 0, 0, 0, 0]),
    ...chunk('IDAT', [...deflateSync(raw)]),
    ...chunk('IEND', []),
  ])
}

const images = Array.from({ length: 8 }, (_, index) => png(20 + 20 * index))
const byDigest = new Map(images.map((bytes) => [sha256Hex(bytes), bytes]))
// The host's own caps: four images and eight blocks a request, the newest three image results.
const mediaRuntime = {
  readArtifact: async ({ sha256 }: { sha256: string }) => byDigest.get(sha256),
  surfaceLimits: {
    maxLedgerEvents: 400,
    maxSurfaceNodes: 400,
    maxContentBlocks: 800,
    maxManifestEntries: 100,
    maxCandidateBytes: 100 * 4096,
    maxCandidatePixels: 100 * 4096,
  },
  mediaLimits: {
    maxManifestEntries: 100,
    maxSelectedImages: 4,
    maxSelectedBlocks: 8,
    maxBytesPerImage: 4096,
    maxDimensionPerImage: 1456,
    maxPixelsPerImage: 4096,
    maxSelectedBytes: 4 * 4096,
    maxSelectedPixels: 4 * 4096,
  },
}

/** A tool that returns the next image each time it is called, the way `read` returns a picture. */
function imageTool(): ToolRegistry {
  const registry = new ToolRegistry()
  let next = 0
  registry.add(
    {
      name: 'look',
      description: 'returns one image',
      parameters: Type.Object({}),
      meta: {
        requiresImageInput: false,
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
        replay: 'safe',
        costHint: undefined,
        deferLoading: undefined,
        requiresApproval: 'never',
      },
      execute: async () => {
        const bytes = images[next++ % images.length] as Uint8Array
        return {
          content: [
            { type: 'text', text: 'picture' },
            {
              type: 'image',
              ref: { sha256: sha256Hex(bytes), size: bytes.byteLength, mime: 'image/png' },
              mime: 'image/png',
            },
          ],
        }
      },
    } as never,
    { source: 'agnes/test-media', trust: 'builtin' },
  )
  return registry
}

const visionModel: ModelRecord = {
  id: 'primary',
  name: 'primary',
  api: 'openai-completions',
  route: 'default',
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
  maxTokens: 128,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
  slot: 'primary',
}

/** Runs one turn in which the model looks at `reads` images one after another, then answers. */
async function turnWith(tweaks: readonly string[], reads: number) {
  const provider = fakeProvider([
    ...Array.from({ length: reads }, () => toolTurn('look', {})),
    textTurn('done'),
  ])
  Object.assign(provider, { models: () => [visionModel] })
  const preset = presetDefaults()
  preset.tools.evalTweaks = [...tweaks] as typeof preset.tools.evalTweaks
  const { session } = await openSession({
    provider,
    preset,
    registry: imageTool(),
    requestMedia: mediaRuntime,
    imageInputTokenFallback: ({ imageCount }: { imageCount: number }) => ({ tokens: 128, imageCount }),
    hostToolDispatch: {
      dispatch: async (input: { invoke: () => Promise<unknown> }) => ({
        phase: 'responded',
        result: await input.invoke(),
      }),
    },
  } as never)
  await session.enqueue('next-turn', { content: [{ type: 'text', text: 'look around' }], actor })
  const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(result.reason).toBe('completed')
  expect(provider.requests).toHaveLength(reads + 1)
  return provider.requests
}

/** Which tool results of a request carry their image: 1 for the first image read, and so on. */
const withImage = (request: RequestBody): number[] =>
  request.messages
    .filter((message) => message.role === 'tool_result')
    .flatMap((message, index) => (message.content.some((b) => b.type === 'image') ? [index + 1] : []))
/** The request up to and including its last tool result, as the provider is sent it. */
const throughLastResult = (request: RequestBody) =>
  request.messages.slice(0, request.messages.findLastIndex((message) => message.role === 'tool_result') + 1)

describe('keep-first-images: the preset switch', () => {
  it('is read together with one-shot-images and names the kept images and the wider window', () => {
    expect(toolImageDelivery([])).toEqual({ oneShot: false })
    expect(toolImageDelivery(['one-shot-images'])).toEqual({ oneShot: true })
    expect(toolImageDelivery(['one-shot-images', 'keep-first-images'])).toEqual({
      oneShot: true,
      keep: { images: 5, bytes: 1024 * 1024 },
      nodeWindow: 8,
    })
    // kept images are an addition to one-shot delivery, not a policy of their own
    expect(toolImageDelivery(['keep-first-images'])).toEqual({ oneShot: false })
  })

  it('makes room in the request budgets for the kept images beside the newest three', () => {
    const host = mediaRuntime.mediaLimits
    expect(keptImageLimits(host, undefined)).toBe(host)
    expect(keptImageLimits(host, KEEP_FIRST_IMAGES)).toEqual({
      ...host,
      maxSelectedImages: 8,
      maxSelectedBlocks: 16,
      maxSelectedBytes: host.maxSelectedBytes + 1024 * 1024,
      maxSelectedPixels: host.maxSelectedPixels + 5 * host.maxPixelsPerImage,
    })
    // budgets that already hold more are left as they are
    const roomy = { ...host, maxSelectedImages: 12, maxSelectedBlocks: 30 }
    expect(keptImageLimits(roomy, KEEP_FIRST_IMAGES)).toMatchObject({
      maxSelectedImages: 12,
      maxSelectedBlocks: 30,
    })
  })
})

describe('keep-first-images: the surface both the request and its tool rows are built from', () => {
  const block = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
  const row = (kind: string, seq: number, content: unknown[] = [{ type: 'text', text: 'ok' }]) =>
    ({
      kind,
      seq,
      event: { origin: kind === 'tool_result' ? 'tool:read' : 'model', data: { content } },
    }) as unknown as SurfaceNode
  const surface = [
    row('user', 1),
    row('assistant', 2),
    row('tool_result', 3, [block]),
    row('assistant', 4),
    row('tool_result', 5, [block]),
    row('assistant', 6),
    row('tool_result', 7),
  ]
  const seqs = (nodes: readonly SurfaceNode[]) => nodes.map((n) => n.seq)

  it('applies the preset switches in one place', () => {
    expect(seqs(toolImageSurface(['one-shot-images', 'keep-first-images'], surface, undefined))).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ])
    expect(seqs(toolImageSurface(['one-shot-images'], surface, undefined))).toEqual([1, 2, 4, 6, 7])
    expect(seqs(toolImageSurface([], surface, undefined))).toEqual(seqs(inlineImageMediaSurface(surface)))
  })
})

describe('keep-first-images: a turn that reads seven images one after another', () => {
  it('sends the first five in every later request and the sixth and seventh once', async () => {
    const requests = await turnWith(['one-shot-images', 'keep-first-images'], 7)
    expect(requests.map(withImage)).toEqual([
      [],
      [1],
      [1, 2],
      [1, 2, 3],
      [1, 2, 3, 4],
      [1, 2, 3, 4, 5],
      [1, 2, 3, 4, 5, 6],
      [1, 2, 3, 4, 5, 7],
    ])
  })

  it('never changes what was sent before, except the one image dropped right after it was seen', async () => {
    const requests = await turnWith(['one-shot-images', 'keep-first-images'], 7)
    for (let index = 1; index < requests.length - 1; index += 1) {
      const before = throughLastResult(requests[index] as RequestBody)
      const after = (requests[index + 1] as RequestBody).messages.slice(0, before.length)
      // a kept image stays, so the whole earlier request is a prefix of the next one;
      // a later image is taken out of the last tool result, and only that message differs
      const unchanged = index <= 5 ? before.length : before.length - 1
      expect(JSON.stringify(after.slice(0, unchanged))).toBe(JSON.stringify(before.slice(0, unchanged)))
      if (index > 5) expect(JSON.stringify(after.at(-1))).not.toBe(JSON.stringify(before.at(-1)))
    }
  })

  it('without the switch sends each image once, as before', async () => {
    const requests = await turnWith(['one-shot-images'], 7)
    expect(requests.map(withImage)).toEqual([[], [1], [2], [3], [4], [5], [6], [7]])
  })
})
