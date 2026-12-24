import { expect, it } from 'vitest'
import { element, session, signal, window } from './fixtures/mac-windows.js'

it('rechecks the paired Provider after review and before a Desktop write', async () => {
  const { device, prepare, invoke } = session()
  const action = await prepare('invoke', element)
  expect(action.ready).toMatchObject({ kind: 'write' })
  const source = device.connection?.device
  if (!source) throw Error('missing paired device')
  const inspect = source.inspect.bind(source)
  source.inspect = async (abort) => {
    const status = await inspect(abort)
    if (status.kind !== 'execution') throw Error('expected live lease')
    return { ...status, capabilities: { ...status.capabilities, methods: [] } }
  }
  await expect(action.run()).rejects.toThrow('UNSUPPORTED')
  expect(invoke).not.toHaveBeenCalled()
})

it('pins each approval to the live capability revision, including a new review after recovery', async () => {
  const { device, prepare, invoke } = session()
  const source = device.connection?.device
  if (!source) throw Error('missing paired device')
  const inspect = source.inspect.bind(source)
  let revision = 2
  source.inspect = async (abort) => {
    const status = await inspect(abort)
    if (status.kind !== 'execution') throw Error('expected live lease')
    return { ...status, capabilityRevision: revision }
  }
  const stale = await prepare('invoke', element)
  expect(stale.ready).toMatchObject({ kind: 'write' })
  revision++
  await expect(stale.run()).rejects.toThrow('STALE_REVIEW')
  expect(invoke).not.toHaveBeenCalled()
  await expect((await prepare('invoke', element)).run()).resolves.toEqual({ dispatched: true })
  expect(invoke).toHaveBeenCalledOnce()
})

it.each([
  ['invoke', element],
  ['setValue', { ...element, value: true }],
  ['performAction', { ...element, action: 'AXPress' }],
  ['pressKey', { ...window, key: 'home' }],
  ['selectText', { ...element, text: 'hello' }],
  ['moveWindow', { ...window, x: 2, y: 3 }],
  ['resizeWindow', { ...window, width: 300, height: 450 }],
  ['restoreWindow', window],
  ['minimizeWindow', window],
] as const)('binds %s to the reviewed operation, approval and revision', async (method, params) => {
  const { review, prepare, invoke } = session()
  const { call, op, ready, issue } = await prepare(method, params)
  if (ready.kind !== 'write') throw Error('missing review')
  expect(ready.approval).toBe('human_once')
  expect(review.commitCheck(call, ready)).toBe(true)
  expect(await review.recheck(call, ready.reviewId, signal)).toEqual(ready)
  for (const change of [
    { decisionId: undefined },
    { cancelEpoch: 8 },
    { generation: 'other' },
    { attempt: 2 },
    { subjectRevision: 'other' },
  ])
    await expect(issue(change)).rejects.toThrow()
  const key = await issue()
  const permit = review.invocation(key)
  expect(() => review.invocation(key)).toThrow()
  await expect(
    permit.invoke(call.toolUseId, { ...op, params: { ...params, windowId: 'back' } }, signal),
  ).rejects.toThrow()
  expect(invoke).not.toHaveBeenCalled()
})
it.each(['typeText', 'paste', 'setValue'])('requires exact approved content for %s', async (method) => {
  const { prepare, invoke } = session('app')
  const params = method === 'setValue' ? { ...element, value: 'hello' } : { ...window, text: 'hello' }
  for (const text of ['inspect', 'type "other"', '请粘贴「other」', '输入「password」'])
    expect((await prepare(method, params, text)).ready).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
  const text = method === 'paste' ? '请粘贴「hello」' : 'type "hello"'
  const valid = await prepare(method, params, text)
  expect(valid.ready).toMatchObject({ approval: method === 'paste' ? 'human_once' : 'covered' })
  await expect(valid.run()).resolves.toEqual({ dispatched: true })
  expect(invoke).toHaveBeenCalledOnce()
})
it.each(['revision', 'device', 'newer', 'cancel', 'lost'])('invalidates input after %s', async (reason) => {
  const { prepare, live, invoke } = session()
  const action = await prepare('invoke', element)
  if (reason === 'revision') live.revision++
  if (reason === 'device') live.current = false
  if (reason === 'newer') await prepare('getState', window)
  if (reason === 'lost') invoke.mockRejectedValueOnce(Error('UNKNOWN_OUTCOME'))
  await expect(action.run(undefined, reason === 'cancel' ? AbortSignal.abort() : signal)).rejects.toThrow()
  if (reason === 'lost') {
    expect((await prepare('invoke', element)).ready).toMatchObject({ code: 'VERIFY_REQUIRED' })
    expect((await prepare('getState', window)).ready).toMatchObject({ kind: 'read' })
    expect((await prepare('invoke', element, 'retry', 2)).ready).toMatchObject({ kind: 'write' })
  } else expect(invoke).not.toHaveBeenCalled()
})
