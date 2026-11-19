import { describe, expect, it } from 'vitest'
import { observerEnvironmentSecrets, observerSecretText } from '../src/observer.js'

describe('observer environment secrets', () => {
  // Synthetic values are split so the repository's literal scanner does not flag them.
  const realistic = ['sk', '-live-', 'a1b2c3d4e5f6'].join('')
  it('keeps secret-named values of at least eight characters and ignores short settings', () => {
    const env = {
      SERVICE_API_KEY: realistic,
      FEATURE_TOKEN_ENABLED: '1',
      COOKIE_SECURE: 'true',
      SHORT_SECRET: 'abc1234',
      PADDED_PASSWORD: '   x   ',
      LANG: 'en_US.UTF-8',
    }
    expect(observerEnvironmentSecrets(env)).toEqual([realistic])
  })
  it('does not treat ordinary text as secret because of a short setting value', () => {
    const secret = observerSecretText(observerEnvironmentSecrets({ FEATURE_TOKEN_ENABLED: '1' }))
    expect(secret('session-1:turn-1')).toBe(false)
  })
  it('still matches a long environment value anywhere in the text', () => {
    const secret = observerSecretText(observerEnvironmentSecrets({ SERVICE_API_KEY: realistic }))
    expect(secret(`curl -H x-key:${realistic} host`)).toBe(true)
  })
})
