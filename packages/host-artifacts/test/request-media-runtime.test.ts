import { createHash } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import { actor, fakeProvider, MemoryStorage, openSession, sent, textTurn } from '@agnes/core/testkit'
import { describe, expect, it, vi } from 'vitest'
import {
  composeProductionRequestMedia,
  createProductionImageInputTokenFallback,
  createToolMediaRuntime,
  type ProductionRequestMediaConfiguration,
} from '../src/request-media-runtime.js'

const configuration = (): ProductionRequestMediaConfiguration => ({
  readArtifact: vi.fn(async () => undefined),
  surfaceLimits: {
    maxLedgerEvents: 64,
    maxSurfaceNodes: 32,
    maxContentBlocks: 32,
    maxManifestEntries: 8,
    maxCandidateBytes: 4_096,
    maxCandidatePixels: 65_536,
  },
  mediaLimits: {
    maxManifestEntries: 8,
    maxSelectedImages: 3,
    maxSelectedBlocks: 8,
    maxBytesPerImage: 4_096,
    maxDimensionPerImage: 1456,
    maxPixelsPerImage: 65_536,
    maxSelectedBytes: 12_288,
    maxSelectedPixels: 196_608,
  },
})

describe('production request-media composition', () => {
  it('isolates screenshot limits and retention from ordinary tool images on both hosts', () => {
    const capture = { maxImageDimension: 512, maxBytesPerImage: 1024, maxImagesPerModelRequest: 3 }
    const config = { capture, retention: { maxRecentPerSession: 2 } }
    const reader = configuration().readArtifact
    const local = createToolMediaRuntime(config, reader, 'cli')
    const worker = createToolMediaRuntime(config, reader, 'worker')
    expect(local.mediaLimits).toEqual(worker.mediaLimits)
    expect(worker.mediaLimits).toMatchObject({
      maxSelectedImages: 8,
      maxDimensionPerImage: 1456,
      maxManifestEntries: 100,
      maxSelectedBytes: 16 * 1024 ** 2,
    })
    expect(worker.toolImages?.nonRead).toEqual({ maxImages: 4, maxPixels: 4 * 1456 ** 2 })
    expect(worker.surfaceLimits.maxCandidateBytes).toBe(40 * 1024 ** 2)
    expect(worker.toolImages?.capture.maxImagesPerModelRequest).toBe(3)
    capture.maxImageDimension = 0
    expect(worker.toolImages?.capture.maxImageDimension).toBe(512)
    expect(() => createToolMediaRuntime(config, reader, 'cli')).toThrow()
  })

  it('holds the local read permit until rendering finishes and removes cancelled waiters', async () => {
    const capture = { maxImageDimension: 512, maxBytesPerImage: 1024, maxImagesPerModelRequest: 1 }
    const releases: Array<() => void | Promise<void>> = []
    const local = createToolMediaRuntime(
      { capture, retention: { maxRecentPerSession: 2 } },
      () => new Uint8Array([1]),
      'cli',
    )
    const read = (signal: AbortSignal) =>
      local.readArtifact({
        signal,
        sessionKey: 'a',
        lane: 'main',
        nodeSeq: 1,
        sha256: '1'.repeat(64),
        onRelease: (done) => releases.push(done),
      })
    const controller = new AbortController()
    const active = new AbortController().signal
    expect(await read(active)).toEqual(new Uint8Array([1]))
    const pending = read(controller.signal)
    controller.abort()
    await expect(pending).resolves.toBeUndefined()
    const next = read(active)
    expect(releases).toHaveLength(1)
    await releases.shift()?.()
    await expect(next).resolves.toEqual(new Uint8Array([1]))
    await releases.shift()?.()
  })

  it('snapshots explicit reviewed limits without minting auxiliary admission', () => {
    const input = configuration()
    const runtime = composeProductionRequestMedia(input)

    const withMinimum = (minDimensionPerImage: number) => ({
      ...input,
      mediaLimits: { ...input.mediaLimits, minDimensionPerImage },
    })
    expect(composeProductionRequestMedia(withMinimum(17)).mediaLimits.minDimensionPerImage).toBe(17)
    expect(() => composeProductionRequestMedia(withMinimum(0))).toThrow()
    expect(runtime.readArtifact).toBe(input.readArtifact)
    expect(runtime.surfaceLimits).toEqual(input.surfaceLimits)
    expect(runtime.mediaLimits).toEqual(input.mediaLimits)
    expect(Object.isFrozen(runtime)).toBe(true)
    expect(Object.isFrozen(runtime.surfaceLimits)).toBe(true)
    expect(Object.isFrozen(runtime.mediaLimits)).toBe(true)
    expect(Object.hasOwn(runtime, 'auxiliaryVision')).toBe(false)

    ;(input.surfaceLimits as { maxLedgerEvents: number }).maxLedgerEvents = 1
    expect(runtime.surfaceLimits.maxLedgerEvents).toBe(64)
  })

  it('fails closed for missing, extra, zero, accessor, and proxy configuration', () => {
    const fixed = 'production request-media configuration is invalid'
    const extra = { ...configuration(), auxiliaryVision: { productionAdmission: {} } }
    const zero = configuration()
    ;(zero.mediaLimits as { maxSelectedImages: number }).maxSelectedImages = 0
    let touched = false
    const accessor = Object.defineProperty(configuration(), 'surfaceLimits', {
      enumerable: true,
      get() {
        touched = true
        return configuration().surfaceLimits
      },
    })
    const proxy = new Proxy(configuration(), {
      get() {
        throw new Error('credential-shaped secret')
      },
    })

    for (const input of [
      undefined,
      { ...configuration(), mediaLimits: undefined },
      extra,
      zero,
      accessor,
      proxy,
    ])
      expect(() => composeProductionRequestMedia(input as never)).toThrow(fixed)
    expect(touched).toBe(false)
  })

  it('rejects a proxied authority instead of admitting an uninspectable reader', () => {
    const input = configuration()
    ;(input as { readArtifact: ProductionRequestMediaConfiguration['readArtifact'] }).readArtifact =
      new Proxy(input.readArtifact, {
        apply() {
          throw new Error('must never dispatch')
        },
      })

    expect(() => composeProductionRequestMedia(input)).toThrow(
      'production request-media configuration is invalid',
    )
  })
})

describe('production image token fallback', () => {
  type FallbackInput = Parameters<ReturnType<typeof createProductionImageInputTokenFallback>>[0]
  const image = Buffer.from('trusted screenshot bytes')
  const data = image.toString('base64')
  const sha256 = createHash('sha256').update(image).digest('hex')
  const wire = {
    kind: 'inference',
    sessionKey: 's',
    slot: 'primary',
    route: 'gw',
    model: 'vision',
    contractId: null,
    derivedHash: '0'.repeat(64),
    system: 'system',
    messages: [
      {
        role: 'tool_result',
        toolUseId: 'tool-1',
        isError: false,
        content: [
          { type: 'text', text: 'untrusted screenshot' },
          { type: 'image', data, mimeType: 'image/png' },
        ],
      },
    ],
    tools: [],
  } as const
  const mediaFor = (sha256: string, deliverySha256?: string): NonNullable<FallbackInput['media']> => ({
    version: 1,
    route: 'native-image',
    selectionOrder: [0],
    manifest: [
      {
        nodeSeq: 7,
        artifactUri: `artifact://${sha256}`,
        sha256,
        ...(deliverySha256 ? { deliverySha256 } : {}),
        mime: 'image/png',
        width: 32,
        height: 24,
        selected: true,
      },
    ],
  })
  const media = mediaFor(sha256)

  it('bounds the complete wire after matching persisted image bytes to the manifest', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const result = await fallback({
      wire: wire as never,
      media,
      imageCount: 1,
      signal: new AbortController().signal,
    })

    expect(result).toEqual({ tokens: JSON.stringify(wire).length, imageCount: 1 })

    const rendered = mediaFor('1'.repeat(64), sha256)
    await expect(
      fallback({ wire: wire as never, media: rendered, imageCount: 1, signal: new AbortController().signal }),
    ).resolves.toEqual(result)
  })

  it('counts a near-limit PNG without recursive matching and rejects noncanonical or oversized data', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const signal = new AbortController().signal
    const check = (bytes: Buffer, encoded = bytes.toString('base64')) => {
      const body = structuredClone(wire) as unknown as FallbackInput['wire']
      const block = body.messages[0]?.content[1]
      if (block?.type !== 'image') throw Error('Missing image')
      block.data = encoded
      const header = structuredClone(media)
      const entry = header.manifest[0]
      if (!entry) throw Error('Missing entry')
      Object.assign(entry, {
        width: 1160,
        height: 1160,
        deliverySha256: createHash('sha256').update(bytes).digest('hex'),
      })
      return fallback({ wire: body, media: header, imageCount: 1, signal })
    }
    const u32 = (n: number) => {
      const buf = Buffer.alloc(4)
      buf.writeUInt32BE(n)
      return buf
    }
    const chunk = (name: string, bytes: Buffer) => {
      const content = Buffer.concat([Buffer.from(name), bytes])
      return Buffer.concat([u32(bytes.length), content, u32(crc32(content))])
    }
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.concat([u32(1160), u32(1160), Buffer.from([8, 2, 0, 0, 0])])),
      chunk('IDAT', deflateSync(Buffer.alloc(1160 * (1160 * 3 + 1)), { level: 0 })),
      chunk('IEND', Buffer.alloc(0)),
    ])
    await expect(check(png)).resolves.toMatchObject({ imageCount: 1 })
    await expect(check(Buffer.alloc(4 * 1024 ** 2 + 1))).resolves.toBeNull()
    await expect(check(Buffer.alloc(0))).resolves.toBeNull()
    await expect(check(Buffer.of(0), 'AB==')).resolves.toBeNull()
  })

  it('matches only delivered pixels and consumes each matching image exactly once', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const delivered = structuredClone(media)
    const entry = delivered.manifest[0]
    if (!entry) throw new Error('Missing media fixture')
    entry.deliverySha256 = sha256
    entry.sha256 = '1'.repeat(64)
    entry.artifactUri = `artifact://${entry.sha256}`
    const signal = new AbortController().signal
    const check = (messages: readonly unknown[], imageCount: number) =>
      fallback({ wire: { ...wire, messages } as never, media: delivered, imageCount, signal })
    await expect(check(wire.messages, 1)).resolves.toMatchObject({ imageCount: 1 })
    const twice = [...wire.messages, ...wire.messages]
    await expect(check(twice, 2)).resolves.toBeNull()
    delivered.manifest.push({ ...entry, nodeSeq: 8 })
    delivered.selectionOrder.push(1)
    await expect(check(wire.messages, 1)).resolves.toBeNull()
    await expect(check(twice, 2)).resolves.toMatchObject({ imageCount: 2 })
    entry.deliverySha256 = '2'.repeat(64)
    entry.sha256 = sha256
    entry.artifactUri = `artifact://${sha256}`
    await expect(check(twice, 2)).resolves.toBeNull()
  })

  it('fails closed when persisted bytes, image count, or cancellation do not match', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const signal = new AbortController()
    const mismatched = mediaFor('1'.repeat(64))
    const wrongDelivery = mediaFor(sha256, '1'.repeat(64))

    await expect(
      fallback({ wire: wire as never, media: mismatched, imageCount: 1, signal: signal.signal }),
    ).resolves.toBeNull()
    await expect(
      fallback({ wire: wire as never, media: wrongDelivery, imageCount: 1, signal: signal.signal }),
    ).resolves.toBeNull()
    await expect(
      fallback({ wire: wire as never, media, imageCount: 2, signal: signal.signal }),
    ).resolves.toBeNull()
    signal.abort()
    await expect(
      fallback({ wire: wire as never, media, imageCount: 1, signal: signal.signal }),
    ).resolves.toBeNull()
  })

  it('includes user-inline images without requiring a persisted media manifest', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const userWire = {
      ...wire,
      messages: [{ role: 'user', content: [{ type: 'image', data, mimeType: 'image/png' }] }],
    }

    await expect(
      fallback({
        wire: userWire as never,
        imageCount: 1,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ tokens: JSON.stringify(userWire).length, imageCount: 1 })
  })
})

describe('tool image history through Core and the production image counter', () => {
  const small =
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGNYffY9HDEQxwEA44EmcWYLXysAAAAASUVORK5CYII='
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
  const big =
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAPElEQVR4nO3WSwkAMBBDwfq3Ei3REgtVUehhYO+BJZ930j29Q6BeNC6KoE1VRJvW4MRkFlUMeBU67mu6viYcnIjbbmvwAAAAAElFTkSuQmCC'
  const originals = new Map<string, Uint8Array>()
  const inline = (data: string) => ({ type: 'image', mimeType: 'image/png', data })
  const ref = (data: string) => {
    const bytes = Uint8Array.from(Buffer.from(data, 'base64'))
    const digest = createHash('sha256').update(bytes).digest('hex')
    originals.set(digest, bytes)
    return { type: 'resource_link', name: 'image', mimeType: 'image/png', uri: 'artifact://' + digest }
  }
  const image = inline(png)
  const link = ref(png)
  async function run(
    rows: unknown[][],
    {
      tool = 'computer_use',
      highResolution = false,
      screenshots = 4,
      cap = 8,
      edge = 1456,
      native = true,
      pixels,
      bytes,
      retry,
      partial = false,
      restart = false,
      inspections = 8,
      maxRequestBytes,
      others,
    }: {
      tool?: string
      highResolution?: boolean
      screenshots?: number
      cap?: number
      edge?: number
      native?: boolean
      pixels?: number
      bytes?: number
      retry?: number
      partial?: boolean
      restart?: boolean | 'legacy'
      inspections?: number
      maxRequestBytes?: number
      others?: { maxImages: number; maxPixels: number }
    } = {},
  ) {
    const provider = fakeProvider(
      retry
        ? [
            [
              sent('primary'),
              ...(partial ? [{ type: 'text_delta' as const, delta: 'unfinished text' }] : []),
              { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'retry', retryable: true },
            ],
            textTurn('done'),
          ]
        : [textTurn('done')],
    )
    provider.models = () => [
      {
        id: 'primary',
        name: 'primary',
        api: 'openai-completions',
        route: 'default',
        baseUrl: 'https://example.invalid',
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 128,
        toolCallFormats: ['native'],
        thinkingReplay: 'native',
        contract_id: null,
        slot: 'primary',
        inputLimits: {
          ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
          images: {
            maxPerRequest: cap,
            ...(highResolution ? { resize: { maxWidth: 2048, maxHeight: 2048 } } : {}),
          },
        },
      },
    ]
    if (native)
      provider.count = async (req) => ({ tokens: 100, source: 'provider', boundHash: req.derivedHash })
    const counter = vi.fn(createProductionImageInputTokenFallback())
    const runtime = (screenshots: number) =>
      createToolMediaRuntime(
        {
          capture: { maxImagesPerModelRequest: screenshots, maxImageDimension: edge, maxBytesPerImage: 4096 },
          retention: { maxRecentPerSession: 10 },
        },
        ({ sha256 }) => originals.get(sha256),
        'worker',
        highResolution,
      )
    const media = runtime(screenshots)
    let now = 1757203200000
    let { session, log, storage } = await openSession({
      clock: () => now,
      provider,
      imageInputTokenFallback: counter,
      requestMedia: {
        ...media,
        ...(media.toolImages
          ? {
              toolImages: {
                ...media.toolImages,
                maxInspections: inspections,
                ...(others ? { nonRead: others } : {}),
              },
            }
          : {}),
        mediaLimits: {
          ...media.mediaLimits,
          ...(pixels ? { maxSelectedPixels: pixels } : {}),
          ...(bytes ? { maxSelectedBytes: bytes } : {}),
        },
      },
    })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'describe' }] })
      await session.acceptInput()
      await session.append([session.ev('step/start', { turn: 1, step: 1 })])
      for (const [i, content] of rows.entries()) {
        const toolUseId = 'capture-' + i
        await session.append([
          session.ev('tool/call', { name: tool, toolUseId, args: {}, ordinal: 0 }, { origin: 'model' }),
        ])
        await session.append([
          session.ev(
            'tool/result',
            {
              toolUseId,
              content,
              isError: false,
              enforcement: { level: 'full', scope: [] },
              authz: { decisionId: 'n/a' },
            },
            { origin: `tool:${tool}`, trust: 'untrusted', sourceEventSeqs: [session.lastSeq] },
          ),
        ])
      }
      const op = session.op()
      if (!op) throw Error('Missing turn')
      await session.transition([session.ev('step/end', { turn: 1, step: 1 })], { ...op, step: 1 })
      if (retry) {
        expect(await session.runInference()).toEqual({ phase: 'inference' })
        now += 60000
        if (restart) {
          if (restart === 'legacy') {
            const events = structuredClone(await log.scan({ fromSeq: 1, limit: 100 }))
            const header = events.find((event) => event.type === 'request/header')
            if (!header) throw Error('Missing header')
            delete (header.data as { inlineToolImages?: unknown }).inlineToolImages
            const opCells = structuredClone(log.allRegisters().filter((r) => r.register === 'op.state'))
            storage = MemoryStorage.fromEvents('k', events, { opCells })
          }
          await log.close()
          const next = await openSession({
            provider,
            storage,
            clock: () => now,
            writerRunId: 'r2',
            requestMedia: runtime(retry),
            imageInputTokenFallback: counter,
          })
          session = next.session
          log = next.log
          await session.resume()
        } else session.d.requestMedia = runtime(retry)
      }
      const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      const refused = retry !== undefined && (retry < screenshots || (restart === 'legacy' && partial))
      expect(outcome.reason, outcome.error?.message).toBe(refused ? 'error' : 'completed')
      expect(provider.requests).toHaveLength(retry && !refused ? 2 : 1)
      if (retry && !refused) {
        const second = provider.requests[1]?.messages
        if (partial) {
          expect(JSON.stringify(second)).toContain('interrupted')
          expect(JSON.stringify(second)).not.toContain('unfinished text')
        }
        const tools = (i: number) => provider.requests[i]?.messages.filter((m) => m.role === 'tool_result')
        expect(tools(1)).toEqual(tools(0))
      }
      const widths = provider.requests[0]?.messages.flatMap((m) =>
        m.content.flatMap((b) =>
          b.type === 'image' ? [Buffer.from(b.data, 'base64').readUInt32BE(16)] : [],
        ),
      )
      const headers = await log.scan({ type: 'request/header', limit: 4 })
      const receipts = provider.requests[0]?.messages.filter((m) => m.role === 'tool_result')
      const toolResult = receipts?.[0]
      return {
        widths,
        receipts,
        toolResult,
        input: counter.mock.calls[0]?.[0],
        headers: headers.map((h) => h.data),
      }
    } finally {
      await log.close()
    }
  }
  it('counts attested inline images alongside identical artifact pixels and refuses copies', async () => {
    for (const content of [[image], [link, image]]) {
      const { input, widths } = await run([content], { native: false })
      expect(widths).toHaveLength(content.length)
      if (!input) throw Error('Missing fallback')
      const fallback = createProductionImageInputTokenFallback()
      expect(await fallback({ ...input, wire: structuredClone(input.wire) })).toBeNull()
    }
  })
  it('shares the result window, tool count, screenshot count and edge across both encodings', async () => {
    expect((await run([[image], [image], [image], [image], [inline(big)]])).widths).toEqual([16, 16, 32])
    expect((await run([[image, image], [image, image], [inline(big)]])).widths).toEqual([16, 16, 16, 32])
    expect((await run([[image], [ref(big)]], { screenshots: 1 })).widths).toEqual([32])
    expect((await run([[link], [inline(big)]], { screenshots: 1, edge: 16 })).widths).toEqual([16])
  })
  it('sends up to eight files read in one step and says which ones it left out', async () => {
    const read = { tool: 'read' }
    const rows = (n: number) => Array.from({ length: n }, () => [link])
    expect((await run(rows(4), read)).widths).toHaveLength(4)
    expect((await run(rows(8), read)).widths).toHaveLength(8)
    const nine = await run(rows(9), read)
    expect(nine.widths).toHaveLength(8)
    expect(JSON.stringify(nine.toolResult)).toContain('[image omitted: 1; read it again')
    // One result with several images names the missing ones by position.
    const pair = await run([[link, ref(big)]], { ...read, cap: 1 })
    expect(pair.widths).toEqual([16])
    expect(JSON.stringify(pair.toolResult)).toContain('[image omitted: 2; read it again')
    // A retry, also after a restart, repeats the same pixels and the same notes.
    await run(rows(9), { ...read, retry: 4 })
    await run(rows(9), { ...read, retry: 4, restart: true })
  })
  it('marks every image of the step that a request byte limit keeps out, also on a retry', async () => {
    const rows = Array.from({ length: 4 }, () => [link])
    const styles = new Set<string>()
    const sizes = new Set<number>()
    for (let maxRequestBytes = 4000; maxRequestBytes <= 6400; maxRequestBytes += 20) {
      let result: Awaited<ReturnType<typeof run>>
      try {
        result = await run(rows, { tool: 'read', maxRequestBytes, retry: 4 })
      } catch (error) {
        // Too small even for the text. Once one size works, every larger one must.
        if (sizes.size) throw error
        continue
      }
      const receipts = JSON.stringify(result.receipts)
      const sentences = receipts.split('[image omitted: 1').length - 1
      const labels = receipts.split('[no image artifact://').length - 1
      expect((result.widths?.length ?? 0) + sentences + labels, String(maxRequestBytes)).toBe(4)
      if (sentences) styles.add('sentence')
      if (labels) styles.add('label')
      // Every sentence uses up room, so some sizes have a place for one but not for all.
      if (sentences && labels) styles.add('both')
      sizes.add(result.widths?.length ?? 0)
    }
    expect([...styles].sort()).toEqual(['both', 'label', 'sentence'])
    expect([...sizes].sort()).toEqual([0, 1, 2, 3, 4])
  })
  it('keeps the budget and window of other tools beside files read together', async () => {
    const pages = [link, ref(big), image, inline(big), image, inline(big)]
    expect((await run([pages], { tool: 'document_read' })).widths).toHaveLength(4)
    // Room for one large and one small picture; files read together have their own allowance.
    const others = { maxImages: 4, maxPixels: 16 ** 2 + 32 ** 2 }
    expect((await run([pages], { tool: 'document_read', others })).widths).toEqual([16, 32])
    expect(
      (await run([[link], [link], [link], [link], [link]], { tool: 'read', others })).widths,
    ).toHaveLength(5)
    const shots = await run([[link], [link], [link], [link]])
    expect(shots.widths).toHaveLength(3)
    expect(JSON.stringify(shots)).not.toContain('image omitted')
  })
  it('keeps the standard inline limit when only trusted artifacts may use high resolution', async () => {
    const wide =
      'iVBORw0KGgoAAAANSUhEUgAABdwAAAAQCAMAAAA7+U0+AAAAA1BMVEUAAACnej3aAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAALklEQVR4nO3BgQAAAADDoPlTX+AIVQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0DFd0AABpPtyjQAAAABJRU5ErkJggg=='
    const options = { tool: 'document_read', highResolution: true }
    // This test session has no resize store. Only the eligible original can be sent.
    expect((await run([[inline(wide), ref(wide)]], { ...options, native: false })).widths).toEqual([1500])
  })
  it('charges delivered bytes and pixels across both image sources', async () => {
    for (const rows of [
      [[link], [image]],
      [[image], [link]],
    ]) {
      expect((await run(rows, { pixels: 400 })).widths).toEqual([16])
      expect((await run(rows, { bytes: 120 })).widths).toEqual([16])
    }
  })
  it('replays the same pixels or stops before sending a changed screenshot selection', async () => {
    for (const first of [link, image]) {
      for (const retry of [1, 2])
        expect((await run([[first, inline(big)]], { screenshots: 2, retry })).widths).toEqual([16, 32])
    }
  })
  it('keeps the same tool text and pixels when only part of a result fits the request', async () => {
    const maxRequestBytes = 65_536
    const text = (n: number) => ({ type: 'text', text: 'x'.repeat(n) })
    // Measure the boundary so changes to the system prompt do not move the fixture off it.
    let low = 0
    let high = maxRequestBytes
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2)
      const { widths } = await run([[text(mid), image]], { maxRequestBytes })
      if (widths?.length) low = mid
      else high = mid
    }
    const options = { retry: 4, maxRequestBytes }
    expect((await run([[text(low), image]], options)).widths).toEqual([16])
    // At the single-image boundary even the second image's omission notice needs more room.
    expect((await run([[text(low), image, inline(big)]], options)).widths).toEqual([])
    const row = [text(low - 48), image, { type: 'text', text: '图二' }, inline(big), text(2)]
    for (const restart of [false, true]) {
      const { widths, headers, toolResult } = await run([row], { ...options, restart })
      expect(widths).toEqual([16])
      expect(toolResult?.content[0]).toMatchObject({
        text: expect.stringContaining('图二[tool image omitted]xx'),
      })
      for (const header of headers) expect(header).toMatchObject({ inlineToolImages: [{ blockIndex: 1 }] })
    }
    expect((await run([row], { ...options, maxRequestBytes: 2 * maxRequestBytes })).widths).toEqual([16, 32])
  })
  it('preserves only the delivered tool images across partial output and session reopen', async () => {
    const ignored = { ...image, mimeType: 'image/webp', data: 'ignored' }
    for (const row of [[ignored], [image], [link, inline(big)]]) {
      const { headers } = await run([row], { retry: 4, partial: true, restart: row.length === 2 })
      expect(headers).toHaveLength(2)
      const expected =
        row[0] === ignored
          ? []
          : [
              {
                blockIndex: row.length - 1,
                mime: 'image/png',
                deliverySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
              },
            ]
      for (const header of headers) expect(header).toMatchObject({ inlineToolImages: expected })
    }
  })
  it('retains the full request check for reopened pre-snapshot retries', async () => {
    for (const partial of [false, true]) {
      const { widths } = await run([[link, inline(big)]], { retry: 4, restart: 'legacy', partial })
      expect(widths).toEqual([16, 32])
    }
  })
  it('freezes empty inline selections even if a retry has more inspection capacity', async () => {
    for (const restart of [false, true]) {
      const { widths, headers } = await run([[ref(small), image]], { inspections: 1, retry: 4, restart })
      expect(widths).toEqual([])
      expect(headers[0]).toMatchObject({ inlineToolImages: [] })
    }
  })
  it('backfills the only slot after a too-small image even with an ignored inline format', async () => {
    const webp = { ...image, mimeType: 'image/webp', data: 'ignored' }
    expect((await run([[webp], [link], [ref(small)]], { screenshots: 1, cap: 1 })).widths).toEqual([16])
    expect((await run([[image], [ref(small)]], { screenshots: 1, cap: 1 })).widths).toEqual([16])
    expect((await run([[link], [inline(small)]], { screenshots: 1, cap: 1 })).widths).toEqual([16])
  })
  it('sends interleaved images in original block order', async () => {
    expect((await run([[link, { type: 'text', text: 'next' }, inline(big)]])).widths).toEqual([16, 32])
  })
})
