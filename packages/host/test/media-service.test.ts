import type { MediaImageRequest } from '@agnes/extension-api'
import type { ConfigAccount, ModelSlotsSnapshot } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { buildMediaCatalog, MediaService, resolveMediaCandidates } from '../src/index.js'

const openRouterAccount: ConfigAccount = {
  accountId: 'acct-or',
  label: 'OpenRouter',
  providerId: 'openrouter',
  route: 'account-acct-or',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'anthropic/claude-sonnet-4',
  models: [
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
    { id: 'google/gemini-2.5-flash-image', name: 'Gemini 2.5 Flash Image' },
  ],
  enabled: true,
  credentialConfigured: true,
}

const customAccount: ConfigAccount = {
  accountId: 'acct-custom',
  label: 'My Relay',
  providerId: 'openai-compatible',
  route: 'account-acct-custom',
  baseUrl: 'https://relay.example/v1',
  model: 'relay-chat',
  models: [
    {
      id: 'relay-img',
      name: 'Relay Image',
      mediaCapabilities: ['image'],
      mediaWire: 'openai-images',
    },
    {
      id: 'gpt-image-2',
      name: 'GPT Image 2',
    },
  ],
  enabled: true,
  credentialConfigured: true,
}

const dedicatedAccount: ConfigAccount = {
  accountId: 'acct-media',
  label: 'Dedicated Media',
  providerId: 'agnes-media-image',
  route: 'account-acct-media',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'black-forest-labs/flux.2-pro',
  models: [
    {
      id: 'black-forest-labs/flux.2-pro',
      name: 'Flux 2 Pro',
      contextWindow: 65536,
      maxTokens: 4096,
      mediaCapabilities: ['image'],
      mediaWire: 'openrouter-images',
    },
  ],
  enabled: true,
  credentialConfigured: true,
}

describe('MediaCapabilityResolver & MediaService', () => {
  it('merges existing-auto, existing-manual, and dedicated candidates without duplicates', () => {
    const candidates = resolveMediaCandidates([openRouterAccount, customAccount, dedicatedAccount])
    expect(candidates.map((c) => [c.model, c.source, c.wire])).toEqual([
      ['google/gemini-2.5-flash-image', 'existing-auto', 'openrouter-images'],
      ['relay-img', 'existing-manual', 'openai-images'],
      ['gpt-image-2', 'existing-auto', 'openai-images'],
      ['black-forest-labs/flux.2-pro', 'dedicated', 'openrouter-images'],
    ])
  })

  it('auto-selects by priority dedicated > existing-auto > existing-manual and respects explicit slot', async () => {
    // Dedicated beats existing-auto and existing-manual when no explicit slot is set
    const withDedicated = buildMediaCatalog([customAccount, openRouterAccount, dedicatedAccount], {})
    expect(withDedicated.image).toEqual({
      route: 'account-acct-media',
      model: 'black-forest-labs/flux.2-pro',
      automatic: true,
    })

    // existing-auto beats existing-manual when no dedicated model is present
    const autoVsManual = buildMediaCatalog([customAccount], {})
    expect(autoVsManual.image).toEqual({
      route: 'account-acct-custom',
      model: 'gpt-image-2',
      automatic: true,
    })

    // Explicit slot overrides automatic priority
    const explicit = buildMediaCatalog([openRouterAccount, dedicatedAccount], {
      image: { route: 'account-acct-or', model: 'google/gemini-2.5-flash-image' },
    })
    expect(explicit.image).toEqual({
      route: 'account-acct-or',
      model: 'google/gemini-2.5-flash-image',
      automatic: false,
    })

    // Disabled/removed explicit slot falls back to remaining candidates, or credential-missing if none remain
    const fallback = buildMediaCatalog([openRouterAccount, dedicatedAccount], {
      image: { route: 'account-removed', model: 'dead-image-model' },
    })
    expect(fallback.image).toEqual({
      route: 'account-acct-media',
      model: 'black-forest-labs/flux.2-pro',
      automatic: true,
    })
    const noneLeft = buildMediaCatalog([], {
      image: { route: 'account-removed', model: 'dead-image-model' },
    })
    expect(noneLeft.imageReason).toBe('credential-missing')

    const slots: ModelSlotsSnapshot = { revision: 1, slots: {} }
    const port = new MediaService({
      configuration: {
        mediaAccounts: async () => [dedicatedAccount],
        modelSlots: async () => slots,
      },
    }).asPort()
    expect(await port.hasCapability('image')).toBe(true)
    slots.slots.image = null
    expect(await port.hasCapability('image')).toBe(false)
    await expect(port.generateImage({ prompt: 'test' }, new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
    })
  })

  it('generates images through MediaGenerationPort using resolved route credentials', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const pngB64 = pngBytes.toString('base64')
    const urls: string[] = []
    const slots: ModelSlotsSnapshot = {
      revision: 1,
      slots: { image: { route: 'account-acct-or', model: 'google/gemini-2.5-flash-image' } },
    }
    let published = buildMediaCatalog([openRouterAccount], slots.slots)
    let revoked = false
    const service = new MediaService({
      publishedDefaults: () => published,
      configuration: {
        mediaAccounts: async () => [openRouterAccount],
        modelSlots: async () => slots,
        resolveRouteCredential: async (route: string) =>
          !revoked && route === 'account-acct-or'
            ? { baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-test', providerId: 'openrouter' }
            : undefined,
      },
      fetchImpl: async (url) => {
        urls.push(String(url))
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: 'neon cat',
                  images: [{ image_url: { url: `data:image/png;base64,${pngB64}` } }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const port = service.asPort()
    expect(await port.hasCapability('image')).toBe(true)
    // A slot write is not a publication. Failed updates keep the previously selected route.
    slots.slots.image = null
    expect(await port.hasCapability('image')).toBe(true)
    const outputs = await port.generateImage(
      { prompt: 'draw a neon cat', aspectRatio: '16:9' },
      new AbortController().signal,
    )
    expect(urls).toEqual(['https://openrouter.ai/api/v1/chat/completions'])
    expect(outputs).toHaveLength(1)
    expect(outputs[0]?.model).toBe('google/gemini-2.5-flash-image')
    expect(outputs[0]?.mimeType).toBe('image/png')
    expect(Buffer.from(outputs[0]!.bytes)).toEqual(pngBytes)

    revoked = true
    await expect(port.generateImage({ prompt: 'test' }, new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
    })
    revoked = false
    published = buildMediaCatalog([openRouterAccount], slots.slots)
    expect(await port.hasCapability('image')).toBe(false)
    await expect(port.generateImage({ prompt: 'test' }, new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(urls).toHaveLength(1)
    delete slots.slots.image

    // Upstream image errors must preserve the model tag and real upstream error body.
    const failingService = new MediaService({
      configuration: {
        mediaAccounts: async () => [openRouterAccount],
        modelSlots: async () => slots,
        resolveRouteCredential: async (route: string) =>
          route === 'account-acct-or'
            ? { baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-test', providerId: 'openrouter' }
            : undefined,
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { message: 'edits endpoint not permitted for this model' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })) as typeof globalThis.fetch,
    })
    await expect(
      failingService.asPort().generateImage({ prompt: 'edit cat' }, new AbortController().signal),
    ).rejects.toThrow(/google\/gemini-2\.5-flash-image.*HTTP 403.*edits endpoint not permitted/)
  })

  it.each([
    ['native OpenRouter', 'https://openrouter.ai/api/v1', 'openrouter-images', '/images'],
    ['explicit chat', 'https://openrouter.ai/api/v1', 'chat-modalities', '/chat/completions'],
    ['compatible gateway', 'https://relay.example/v1', 'openrouter-images', '/chat/completions'],
    ['OpenAI wire', 'https://api.openai.com/v1', 'openai-images', '/images/generations'],
  ] as const)(
    'routes %s using the saved wire and credential endpoint',
    async (_name, baseUrl, mediaWire, path) => {
      const { route, model } = dedicatedAccount
      const account = {
        ...dedicatedAccount,
        baseUrl,
        models: dedicatedAccount.models.map((m) => ({ ...m, mediaWire })),
      }
      const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
      const inline = bytes.toString('base64')
      const calls: {
        url: string
        token: string | null
        body: unknown
        redirect: RequestRedirect | undefined
      }[] = []
      let upstream: Response | undefined
      const service = new MediaService({
        configuration: {
          mediaAccounts: async () => [account],
          resolveRouteCredential: async (selected) =>
            selected === route ? { baseUrl, apiKey: 'sk-test', providerId: account.providerId } : undefined,
        },
        fetchImpl: async (url, init) => {
          calls.push({
            url: String(url),
            token: new Headers(init?.headers).get('authorization'),
            body: JSON.parse(String(init?.body)),
            redirect: init?.redirect,
          })
          return (
            upstream ??
            Response.json(
              path === '/chat/completions'
                ? {
                    choices: [
                      { message: { images: [{ image_url: { url: `data:image/jpeg;base64,${inline}` } }] } },
                    ],
                  }
                : { data: [{ b64_json: inline, media_type: 'image/jpeg' }] },
            )
          )
        },
      })
      const port = service.asPort()
      const signal = new AbortController().signal
      const req: MediaImageRequest =
        path === '/images'
          ? {
              prompt: 'draw a cat',
              size: '1280x720',
              aspectRatio: '16:9',
              referenceImages: [{ data: inline, mimeType: 'image/jpeg' }],
            }
          : { prompt: 'draw a cat' }
      const images = await port.generateImage(req, signal)
      expect(images).toMatchObject([
        { route, model, mimeType: mediaWire === 'openai-images' ? 'image/png' : 'image/jpeg' },
      ])
      expect(Buffer.from(images[0]!.bytes)).toEqual(bytes)
      expect(calls.map(({ url, token, redirect }) => ({ url, token, redirect }))).toEqual([
        { url: `${baseUrl}${path}`, token: 'Bearer sk-test', redirect: 'error' },
      ])
      if (path !== '/images') return
      expect(calls[0]?.body).toEqual({
        model,
        prompt: 'draw a cat',
        response_format: 'b64_json',
        aspect_ratio: '16:9',
        size: '1280x720',
        input_references: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${inline}` } }],
      })
      upstream = Response.json({ error: { message: 'no endpoint' } }, { status: 404 })
      await expect(port.generateImage(req, signal)).rejects.toMatchObject({
        code: 'provider',
        detail: { providerCode: 'CONTRACT_MISMATCH', retryable: false },
      })
      upstream = Response.json({ data: [{ url: 'https://cdn.example/cat.jpg' }] })
      await expect(port.generateImage(req, signal)).rejects.toMatchObject({
        code: 'provider',
        detail: { providerCode: 'FORMAT', retryable: false },
      })
      expect(calls.map(({ url }) => url)).toEqual([
        `${baseUrl}/images`,
        `${baseUrl}/images`,
        `${baseUrl}/images`,
      ])
    },
  )

  it('resolves video candidates and executes async video generation through MediaGenerationPort', async () => {
    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
    const openaiAccount: ConfigAccount = {
      accountId: 'acct-oai',
      label: 'OpenAI',
      providerId: 'openai',
      route: 'account-acct-oai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      models: [
        { id: 'gpt-4o', name: 'GPT-4o' },
        { id: 'sora-2', name: 'Sora 2' },
      ],
      enabled: true,
      credentialConfigured: true,
    }
    let polls = 0
    const progressEvents: number[] = []
    const service = new MediaService({
      configuration: {
        mediaAccounts: async () => [openaiAccount],
        modelSlots: async () => ({ revision: 1, slots: {} }),
        resolveRouteCredential: async (route: string) =>
          route === 'account-acct-oai'
            ? { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-video', providerId: 'openai' }
            : undefined,
      },
      sleep: async () => undefined,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (method === 'POST' && url.endsWith('/videos')) {
          return new Response(JSON.stringify({ id: 'vid_job_1', status: 'queued', progress: 0 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (method === 'GET' && url.endsWith('/videos/vid_job_1')) {
          polls += 1
          return new Response(
            JSON.stringify(
              polls === 1
                ? { id: 'vid_job_1', status: 'in_progress', progress: 60 }
                : { id: 'vid_job_1', status: 'completed', progress: 100 },
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (method === 'GET' && url.endsWith('/videos/vid_job_1/content')) {
          return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
        }
        return new Response('not found', { status: 404 })
      }) as typeof globalThis.fetch,
    })

    const port = service.asPort()
    expect(await port.hasCapability('video')).toBe(true)
    const out = await port.generateVideo!(
      {
        prompt: 'a golden retriever running on a beach',
        aspectRatio: '16:9',
        durationSec: 4,
        onProgress: (u) => {
          if (u.progress !== undefined) progressEvents.push(u.progress)
        },
      },
      new AbortController().signal,
    )
    expect(out.model).toBe('sora-2')
    expect(out.mimeType).toBe('video/mp4')
    expect(out.jobId).toBe('vid_job_1')
    expect(Buffer.from(out.bytes)).toEqual(mp4Bytes)
    expect(progressEvents).toContain(60)
  })

  it('routes external image downloads through downloadFetch and surfaces blocked private targets cleanly', async () => {
    const slots: ModelSlotsSnapshot = {
      revision: 1,
      slots: { image: { route: 'account-acct-custom', model: 'gpt-image-2' } },
    }
    const downloadCalls: string[] = []
    const service = new MediaService({
      configuration: {
        mediaAccounts: async () => [customAccount],
        modelSlots: async () => slots,
        resolveRouteCredential: async (route: string) =>
          route === 'account-acct-custom'
            ? { baseUrl: 'https://relay.example/v1', apiKey: 'sk-relay', providerId: 'openai-compatible' }
            : undefined,
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ url: 'https://internal-alias.example/out.png' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof globalThis.fetch,
      downloadFetch: (async (url: string | URL | Request) => {
        downloadCalls.push(String(url))
        throw Object.assign(new Error('URL hostname resolves to a non-public IP address'), {
          code: 'WEB_BLOCKED_URL',
        })
      }) as typeof globalThis.fetch,
    })

    await expect(
      service.asPort().generateImage({ prompt: 'draw cat' }, new AbortController().signal),
    ).rejects.toThrow(/non-public IP address/)
    expect(downloadCalls).toEqual(['https://internal-alias.example/out.png'])
  })
})
