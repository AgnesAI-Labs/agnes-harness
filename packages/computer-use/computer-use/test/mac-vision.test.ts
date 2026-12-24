import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { syntheticCall } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { macHistoryPorts, openMacHistory } from '../src/runtime/mac-history.js'
import { epochFor, home, png } from './fixtures/mac-history.js'

it('separates history from publishing, protects the hourly budget and retires in-flight tickets offline', async () => {
  const dir = home()
  const owner = syntheticCall
  const step = {
    toolUseId: 'tool',
    operationId: 'op',
    actionId: 'action',
    phase: 'before',
    observation: 'obs',
    geometryRevision: 1,
    grantRevision: 1,
    controlEpoch: 0,
    appIdentity: 'fixture',
    targetDigest: 'target',
  } as const
  const id = 'a'.repeat(64)
  const file = join(dir, 'desktop-history.json')
  let receipt: string | undefined
  const allow = (token: string) =>
    writeFileSync(
      file,
      JSON.stringify([
        {
          ...epochFor(dir, owner.profile, owner),
          id: token,
          revision: 1,
          duration: 3600000,
          until: Date.now() + 3600000,
        },
      ]),
      { mode: 0o600 },
    )
  const store = macHistoryPorts(
    dir,
    () => true,
    () => receipt,
    (app) => app === 'fixture',
    () => 'b'.repeat(64),
  )
  const signal = new AbortController().signal
  const take = vi.fn(async (consent: () => void) => {
    consent()
    return png()
  })
  try {
    await store.evidence.record!(owner, step, take, signal)
    expect(take).not.toHaveBeenCalled()
    expect(() => store.reserve(owner, true)).toThrow()
    allow(id)
    receipt = id
    await store.evidence.record!(owner, step, take, signal)
    await store.evidence.record!(owner, step, take, signal)
    expect(take).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 120; i++) store.reserve(owner)
  } finally {
    store.close()
  }
  const reader = openMacHistory(dir, () => true)
  try {
    expect(() => reader.reserve({ ...owner, lane: 'new' })).toThrow('RESOURCE_BUSY')
    const [shot] = await reader.list(owner, 'tool')
    expect(await reader.fetch(owner, shot.id, 'detail', signal)).toEqual(png())
    const pending = reader.issue(owner, shot.id, 'thumb')
    allow('b'.repeat(64))
    expect(() => reader.redeem(owner, pending, signal)).toThrow()
    allow(id)
    expect(await reader.list(owner, 'tool')).toMatchObject([{ state: 'revoked' }])
  } finally {
    reader.close()
  }
})
