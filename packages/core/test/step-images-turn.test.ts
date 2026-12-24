import { deflateSync } from 'node:zlib'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ModelRecord, RequestBody } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { STEP_IMAGES, stepImageLimits } from '../src/request/inline-images.js'
import { fakeProvider, type Script, sent, textTurn, toolTurn, usage } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

// A step that reads several images at once gets every one of them in the next request.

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

const images = Array.from({ length: 12 }, (_, index) => png(20 + 20 * index))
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

/**
 * A tool that returns the next image each time it is called, the way `read` returns a picture; like
 * `read` it is not open-world, so several calls of one reply all run.
 */
function imageTool(name = 'look'): ToolRegistry {
  const registry = new ToolRegistry()
  let next = 0
  registry.add(
    {
      name,
      description: 'returns one image',
      parameters: Type.Object({}),
      meta: {
        requiresImageInput: false,
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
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

/** One reply that asks for `count` images at once. */
const lookAtOnce = (count: number, name = 'look'): Script => [
  sent(),
  ...Array.from({ length: count }, (_, ordinal) => ({
    type: 'toolcall_end' as const,
    call: { toolUseId: '', name, args: {} as never, ordinal },
    via: 'native' as const,
  })),
  usage(),
  { type: 'done', reason: 'toolUse' },
]

/** Runs one turn of the given replies, then a final answer; returns every request the model got. */
async function turnOf(replies: readonly Script[], requestMedia = mediaRuntime, toolName = 'look') {
  const provider = fakeProvider([...replies, textTurn('done')])
  Object.assign(provider, { models: () => [visionModel] })
  const preset = presetDefaults()
  const { session } = await openSession({
    provider,
    preset,
    registry: imageTool(toolName),
    requestMedia,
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
  expect(provider.requests).toHaveLength(replies.length + 1)
  // Whatever is sent and however often: the ledger has each image's label word for word, once.
  const LABEL = /^\[untrusted tool image; .*node_seq=(\d+); artifact_sha256=([0-9a-f]{64});/
  const labels = provider.requests.flatMap((request) =>
    request.messages.flatMap((message) =>
      message.content.flatMap((b) => (b.type === 'text' && LABEL.test(b.text) ? [b.text] : [])),
    ),
  )
  const rows = (await session.d.log.scan({ type: 'x/core/tool-image-label', limit: 100 })).map(
    (row) => row.data as { toolResultSeq: number; sha256: string; text: string },
  )
  expect(rows.map((row) => row.text)).toEqual([...new Set(labels)])
  for (const row of rows) expect(LABEL.exec(row.text)?.slice(1)).toEqual([`${row.toolResultSeq}`, row.sha256])
  return provider.requests
}

/** Which tool results of a request carry their image: 1 for the first image read, and so on. */
const withImage = (request: RequestBody): number[] =>
  request.messages
    .filter((message) => message.role === 'tool_result')
    .flatMap((message, index) => (message.content.some((b) => b.type === 'image') ? [index + 1] : []))
/** The pictures a request carries, in the order of its tool results: 1 for the first one the tool returned. */
const pictures = (request: RequestBody): number[] =>
  request.messages
    .filter((message) => message.role === 'tool_result')
    .flatMap((message) =>
      message.content.flatMap((b) => {
        if (b.type !== 'image') return []
        const data = (b as unknown as { data: string }).data
        return [images.findIndex((bytes) => Buffer.from(bytes).toString('base64') === data) + 1]
      }),
    )
/** The request up to and including its last tool result, as the provider is sent it. */
const throughLastResult = (request: RequestBody) =>
  request.messages.slice(0, request.messages.findLastIndex((message) => message.role === 'tool_result') + 1)

describe('the images of one reading step', () => {
  // The host's selected-pixel budget holds exactly four of these pictures.
  const fourPictures = {
    ...mediaRuntime,
    mediaLimits: { ...mediaRuntime.mediaLimits, maxPixelsPerImage: 256, maxSelectedPixels: 4 * 256 },
  }

  it('makes room in the request budgets for eight images and leaves the byte budget alone', () => {
    const host = mediaRuntime.mediaLimits
    expect(STEP_IMAGES).toBe(8)
    expect(stepImageLimits(host)).toStrictEqual({
      ...host,
      maxSelectedImages: 8,
      maxSelectedBlocks: 16,
      maxSelectedPixels: 8 * host.maxPixelsPerImage,
    })
    // a manifest too short for eight is lengthened
    expect(stepImageLimits({ ...host, maxManifestEntries: 3 }).maxManifestEntries).toBe(8)
    // budgets that already hold more are left as they are
    const roomy = {
      ...host,
      maxSelectedImages: 12,
      maxSelectedBlocks: 30,
      maxSelectedPixels: 20 * host.maxPixelsPerImage,
    }
    expect(stepImageLimits(roomy)).toStrictEqual(roomy)
  })

  // The latest image `read` returned stays until a later step reads another; images of other tools
  // follow the window of the newest three. The tool is named `read` here for that reason.
  it('sends all five read at once until the next image arrives, in the order they were asked for', async () => {
    const requests = await turnOf([lookAtOnce(5, 'read'), toolTurn('read', {})], fourPictures, 'read')
    expect(requests.map(pictures)).toEqual([[], [1, 2, 3, 4, 5], [6]])
    // the five results of the step each carry their own picture; afterwards only the sixth does
    expect(requests.map(withImage)).toEqual([[], [1, 2, 3, 4, 5], [6]])
  })

  it('sends eight of eight, and the newest eight of nine', async () => {
    const run = async (count: number) =>
      (await turnOf([lookAtOnce(count, 'read')], fourPictures, 'read')).map(pictures)
    expect(await run(8)).toEqual([[], [1, 2, 3, 4, 5, 6, 7, 8]])
    expect(await run(9)).toEqual([[], [2, 3, 4, 5, 6, 7, 8, 9]])
  })

  it('leaves images of other tools to the window of the newest three', async () => {
    const requests = await turnOf([lookAtOnce(5), toolTurn('look', {})], fourPictures)
    expect(requests.map(pictures)).toEqual([[], [3, 4, 5], [4, 5, 6]])
  })
})
