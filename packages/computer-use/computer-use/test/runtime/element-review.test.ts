import { expect, it, vi } from 'vitest'
import { element, session, signal, window } from '../fixtures/windows.js'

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

it.each(['actionRef', 'schemaRevision'] as const)(
  'rejects a dynamic action if its %s changed after approval',
  async (field) => {
    const { device, prepare, invoke } = session()
    const binding = { actionRef: 'a'.repeat(64), schemaRevision: 'macos-ax-1' }
    device.resolveAction = async () => ({ ...binding })
    const request = await prepare('performAction', { ...element, action: 'AXPress' })
    expect(request.ready).toMatchObject({ kind: 'write', approval: 'human_once' })
    binding[field] = field === 'schemaRevision' ? 'macos-ax-2' : 'b'.repeat(64)
    await expect(request.run()).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  },
)

it('requires fresh human approval for each bounded native action even in app mode', async () => {
  const params = { ...element, action: 'VendorPanelV2' }
  const native = {
    installation: '1'.repeat(64),
    version: '2'.repeat(64),
    process: '3'.repeat(64),
    allowedEffect: 'Only the isolated panel state may change',
  }
  for (const invalid of [{ process: '' }, { allowedEffect: '' }, { allowedEffect: 'a\nb' }]) {
    const { device, prepare, invoke } = session('app')
    device.resolveAction = async () => ({
      actionRef: 'a'.repeat(64),
      schemaRevision: 'macos-ax-1',
      native: { ...native, ...invalid },
    })
    expect((await prepare('performAction', params)).ready).toMatchObject({ kind: 'deny' })
    expect(invoke).not.toHaveBeenCalled()
  }
  for (const change of ['version', 'process', 'installation', 'allowedEffect', 'decision', 'ok'] as const) {
    const { device, prepare, invoke } = session('app')
    const scope = { ...native }
    device.label = 'Editor <app>\u202e'
    device.resolveAction = async () => ({
      actionRef: 'a'.repeat(64),
      schemaRevision: 'macos-ax-1',
      native: { ...scope },
    })
    const request = await prepare('performAction', params)
    expect(request.ready).toMatchObject({ kind: 'write', approval: 'human_once' })
    if (request.ready.kind !== 'write') throw Error('expected a scoped review')
    expect(request.ready.summary).toContain(params.action)
    expect(request.ready.summary).toContain(native.allowedEffect)
    expect(request.ready.summary).toContain('Editor')
    expect(request.ready.summary).not.toMatch(/[<>\u202e]/u)
    expect(request.ready.summary).toContain(params.windowId)
    expect(request.ready.summary).toContain(params.elementId)
    expect(request.ready.summary).toContain(request.ready.expiresAt)
    expect(request.ready.summary).toContain('后果可能未知')
    if (change === 'ok') {
      if (!device.connection) throw Error('missing connection')
      const operate = vi.spyOn(device.connection, 'operate')
      await expect(request.run()).resolves.toEqual({ dispatched: true })
      const envelope = operate.mock.calls.at(-1)?.[1]
      expect(envelope).not.toHaveProperty('native')
      expect(JSON.parse(envelope?.request ?? '{}')).toEqual({ method: 'performAction', params })
      await expect(request.run()).rejects.toThrow()
      expect(invoke).toHaveBeenCalledTimes(1)
    } else {
      if (change === 'decision') await expect(request.issue({ decisionId: undefined })).rejects.toThrow()
      else {
        scope[change] = '4'.repeat(64)
        await expect(request.run()).rejects.toThrow()
      }
      expect(invoke).not.toHaveBeenCalled()
    }
  }
})

it('passes the bound action evidence only inside the signed request envelope', async () => {
  const { device, prepare, invoke } = session()
  if (!device.connection) throw Error('missing paired device')
  const binding = { actionRef: 'a'.repeat(64), schemaRevision: 'macos-ax-1' }
  device.resolveAction = async () => binding
  const operate = vi.spyOn(device.connection, 'operate')
  const params = { ...element, action: 'AXPress' }
  const request = await prepare('performAction', params)
  await expect(request.run()).resolves.toEqual({ dispatched: true })
  expect(invoke).toHaveBeenCalledOnce()
  const envelope = operate.mock.calls.at(-1)?.[1]
  expect(envelope).toMatchObject(binding)
  expect(JSON.parse(envelope?.request ?? '{}')).toEqual({ method: 'performAction', params })
  await expect(request.run()).rejects.toThrow()
  expect(invoke).toHaveBeenCalledOnce()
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
it.each(['typeText', 'paste', 'setValue'])(
  'requires exact approved content in step mode for %s',
  async (method) => {
    const { prepare, invoke } = session('step')
    const params = method === 'setValue' ? { ...element, value: 'hello' } : { ...window, text: 'hello' }
    for (const text of ['inspect', 'type "other"', '请粘贴「other」', '输入「password」'])
      expect((await prepare(method, params, text)).ready).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
    const text = method === 'paste' ? '请粘贴「hello」' : 'type "hello"'
    const valid = await prepare(method, params, text)
    expect(valid.ready).toMatchObject({ approval: 'human_once', localPreview: true })
    await expect(valid.issue()).rejects.toThrow()
    const confirmed = await prepare(method, params, text)
    {
      const view = await confirmed.present()
      expect(view.displayed).toMatchObject({ source: 'user', action: method, content: 'hello' })
      expect(await view.verify()).toBe(false)
      view.click()
      expect(await view.verify()).toBe(true)
    }
    await expect(confirmed.run()).resolves.toEqual({ dispatched: true })
    expect(invoke).toHaveBeenCalledOnce()
  },
)
it.each(['app', 'step'] as const)(
  'reviews a new insertion separately after an unsent replacement in %s mode',
  async (mode) => {
    const { prepare, invoke, review } = session(mode)
    const instruction = 'type "hello"'
    const approval = mode === 'app' ? 'covered' : 'human_once'
    try {
      const replacement = await prepare('setValue', { ...element, value: 'hello' }, instruction)
      expect(replacement.ready).toMatchObject({ kind: 'write', approval })
      if (mode === 'step') {
        const view = await replacement.present()
        expect(view.displayed).toMatchObject({ action: 'setValue', content: 'hello' })
        view.click()
        expect(await view.verify()).toBe(true)
      }
      invoke.mockResolvedValueOnce({ dispatched: false })
      await expect(replacement.run()).resolves.toEqual({ dispatched: false })
      await expect(replacement.issue()).rejects.toThrow()
      expect(invoke).toHaveBeenCalledOnce()

      const observation = await prepare('getState', window, instruction)
      invoke.mockResolvedValueOnce({
        ...window,
        snapshotId: 'new',
        tree: 'editor',
        windows: [],
        truncated: false,
      })
      await expect(observation.run()).resolves.toMatchObject({ snapshotId: 'new' })
      const insertion = await prepare('typeText', { ...window, text: 'hello' }, instruction)
      expect(insertion.ready).toMatchObject({ kind: 'write', approval })
      if (mode === 'step') {
        const view = await insertion.present()
        expect(view.displayed).toMatchObject({ action: 'typeText', content: 'hello' })
        expect(await view.verify()).toBe(false)
        view.click()
        expect(await view.verify()).toBe(true)
      }
      await expect(insertion.run()).resolves.toEqual({ dispatched: true })
      expect(invoke.mock.calls.map(([request]) => request)).toEqual([
        replacement.op,
        observation.op,
        insertion.op,
      ])
      expect(new Set(invoke.mock.calls.map(([, , operationId]) => operationId)).size).toBe(3)
    } finally {
      await review.close()
    }
  },
)
it('retires the previous content approval even when a changed body is rejected', async () => {
  const { prepare, invoke, review } = session('app')
  const previous = await prepare('typeText', { ...window, text: 'original' }, 'type "original"')
  expect(previous.ready).toMatchObject({ kind: 'write' })
  const changed = await prepare('typeText', { ...window, text: 'different' }, 'type "original"')
  expect(changed.ready).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
  await expect(previous.run()).rejects.toThrow()
  expect(invoke).not.toHaveBeenCalled()
  await review.close()
})

it.each(['app', 'step'] as const)(
  'checks the current grant for visible proposals in %s mode',
  async (mode) => {
    const { prepare, invoke, review, live } = session(mode)
    const draft = { seq: 6, text: '晨灯\n👩🏿‍🚀 on the quay' }
    const proposed = await prepare('typeText', { ...window, text: draft.text }, 'write', 5, draft)
    if (mode === 'app') {
      expect(proposed.ready).toMatchObject({ kind: 'write', approval: 'covered' })
      live.revision++
    } else expect(proposed.ready).toMatchObject({ kind: 'write', approval: 'human_once', localPreview: true })
    expect(JSON.stringify(proposed.ready)).not.toContain('晨灯')
    await expect(proposed.issue()).rejects.toThrow('STALE_REVIEW')
    expect(invoke).not.toHaveBeenCalled()
    await review.close()
  },
)

it('does not outlive the shorter preview deadline after the original click', async () => {
  const { prepare, invoke, review } = session('step')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const task = await prepare('typeText', { ...window, text: 'alpha' }, 'type "alpha"')
    const view = await task.present(Date.now() + 250)
    view.click()
    expect(await view.verify()).toBe(true)
    vi.setSystemTime(Date.now() + 251)
    await expect(task.run()).rejects.toThrow('STALE_REVIEW')
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    await review.close()
  }
})

it('rejects a draft replaced during device authorization even if its text is unchanged', async () => {
  const { prepare, invoke, review, device } = session('step')
  const draft = { seq: 6, text: 'local draft' }
  device.authorize = async () => {
    draft.seq++
  }
  try {
    await expect(prepare('typeText', { ...window, text: draft.text }, 'write', 5, draft)).rejects.toThrow(
      'STALE_REVIEW',
    )
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

const editCases = ['write', 'window', 'purpose', 'text', 'revision', 'policy during dispatch']
it.each([
  ...editCases.map((change) => ['app', change] as const),
  ...[...editCases, 'decision'].map((change) => ['step', change] as const),
])('binds a proposal to its %s grant, receiver and purpose (%s)', async (mode, change) => {
  const { prepare, invoke, review, live, device } = session(mode)
  const draft = { seq: 6, text: '俯瞰\n👩🏿‍🚀 harbour' }
  const params = { ...window, text: draft.text }
  const task = await prepare('typeText', params, 'write', 5, draft)
  if (mode === 'app') {
    expect(task.ready).toMatchObject({ kind: 'write', approval: 'covered' })
    expect(task.ready).not.toHaveProperty('localPreview')
  } else {
    const view = await task.present()
    expect(view.displayed).toMatchObject({
      source: 'proposal',
      content: draft.text,
      action: 'typeText',
      window: window.windowId,
    })
    view.click()
    expect(await view.verify()).toBe(true)
    expect(await view.verify()).toBe(false)
  }
  if (change === 'revision') live.revision++
  if (change === 'policy during dispatch') {
    const original = device.invoke
    device.invoke = async (...args) => {
      task.call.policyHash = 'changed'
      return original(...args)
    }
  }
  if (change === 'write') {
    await expect(task.run()).resolves.toEqual({ dispatched: true })
    expect(invoke).toHaveBeenCalledOnce()
    await expect(task.issue()).rejects.toThrow()
  } else {
    if (change === 'decision') await expect(task.issue({ decisionId: 'other' })).rejects.toThrow()
    else
      await expect(
        task.run({
          method: change === 'purpose' ? 'paste' : 'typeText',
          params: {
            ...params,
            ...(change === 'window' && { windowId: 'foreign' }),
            ...(change === 'text' && { text: 'modified' }),
          },
        }),
      ).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  }
  await review.close()
})

it.each(['before', 'transport', 'after', 'denied'] as const)(
  'keeps pending writes scoped to the actual send boundary (%s)',
  async (phase) => {
    const { prepare, invoke, review, device } = session('app')
    const original = device.invoke
    try {
      const first = await prepare('invoke', element)
      if (phase === 'transport') invoke.mockRejectedValueOnce(Error('TIMEOUT'))
      device.invoke = async (...args) => {
        if (phase === 'denied') throw Error('DENIED')
        if (phase === 'before') throw Error('TIMEOUT')
        const response = await original(...args)
        if (phase === 'after') throw Error('TIMEOUT')
        return response
      }
      await expect(first.run()).rejects.toThrow()
      device.invoke = original
      const next = await prepare('invoke', { ...element, snapshotId: 'new' })
      if (phase === 'before') {
        expect(invoke).not.toHaveBeenCalled()
        await expect(next.run()).resolves.toEqual({ dispatched: true })
      } else {
        expect(next.ready).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
      }
      expect(invoke.mock.calls).toHaveLength(phase === 'denied' ? 0 : 1)
    } finally {
      await review.close()
    }
  },
)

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
    const observation = await prepare('getState', window)
    invoke.mockResolvedValueOnce({
      ...window,
      snapshotId: 'new',
      tree: 'editor',
      windows: [],
      truncated: false,
    })
    await expect(observation.run()).resolves.toMatchObject({ snapshotId: 'new' })
    const denied = { kind: 'deny', code: 'VERIFY_REQUIRED' }
    expect((await prepare('invoke', element, 'retry', 2)).ready).toMatchObject(denied)
    const alias = { ...element, windowId: 'other', snapshotId: 'new', action: 'AXPress' }
    expect((await prepare('performAction', alias, 'it did not happen', 3)).ready).toMatchObject(denied)
    expect((await prepare('getApp', { selector: 'selected' }, 'inspect', 4)).ready).toMatchObject(denied)
    expect(invoke.mock.calls.map(([op]) => op.method)).toEqual(['invoke', 'getState'])
  } else expect(invoke).not.toHaveBeenCalled()
})
