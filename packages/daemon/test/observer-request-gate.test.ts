import type { ObserverGrant } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createObserverRequestGate } from '../src/supervisor/observer-request-gate.js'

const grant = {
  channel: 'usage',
  destinationId: 'test',
  streamId: 'stream',
  epoch: 1,
  grantCut: 1,
  policyRevision: 1,
  rulesDigest: 'a'.repeat(64),
  rulesEventSeq: 1,
  continuityId: 'continuity',
} satisfies ObserverGrant
it('rejects delayed writer replies after revoke, owner replacement or destination change and starts only once', async () => {
  for (const change of ['revoke', 'owner', 'destination']) {
    let release!: () => void,
      owner = 'owner1',
      current: ObserverGrant | undefined = grant,
      started = 0
    const gate = createObserverRequestGate({
      generation: () => owner,
      current: () => current,
      verify: async () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    })
    const pending = gate.admit('s', grant, new AbortController().signal, () => ++started)
    await Promise.resolve()
    if (change === 'revoke') gate.fence('s')
    if (change === 'owner') owner = 'owner2'
    if (change === 'destination') current = { ...grant, destinationId: 'changed' }
    release()
    await expect(pending).rejects.toThrow('observerRequestFenced')
    expect(started).toBe(0)
    gate.close()
  }
  let starts = 0
  const gate = createObserverRequestGate({
    generation: () => 'owner',
    current: () => grant,
    verify: async () => {},
  })
  expect(await gate.admit('s', grant, new AbortController().signal, () => ++starts)).toBe(1)
  gate.fence('s')
  expect(starts).toBe(1)
})
it('refuses wire-shaped permission without current home authority', async () => {
  let starts = 0
  const gate = createObserverRequestGate({
    generation: () => 'owner',
    current: () => undefined,
    verify: async () => {},
  })
  await expect(gate.admit('s', grant, new AbortController().signal, () => ++starts)).rejects.toThrow()
  expect(starts).toBe(0)
  gate.close()
})

it('synchronously cancels started requests on Worker replacement without permanently disabling the gate', async () => {
  let active!: AbortSignal, finish!: () => void
  const gate = createObserverRequestGate({
    generation: () => 'owner',
    current: () => grant,
    verify: async () => {},
  })
  const running = gate.admit('s', grant, new AbortController().signal, (signal) => {
    active = signal
    return new Promise<void>((resolve) => {
      finish = resolve
    })
  })
  await Promise.resolve()
  gate.invalidate()
  expect(active.aborted).toBe(true)
  finish()
  await running
  expect(await gate.admit('s', grant, new AbortController().signal, () => 'new')).toBe('new')
  gate.close()
})
