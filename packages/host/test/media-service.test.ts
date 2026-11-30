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
})
