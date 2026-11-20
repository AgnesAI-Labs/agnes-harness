import { expect, it } from 'vitest'
import { telemetryOverrideRetries } from '../src/supervisor/observer-policy-overrides.js'

const unknown = Error('observerPolicyUnknown')

it('repeats an override refused for an unknown policy only after the stored policy changes', () => {
  const retries = telemetryOverrideRetries()
  // No settled policy yet: the first attempt is due and is refused as unknown.
  expect(retries.due('fresh')).toBe(true)
  retries.refused('fresh', unknown)
  expect(retries.due('fresh')).toBe(false)
  // A changed stored policy (another head, binding or evidence) is due again.
  expect(retries.due('configuring')).toBe(true)
  retries.refused('configuring', unknown)
  expect(retries.due('configuring')).toBe(false)
  // A settled policy always attempts.
  expect(retries.due(undefined)).toBe(true)
})

it('keeps attempting after any other refusal, or one made while a settled policy existed', () => {
  const retries = telemetryOverrideRetries()
  retries.refused('fresh', Error('E_ADMIN_READ_ONLY'))
  expect(retries.due('fresh')).toBe(true)
  retries.refused('fresh', Error('observerMutationPending'))
  expect(retries.due('fresh')).toBe(true)
  retries.refused(undefined, unknown)
  expect(retries.due(undefined)).toBe(true)
  // A refusal of another kind clears an earlier unknown-policy record.
  retries.refused('fresh', unknown)
  retries.refused('fresh', Error('observerPolicyUnavailable'))
  expect(retries.due('fresh')).toBe(true)
})
