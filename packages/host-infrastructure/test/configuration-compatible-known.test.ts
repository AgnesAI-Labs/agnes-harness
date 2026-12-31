import { knownModel } from '@agnes/ai'
import type { ConfigModel } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { chatModelPolicy } from '../src/configuration-compatible.js'

const policy = chatModelPolicy(() => true, knownModel)
const entry = {
  id: 'openai-compatible',
  api: 'openai-completions',
  baseUrl: 'https://placeholder.invalid/v1',
}

function record(model: ConfigModel) {
  const route = policy.compatibleRoute(
    {
      route: 'compat',
      baseUrl: 'https://example.test/v1',
      label: 'Compat',
      credentialRef: 'ref',
      model: model.id,
      models: [model],
    },
    'openai-completions',
  )
  return route.models[0]
}

describe('compatible account known models', () => {
  it('known DeepSeek model replays reasoning', () => {
    const [saved] = policy.compatibleModels(entry, 'https://example.test/v1', [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek' },
    ])
    expect(record(saved as ConfigModel)).toMatchObject({
      reasoning: false,
      thinkingReplay: 'native',
      contextWindow: 1_000_000,
      maxTokens: 256_000,
    })
  })

  it('unknown model replays reasoning and keeps the cautious default capacity', () => {
    const [saved] = policy.compatibleModels(entry, 'https://example.test/v1', [{ id: 'foo-1', name: 'Foo' }])
    const expected = {
      reasoning: false,
      input: ['text'],
      thinkingReplay: 'native',
      contextWindow: 128_000,
      maxTokens: 8_192,
    }
    expect(record(saved as ConfigModel)).toMatchObject(expected)
    expect(record({ id: 'foo-1', name: 'Foo' })).toMatchObject(expected)
  })

  it('unknown model with only a declared window keeps the small output fallback', () => {
    const [saved] = policy.compatibleModels(entry, 'https://example.test/v1', [
      { id: 'foo-1', name: 'Foo', contextWindow: 131_072 },
    ])
    expect(record(saved as ConfigModel)).toMatchObject({ contextWindow: 131_072, maxTokens: 8_192 })
  })

  it.each([
    [2_048, 2_048],
    [4_096, 4_096],
    [8_192, 8_192],
    [32_768, 8_192],
    [999_999, 8_192],
    [1_000_000, 128_000],
    [2_000_000, 128_000],
  ])(
    'an unknown model with a reported window of %i gets an output limit of %i',
    async (window, maxTokens) => {
      const result = await policy.testCompatibleAccount(
        { entry, baseUrl: 'https://example.test/v1', apiKey: 'k' },
        { list: async () => ({ ids: ['foo-1'], contextWindows: { 'foo-1': window } }) },
      )
      expect(result.models[0]).toMatchObject({ contextWindow: window, maxTokens })
    },
  )

  it.each([
    ['the saved fallback pair', { contextWindow: 128_000, maxTokens: 8_192 }, 1_000_000, 128_000],
    [
      'the fallback pair that an editor echoed',
      { contextWindow: 128_000, maxTokens: 8_192, limitsUserOverride: true as const },
      1_000_000,
      128_000,
    ],
    [
      'only the window of a saved output limit',
      { contextWindow: 128_000, maxTokens: 20_000 },
      1_000_000,
      20_000,
    ],
    ['an output limit above the window', { contextWindow: 128_000, maxTokens: 20_000 }, 4_096, 4_096],
  ])('a window reported later replaces %s', async (_label, limits, window, maxTokens) => {
    const result = await policy.testCompatibleAccount(
      {
        entry,
        baseUrl: 'https://example.test/v1',
        apiKey: 'k',
        saved: [{ id: 'foo-1', name: 'Foo', ...limits }],
      },
      { list: async () => ({ ids: ['foo-1'], contextWindows: { 'foo-1': window } }) },
    )
    expect(result.models[0]).toMatchObject({ contextWindow: window, maxTokens })
    expect(result.models[0]).not.toHaveProperty('limitsUserOverride')
  })

  it('limits set by hand survive a larger report', async () => {
    const limits = { contextWindow: 64_000, maxTokens: 16_000, limitsUserOverride: true as const }
    const result = await policy.testCompatibleAccount(
      {
        entry,
        baseUrl: 'https://example.test/v1',
        apiKey: 'k',
        saved: [{ id: 'foo-1', name: 'Foo', ...limits }],
      },
      {
        list: async () => ({
          ids: ['foo-1'],
          contextWindows: { 'foo-1': 1_000_000 },
          maxTokens: { 'foo-1': 256_000 },
        }),
      },
    )
    expect(result.models[0]).toMatchObject(limits)
  })

  it('marks the fallback pair as a choice only for a known model', () => {
    const limits = { contextWindow: 128_000, maxTokens: 8_192 }
    const saved = policy.compatibleModels(entry, 'https://example.test/v1', [
      { id: 'foo-1', name: 'Foo', ...limits },
      { id: 'deepseek-v4-pro', name: 'DeepSeek Pro', ...limits },
    ])
    expect(saved.map((model) => model.limitsUserOverride)).toEqual([undefined, true])
  })

  it('user values win', () => {
    const [saved] = policy.compatibleModels(entry, 'https://example.test/v1', [
      { id: 'deepseek-v4-pro', name: 'DeepSeek Pro', contextWindow: 200_000 },
    ])
    expect(record(saved as ConfigModel)).toMatchObject({ contextWindow: 200_000, maxTokens: 200_000 })
  })

  it('record falls back to the table for a model without capacity', () => {
    expect(record({ id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' })).toMatchObject({
      reasoning: false,
      thinkingReplay: 'native',
      contextWindow: 1_000_000,
      maxTokens: 256_000,
    })
  })

  it('listing offers table values for known models', async () => {
    const result = await policy.testCompatibleAccount(
      { entry, baseUrl: 'https://example.test/v1', apiKey: 'k' },
      {
        list: async () => ({ ids: ['deepseek-v4-flash', 'foo-1'] }),
      },
    )
    expect(result.models.map((m) => [m.id, m.contextWindow, m.maxTokens])).toEqual([
      ['deepseek-v4-flash', 1_000_000, 256_000],
      ['foo-1', 128_000, 8_192],
    ])
  })
})
