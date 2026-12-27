import { expect, it, vi } from 'vitest'
import { sampleReview } from '../../src/diagnostics/sample.js'
import { element, session, window } from '../fixtures/windows.js'

const intent = 'Review Hello in the sample'
it.each([
  ['invoke', element],
  ['click', element],
  ['performAction', { ...element, action: 'AXPress' }],
  ['pressKey', { ...window, key: 'enter' }],
  ['typeText', { ...window, text: 'Hello' }],
  ['paste', { ...window, text: 'Hello' }],
  ['setValue', { ...element, value: 'Hello' }],
  ['click', { ...window, x: 15, y: 30 }],
  ['activate', { appHandle: window.appHandle }],
] as const)('prevents bypassing verified submission through %s', async (method, params) => {
  for (const mode of ['app', 'step'] as const) {
    const { prepare, invoke, device } = session(mode)
    device.sample = sampleReview({
      current: () => true,
      presentSample: async () => {
        throw Error('unexpected approval')
      },
      takeSampleClick: async () => false,
    })
    for (const text of [intent, intent + '，引用旧消息', 'Hello，测试正文']) {
      expect((await prepare(method, params, text)).ready).toEqual({ kind: 'deny', code: 'UNVERIFIED' })
    }
    expect((await prepare('handoff', { ...window, reason: 'verification' }, intent)).ready).toMatchObject({
      kind: 'handoff',
    })
    expect(invoke).not.toHaveBeenCalled()
  }
})

it.each([
  ['invoke', element],
  ['click', element],
  ['performAction', { ...element, action: 'AXPress' }],
] as const)(
  'binds the debug %s to one verified fixture, message, decision and dispatch',
  async (method, params) => {
    const { prepare, review, device, invoke } = session()
    const signal = new AbortController().signal
    const presentSample = vi.fn(async () => {})
    const takeSampleClick = vi.fn(async () => true)
    const operate = vi.fn(async (op: { method: string }, ..._proof: unknown[]) =>
      op.method === 'getState'
        ? {
            ...window,
            snapshotId: 'obs',
            tree: JSON.stringify({
              elementId: 'button',
              enabled: true,
              role: 'AXButton',
              label: 'Submit Hello',
              actions: ['AXPress'],
            }),
            windows: [],
            truncated: false,
          }
        : { dispatched: true },
    )
    if (!device.connection) throw Error('missing paired connection')
    device.connection.operate = async (_, method, abort) => {
      if (abort.aborted || method.destination !== 'sample') throw Error('UNVERIFIED')
      return operate(
        JSON.parse(method.request),
        method.toolUseId,
        method.operationId,
        abort,
        method.destination,
      )
    }
    device.sample = sampleReview({ current: () => true, presentSample, takeSampleClick })
    const blocked = { kind: 'deny', code: 'UNVERIFIED' }
    expect((await prepare(method, params, intent)).ready).toEqual(blocked)
    for (const [message, draft] of [
      ['inspect', undefined],
      ['inspect', { seq: 2, text: 'Hello' }],
      ['Hello secret', undefined],
    ] as const) {
      await (await prepare('getState', window, message, 1, draft)).run()
      expect((await prepare(method, params, message, 1, draft)).ready).toEqual(blocked)
      expect(presentSample).not.toHaveBeenCalled()
    }
    await (await prepare('getState', window, intent)).run()
    expect((await prepare(method, { ...params, elementId: 'other' }, intent)).ready).toEqual(blocked)
    expect((await prepare(method, params, intent.replace('Hello', 'Edited'))).ready).toEqual(blocked)
    expect((await prepare('click', { ...element, clickCount: 2 }, intent)).ready).toEqual(blocked)
    expect((await prepare(method, params, intent, 2)).ready).toEqual(blocked)
    await (await prepare('getState', window, intent, 2)).run()
    const { ready, call, issue, op } = await prepare(method, params, intent, 2)
    if (ready.kind !== 'write' || !review.present) throw Error('Missing review')
    expect(ready).toMatchObject({ approval: 'outward_once', risk: 'outward' })
    expect(JSON.stringify(ready)).not.toMatch(/recipient-42|sender|Hello/)
    const decision = { id: 'clicked', revision: 1, expires: Date.now() + 5000 }
    const clicked = await review.present(call, ready, decision, signal)
    expect(presentSample).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.objectContaining({ content: 'Hello', action: method, recipient: 'recipient-42' }),
      }),
      signal,
    )
    expect(await clicked()).toBe(true)
    const handle = await issue({ decisionId: decision.id })
    await expect(review.invocation(handle).invoke(call.toolUseId, op, signal)).resolves.toEqual({
      dispatched: true,
    })
    expect(operate).toHaveBeenLastCalledWith(
      op,
      call.toolUseId,
      ready.operationId,
      expect.any(AbortSignal),
      'sample',
    )
    expect(invoke).not.toHaveBeenCalled()
    const consumed = { kind: 'deny', code: 'VERIFY_REQUIRED' }
    expect((await prepare(method, params, intent, 2)).ready).toEqual(consumed)
    expect((await prepare('pressKey', { ...window, key: 'enter' }, 'try again', 2)).ready).toEqual(consumed)
    expect((await prepare('invoke', { ...element, snapshotId: 'new' }, 'click', 3)).ready).toEqual(consumed)
    expect(presentSample).toHaveBeenCalledTimes(1)
    expect(operate.mock.calls.map(([op]) => op.method)).toEqual([...Array(5).fill('getState'), method])
  },
)
