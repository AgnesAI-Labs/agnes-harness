import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { crc32, deflateSync } from 'node:zlib'
import { createProvider, NullContractStore, PARSER_VERSION, PiAdapter } from '@agnes/ai'
import { ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, openSession, sent, textTurn } from '@agnes/core/testkit'
import {
  createProductionImageInputTokenFallback,
  createToolMediaRuntime,
} from '@agnes/host-artifacts/request-media-runtime'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'

const u32 = (n: number) => {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(n)
  return bytes
}
const chunk = (name: string, body: Buffer) => {
  const data = Buffer.concat([Buffer.from(name), body])
  return Buffer.concat([u32(body.length), data, u32(crc32(data))])
}
/** A plain gray square; every shade is a different file. */
function png(shade: number, width = 16) {
  const rows = Buffer.alloc(width * (width + 1), shade)
  for (let row = 0; row < width; row++) rows[row * (width + 1)] = 0
  return new Uint8Array(
    Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.concat([u32(width), u32(width), Buffer.from([8, 0, 0, 0, 0])])),
      chunk('IDAT', deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  )
}
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const upload = (shade: number) => ({
  type: 'image' as const,
  mimeType: 'image/png',
  data: Buffer.from(png(shade, 24)).toString('base64'),
})

const attached = (name: string) => ({
  type: 'file' as const,
  name,
  mimeType: 'text/plain',
  data: Buffer.from(name).toString('base64'),
})

type Call = {
  id: string
  tool?: 'read' | 'document_read' | 'export'
  mime?: string
  /** Finishes this many milliseconds later than the others. */
  delay?: number
  /** The stored file is gone when the request wants it. */
  gone?: boolean
  /** The stored file holds other bytes than the receipt says. */
  damaged?: boolean
  /** The user sends a picture while this call runs. */
  steer?: boolean
}
const call = (id: string, extra: Omit<Call, 'id'> = {}): Call => ({ id, ...extra })
const reads = (...ids: string[]) => ids.map((id) => call(id))

/** The real adapter in front of a loopback server that replies with the scripted steps. */
async function wireProvider(steps: (Call[] | string)[], model: object, priced: boolean) {
  const replies = [...steps]
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    const step = replies.shift() ?? 'ok'
    const calls = typeof step === 'string' ? [] : step
    const send = (delta: object, finish_reason: string | null, extra = {}) =>
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`,
      )
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (typeof step === 'string') send({ content: step }, null)
    for (const [index, c] of calls.entries()) {
      const call = { name: c.tool ?? 'read', arguments: JSON.stringify({ path: c.id }) }
      send(
        { tool_calls: [{ index, id: `${c.id}${replies.length}`, type: 'function', function: call }] },
        null,
      )
    }
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    send({}, calls.length ? 'tool_calls' : 'stop', { usage })
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  const route = {
    route: 'default',
    api: 'openai-completions',
    credentialRef: 'secret://fixture/model',
    baseUrl,
  }
  const provider = createProvider({
    adapters: [new PiAdapter({ manualRoutes: [{ ...route, models: [{ ...model, baseUrl }] }] } as never)],
    routes: { primary: { route: 'default', model: 'primary' } },
    contract: new NullContractStore(),
    secrets: () => 'fixture',
    clock: Date.now,
    ...(priced ? { pricing: { creditsPerUsd: 1 } } : {}),
  } as never)
  const requests: Parameters<typeof provider.infer>[0][] = []
  const infer = provider.infer.bind(provider)
  provider.infer = (request, options) => {
    requests.push(request)
    return infer(request, options)
  }
  return Object.assign(provider, { requests, close: () => server.close() })
}

const longInstructions = (length: number) => ({
  config: {},
  provider: {
    id: 'test.long',
    version: '1.0.0',
    defaults: () => [],
    compose: (_: unknown, sections: object[]) => [
      ...sections,
      { id: 'long', order: 900, source: 'test', text: 'x'.repeat(length) },
    ],
  },
})

/** Runs scripted steps and turns, and returns what each request showed the model. */
async function play(
  steps: (Call[] | string)[],
  turns: { uploads?: number; files?: number }[],
  options: {
    cap?: number
    host?: 'worker' | 'cli'
    maxRequestBytes?: number
    interrupt?: number
    blind?: boolean
    /** Goes through the real adapter and token bound, with this window and these pictures. */
    wire?: {
      window?: number
      output?: number
      width?: number
      text?: number
      system?: number
      /** What makes admission hold the request to the window. A price does by default. */
      gate?: 'price' | 'budget' | 'none'
    }
    perMessage?: number
  } = {},
) {
  const store = new Map<string, Uint8Array>()
  const calls = new Map(steps.flatMap((step) => (typeof step === 'string' ? [] : step.map((c) => [c.id, c]))))
  const scripts = steps.flatMap((step, index) => {
    const script =
      typeof step === 'string'
        ? textTurn(step)
        : [
            sent('primary'),
            ...step.map((c, ordinal) => ({
              type: 'toolcall_end' as const,
              call: { toolUseId: '', name: c.tool ?? 'read', args: { path: c.id }, ordinal },
              via: 'native' as const,
            })),
            {
              type: 'usage' as const,
              tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
              credits: 1,
              creditSource: 'estimated' as const,
            },
            { type: 'done' as const, reason: 'toolUse' as const },
          ]
    if (options.interrupt !== index) return [script]
    const broken = [
      sent('primary'),
      { type: 'text_delta', delta: 'unfinished' },
      { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'retry', retryable: true },
    ]
    return [broken, script]
  })
  const model = {
    id: 'primary',
    name: 'primary',
    api: 'openai-completions',
    route: 'default',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: options.blind ? ['text'] : ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: options.wire?.window ?? 1_000_000,
    maxTokens: options.wire?.output ?? 128,
    toolCallFormats: ['native'],
    thinkingReplay: 'native',
    contract_id: null,
    slot: 'primary',
    inputLimits: {
      ...(options.maxRequestBytes ? { maxRequestBytes: options.maxRequestBytes } : {}),
      images: {
        maxPerRequest: options.cap ?? 8,
        ...(options.perMessage ? { maxPerMessage: options.perMessage } : {}),
      },
    },
  }
  const gate = options.wire?.gate ?? 'price'
  const wired = options.wire && (await wireProvider(steps, model, gate === 'price'))
  const provider = wired ?? fakeProvider(scripts as never)
  if (!wired) provider.models = () => [model] as never
  const registry = new ToolRegistry()
  let session: Awaited<ReturnType<typeof openSession>>['session']
  for (const tool of ['read', 'document_read', 'export'])
    registry.add(
      {
        name: tool,
        description: tool,
        parameters: Type.Object({ path: Type.String() }),
        meta: {
          requiresImageInput: false,
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: tool !== 'read',
          replay: 'safe',
          costHint: undefined,
          deferLoading: undefined,
          requiresApproval: 'never',
        },
        execute: async ({ path }: { path: string }) => {
          const { delay, steer, gone, damaged, mime = 'image/png' } = calls.get(path) as Call
          if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
          if (steer)
            await session.enqueue('next-step', {
              actor,
              kind: 'steer',
              content: [{ type: 'text', text: 'this one too' }, upload(250)],
            } as never)
          const bytes = png(
            [...path].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 199, 7),
            options.wire?.width,
          )
          if (!gone) store.set(sha256(bytes), damaged ? png(3) : bytes)
          const image = { type: 'image', ref: { sha256: sha256(bytes), size: bytes.length, mime }, mime }
          return {
            content: [{ type: 'text', text: `file ${path};${'x'.repeat(options.wire?.text ?? 0)}` }, image],
          }
        },
      } as never,
      { source: 'agnes/test-media', trust: 'builtin' },
    )
  let now = 1_757_203_200_000
  const timers = {
    setTimeout: (run: () => void) => {
      now += 120_000
      queueMicrotask(run)
      return 0
    },
    clearTimeout: () => undefined,
  }
  const opened = await openSession({
    provider,
    registry,
    ...(options.wire?.system ? { systemPrompt: longInstructions(options.wire.system) } : {}),
    ...(wired
      ? { contract: { contract_id: null, parser_version: PARSER_VERSION } }
      : { clock: () => now, timers }),
    imageInputTokenFallback: options.wire
      ? createProductionImageInputTokenFallback()
      : ({ imageCount }: { imageCount: number }) => ({ tokens: 128, imageCount }),
    requestMedia: createToolMediaRuntime(
      {
        capture: { maxImagesPerModelRequest: 3, maxImageDimension: 1456, maxBytesPerImage: 4 * 1024 ** 2 },
        retention: { maxRecentPerSession: 10 },
      },
      ({ sha256 }) => store.get(sha256),
      options.host ?? 'worker',
    ),
  } as never)
  session = opened.session
  const outcomes: string[] = []
  let rows: Awaited<ReturnType<typeof session.d.log.scan>> = []
  let ledger = ''
  try {
    for (const { uploads = 0, files = 0 } of turns) {
      const pictures = Array.from({ length: uploads }, (_, i) => upload(200 + i))
      await session.enqueue('next-turn', {
        actor,
        content: [
          { type: 'text', text: 'go' },
          ...pictures,
          ...Array.from({ length: files }, (_, i) => attached(`notes-${i}.txt`)),
        ],
        ...(gate === 'budget' ? { budget: 1000, hardBudget: true } : {}),
      } as never)
      for (let i = 0; i < 4; i++) {
        const outcome = await session
          .run({ until: 'turn-end', signal: new AbortController().signal })
          .catch((error: Error) => ({ phase: 'terminal', reason: `${error.message}`, error: undefined }))
        now += 120_000
        if (outcome.reason === undefined || outcome.reason === 'retry_wait') continue
        outcomes.push(outcome.error?.message ?? outcome.reason)
        break
      }
    }
  } finally {
    rows = await session.d.log.scan({ type: 'x/core/request-text', limit: 100 }).catch(() => [])
    ledger = JSON.stringify(await session.d.log.scan({ fromSeq: 1, limit: 1000 }).catch(() => []))
    await session.close()
    wired?.close()
  }
  // Whatever is sent and however often: the ledger states, word for word, each text a request has
  // for its images and files, and states it again only when it changes.
  const shown = provider.requests.map((request) =>
    request.messages.flatMap((message) =>
      message.content.flatMap((b, i) =>
        b.type !== 'text'
          ? []
          : message.role === 'tool_result'
            ? i > 0
              ? [b.text]
              : (b.text.match(/\[(?:image omitted|no image |File references )[^\]]*\]/g) ?? [])
            : message.role === 'user'
              ? (b.text.match(/^\[(?:image|attachment) .*\]$/m) ?? [])
              : [],
      ),
    ),
  )
  const changes = shown
    .map((texts) => JSON.stringify([...new Set(texts)].sort()))
    .filter((texts, i, all) => texts !== (all[i - 1] ?? '[]'))
  expect(rows.map((row) => JSON.stringify([...(row.data as { texts: string[] }).texts].sort()))).toEqual(
    changes,
  )
  // And whatever the texts are, each piece of a message is somewhere in the ledger. What a request
  // only puts around such pieces is taken off: the tag of untrusted text, the brackets of a link, and
  // the words between the name and the type of a file.
  const missing = provider.requests.flatMap((request) =>
    request.messages.flatMap((message) =>
      message.content.flatMap((b) =>
        b.type !== 'text'
          ? []
          : b.text
              .replace(/<\/?untrusted [^>]*>/g, '\n')
              .replace(/name="([^"]*)"; MIME="([^"]*)"/g, '\n$1\n$2\n')
              .replace(/\[resource ([^\]]*)\]/g, '\n$1\n')
              .replace(/\[[^\]\n]*\]/g, '\n$&\n')
              .split('\n')
              .filter((line) => !ledger.includes(JSON.stringify(line).slice(1, -1))),
      ),
    ),
  )
  expect(missing).toEqual([])
  /** `a+` was shown, `b-` is missing without a word, `c![…]` is missing and its receipt says so. */
  const requests = provider.requests.map((request) =>
    request.messages
      .flatMap((message) => {
        const images = message.content.filter((b) => b.type === 'image').length
        if (message.role === 'user') return images ? [`user:${images}`] : []
        if (message.role !== 'tool_result') return []
        const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
        const id = /file (\w+);/.exec(text)?.[1]
        const note = /\[image omitted[^\]]*\]/.exec(text)?.[0]
        return [`${id}${images ? '+' : note ? `!${note}` : text.includes('[no image ') ? '![label]' : '-'}`]
      })
      .join(' '),
  )
  return { outcomes, requests, rows }
}
const alone = '[image omitted: 1; read it again on its own to see it]'

describe('images of one reading step beside other images', () => {
  it.each([
    { name: 'last', steps: [...reads('a', 'b', 'c'), call('d', { tool: 'document_read', delay: 40 })] },
    {
      name: 'first',
      steps: [
        ...['a', 'b', 'c'].map((id) => call(id, { delay: 40 })),
        call('d', { tool: 'document_read' as const }),
      ],
    },
  ])('sends the image of another tool in the same step too (it finishes $name)', async ({ steps }) => {
    const { requests, outcomes } = await play([steps, 'ok', 'ok'], [{}, {}])
    expect(outcomes).toEqual(['completed', 'completed'])
    expect(requests.slice(1)).toEqual(['a+ b+ c+ d+', 'a+ b+ c+ d+'])
  })

  it('keeps the files when the user sends a picture before the model has seen them', async () => {
    const step = [...reads('a', 'b'), call('c', { delay: 40, steer: true })]
    const { requests } = await play([step, 'ok', 'ok', 'ok'], [{}, {}, { uploads: 1 }])
    const seen = 'a+ b+ c+ user:1'
    expect(requests.slice(1, 3)).toEqual([seen, seen])
    // The model has seen the files by now, so a new picture replaces them.
    expect(requests[3]).toBe('a- b- c- user:1 user:1')
  })

  it('fits the files around an earlier upload instead of dropping it', async () => {
    const { requests } = await play(
      ['ok', reads('a', 'b', 'c', 'd'), 'ok', reads('z'), 'ok'],
      [{ uploads: 1 }, {}, {}],
      { cap: 4 },
    )
    const compared = `user:1 a!${alone} b+ c+ d+`
    expect(requests.slice(2)).toEqual([compared, compared, 'user:1 a- b- c- d- z+'])
  })

  it('shows at least the last file when uploads fill the request', async () => {
    const { requests } = await play(['ok', reads('a', 'b'), 'ok'], [{ uploads: 2 }, {}], { cap: 2 })
    expect(requests[2]).toBe('a+ b+')
    const one = await play(['ok', reads('a', 'b'), 'ok'], [{ uploads: 1 }, {}], { cap: 1 })
    expect(one.requests[2]).toBe(`a!${alone} b+`)
  })

  it('keeps receipts and uploads when a later tool returns an image no model can take', async () => {
    const webp = [call('w', { tool: 'export', mime: 'image/webp' })]
    const five = await play([reads('a', 'b', 'c', 'd', 'e'), webp, 'ok'], [{}], { cap: 4 })
    const receipts = `a!${alone} b+ c+ d+ e+`
    expect(five.requests.slice(1)).toEqual([receipts, `${receipts} w-`])
    const shared = await play([reads('a', 'b', 'c', 'd'), 'ok', webp, 'ok'], [{ uploads: 1 }, {}], { cap: 4 })
    const beside = `user:1 a!${alone} b+ c+ d+`
    expect(shared.requests.slice(1)).toEqual([beside, beside, `${beside} w-`])
  })

  it('goes on without one file of the step that can no longer be read', async () => {
    const { requests, outcomes } = await play([[call('a', { gone: true }), call('b')], 'ok'], [{}])
    expect(outcomes).toEqual(['completed'])
    expect(requests[1]).toBe(`a!${alone} b+`)
    // The only image of a request is still required.
    const single = await play([[call('a', { gone: true })], 'ok'], [{}])
    expect(single.outcomes).toEqual(['Request image could not be read'])
  })

  it('stops when a file of the step holds other bytes than its receipt says', async () => {
    const { requests, outcomes } = await play([[call('a', { damaged: true }), call('b')], 'ok'], [{}])
    expect(requests).toHaveLength(1)
    expect(outcomes).not.toEqual(['completed'])
  })

  it('leaves out images a restricted host may not read, without keeping others from going', async () => {
    const step = [...reads('a', 'b'), call('c', { tool: 'export', delay: 20 })]
    const later = [call('d', { tool: 'export' })]
    const { requests } = await play([step, later, 'ok'], [{}], { host: 'cli' })
    expect(requests.slice(1)).toEqual(['a+ b+ c![image omitted: 1]', 'a+ b+ c![image omitted: 1] d-'])
  })

  it('says nothing about images to a model that takes none', async () => {
    const { requests } = await play([reads('a', 'b'), 'ok'], [{}], { blind: true })
    expect(requests[1]).toBe('a- b-')
  })

  it('keeps the same images on the retry of an interrupted reply when uploads are waiting', async () => {
    const { requests, outcomes } = await play(['ok', reads('a', 'b'), 'ok'], [{ uploads: 2 }, {}], {
      cap: 2,
      interrupt: 2,
    })
    expect(outcomes).toEqual(['completed', 'completed'])
    expect(requests.slice(2)).toEqual(['a+ b+', 'a+ b+'])
  })

  it('sends the frozen images of a retry before earlier uploads', async () => {
    for (let maxRequestBytes = 4620; maxRequestBytes <= 4720; maxRequestBytes += 20) {
      const { requests, outcomes } = await play(
        ['ok', reads('a', 'b'), 'ok', 'ok'],
        [{ uploads: 1 }, {}, {}],
        {
          maxRequestBytes,
          interrupt: 3,
        },
      )
      expect(outcomes, String(maxRequestBytes)).toEqual(['completed', 'completed', 'completed'])
      expect(requests[4], String(maxRequestBytes)).toContain('b+')
    }
  })

  it('states in the ledger how an attached file is named to the model', async () => {
    const { outcomes, rows } = await play([[call('a')], 'ok', 'ok'], [{ files: 2 }, {}])
    expect(outcomes).toEqual(['completed', 'completed'])
    const texts = rows.flatMap((row) => (row.data as { texts: string[] }).texts)
    expect(texts.filter((text) => text.startsWith('[attachment session-file://')).length).toBe(4)
    expect(rows).toHaveLength(2)
  })

  it('gives no advice for the image of another tool', async () => {
    const step = [call('d', { tool: 'document_read' }), ...reads('a', 'b')]
    const { requests } = await play([step, 'ok'], [{}], { cap: 2 })
    expect(requests[1]).toBe('d![image omitted: 1] a+ b+')
  })

  it('gives no advice for an image that reading again would not show', async () => {
    const { requests } = await play([[call('a'), call('w', { mime: 'image/webp' }), call('b')], 'ok'], [{}])
    expect(requests[1]).toBe('a+ w![image omitted: 1] b+')
    const last = await play(
      [[call('a'), call('b'), call('w', { mime: 'image/webp', delay: 20 })], 'ok'],
      [{}],
    )
    expect(last.requests[1]).toBe('a+ b+ w![image omitted: 1]')
  })

  it('never lets the additional images of a step cost the retry of an interrupted reply', async () => {
    const shown = new Set<number>()
    for (let maxRequestBytes = 3000; maxRequestBytes <= 7600; maxRequestBytes += 40) {
      const { requests, outcomes } = await play([reads('a', 'b', 'c', 'd'), 'ok'], [{}], {
        maxRequestBytes,
        interrupt: 1,
      })
      const images = requests[1]?.split('+').length ?? 0
      if (images < 3) continue
      shown.add(images - 1)
      expect(outcomes, String(maxRequestBytes)).toEqual(['completed'])
      // The interruption takes some room itself, so a note may shrink to a label. It never disappears.
      const marked = (request = '') => request.replace(/!\[[^\]]*\]/g, '!')
      expect(marked(requests[2]), String(maxRequestBytes)).toBe(marked(requests[1]))
      expect(requests[2]).not.toContain('-')
    }
    expect([...shown].sort()).toEqual([2, 3, 4])
  })

  it.each([
    { name: 'small window', wire: { window: 37_000, output: 8_000, width: 1456 }, ids: 'abcd', shown: 2 },
    {
      name: 'much text beside the pictures',
      wire: { window: 128_000, output: 16_000, width: 1456, text: 6_000 },
      ids: 'abcdefgh',
      shown: 6,
    },
    {
      name: 'an output that could fill the window',
      wire: { window: 64_000, output: 64_000, width: 1456 },
      ids: 'abcdef',
      shown: 4,
    },
    {
      name: 'long instructions and little room for the output',
      wire: { window: 64_000, output: 200, width: 1456, system: 12_000 },
      ids: 'abcdef',
      shown: 3,
    },
  ])('sends the images of a step that fit the window and names the others ($name)', async (c) => {
    const { requests, outcomes } = await play([reads(...c.ids), 'ok', 'ok', 'ok'], [{}, {}, {}], {
      wire: c.wire,
    })
    expect(outcomes).toEqual(['completed', 'completed', 'completed'])
    const receipts = [...c.ids].map((id, i) => (i < c.ids.length - c.shown ? `${id}!${alone}` : `${id}+`))
    expect(requests[1]).toBe(receipts.join(' '))
  })

  // Admission compares only some requests with the window, by an upper bound that counts a token
  // for each character. The others may use the room that their text really leaves.
  it.each([
    { gate: 'price', window: 90_000, shown: 4 },
    { gate: 'budget', window: 90_000, shown: 3 },
    { gate: 'none', window: 90_000, shown: 6 },
    { gate: 'none', window: 60_000, shown: 4 },
  ] as const)('measures the text as admission does ($gate, $window)', async ({ gate, window, shown }) => {
    const wire = { gate, window, output: 8_000, width: 1456, text: 6_000 }
    const { requests, outcomes } = await play([reads(...'abcdef'), 'ok', 'ok'], [{}, {}], { wire })
    expect(outcomes).toEqual(['completed', 'completed'])
    expect(requests[1]?.split('+').length).toBe(shown + 1)
  })

  it.each([
    { reads: 3, perMessage: 2 },
    { reads: 2, perMessage: 1 },
    { reads: 8, perMessage: 4 },
  ])('counts the results of a step as one message ($reads files, $perMessage allowed)', async (c) => {
    const ids = 'abcdefgh'.slice(0, c.reads)
    const { requests, outcomes } = await play([reads(...ids), 'ok', 'ok'], [{}, {}], {
      perMessage: c.perMessage,
      wire: {},
    })
    expect(outcomes).toEqual(['completed', 'completed'])
    const receipts = [...ids].map((id, i) => (i < c.reads - c.perMessage ? `${id}!${alone}` : `${id}+`))
    expect(requests.slice(1)).toEqual([receipts.join(' '), receipts.join(' ')])
  })
})
