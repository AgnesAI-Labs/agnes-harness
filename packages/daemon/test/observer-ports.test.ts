import { expect, it } from 'vitest'
import { observerPorts } from '../src/supervisor/observer-ports.js'

it('rechecks owner before every narrow command and refuses caller authority fields', async () => {
  let owner = false
  const committed: string[] = []
  const fences: string[] = []
  const port = observerPorts({
    fenceRequests: (id) => {
      fences.push(id)
    },
    authorize: async () => {
      if (!owner) throw new Error('owner required')
      return { kind: 'local' }
    },
    session: async () => ({
      observerCommand: async (method: string) => {
        committed.push(method)
        return { seq: 2, rulesDigest: 'a'.repeat(64) }
      },
    }),
  })
  const signal = new AbortController().signal
  for (const action of [
    () => port.installRules('s', { rulesVersion: 'v1' }, signal),
    () => port.setRulesBoundary('s', { rulesDigest: 'a'.repeat(64), expectedPolicyRevision: 1 }, signal),
    () => port.bindLocalRebuild('s', { rulesDigest: 'a'.repeat(64) }, signal),
  ])
    await expect(action()).rejects.toThrow('owner required')
  expect(committed).toEqual([])
  expect(fences).toEqual([])
  owner = true
  await port.installRules('s', { rulesVersion: 'v1' }, signal)
  expect(committed).toEqual(['installRules'])
  await expect(
    port.activate(
      's',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1, actor: {} } as never,
      signal,
    ),
  ).rejects.toThrow()
  await port.revoke('s', 'usage', 'synthetic', signal)
  expect(fences).toEqual(['s'])
  expect(committed).toEqual(['installRules', 'revoke'])
})
