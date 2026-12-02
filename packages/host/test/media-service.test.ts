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

  it('auto-selects by priority dedicated > existing-auto > existing-manual and respects explicit slot', () => {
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
  })

  it('generates images through MediaGenerationPort using resolved route credentials', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const pngB64 = pngBytes.toString('base64')
    const slots: ModelSlotsSnapshot = {
      revision: 1,
      slots: { image: { route: 'account-acct-or', model: 'google/gemini-2.5-flash-image' } },
    }
    const service = new MediaService({
      configuration: {
        get: async () => ({
          profile: 'local-dev',
          revision: 1,
          configured: true,
          provider: null,
          accounts: [openRouterAccount],
          defaultAccountId: 'acct-or',
          effect: 'new-sessions',
        }),
        modelSlots: async () => slots,
        resolveRouteCredential: async (route: string) =>
          route === 'account-acct-or'
            ? { baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-test', providerId: 'openrouter' }
            : undefined,
      },
      fetchImpl: (async () =>
        new Response(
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
        )) as typeof globalThis.fetch,
    })

    const port = service.asPort()
    expect(await port.hasCapability('image')).toBe(true)
    const outputs = await port.generateImage(
      { prompt: 'draw a neon cat', aspectRatio: '16:9' },
      new AbortController().signal,
    )
    expect(outputs).toHaveLength(1)
    expect(outputs[0]?.model).toBe('google/gemini-2.5-flash-image')
    expect(outputs[0]?.mimeType).toBe('image/png')
    expect(Buffer.from(outputs[0]!.bytes)).toEqual(pngBytes)

    // Upstream image errors must preserve the model tag and real upstream error body.
    const failingService = new MediaService({
      configuration: {
        get: async () => ({
          profile: 'local-dev',
          revision: 1,
          configured: true,
          provider: null,
          accounts: [openRouterAccount],
          defaultAccountId: 'acct-or',
          effect: 'new-sessions',
        }),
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
        get: async () => ({
          profile: 'local-dev',
          revision: 1,
          configured: true,
          provider: null,
          accounts: [openaiAccount],
          defaultAccountId: 'acct-oai',
          effect: 'new-sessions',
        }),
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
        get: async () => ({
          profile: 'local-dev',
          revision: 1,
          configured: true,
          provider: null,
          accounts: [customAccount],
          defaultAccountId: 'acct-custom',
          effect: 'new-sessions',
        }),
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
