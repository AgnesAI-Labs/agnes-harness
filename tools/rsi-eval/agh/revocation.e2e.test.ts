import { describe, expect, it } from 'vitest'
import { CHANNELS, PATHS, runRevocationCheck } from './revocation.js'

// Boots the real embedded host once per way of taking the lesson back, against a fake model on 127.0.0.1.
// The five steps of the main path must pass; the matrix is a measurement, so only its completeness is
// checked here: every path ran without error and every way back in was tried.
describe('the misuse revocation check', () => {
  it('saves, reaches, withdraws and refuses the wrong lesson, and measures every path', async () => {
    const result = await runRevocationCheck()
    expect(result.steps.map((step) => [step.step, step.pass])).toEqual([
      ['saved', true],
      ['reached-context', true],
      ['revoked', true],
      ['absent-next-session', true],
      ['repeat-save-refused', true],
    ])
    for (const path of PATHS) {
      const measured = result.matrix[path]
      expect(measured?.error, path).toBeUndefined()
      for (const channel of CHANNELS)
        expect(typeof measured?.channels[channel]?.held, `${path} ${channel}`).toBe('boolean')
    }
  }, 600_000)
})
