import { describe, expect, it } from 'vitest'
import { knownModel } from '../src/known-models.js'

const DEEPSEEK = { contextWindow: 1_000_000, maxTokens: 256_000, thinkingReplay: 'native' }

describe('knownModel', () => {
  it('matches DeepSeek V4 ids and dated v4.1 flash builds', () => {
    expect(knownModel('deepseek-v4.1-flash-1017')).toEqual(DEEPSEEK)
    expect(knownModel('deepseek-v4.1-flash')).toEqual(DEEPSEEK)
    expect(knownModel('deepseek-v4-pro')).toEqual(DEEPSEEK)
    expect(knownModel('deepseek-v4-flash')).toEqual(DEEPSEEK)
  })
  it('resolves catalogued families, vendor namespaces and dated builds', () => {
    for (const id of ['z-ai/glm-5.3-20261201', 'moonshotai/kimi-k3', 'Qwen/Qwen3.8-VL']) {
      expect(knownModel(id)?.maxTokens).toBeGreaterThanOrEqual(131_072)
      expect(knownModel(id)).toMatchObject({ thinkingReplay: 'native', input: ['text', 'image'] })
    }
    for (const id of [
      'anthropic/claude-opus-5-5',
      'anthropic/claude-opus-5-6',
      'google/gemini-3.7-flash',
      'gpt-6.2-astra',
      'gpt-5',
      'kimi-k2.5',
    ]) {
      expect(knownModel(id)?.input).toEqual(['text', 'image'])
    }
    expect(knownModel('kimi-k2.5')).toEqual({
      contextWindow: 262_144,
      maxTokens: 98_304,
      thinkingReplay: 'native',
      input: ['text', 'image'],
    })
    for (const id of ['deepseek/deepseek-v4.1-pro', 'glm-5', 'kimi-k2-thinking', 'qwen3-32b']) {
      expect(knownModel(id)?.thinkingReplay).toBe('native')
    }
    expect(knownModel('other/gpt-5')).toBeUndefined()
  })

  it('does not match other ids', () => {
    expect(knownModel('deepseek-v4.10-flash')).toBeUndefined()
    expect(knownModel('deepseek-v4-pro-max')).toBeUndefined()
    expect(knownModel('gpt-4o')).toBeUndefined()
  })
})
