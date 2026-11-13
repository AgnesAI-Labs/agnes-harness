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

it('keeps canceled requests charged until their original transport settles and admits work after drain', async () => {
  for (const change of ['fence', 'invalidate']) {
    const active: AbortSignal[] = [],
      finishes: (() => void)[] = []
    const gate = createObserverRequestGate({
      generation: () => 'owner',
      current: () => grant,
      verify: async () => {},
    })
    const running = Array.from({ length: 6 }, () =>
      gate.admit('s', grant, new AbortController().signal, (signal) => {
        active.push(signal)
        return new Promise<void>((resolve) => {
          finishes.push(resolve)
        })
      }),
    )
    await Promise.resolve()
    if (change === 'fence') gate.fence('s')
    else gate.invalidate()
    expect(active.every((signal) => signal.aborted)).toBe(true)
    const extra = gate.admit('s', grant, new AbortController().signal, () => 'overflow')
    const refusal = expect(extra).rejects.toThrow('observerRequestFenced')
    for (const finish of finishes) finish()
    await Promise.all(running)
    await refusal
    expect(await gate.admit('s', grant, new AbortController().signal, () => 'new')).toBe('new')
    gate.close()
  }
})

it('rechecks and consumes the final fence after asynchronous transport setup', async () => {
  for (const change of ['none', 'revoke', 'owner', 'grant', 'close']) {
    let generation = 'owner',
      current = grant
    const gate = createObserverRequestGate({
      generation: () => generation,
      current: () => current,
      verify: async () => {},
    })
    await gate.admit('s', grant, new AbortController().signal, async (_signal, beforeSend) => {
      await Promise.resolve()
      if (change === 'revoke') gate.fence('s')
      if (change === 'owner') generation = 'changed'
      if (change === 'grant') current = { ...grant, rulesEventSeq: 2 }
      if (change === 'close') gate.close()
      expect(beforeSend()).toBe(change === 'none')
      expect(beforeSend()).toBe(false)
    })
    gate.close()
  }
})
