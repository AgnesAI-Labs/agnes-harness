import { InferenceEvent as InferenceEventSchema } from '@agnes/protocol/gen/model'
import { Value } from '@sinclair/typebox/value'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  callChatModalitiesImage,
  callOpenAiImages,
  callOpenRouterImages,
  clearImageEditStrategyCache,
  generateOpenAiVideo,
  KNOWN_IMAGE_MODELS,
  KNOWN_VIDEO_MODELS,
  MAX_GENERATED_IMAGE_BYTES,
  MediaAdapter,
  MediaImageSideAdapter,
  MediaImageWireError,
  MediaVideoWireError,
  pollUntilDone,
  type VideoClient,
  type WireEvent,
} from '../src/index.js'
import { fakeModel, fakeRequest } from '../testkit/index.js'

const videoModel = fakeModel({
  id: 'vid-1',
  route: 'agnes-media-video',
  cost: { input: 0, output: 20, cacheRead: 0, cacheWrite: 0 },
})

async function collect(it: AsyncIterable<WireEvent>) {
  const out: WireEvent[] = []
  for await (const e of it) out.push(e)
  return out
}
const opts = () => ({
  signal: new AbortController().signal,
  toolNames: [],
  sessionKey: 'k',
  timeoutMs: { firstToken: 1000, total: 60_000 },
})
const imgModel = fakeModel({
  id: 'img-1',
  route: 'agnes-media-image',
  cost: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 },
})

describe('media schema', () => {
  it('InferenceEvent accepts media variants', () => {
    expect(
      Value.Check(InferenceEventSchema, {
        type: 'media',
        kind: 'image',
        data: 'AAAA',
        mimeType: 'image/png',
      }),
    ).toBe(true)
    expect(
      Value.Check(InferenceEventSchema, { type: 'media', kind: 'video_job', jobId: 'j1', status: 'running' }),
    ).toBe(true)
    expect(
      Value.Check(InferenceEventSchema, { type: 'media', kind: 'video_job', jobId: 'j1', status: 'bogus' }),
    ).toBe(false)
  })
})

describe('MediaAdapter image', () => {
  it('yields one media event per image, estimated credits, then done', async () => {
    const a = new MediaAdapter({
      imageRoute: { baseUrl: 'https://media.invalid', models: [imgModel] },
      imagesImpl: async () => ({
        images: [
          { data: 'AAA', mimeType: 'image/png' },
          { data: 'BBB', mimeType: 'image/png' },
        ],
      }),
    })
    const events = await collect(
      a.stream(
        'agnes-media-image',
        fakeRequest({
          slot: 'image',
          route: 'agnes-media-image',
          model: 'img-1',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'a cat' }] }],
        }),
        opts(),
      ),
    )
    expect(events.map((e) => e.type)).toEqual(['media', 'media', 'usage', 'done'])
    expect(events[2]).toMatchObject({
      type: 'usage',
      credits: 10,
      creditSource: 'estimated',
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })
  })

  // `ImagesModels.generateImages()` never rejects: a provider failure comes back as a normal
  // `AssistantImages` value carrying `stopReason: 'error'`, not as a thrown/rejected promise. This
  // pins the behaviour that makes that distinction matter — `piImages` (and any `imagesImpl`) must
  // treat that return value as a failure and throw, so `stream()`'s try/catch turns it into the
  // adapter's terminal `error` WireEvent instead of a `done` reporting zero images. The plan's own
  // sample had no test covering this path; it is a real gap this closes.
  it('reports provider cancellation and failed submission as terminal events', async () => {
    const adapter = new MediaAdapter({
      imageRoute: { baseUrl: 'https://media.invalid', models: [imgModel] },
      imagesImpl: async () => {
        throw new DOMException('cancelled', 'AbortError')
      },
      videoRoute: { baseUrl: 'https://media.invalid', models: [videoModel] },
      videoClient: {
        submit: async () => {
          throw new Error('unavailable')
        },
        poll: async () => ({ status: 'running' }),
        cancel: async () => {},
      },
    })
    for (const slot of ['image', 'video'] as const) {
      const route = `agnes-media-${slot}`
      const model = slot === 'image' ? imgModel.id : videoModel.id
      const events = await collect(adapter.stream(route, fakeRequest({ slot, route, model }), opts()))
      expect(events).toMatchObject([
        { type: 'error', code: slot === 'image' ? 'ABORTED' : 'TRANSPORT', retryable: false },
      ])
    }
  })

  it('reports a provider stopReason:"error" result as a terminal error, not a silent empty done', async () => {
    const a = new MediaAdapter({
      imageRoute: { baseUrl: 'https://media.invalid', models: [imgModel] },
      imagesImpl: async () => {
        throw new Error('provider generation failed')
      },
    })
    const events = await collect(
      a.stream(
        'agnes-media-image',
        fakeRequest({
          slot: 'image',
          route: 'agnes-media-image',
          model: 'img-1',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'a cat' }] }],
        }),
        opts(),
      ),
    )
    expect(events).toEqual([
      {
        type: 'error',
        reason: 'error',
        code: 'TRANSPORT',
        message: 'provider generation failed',
        retryable: true,
      },
    ])
  })
})

describe('pollUntilDone', () => {
  const client = (
    seq: Array<{ status: 'running' | 'succeeded' | 'failed' }>,
  ): VideoClient & { cancelled: string[]; polls: number } => {
    let i = 0
    const c: VideoClient & { cancelled: string[]; polls: number } = {
      cancelled: [],
      polls: 0,
      submit: async () => ({ jobId: 'j1' }),
      cancel: async (id) => {
        c.cancelled.push(id)
      },
      poll: async () => {
        c.polls++
        return seq[Math.min(i++, seq.length - 1)] ?? { status: 'running' }
      },
    }
    return c
  }
  it('backs off 2s → 4s → 8s and resolves on success', async () => {
    const delays: number[] = []
    let now = 0
    const c = client([{ status: 'running' }, { status: 'running' }, { status: 'succeeded' }])
    const r = await pollUntilDone(c, 'j1', {
      sleep: async (ms) => {
        delays.push(ms)
        now += ms
      },
      clock: () => now,
      timeoutMs: 900_000,
      signal: new AbortController().signal,
    })
    expect(r.status).toBe('succeeded')
    expect(delays).toEqual([2000, 4000])
  })
  it('expires on total timeout and cancels on abort (including mid-poll, rejecting sleep, and timeout)', async () => {
    let now = 0
    const c = client([{ status: 'running' }])
    const r = await pollUntilDone(c, 'j1', {
      sleep: async (ms) => {
        now += ms
      },
      clock: () => now,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    })
    expect(r.status).toBe('expired')
    expect(c.cancelled).toEqual(['j1'])

    const ac = new AbortController()
    ac.abort()
    const c2 = client([{ status: 'running' }])
    const r2 = await pollUntilDone(c2, 'j1', {
      sleep: async () => {},
      clock: () => 0,
      timeoutMs: 10_000,
      signal: ac.signal,
    })
    expect(r2.status).toBe('cancelled')
    expect(c2.cancelled).toEqual(['j1'])

    // Abort during rejecting sleep must still cancel upstream exactly once.
    const acSleep = new AbortController()
    const c3 = client([{ status: 'running' }])
    const r3 = await pollUntilDone(c3, 'j3', {
      sleep: async (_ms, sig) => {
        acSleep.abort()
        if (sig.aborted) throw new DOMException('Aborted', 'AbortError')
      },
      clock: () => 0,
      timeoutMs: 10_000,
      signal: acSleep.signal,
    })
    expect(r3.status).toBe('cancelled')
    expect(c3.cancelled).toEqual(['j3'])

    // Abort mid-poll (in-flight poll throws ABORTED) must still cancel upstream exactly once.
    const acPoll = new AbortController()
    const pollCancelled: string[] = []
    const c4: VideoClient = {
      submit: async () => ({ jobId: 'j4' }),
      poll: async (_id, sig) => {
        acPoll.abort()
        if (sig.aborted) throw new MediaVideoWireError('ABORTED', 'cancelled mid-poll')
        return { status: 'running' }
      },
      cancel: async (id) => {
        pollCancelled.push(id)
      },
    }
    const r4 = await pollUntilDone(c4, 'j4', {
      sleep: async () => {},
      clock: () => 0,
      timeoutMs: 10_000,
      signal: acPoll.signal,
    })
    expect(r4.status).toBe('cancelled')
    expect(pollCancelled).toEqual(['j4'])

    // Synchronous throw in client.cancel() and NaN timeoutMs must still settle cleanly without hanging.
    let syncCancelAttempts = 0
    const c5: VideoClient = {
      submit: async () => ({ jobId: 'j5' }),
      poll: async () => ({ status: 'running' }),
      cancel: () => {
        syncCancelAttempts += 1
        throw new Error('sync cancel boom')
      },
    }
    const r5 = await pollUntilDone(c5, 'j5', {
      sleep: async () => {},
      clock: () => 0,
      timeoutMs: Number.NaN,
      signal: new AbortController().signal,
    })
    expect(r5.status).toBe('expired')
    expect(syncCancelAttempts).toBe(1)
  })
})

describe('MediaAdapter video', () => {
  // Regression pin: onTick's status log used to push a `succeeded` tick with no `url`, and the
  // block after pollUntilDone then yielded a *second* `succeeded` event carrying the real `url` -
  // a caller that treats the first terminal status it sees as final (a reasonable thing to do,
  // since `succeeded` is a real terminal VideoStatus) would act on the url-less one and never see
  // the real one. Exactly one `succeeded` event, carrying `url`, is correct.
  it.each([
    { scenario: 'yields exactly one succeeded event carrying the url with injected sleep', code: undefined },
    { scenario: 'cancels during the default poll wait', code: 'ABORTED' },
    { scenario: 'reclaims the job when the default poll wait reaches the deadline', code: 'TIMEOUT' },
  ])('$scenario', async ({ code }) => {
    const ac = new AbortController()
    const cancelled: string[] = []
    let polls = 0
    if (code) {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
    }
    const client: VideoClient = {
      submit: async () => ({ jobId: 'job-1' }),
      poll: async () => {
        polls++
        if (polls === 1) return { status: 'running' }
        return { status: 'succeeded', url: 'https://media.invalid/job-1.mp4' }
      },
      cancel: async (id) => {
        cancelled.push(id)
      },
    }
    const a = new MediaAdapter({
      imageRoute: { baseUrl: 'https://media.invalid', models: [] },
      videoRoute: { baseUrl: 'https://media.invalid', models: [videoModel] },
      videoClient: client,
      ...(code ? { videoTimeoutMs: 1000 } : { sleep: async () => {}, clock: () => 0 }),
    })
    const result = collect(
      a.stream(
        'agnes-media-video',
        fakeRequest({
          slot: 'video',
          route: 'agnes-media-video',
          model: 'vid-1',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'a cat running' }] }],
        }),
        { ...opts(), signal: ac.signal },
      ),
    )
    if (code) {
      await vi.advanceTimersByTimeAsync(500)
      expect(polls).toBe(1)
      expect(cancelled).toEqual([])
      if (code === 'ABORTED') ac.abort()
      else await vi.advanceTimersByTimeAsync(500)

      expect((await result).at(-1)).toMatchObject({ type: 'error', code })
      expect(cancelled).toEqual(['job-1'])
      return
    }
    const events = await result
    const jobEvents = events.filter((e) => e.type === 'media' && e.kind === 'video_job')
    expect(jobEvents).toEqual([
      { type: 'media', kind: 'video_job', jobId: 'job-1', status: 'submitted' },
      { type: 'media', kind: 'video_job', jobId: 'job-1', status: 'running' },
      {
        type: 'media',
        kind: 'video_job',
        jobId: 'job-1',
        status: 'succeeded',
        url: 'https://media.invalid/job-1.mp4',
      },
    ])
    expect(events.map((e) => e.type)).toEqual(['media', 'media', 'media', 'usage', 'done'])
  })
})

describe('wire-image adapters', () => {
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')

  it('includes OpenRouter built-in image models in KNOWN_IMAGE_MODELS', () => {
    expect(KNOWN_IMAGE_MODELS.has('google/gemini-2.5-flash-image')).toBe(true)
    expect(KNOWN_IMAGE_MODELS.has('black-forest-labs/flux.2-pro')).toBe(true)
  })

  it('calls chat-modalities endpoint with reference images and decodes data URLs', async () => {
    let seenUrl = ''
    let seenBody: Record<string, unknown> = {}
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url)
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: 'A stylized illustration',
                images: [{ image_url: { url: `data:image/png;base64,${pngB64}` } }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof globalThis.fetch

    const res = await callChatModalitiesImage({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-test-secret',
      model: 'google/gemini-2.5-flash-image',
      prompt: 'make it watercolor',
      aspectRatio: '16:9',
      referenceImages: [{ data: pngB64, mimeType: 'image/png' }],
      signal: new AbortController().signal,
      fetchImpl,
    })

    expect(seenUrl).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(seenBody.modalities).toEqual(['image', 'text'])
    expect(seenBody.image_config).toEqual({ aspect_ratio: '16:9' })
    expect(res.images).toHaveLength(1)
    expect(res.images[0]?.mimeType).toBe('image/png')
    expect(res.images[0]?.revisedPrompt).toBe('A stylized illustration')
  })

  it('decodes a native data URL using its declared media type', async () => {
    const result = await callOpenRouterImages({
      baseUrl: 'https://openrouter.ai/api/v1/',
      apiKey: 'sk-test',
      model: 'black-forest-labs/flux.2-pro',
      prompt: 'draw a cat',
      signal: new AbortController().signal,
      fetchImpl: async (url) => {
        expect(url).toBe('https://openrouter.ai/api/v1/images')
        return Response.json({ data: [{ b64_json: `data:image/png;base64,${pngB64}` }] })
      },
    })
    expect(result.images).toEqual([{ bytes: Buffer.from(pngB64, 'base64'), mimeType: 'image/png' }])
  })

  it.each([
    ['missing type', { b64_json: pngB64 }],
    ['unsupported type', { b64_json: `data:image/svg+xml;base64,${pngB64}` }],
    ['conflicting type', { b64_json: `data:image/png;base64,${pngB64}`, media_type: 'image/jpeg' }],
    ['malformed data', { b64_json: 'not/base64!', media_type: 'image/png' }],
    ['oversized image', { media_type: 'image/png' }],
  ])('refuses a native image with %s', async (kind, item) => {
    const b64Json =
      kind === 'oversized image' ? 'A'.repeat(4 * Math.ceil((MAX_GENERATED_IMAGE_BYTES + 1) / 3)) : undefined
    await expect(
      callOpenRouterImages({
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test',
        model: 'black-forest-labs/flux.2-pro',
        prompt: 'draw a cat',
        signal: new AbortController().signal,
        fetchImpl: async () =>
          Response.json({ data: [{ ...item, ...(b64Json ? { b64_json: b64Json } : {}) }] }),
      }),
    ).rejects.toMatchObject({ code: 'FORMAT' })
  })

  it.each(['1280x720', '1K'])(
    'sends native payload size %s and returns the provider body unchanged',
    async (size) => {
      const model = 'black-forest-labs/flux.2-pro'
      const route = 'agnes-media-image'
      const baseUrl = 'https://openrouter.ai/api/v1'
      const raw = `{\n  "data": [{"b64_json":"${pngB64}","media_type":"image/png"}]\n}`
      const calls: { url: string; body: unknown }[] = []
      const adapter = new MediaImageSideAdapter({
        routes: [
          { route, api: route, baseUrl, models: [fakeModel({ id: model, route, api: route, baseUrl })] },
        ],
        network: () => ({
          async fetch(url, options) {
            calls.push({ url: String(url), body: JSON.parse(String(options?.body)) })
            return new Response(raw)
          },
          async close() {},
        }),
      })
      try {
        adapter.bindCredential(route, 'sk-test')
        const events = await collect(
          adapter.stream(
            route,
            fakeRequest({ slot: 'image', route, model, payload: { op: 'image', prompt: 'cat', size } }),
            opts(),
          ),
        )
        expect(calls).toEqual([
          {
            url: `${baseUrl}/images`,
            body: { model, prompt: 'cat', response_format: 'b64_json', size },
          },
        ])
        expect(events).toEqual([{ type: 'text_delta', delta: raw }])
      } finally {
        await adapter.dispose()
      }
    },
  )

  it.each([
    ['URL only', { data: [{ url: 'https://cdn.example/cat.png', media_type: 'image/png' }] }],
    ['no images', { data: [] }],
    ['unsupported MIME', { data: [{ b64_json: pngB64, media_type: 'image/svg+xml' }] }],
  ])(
    'refuses native payload success with %s but preserves saved and explicit chat and OpenAI',
    async (_kind, response) => {
      const model = 'black-forest-labs/flux.2-pro'
      const route = 'agnes-media-image'
      const baseUrl = 'https://openrouter.ai/api/v1'
      const raw = JSON.stringify(response)
      const urls: string[] = []
      const adapter = new MediaImageSideAdapter({
        routes: [
          {
            route,
            api: route,
            baseUrl,
            models: [fakeModel({ id: model, route, api: route, baseUrl, mediaWire: 'chat-modalities' })],
          },
        ],
        network: () => ({
          fetch: async (url) => {
            urls.push(String(url))
            return new Response(raw)
          },
          close: async () => {},
        }),
      })
      try {
        adapter.bindCredential(route, 'sk-test')
        const send = (wire?: string) =>
          collect(
            adapter.stream(
              route,
              fakeRequest({
                slot: 'image',
                route,
                model,
                payload: { op: 'image', prompt: 'cat', ...(wire ? { wire } : {}) },
              }),
              opts(),
            ),
          )
        expect(await send()).toEqual([{ type: 'text_delta', delta: raw }])
        expect(urls).toEqual([`${baseUrl}/chat/completions`])
        const [native, chat, openai] = await Promise.all([
          send('openrouter-images'),
          send('chat-modalities'),
          send('openai-images'),
        ])
        expect(native).toMatchObject([{ type: 'error', code: 'FORMAT', retryable: false }])
        expect(chat).toEqual([{ type: 'text_delta', delta: raw }])
        expect(openai).toEqual([{ type: 'text_delta', delta: raw }])
      } finally {
        await adapter.dispose()
      }
    },
  )

  it('redacts errors and classifies 401 as AUTH without leaking body or key', async () => {
    const fetchImpl = (async () =>
      new Response('secret-key-echo sk-test-secret', { status: 401 })) as typeof globalThis.fetch
    await expect(
      callChatModalitiesImage({
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test-secret',
        model: 'google/gemini-2.5-flash-image',
        prompt: 'cat',
        signal: new AbortController().signal,
        fetchImpl,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaImageWireError && err.code === 'AUTH' && !err.message.includes('sk-test-secret'),
    )
  })

  it('supports OpenAI /images/generations and /images/edits', async () => {
    const urls: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      urls.push(String(url))
      return new Response(JSON.stringify({ data: [{ b64_json: pngB64, revised_prompt: 'refined cat' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch

    const gen = await callOpenAiImages({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-image-1',
      prompt: 'cat',
      aspectRatio: '1:1',
      signal: new AbortController().signal,
      fetchImpl,
    })
    expect(urls[0]).toBe('https://api.openai.com/v1/images/generations')
    expect(gen.images[0]?.revisedPrompt).toBe('refined cat')

    await callOpenAiImages({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-image-1',
      prompt: 'add hat',
      referenceImages: [{ data: pngB64, mimeType: 'image/png' }],
      signal: new AbortController().signal,
      fetchImpl,
    })
    expect(urls[1]).toBe('https://api.openai.com/v1/images/edits')
  })

  it('sends Agnes Image edits directly to /images/generations JSON with image array, ratio and return_base64', async () => {
    clearImageEditStrategyCache()
    const seen: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response(JSON.stringify({ data: [{ b64_json: pngB64 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch

    const res = await callOpenAiImages({
      baseUrl: 'https://api.agnes-ai.cn/v1',
      apiKey: 'sk-test',
      model: 'agnes-image-2.5-flash',
      prompt: '把铲子换成树枝',
      aspectRatio: '4:3',
      referenceImages: [{ data: pngB64, mimeType: 'image/png' }],
      signal: new AbortController().signal,
      fetchImpl,
    })

    expect(res.images).toHaveLength(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://api.agnes-ai.cn/v1/images/generations')
    expect(seen[0]?.body).toMatchObject({
      model: 'agnes-image-2.5-flash',
      prompt: '把铲子换成树枝',
      ratio: '4:3',
      return_base64: true,
      image: [`data:image/png;base64,${pngB64}`],
    })
  })

  it('auto-detects edit protocol on gateway 403/404 refusal, falls back across protocols, and caches per (baseUrl, model)', async () => {
    clearImageEditStrategyCache()
    const calls: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      const target = String(url)
      calls.push(target)
      if (target.endsWith('/images/edits')) {
        return new Response(JSON.stringify({ error: { message: 'edits endpoint disabled' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ data: [{ b64_json: pngB64 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch

    // 1st edit on an unknown model: tries /images/edits -> 403 -> falls back to /images/generations JSON
    await callOpenAiImages({
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
      model: 'custom-image-v3',
      prompt: 'add sunglasses',
      referenceImages: [{ data: pngB64, mimeType: 'image/png' }],
      signal: new AbortController().signal,
      fetchImpl,
    })
    expect(calls).toEqual([
      'https://relay.example.com/v1/images/edits',
      'https://relay.example.com/v1/images/generations',
    ])

    // 2nd edit hits the cached strategy directly with zero wasted probe
    calls.length = 0
    await callOpenAiImages({
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
      model: 'custom-image-v3',
      prompt: 'change background',
      referenceImages: [{ data: pngB64, mimeType: 'image/png' }],
      signal: new AbortController().signal,
      fetchImpl,
    })
    expect(calls).toEqual(['https://relay.example.com/v1/images/generations'])

    // Unknown model rejecting both /images/edits (404) and /images/generations (404) falls back to /chat/completions
    const chatCalls: string[] = []
    const chatFallbackFetch = (async (url: string | URL | Request) => {
      const target = String(url)
      chatCalls.push(target)
      if (target.endsWith('/chat/completions')) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${pngB64}` } }] } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: { message: 'not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch

    const chatRes = await callOpenAiImages({
      baseUrl: 'https://chat-only.example.com/v1',
      apiKey: 'sk-test',
      model: 'multimodal-image-v1',
      prompt: 'recolor',
      referenceImages: [{ data: pngB64, mimeType: 'image/png' }],
      signal: new AbortController().signal,
      fetchImpl: chatFallbackFetch,
    })
    expect(chatRes.images).toHaveLength(1)
    expect(chatCalls).toEqual([
      'https://chat-only.example.com/v1/images/edits',
      'https://chat-only.example.com/v1/images/generations',
      'https://chat-only.example.com/v1/chat/completions',
    ])
  })

  it('never falls back to another protocol on 401 auth errors, 429 rate limits, 500 server faults, or safety refusals', async () => {
    for (const [status, body] of [
      [401, { error: { message: 'invalid api key' } }],
      [429, { error: { message: 'rate limit exceeded' } }],
      [500, { error: { message: 'internal server error' } }],
      [400, { error: { message: 'rejected by safety policy filter' } }],
    ] as const) {
      clearImageEditStrategyCache()
      const calls: string[] = []
      const fetchImpl = (async (url: string | URL | Request) => {
        calls.push(String(url))
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof globalThis.fetch

      await expect(
        callOpenAiImages({
          baseUrl: 'https://strict.example.com/v1',
          apiKey: 'sk-test',
          model: 'gpt-image-2',
          prompt: 'edit',
          referenceImages: [{ data: pngB64, mimeType: 'image/png' }],
          signal: new AbortController().signal,
          fetchImpl,
        }),
      ).rejects.toBeInstanceOf(MediaImageWireError)
      expect(calls).toHaveLength(1)
    }
  })

  it('blocks non-public image result URLs and routes external CDN downloads through downloadFetch', async () => {
    const blockedUrls = [
      'http://127.0.0.1:4180/secret.png',
      'http://localhost:4180/secret.png',
      'http://localhost.:4180/secret.png',
      'http://sub.localhost./secret.png',
      'http://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/internal.png',
      'https://[::1]/secret.png',
      'https://[::ffff:127.0.0.1]/secret.png',
      'https://[::7f00:1]/secret.png',
      'https://user:pass@cdn.example.com/secret.png',
    ]
    for (const badUrl of blockedUrls) {
      let downloadAttempts = 0
      const fetchImpl = (async (url: string | URL | Request) => {
        if (String(url).endsWith('/images/generations')) {
          return new Response(JSON.stringify({ data: [{ url: badUrl }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        downloadAttempts += 1
        return new Response(Buffer.from(pngB64, 'base64'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }) as typeof globalThis.fetch

      await expect(
        callOpenAiImages({
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-test',
          model: 'gpt-image-1',
          prompt: 'cat',
          signal: new AbortController().signal,
          fetchImpl,
          downloadFetch: (async () => {
            downloadAttempts += 1
            return new Response(Buffer.from(pngB64, 'base64'), {
              status: 200,
              headers: { 'content-type': 'image/png' },
            })
          }) as typeof globalThis.fetch,
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof MediaImageWireError && err.code === 'FORMAT')
      expect(downloadAttempts).toBe(0)
    }

    const downloadSeen: string[] = []
    const res = await callOpenAiImages({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-image-1',
      prompt: 'cat',
      signal: new AbortController().signal,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ url: 'https://cdn.example.com/cat.png' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof globalThis.fetch,
      downloadFetch: (async (url: string | URL | Request) => {
        downloadSeen.push(String(url))
        return new Response(Buffer.from(pngB64, 'base64'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }) as typeof globalThis.fetch,
    })
    expect(res.images).toHaveLength(1)
    expect(downloadSeen).toEqual(['https://cdn.example.com/cat.png'])
  })
})

describe('wire-video OpenAI /v1/videos', () => {
  it.each(['injected', 'default'])('runs Sora submit, poll and download with %s sleep', async (sleep) => {
    expect(KNOWN_VIDEO_MODELS.has('sora-2')).toBe(true)
    const calls: string[] = []
    let polls = 0
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      calls.push(`${init?.method ?? 'GET'} ${target}`)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_123', status: 'queued' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_123') && init?.method === 'GET') {
        polls++
        if (polls === 1) {
          return new Response(JSON.stringify({ id: 'vid_123', status: 'in_progress', progress: 45 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ id: 'vid_123', status: 'completed', progress: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_123/content')) {
        return new Response(mp4Bytes, {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch

    const updates: Array<{ status: string; progress?: number }> = []
    if (sleep === 'default') {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
    }
    const result = generateOpenAiVideo({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-video',
      model: 'sora-2',
      prompt: 'a cat surfing at sunset',
      aspectRatio: '16:9',
      durationSec: 4,
      signal: new AbortController().signal,
      fetchImpl,
      ...(sleep === 'injected' ? { sleep: async () => undefined } : {}),
      onProgress: (u) => updates.push(u),
    })

    if (sleep === 'default') {
      await vi.advanceTimersByTimeAsync(0)
      expect(updates.map((u) => u.status)).toEqual(['submitted', 'running'])
      await vi.advanceTimersByTimeAsync(3000)
    }

    const res = await result
    expect(res.jobId).toBe('vid_123')
    expect(res.mimeType).toBe('video/mp4')
    expect(res.bytes).toEqual(mp4Bytes)
    expect(updates.map((u) => u.status)).toEqual(['submitted', 'running', 'succeeded'])
    expect(updates[1]?.progress).toBe(45)
    expect(calls).toEqual([
      'POST https://api.openai.com/v1/videos',
      'GET https://api.openai.com/v1/videos/vid_123',
      'GET https://api.openai.com/v1/videos/vid_123',
      'GET https://api.openai.com/v1/videos/vid_123/content',
    ])
  })

  it('adapts Agnes Video 2.5 Flash submit mode/size/aspect_ratio, video_id polling via /agnesapi, and CDN download', async () => {
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
    const calls: string[] = []
    let submitBody: Record<string, unknown> | undefined
    let cdnAuthHeader: string | null = null
    let polls = 0

    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      calls.push(`${init?.method ?? 'GET'} ${target}`)
      if (target === 'https://apihub.agnes-ai.com/v1/videos' && init?.method === 'POST') {
        submitBody = JSON.parse(String(init.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            id: 'task_999',
            task_id: 'task_999',
            video_id: 'video_abc',
            status: 'queued',
            progress: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (
        target === 'https://apihub.agnes-ai.com/agnesapi?video_id=video_abc&model_name=agnes-video-2.5-flash'
      ) {
        polls += 1
        return new Response(
          JSON.stringify(
            polls === 1
              ? { id: 'task_999', status: 'in_progress', progress: 50 }
              : {
                  id: 'task_999',
                  status: 'completed',
                  progress: 100,
                  url: 'https://cdn.agnes-ai.com/out/video_abc.mp4',
                },
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (target === 'https://cdn.agnes-ai.com/out/video_abc.mp4') {
        cdnAuthHeader = new Headers(init?.headers).get('authorization')
        return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      return new Response('unexpected', { status: 404 })
    }) as typeof globalThis.fetch

    const res = await generateOpenAiVideo({
      baseUrl: 'https://apihub.agnes-ai.com/v1',
      apiKey: 'sk-agnes-test',
      model: 'agnes-video-2.5-flash',
      prompt: 'kitten yawning on sunny windowsill',
      size: '2K',
      aspectRatio: '16:9',
      durationSec: 4,
      signal: new AbortController().signal,
      fetchImpl,
      sleep: async () => undefined,
    })

    expect(submitBody).toEqual({
      model: 'agnes-video-2.5-flash',
      prompt: 'kitten yawning on sunny windowsill',
      mode: 'text',
      seconds: '4',
      size: '720P',
      aspect_ratio: '16:9',
    })
    expect(res.jobId).toBe('video_abc')
    expect(res.mimeType).toBe('video/mp4')
    expect(res.bytes).toEqual(mp4Bytes)
    expect(cdnAuthHeader).toBeNull()
    expect(calls).toEqual([
      'POST https://apihub.agnes-ai.com/v1/videos',
      'GET https://apihub.agnes-ai.com/agnesapi?video_id=video_abc&model_name=agnes-video-2.5-flash',
      'GET https://apihub.agnes-ai.com/agnesapi?video_id=video_abc&model_name=agnes-video-2.5-flash',
      'GET https://cdn.agnes-ai.com/out/video_abc.mp4',
    ])
  })

  it('cancels upstream job when signal aborts', async () => {
    const cancelled: string[] = []
    const ac = new AbortController()
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_abort' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_abort') && init?.method === 'GET') {
        return new Response(JSON.stringify({ id: 'vid_abort', status: 'in_progress', progress: 10 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_abort') && init?.method === 'DELETE') {
        cancelled.push(target)
        return new Response(null, { status: 204 })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof globalThis.fetch

    await expect(
      generateOpenAiVideo({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-video',
        model: 'sora-2',
        prompt: 'abort me',
        signal: ac.signal,
        fetchImpl,
        sleep: async () => {
          ac.abort()
        },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'ABORTED')
    expect(cancelled).toEqual(['https://api.openai.com/v1/videos/vid_abort'])
  })

  it('cancels upstream job once when aborted mid-poll or when local timeout expires', async () => {
    // 1) Abort while GET /videos/{id} is in flight
    const midPollCancelled: string[] = []
    const ac = new AbortController()
    const midPollFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_mid_poll' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_mid_poll') && init?.method === 'GET') {
        ac.abort()
        throw new DOMException('Aborted', 'AbortError')
      }
      if (target.endsWith('/videos/vid_mid_poll') && init?.method === 'DELETE') {
        midPollCancelled.push(target)
        return new Response(null, { status: 204 })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof globalThis.fetch

    await expect(
      generateOpenAiVideo({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-video',
        model: 'sora-2',
        prompt: 'stop mid-poll',
        signal: ac.signal,
        fetchImpl: midPollFetch,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'ABORTED')
    expect(midPollCancelled).toEqual(['https://api.openai.com/v1/videos/vid_mid_poll'])

    // 2) Local timeout expires -> upstream DELETE (and 405 fallback POST /cancel) fires once
    const timeoutCancelCalls: string[] = []
    let now = 0
    const timeoutFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_timeout' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_timeout') && init?.method === 'GET') {
        return new Response(JSON.stringify({ id: 'vid_timeout', status: 'in_progress', progress: 20 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_timeout') && init?.method === 'DELETE') {
        timeoutCancelCalls.push(`DELETE ${target}`)
        return new Response(null, { status: 405 })
      }
      if (target.endsWith('/videos/vid_timeout/cancel') && init?.method === 'POST') {
        timeoutCancelCalls.push(`POST ${target}`)
        return new Response(null, { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof globalThis.fetch

    await expect(
      generateOpenAiVideo({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-video',
        model: 'sora-2',
        prompt: 'timeout me',
        timeoutMs: 5_000,
        clock: () => now,
        sleep: async (ms) => {
          now += ms
        },
        signal: new AbortController().signal,
        fetchImpl: timeoutFetch,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'TIMEOUT')
    expect(timeoutCancelCalls).toEqual([
      'DELETE https://api.openai.com/v1/videos/vid_timeout',
      'POST https://api.openai.com/v1/videos/vid_timeout/cancel',
    ])
  })

  it('blocks loopback/private video URLs and cross-origin 302 redirects to local services', async () => {
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
    const blockedTargets = [
      'http://127.0.0.1:4180/admin.mp4',
      'http://localhost:4180/admin.mp4',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/internal.mp4',
      'https://[::1]/local.mp4',
      'https://user:pass@cdn.example.com/v.mp4',
    ]

    for (const badUrl of blockedTargets) {
      let leakedFetch = false
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url)
        if (target.endsWith('/videos') && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'vid_ssrf' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (target.endsWith('/videos/vid_ssrf') && init?.method === 'GET') {
          return new Response(JSON.stringify({ id: 'vid_ssrf', status: 'completed', video_url: badUrl }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        leakedFetch = true
        return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
      }) as typeof globalThis.fetch

      await expect(
        generateOpenAiVideo({
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-test-video',
          model: 'sora-2',
          prompt: 'ssrf direct',
          signal: new AbortController().signal,
          fetchImpl,
          sleep: async () => undefined,
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'FORMAT')
      expect(leakedFetch).toBe(false)
    }

    // 302 redirect from /videos/{id}/content -> http://127.0.0.1:4180/secret must be blocked.
    let hitRedirectTarget = false
    const redirectFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_redir' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_redir') && init?.method === 'GET') {
        return new Response(JSON.stringify({ id: 'vid_redir', status: 'completed' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_redir/content')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:4180/secret' },
        })
      }
      hitRedirectTarget = true
      return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
    }) as typeof globalThis.fetch

    await expect(
      generateOpenAiVideo({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-video',
        model: 'sora-2',
        prompt: 'ssrf redirect',
        signal: new AbortController().signal,
        fetchImpl: redirectFetch,
        sleep: async () => undefined,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'FORMAT')
    expect(hitRedirectTarget).toBe(false)

    // External CDN redirect back to base.origin must NEVER re-attach Authorization or regain loopback trust.
    let hop2Auth: string | null = 'UNSET'
    const backRedirectFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_back' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_back') && init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            id: 'vid_back',
            status: 'completed',
            video_url: 'https://cdn.thirdparty.example/v.mp4',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (target === 'https://cdn.thirdparty.example/v.mp4') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://api.openai.com/v1/admin/secret' },
        })
      }
      if (target === 'https://api.openai.com/v1/admin/secret') {
        hop2Auth = new Headers(init?.headers).get('authorization')
        return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      return new Response('unexpected', { status: 404 })
    }) as typeof globalThis.fetch

    await generateOpenAiVideo({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-super-secret',
      model: 'sora-2',
      prompt: 'redirect back auth check',
      signal: new AbortController().signal,
      fetchImpl: backRedirectFetch,
      sleep: async () => undefined,
    })
    expect(hop2Auth).toBeNull()

    // External CDN redirecting back to a loopback baseUrl must be rejected (cannot regain loopback exemption).
    let hitLoopbackOnHop2 = false
    const loopbackBackRedirect = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_lb' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_lb') && init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            id: 'vid_lb',
            status: 'completed',
            video_url: 'https://cdn.thirdparty.example/v.mp4',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (target === 'https://cdn.thirdparty.example/v.mp4') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:19999/internal' },
        })
      }
      hitLoopbackOnHop2 = true
      return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
    }) as typeof globalThis.fetch

    await expect(
      generateOpenAiVideo({
        baseUrl: 'http://127.0.0.1:19999/v1',
        apiKey: 'sk-local',
        model: 'sora-2',
        prompt: 'loopback pivot check',
        signal: new AbortController().signal,
        fetchImpl: loopbackBackRedirect,
        sleep: async () => undefined,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'FORMAT')
    expect(hitLoopbackOnHop2).toBe(false)

    // Path-traversal jobId ("..") must be rejected at submit.
    await expect(
      generateOpenAiVideo({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        model: 'sora-2',
        prompt: 'traversal id',
        signal: new AbortController().signal,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ id: '..' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof globalThis.fetch,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'FORMAT')
  })

  it('cancels upstream when onProgress throws, falls back on 404 cancel, and rejects aborted partial video downloads', async () => {
    const cancelCalls: string[] = []
    const onProgressFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_cb_err' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_cb_err') && init?.method === 'DELETE') {
        cancelCalls.push(`DELETE ${target}`)
        return new Response(null, { status: 404 })
      }
      if (target.endsWith('/videos/vid_cb_err/cancel') && init?.method === 'POST') {
        cancelCalls.push(`POST ${target}`)
        return new Response(null, { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof globalThis.fetch

    await expect(
      generateOpenAiVideo({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-video',
        model: 'sora-2',
        prompt: 'callback error',
        signal: new AbortController().signal,
        fetchImpl: onProgressFetch,
        onProgress: (u) => {
          if (u.status === 'submitted') throw new Error('consumer failed')
        },
      }),
    ).rejects.toThrow('consumer failed')
    expect(cancelCalls).toEqual([
      'DELETE https://api.openai.com/v1/videos/vid_cb_err',
      'POST https://api.openai.com/v1/videos/vid_cb_err/cancel',
    ])

    // Aborting mid-download must throw ABORTED instead of returning truncated MP4 bytes as success.
    const ac = new AbortController()
    const partialDownloadFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/videos') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'vid_dl_abort' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_dl_abort') && init?.method === 'GET') {
        return new Response(JSON.stringify({ id: 'vid_dl_abort', status: 'completed' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target.endsWith('/videos/vid_dl_abort/content')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x00, 0x00, 0x00, 0x18]))
            ac.abort()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      return new Response('unexpected', { status: 404 })
    }) as typeof globalThis.fetch

    await expect(
      generateOpenAiVideo({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-video',
        model: 'sora-2',
        prompt: 'abort download',
        signal: ac.signal,
        fetchImpl: partialDownloadFetch,
        sleep: async () => undefined,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MediaVideoWireError && err.code === 'ABORTED')
  })

  it('MediaAdapter streams video progress events immediately instead of buffering', async () => {
    let polls = 0
    const order: string[] = []
    const client: VideoClient = {
      submit: async () => ({ jobId: 'j_stream' }),
      poll: async () => {
        polls++
        order.push(`poll:${polls}`)
        return polls === 1 ? { status: 'running' } : { status: 'succeeded', url: 'https://cdn.example/v.mp4' }
      },
      cancel: async () => undefined,
    }
    const adapter = new MediaAdapter({
      imageRoute: { baseUrl: 'https://media.invalid', models: [imgModel] },
      videoRoute: { baseUrl: 'https://media.invalid', models: [videoModel] },
      videoClient: client,
      sleep: async () => undefined,
    })
    for await (const ev of adapter.stream(
      'agnes-media-video',
      fakeRequest({
        slot: 'video',
        route: 'agnes-media-video',
        model: 'vid-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'stream test' }] }],
      }),
      opts(),
    )) {
      if (ev.type === 'media' && ev.kind === 'video_job') order.push(`yield:${ev.status}`)
    }
    // `yield:running` must arrive BEFORE `poll:2` proves real-time streaming rather than post-poll buffering.
    expect(order).toEqual(['yield:submitted', 'poll:1', 'yield:running', 'poll:2', 'yield:succeeded'])

    // Breaking out right after `submitted` (before poll starts) must still cancel upstream once.
    const earlyCancelled: string[] = []
    const earlyAdapter = new MediaAdapter({
      imageRoute: { baseUrl: 'https://media.invalid', models: [imgModel] },
      videoRoute: { baseUrl: 'https://media.invalid', models: [videoModel] },
      videoClient: {
        submit: async () => ({ jobId: 'j_early_break' }),
        poll: async () => ({ status: 'running' }),
        cancel: async (id) => {
          earlyCancelled.push(id)
        },
      },
      sleep: async () => undefined,
    })
    for await (const ev of earlyAdapter.stream(
      'agnes-media-video',
      fakeRequest({
        slot: 'video',
        route: 'agnes-media-video',
        model: 'vid-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'early break' }] }],
      }),
      opts(),
    )) {
      if (ev.type === 'media' && ev.kind === 'video_job' && ev.status === 'submitted') break
    }
    expect(earlyCancelled).toEqual(['j_early_break'])
  })
})
