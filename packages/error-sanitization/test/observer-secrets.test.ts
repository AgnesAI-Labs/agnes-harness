import { describe, expect, it } from 'vitest'
import { mandatoryObserverEvent, observerEnvironmentSecrets, observerSecretText } from '../src/observer.js'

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

describe('observer event scrub', () => {
  // Only the supplied list makes this ordinary-looking value secret.
  const known = ['orchard', 'lantern'].join('-')
  const semantics = {
    private: () => false,
    structural: (event: { data: unknown }) => ({ ...event, data: {} }),
  }
  const scrub = (privateRoots: string[], secrets: string[]) =>
    mandatoryObserverEvent(
      { data: { path: 'notes/plan.md', note: `see ${known}` } },
      { workspace: '/w', privateRoots, memory: false },
      false,
      semantics,
      secrets,
    )
  it('keeps repeated answers separate for each privacy context and secret list', () => {
    for (let round = 0; round < 2; round++) {
      expect(scrub(['/w/notes'], [])).toEqual({ event: { data: {} }, tainted: true })
      expect(scrub(['/elsewhere'], [known])?.event).toEqual({
        data: { path: 'notes/plan.md', note: '<redacted>' },
      })
      // The same list changed in place is a different secret context, not a remembered one.
      const changing = [known]
      expect(scrub(['/elsewhere'], changing)?.event.data).toHaveProperty('note', '<redacted>')
      changing.length = 0
      expect(scrub(['/elsewhere'], changing)).toEqual({
        event: { data: { path: 'notes/plan.md', note: `see ${known}` } },
        tainted: false,
      })
    }
  })
})
