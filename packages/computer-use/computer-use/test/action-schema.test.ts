import { randomUUID } from 'node:crypto'
import { createProvider, macActionCatalog } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { createDesktopMount } from '../src/runtime/session.js'
import { setup } from './fixtures/desktop.js'

const signal = new AbortController().signal
const request = { method: 'getActionSchema', params: { action: 'AXPreviewPanelV2' } }
const source = { seq: 1, text: 'Inspect the action parameters' }
const unavailable = vi.fn(async (): Promise<never> => {
  throw Error('unexpected device acquisition')
})

it('uses the registered provider catalog before opening a direct desktop connection', async () => {
  const dial = vi.fn(async (): Promise<never> => {
    throw Error('NO_DEVICE')
  })
  const provider = createProvider(dial)
  const { ports } = syntheticDesktop()
  expect(() =>
    setup({ provider, ports: { ...ports, actionCatalog: () => macActionCatalog('other') } }),
  ).toThrow('DUPLICATE_ACTION_CATALOG')
  const { assembly, origin, id } = setup({ provider })
  const row = assembly.nativeAction(origin)
  if (!row) throw Error('missing mount')
  const { lifecycle, review } = row
  try {
    await lifecycle.open(signal)
    const ready = await review.prepare(id, request, signal, source)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    expect(await review.recheck(id, ready.reviewId, signal)).toEqual(ready)
    const permit = await review.issuePermit(
      id,
      {
        ...ready,
        generation: id.generation,
        attempt: 1,
        authorizationId: randomUUID(),
        effectId: randomUUID(),
        intentSeq: '1',
      },
      signal,
    )
    await expect(review.invocation(permit).invoke(id.toolUseId, request, signal)).resolves.toEqual(
      macActionCatalog('digest').lookup(request.params.action),
    )
    expect(dial).not.toHaveBeenCalled()
    expect(
      await review.prepare(id, { method: 'listWindows', params: { appHandle: 'app' } }, signal, source),
    ).toMatchObject({ kind: 'deny' })
    expect(dial).toHaveBeenCalledOnce()
  } finally {
    await lifecycle.close('exit')
  }
})

it('invalidates a reviewed name when the trusted provider rules change, even with the same shape', async () => {
  const { origin, id } = setup()
  let revision = 'first'
  const mount = createDesktopMount('test', {
    platform: 'darwin',
    actionCatalog: (build) => ({ ...macActionCatalog(build), ruleVersion: revision }),
    acquire: unavailable,
    afterHandoff: () => true,
  })
  const row = mount(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing mount')
  const { lifecycle, review } = row
  const call = { ...id, generation: review.generation }
  await lifecycle.open(signal)
  try {
    const ready = await review.prepare(call, request, signal, source)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    revision = 'second'
    expect(review.commitCheck(call, ready)).toBe(false)
    await expect(review.recheck(call, ready.reviewId, signal)).rejects.toThrow('STALE_REVIEW')
    expect(unavailable).not.toHaveBeenCalled()
  } finally {
    await lifecycle.close('exit')
  }
})
