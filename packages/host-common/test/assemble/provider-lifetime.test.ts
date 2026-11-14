import { expect, it } from 'vitest'
import { ProviderLifetime } from '../../src/assemble/provider-lifetime.js'

it('preserves original failed release and stable unload refusal after every owned cleanup settles', async () => {
  const owner = new ProviderLifetime('persistence', 'original-close')
  const failure = Error('original release failed')
  let finish: () => void = () => {
    throw Error('missing cleanup barrier')
  }
  const held = new Promise<void>((resolve) => {
    finish = resolve
  })
  let successfulReleased = false
  const failedRelease = owner.own(async () => {
    await held
    throw failure
  })
  owner.own(async () => {
    await held
    successfulReleased = true
  })
  const shutdown = owner.close()
  const rejected = expect(shutdown).rejects.toThrow(/cleanup failed/)
  const originalResult = failedRelease()
  const originalRejected = expect(originalResult).rejects.toBe(failure)
  expect(failedRelease()).toBe(originalResult)
  expect(owner.close()).toBe(shutdown)
  expect(() => owner.run(() => 'new work')).toThrow(/unloaded/)
  expect(successfulReleased).toBe(false)
  finish()
  await originalRejected
  await rejected
  expect(successfulReleased).toBe(true)
  expect(failedRelease()).toBe(originalResult)
  const error = await shutdown.catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toContain(failure)
})
