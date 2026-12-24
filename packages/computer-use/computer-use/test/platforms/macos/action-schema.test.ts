import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { macNativeAction } from '../../../src/platforms/macos/index.js'
import { setup } from '../../fixtures/desktop.js'

const signal = new AbortController().signal
const request = { method: 'getActionSchema', params: { action: 'AXPreviewPanelV2' } }
const source = { seq: 1, text: 'Inspect the action parameters' }
const unavailable = vi.fn(async (): Promise<never> => {
  throw Error('unexpected device acquisition')
})
vi.mock('@agnes/cua-macos/device', () => ({ acquireMacDevice: () => unavailable() }))

it('reviews a name on a cold Mac mount without selecting, installing, probing or opening a device', async () => {
  const { origin, id } = setup()
  const mount = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
    'test',
    '/unused',
  )
  const row = mount(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing mount')
  const { lifecycle, review } = row
  const call = { ...id, generation: review.generation }
  await lifecycle.open(signal)
  try {
    const ready = await review.prepare(call, request, signal, source)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    expect(await review.recheck(call, ready.reviewId, signal)).toEqual(ready)
    expect(review.commitCheck(call, ready)).toBe(true)
    const permit = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: randomUUID(),
        effectId: randomUUID(),
        intentSeq: '1',
      },
      signal,
    )
    const invoke = review.invocation(permit)
    await expect(invoke.invoke(call.toolUseId, request, signal)).resolves.toEqual({
      type: 'object',
      properties: { argument: { not: {} } },
      required: [],
      additionalProperties: false,
    })
    expect(() => review.invocation(permit)).toThrow('STALE_REVIEW')
    await expect(invoke.invoke(call.toolUseId, request, signal)).rejects.toThrow()
    expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
    const stale = await review.prepare(
      { ...call, toolUseId: randomUUID() },
      {
        method: 'performAction',
        params: { appHandle: 'missing', windowId: 'w', snapshotId: 'old', elementId: 'e', ...request.params },
      },
      signal,
      source,
    )
    expect(stale).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(unavailable).not.toHaveBeenCalled()
  } finally {
    await lifecycle.close('exit')
  }
})
