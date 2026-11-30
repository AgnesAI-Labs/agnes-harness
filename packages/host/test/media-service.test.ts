import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConfigAccount, ModelSlotsSnapshot } from '@agnes/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { buildMediaCatalog, MediaService, resolveMediaCandidates } from '../src/index.js'

const temps: string[] = []
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-media-test-'))
  temps.push(dir)
  return dir
}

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

  it('auto-selects a unique candidate, marks multiple as ambiguous, and respects explicit slot', () => {
    const single = buildMediaCatalog([openRouterAccount], {})
    expect(single.image).toEqual({
      route: 'account-acct-or',
      model: 'google/gemini-2.5-flash-image',
      automatic: true,
    })

    const multi = buildMediaCatalog([openRouterAccount, dedicatedAccount], {})
    expect(multi.image).toBeUndefined()
    expect(multi.imageReason).toBe('ambiguous')

    const explicit = buildMediaCatalog([openRouterAccount, dedicatedAccount], {
      image: { route: 'account-acct-media', model: 'black-forest-labs/flux.2-pro' },
    })
    expect(explicit.image).toEqual({
      route: 'account-acct-media',
      model: 'black-forest-labs/flux.2-pro',
      automatic: false,
    })
  })

  it('generates via Studio, persists to MediaLibraryStore, reads chunks, and deletes', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const pngB64 = pngBytes.toString('base64')
    const dataDir = tempDir()
    const slots: ModelSlotsSnapshot = {
      revision: 1,
      slots: { image: { route: 'account-acct-or', model: 'google/gemini-2.5-flash-image' } },
    }
    const service = new MediaService({
      dataDir,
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

    const res = await service.generateForStudio(
      { kind: 'image', prompt: 'draw a neon cat', aspectRatio: '16:9' },
      new AbortController().signal,
    )
    expect(res.items).toHaveLength(1)
    const item = res.items[0]!
    expect(item.model).toBe('google/gemini-2.5-flash-image')
    expect(item.size).toBe(pngBytes.byteLength)

    const listed = await service.listHistory({ kind: 'image' })
    expect(listed.map((x) => x.id)).toEqual([item.id])

    const chunk = await service.readHistory(item.id, 0, 1024)
    expect(chunk?.eof).toBe(true)
    expect(chunk?.data).toBe(pngB64)

    expect(await service.deleteHistory(item.id)).toBe(true)
    expect(await service.listHistory({})).toEqual([])
  })

  it('resolves video candidates and executes async Studio video job to gallery persistence', async () => {
    const videoAccount: ConfigAccount = {
      accountId: 'acct-sora',
      label: 'OpenAI Video',
      providerId: 'openai',
      route: 'account-acct-sora',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      models: [
        { id: 'gpt-4o', name: 'GPT-4o' },
        { id: 'sora-2', name: 'Sora 2' },
      ],
      enabled: true,
      credentialConfigured: true,
    }
    const candidates = resolveMediaCandidates([videoAccount])
    expect(candidates.map((c) => [c.model, c.mediaKind, c.source, c.wire])).toEqual([
      ['sora-2', 'video', 'existing-auto', 'openai-videos'],
    ])

    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
    let polls = 0
    const service = new MediaService({
      dataDir: tempDir(),
      sleep: async () => undefined,
      configuration: {
        get: async () => ({
          profile: 'local-dev',
          revision: 1,
          configured: true,
          provider: null,
          accounts: [videoAccount],
          defaultAccountId: 'acct-sora',
          effect: 'new-sessions',
        }),
        modelSlots: async () => ({ revision: 1, slots: {} }),
        resolveRouteCredential: async (route: string) =>
          route === 'account-acct-sora'
            ? { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-video', providerId: 'openai' }
            : undefined,
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url)
        if (target.endsWith('/videos') && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'vid_job_1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (target.endsWith('/videos/vid_job_1') && init?.method === 'GET') {
          polls++
          return new Response(
            JSON.stringify({
              id: 'vid_job_1',
              status: polls === 1 ? 'in_progress' : 'completed',
              progress: polls === 1 ? 50 : 100,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (target.endsWith('/videos/vid_job_1/content')) {
          return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
        }
        return new Response('not found', { status: 404 })
      }) as typeof globalThis.fetch,
    })

    expect(await service.hasCapability('video')).toBe(true)
    const started = await service.generateForStudio(
      { kind: 'video', prompt: 'ocean waves at dawn', aspectRatio: '16:9', durationSec: 4 },
      new AbortController().signal,
    )
    expect(started.items).toEqual([])
    expect(started.job?.status).toBe('submitted')
    const jobId = started.job!.jobId

    // Wait briefly for the detached async runner to complete with instant sleep.
    let final = service.getJob(jobId)
    for (let i = 0; i < 30 && final && final.status !== 'succeeded'; i++) {
      await new Promise((r) => setTimeout(r, 10))
      final = service.getJob(jobId)
    }
    expect(final?.status).toBe('succeeded')
    expect(final?.item?.kind).toBe('video')
    expect(final?.item?.mimeType).toBe('video/mp4')
    expect(final?.item?.durationSec).toBe(4)

    const videos = await service.listHistory({ kind: 'video' })
    expect(videos).toHaveLength(1)
    expect(videos[0]?.id).toBe(final?.item?.id)
  })

  it('cancels an active async Studio video job', async () => {
    const videoAccount: ConfigAccount = {
      accountId: 'acct-sora',
      label: 'OpenAI Video',
      providerId: 'agnes-media-image',
      route: 'account-acct-sora',
      baseUrl: 'https://api.openai.com/v1',
      model: 'sora-2',
      models: [{ id: 'sora-2', name: 'Sora 2', mediaCapabilities: ['video'], mediaWire: 'openai-videos' }],
      enabled: true,
      credentialConfigured: true,
    }
    const cancelledUpstream: string[] = []
    const service = new MediaService({
      dataDir: tempDir(),
      sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.min(ms, 5000))
          signal.addEventListener('abort', () => {
            clearTimeout(t)
            resolve()
          })
        }),
      configuration: {
        get: async () => ({
          profile: 'local-dev',
          revision: 1,
          configured: true,
          provider: null,
          accounts: [videoAccount],
          defaultAccountId: 'acct-sora',
          effect: 'new-sessions',
        }),
        modelSlots: async () => ({ revision: 1, slots: {} }),
        resolveRouteCredential: async () => ({
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-video',
          providerId: 'agnes-media-image',
        }),
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url)
        if (target.endsWith('/videos') && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'vid_cancel' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (target.endsWith('/videos/vid_cancel') && init?.method === 'GET') {
          return new Response(JSON.stringify({ id: 'vid_cancel', status: 'in_progress', progress: 20 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (target.endsWith('/videos/vid_cancel') && init?.method === 'DELETE') {
          cancelledUpstream.push(target)
          return new Response(null, { status: 204 })
        }
        return new Response('unexpected', { status: 500 })
      }) as typeof globalThis.fetch,
    })

    const started = await service.generateForStudio(
      { kind: 'video', prompt: 'cancel test' },
      new AbortController().signal,
    )
    const jobId = started.job!.jobId
    await new Promise((r) => setTimeout(r, 20))
    const cancelled = service.cancelJob(jobId)
    expect(cancelled?.status).toBe('cancelled')
    await new Promise((r) => setTimeout(r, 30))
    expect(cancelledUpstream).toEqual(['https://api.openai.com/v1/videos/vid_cancel'])
  })
})
