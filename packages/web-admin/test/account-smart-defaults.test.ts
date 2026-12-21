import { describe, expect, it } from 'vitest'
import {
  authorizeDirectKeyEntry,
  authorizeExplicitTarget,
  bindTestedTarget,
  capturePreservedDraft,
  cleanApiKey,
  detectGatewayKeyMismatch,
  initialKeyAuthState,
  isAuthFailureError,
  isKeyAuthorizedForTarget,
  isSameDraftOrigin,
  isValidCompatibleEndpoint,
  markKeyCarriedCrossOrigin,
  pickDefaultModel,
  presetKeyFor,
  recordAccountVerification,
  unverifiedAccountIds,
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

describe('isValidCompatibleEndpoint', () => {
  it.each([
    ['https://api.example.com/v1', true],
    ['http://localhost:8000/v1', true],
    ['http://127.0.0.1:9/v1', true],
    ['http://[::1]:8000/v1', true],
    ['http://litellm:4000/v1', true],
    ['http://ollama:11434/v1', true],
    ['', false],
    ['not-a-url', false],
    ['https://endpoint.invalid/v1', false],
    ['https://endpoint.invalid./v1', false],
    ['https://local.endpoint.invalid./v1', false],
    ['https://foo.invalid/v1', false],
    ['https://foo.invalid../v1', false],
    ['https://api.example.com/v1?x=1', false],
    ['https://api.example.com/v1#frag', false],
    ['https://user:pass@api.example.com/v1', false],
    ['https://{host}/v1', false],
    ['ftp://example.com/v1', false],
  ])('validates %s -> %s in lockstep with Host parseBaseUrl', (url, expected) => {
    expect(isValidCompatibleEndpoint(url)).toBe(expected)
  })
})

describe('positive verification stamps and draft origin checks', () => {
  it('defaults compatible accounts to unverified without a matching live-probe stamp', () => {
    const accounts = [
      { accountId: 'compat-1', providerId: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' },
      { accountId: 'direct-1', providerId: 'deepseek', baseUrl: 'https://api.deepseek.com' },
    ]
    recordAccountVerification({
      accountId: 'compat-1',
      providerId: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9/v1',
      verifiedByProbe: false,
    })
    expect([...unverifiedAccountIds(accounts)]).toEqual(['compat-1'])

    recordAccountVerification({
      accountId: 'compat-1',
      providerId: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9/v1/',
      verifiedByProbe: true,
    })
    expect([...unverifiedAccountIds(accounts)]).toEqual([])

    // Changing the endpoint invalidates the earlier stamp until the new URL passes a probe.
    expect([
      ...unverifiedAccountIds([
        { accountId: 'compat-1', providerId: 'openai-compatible', baseUrl: 'http://127.0.0.1:10/v1' },
      ]),
    ]).toEqual(['compat-1'])
  })

  it('only treats exact same provider, preset and baseUrl as same-origin and isolates preset URLs from plain custom endpoints', () => {
    const draft = {
      key: sampleRelayValue,
      originProviderId: 'deepseek',
      originPresetKey: '',
      originBaseUrl: 'https://api.deepseek.com',
      customBaseUrl: '',
    }
    expect(isSameDraftOrigin(draft, 'deepseek', 'https://api.deepseek.com/')).toBe(true)
    expect(isSameDraftOrigin(draft, 'agnes-ai', 'https://api.agnes-ai.cn/v1')).toBe(false)
    expect(isSameDraftOrigin(draft, 'openai-compatible', 'https://api.llm.sg/v1')).toBe(false)

    // Preset compatible cards (such as llm.sg) must never leak their preset URL into customBaseUrl.
    const llmSgKey = presetKeyFor('openai-compatible', { baseUrl: 'https://api.llm.sg/v1' })
    const llmSgDraft = capturePreservedDraft({
      hasSelectedAccount: false,
      rawKey: sampleRelayValue,
      providerId: 'openai-compatible',
      presetKey: llmSgKey,
      baseUrl: 'https://api.llm.sg/v1',
      isCompatible: true,
      keyAuthorized: true,
      previous: undefined,
    })
    expect(llmSgDraft?.customBaseUrl).toBe('')
    expect(isSameDraftOrigin(llmSgDraft, 'openai-compatible', 'https://api.llm.sg/v1', llmSgKey)).toBe(true)
    expect(isSameDraftOrigin(llmSgDraft, 'openai-compatible', 'https://api.llm.sg/v1', '')).toBe(false)
    expect(isSameDraftOrigin(llmSgDraft, 'openai-compatible', '', '')).toBe(false)

    // Plain custom endpoint URLs DO restore when returning to plain custom, while unauthorized bounces clear origin.
    const customDraft = capturePreservedDraft({
      hasSelectedAccount: false,
      rawKey: sampleRelayValue,
      providerId: 'openai-compatible',
      presetKey: '',
      baseUrl: 'https://my-gw.example/v1',
      isCompatible: true,
      keyAuthorized: true,
      previous: undefined,
    })
    expect(customDraft?.customBaseUrl).toBe('https://my-gw.example/v1')
    expect(isSameDraftOrigin(customDraft, 'openai-compatible', 'https://my-gw.example/v1', '')).toBe(true)
    const bounced = capturePreservedDraft({
      hasSelectedAccount: false,
      rawKey: sampleRelayValue,
      providerId: 'agnes-ai',
      presetKey: '',
      baseUrl: 'https://api.agnes-ai.cn/v1',
      isCompatible: false,
      keyAuthorized: false,
      previous: customDraft,
    })
    expect(bounced?.customBaseUrl).toBe('')
    expect(isSameDraftOrigin(bounced, 'agnes-ai', 'https://api.agnes-ai.cn/v1', '')).toBe(false)
  })
})

describe('target-bound key authorization', () => {
  it('binds explicit authorization of a cross-origin carried key strictly to its exact target tuple', () => {
    const endpointX = 'http://127.0.0.1:4100/b/v1'
    const endpointY = 'http://localhost:4100/a/v1'
    const carried = markKeyCarriedCrossOrigin(false, 'openai-compatible', '', '')
    expect(
      isKeyAuthorizedForTarget(carried, 'openai-compatible', '', endpointX, true, sampleRelayValue),
    ).toBe(false)

    // Explicitly testing Endpoint X authorizes X (including trailing slash variants), never Endpoint Y.
    const authorizedX = authorizeExplicitTarget(carried, 'openai-compatible', '', endpointX)
    expect(
      isKeyAuthorizedForTarget(authorizedX, 'openai-compatible', '', endpointX, true, sampleRelayValue),
    ).toBe(true)
    expect(
      isKeyAuthorizedForTarget(authorizedX, 'openai-compatible', '', `${endpointX}/`, true, sampleRelayValue),
    ).toBe(true)
    expect(
      isKeyAuthorizedForTarget(authorizedX, 'openai-compatible', '', endpointY, true, sampleRelayValue),
    ).toBe(false)

    // Direct entry on Endpoint X also blocks unapproved auto-probe if the user edits baseUrl to Endpoint Y.
    const directX = authorizeDirectKeyEntry('openai-compatible', '', endpointX)
    expect(
      isKeyAuthorizedForTarget(directX, 'openai-compatible', '', endpointX, true, sampleRelayValue),
    ).toBe(true)
    expect(
      isKeyAuthorizedForTarget(directX, 'openai-compatible', '', endpointY, true, sampleRelayValue),
    ).toBe(false)

    // Direct entry on an initially blank custom endpoint allows the first URL, then locks to it once probed.
    const directBlank = authorizeDirectKeyEntry('openai-compatible', '', '')
    expect(
      isKeyAuthorizedForTarget(directBlank, 'openai-compatible', '', endpointX, true, sampleRelayValue),
    ).toBe(true)
    const lockedX = bindTestedTarget(directBlank, 'openai-compatible', '', endpointX)
    expect(
      isKeyAuthorizedForTarget(lockedX, 'openai-compatible', '', endpointX, true, sampleRelayValue),
    ).toBe(true)
    expect(
      isKeyAuthorizedForTarget(lockedX, 'openai-compatible', '', endpointY, true, sampleRelayValue),
    ).toBe(false)

    // Empty API keys never block non-secret endpoint probes.
    expect(
      isKeyAuthorizedForTarget(initialKeyAuthState(), 'openai-compatible', '', endpointY, true, ''),
    ).toBe(true)
    expect(isKeyAuthorizedForTarget(carried, 'openai-compatible', '', endpointY, true, '   ')).toBe(true)
  })
})
