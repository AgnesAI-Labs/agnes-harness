import { describe, expect, it } from 'vitest'
import {
  cleanApiKey,
  detectGatewayKeyMismatch,
  isAuthFailureError,
  pickDefaultModel,
} from '../src/settings/account-smart-defaults.js'

const sampleRelayValue = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('')
const sampleDeepSeekDirect = ['sk-', '0123456789abcdef0123456789abcdef'].join('')
const sampleAnthropicDirect = ['sk-ant-', 'api03-0123456789abcdef0123456789abcdef'].join('')
const sampleGoogleDirect = ['AIza', 'SyTestSyntheticPlaceholder0123456789'].join('')

describe('cleanApiKey', () => {
  it('strips surrounding whitespace, line breaks and zero-width characters', () => {
    expect(cleanApiKey(`  \uFEFF${sampleRelayValue}\r\n\u200B  `)).toBe(sampleRelayValue)
    expect(cleanApiKey('  sk-abc\n\tdef\u2060 ')).toBe('sk-abcdef')
    expect(cleanApiKey('')).toBe('')
  })
})

describe('detectGatewayKeyMismatch', () => {
  it('recognizes a 51-char mixed-case aggregator key entered under DeepSeek immediately', () => {
    expect(detectGatewayKeyMismatch('deepseek', sampleRelayValue)).toEqual({
      providerId: 'deepseek',
      preferredModelHint: 'deepseek',
      authFailed: false,
    })
    expect(detectGatewayKeyMismatch('deepseek', sampleDeepSeekDirect)).toBeUndefined()
  })

  it('recognizes standard sk- relay keys entered under Anthropic or Google', () => {
    expect(detectGatewayKeyMismatch('anthropic', sampleRelayValue)).toEqual({
      providerId: 'anthropic',
      preferredModelHint: 'claude',
      authFailed: false,
    })
    expect(detectGatewayKeyMismatch('anthropic', sampleAnthropicDirect)).toBeUndefined()
    expect(detectGatewayKeyMismatch('google', sampleRelayValue)).toEqual({
      providerId: 'google',
      preferredModelHint: 'gemini',
      authFailed: false,
    })
    expect(detectGatewayKeyMismatch('google', sampleGoogleDirect)).toBeUndefined()
  })

  it('never flags gateways/relays and reinforces on auth failure for direct vendors', () => {
    expect(detectGatewayKeyMismatch('agnes-ai', sampleRelayValue, true)).toBeUndefined()
    expect(detectGatewayKeyMismatch('openai-compatible', sampleRelayValue, true)).toBeUndefined()
    expect(detectGatewayKeyMismatch('openrouter', sampleRelayValue, true)).toBeUndefined()
    expect(detectGatewayKeyMismatch('openai', sampleRelayValue, true)).toEqual({
      providerId: 'openai',
      preferredModelHint: 'gpt',
      authFailed: true,
    })
  })
})

describe('pickDefaultModel', () => {
  const models = [
    { id: 'text-embedding-3-large', name: 'Embedding' },
    { id: 'gpt-4o', name: 'GPT-4o' },
    { id: 'deepseek-chat', name: 'DeepSeek Chat' },
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
  ]

  it('honors preferred vendor hint after switching from a direct vendor card', () => {
    expect(pickDefaultModel(models, { preferredHint: 'deepseek' })).toBe('deepseek-chat')
    expect(pickDefaultModel(models, { preferredHint: 'claude' })).toBe('claude-sonnet-4-5')
  })

  it('never returns empty when models exist, even if stale saved model is absent', () => {
    expect(pickDefaultModel(models, { previous: '', saved: 'removed-legacy-model' })).toBe('gpt-4o')
    expect(pickDefaultModel(models, { previous: 'claude-sonnet-4-5' })).toBe('claude-sonnet-4-5')
    expect(pickDefaultModel([], {})).toBe('')
  })
})

describe('isAuthFailureError', () => {
  it('identifies 401/403 and unauthorized auth errors', () => {
    expect(isAuthFailureError(new Error('HTTP 401 Unauthorized'))).toBe(true)
    expect(isAuthFailureError({ code: 'INVALID_API_KEY' })).toBe(true)
    expect(isAuthFailureError(new Error('ECONNREFUSED'))).toBe(false)
  })
})
