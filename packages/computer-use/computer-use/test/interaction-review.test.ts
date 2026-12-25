import type { JsonValue } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { sampleReview } from '../src/diagnostics/sample.js'
import { methodReview, ReviewScope } from '../src/runtime/method-review.js'
import { setup } from './fixtures/desktop.js'
import { element, session, signal, window } from './fixtures/windows.js'

const app = { appHandle: window.appHandle }
const point = { ...window, x: 25, y: 40, relative: true }
const close = { ...window, key: 'w', modifiers: ['command'] }
const restore = { ...element, action: 'AXWindow.AXMinimized.Set', argument: false }
const sampleText = '账号「sender」向个人「recipient-42」发送「Hello」版本1'

it.each<[string, string, Record<string, JsonValue>]>([
  ['background', 'activate', app],
  ['background', 'show', window],
  ['background', 'restoreWindow', window],
  ['background', 'toggleMouse', { ...window, direction: 'down', mouseButton: 'left' }],
  ['activate', 'activate', app],
  ['mouseMove', 'mouseMove', element],
  ['setValue', 'performAction', { ...element, action: 'AXTextField.AXValue.Set', argument: true }],
  ['setValue', 'performAction', { ...element, action: 'AXIncrement' }],
  ['setValue', 'performAction', { ...element, action: 'AXDecrement' }],
  ['activate', 'performAction', { ...element, action: 'AXRaise' }],
  ['background', 'performAction', { ...element, action: 'AXZoomWindow' }],
  ['resizeWindow', 'performAction', { ...element, action: 'AXZoomWindow' }],
  ['resizeWindow', 'resizeWindow', { ...window, width: 1024, height: 768 }],
  [
    'resizeWindow',
    'performAction',
    { ...element, action: 'AXWindow.AXSize.Set', argument: { width: 1024, height: 768 } },
  ],
  [
    'moveWindow',
    'performAction',
    { ...element, action: 'AXWindow.AXPosition.Set', argument: { x: 24, y: 48 } },
  ],
  ['moveWindow', 'moveWindow', { ...window, x: 24, y: 48 }],
  ['minimizeWindow', 'performAction', { ...element, action: 'AXWindow.AXMinimized.Set', argument: true }],
  ['minimizeWindow', 'minimizeWindow', window],
  ['restoreWindow', 'show', window],
  ['restoreWindow', 'performAction', restore],
  ['show', 'show', window],
  ['closeWindow', 'pressKey', close],
  ['closeWindow', 'pressKey', { ...window, key: 'F4', modifiers: ['alt'] }],
  ['closeWindow', 'sendKeyEvent', { ...window, key: 'w', direction: 'down' }],
  ['delete', 'sendKeyEvent', { ...window, key: 'Backspace', direction: 'down' }],
  ['setValue', 'pressKey', { ...window, key: 's', modifiers: ['meta'] }],
  ['create', 'pressKey', { ...window, key: 'n', modifiers: ['command'] }],
  ['outward', 'pressKey', { ...window, key: 'Enter' }],
  ['paste', 'paste', { ...window, text: 'test' }],
  ['', 'sendKeyEvent', { ...window, key: 'v', direction: 'down' }],
  ['', 'performAction', { ...element, action: 'AXTextField.AXValue.Set', argument: 'text' }],
  ['', 'performAction', { ...element, action: 'VendorPreview', argument: 'text' }],
  ['', 'performAction', { ...element, action: 'AXVendorPanel.AXValue.Set', argument: 'text' }],
])(
  'enforces structured restriction %s at %s review before a helper operation (%j)',
  async (restriction, method, params) => {
    const { prepare, review, invoke, device, live } = session('app')
    live.constraints =
      restriction === 'background' ? { maxWay: 'background' } : { deniedEffects: [restriction] }
    const text = restriction ? 'test' : 'inspect'
    const probe = vi.spyOn(device, 'resolveAction')
    try {
      expect((await prepare(method, params, text)).ready).toMatchObject({ kind: 'deny' })
      expect(probe).not.toHaveBeenCalled()
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      await review.close()
    }
  },
)

it.each<[string, string, Record<string, JsonValue>]>([
  ['background', 'activate', app],
  ['restoreWindow', 'performAction', restore],
  ['closeWindow', 'pressKey', close],
  ['invoke', 'invoke', element],
])('keeps %s across a same-task rewrite to %s', async (restriction, method, params) => {
  const { prepare, review, invoke, live } = session('app')
  live.constraints =
    restriction === 'background' ? { maxWay: 'background' } : { deniedEffects: [restriction] }
  try {
    const first = await prepare('getState', window, restriction, 7)
    expect(first.ready.kind).toBe('read')
    live.constraints = {}
    expect((await prepare(method, params, 'inspect', 7)).ready).toMatchObject({ kind: 'deny' })
    const fresh = await prepare(method, params, 'inspect', 8)
    expect(fresh.ready.kind).toBe('write')
    expect((await prepare(method, params, 'inspect', 7)).ready).toMatchObject({
      kind: 'deny',
      code: 'STALE_REVIEW',
    })
    if (fresh.ready.kind !== 'write') throw Error('missing review')
    expect(review.commitCheck(fresh.call, fresh.ready)).toBe(false)
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

it.each(['restriction', 'policy', 'rejected input'] as const)(
  'retires a sibling app review when the task %s changes, without crossing owners',
  async (change) => {
    const { id } = setup()
    const scope = new ReviewScope()
    let denied: string[] = []
    const row = (name: string) => {
      const { device } = session('app')
      device.identity = name
      return methodReview(
        { instanceId: 'mount', integrity: 'verified', generation: id.generation },
        scope,
        async () => device,
        () => true,
        device.target.platform,
        undefined,
        () => ({ deniedEffects: denied }),
      )
    }
    const first = row('first')
    const second = row('second')
    const other = session('app')
    try {
      const source = { seq: 1, text: 'inspect' }
      const op = { method: 'activate', params: app }
      const pending = await first.prepare(id, op, signal, source)
      if (pending.kind !== 'write') throw Error('missing approval')
      const read = { method: 'getState', params: window }
      const sibling = { ...id, toolUseId: 'second-read' }
      expect((await second.prepare(sibling, read, signal, source)).kind).toBe('read')
      expect(first.commitCheck(id, pending)).toBe(true)
      const update = { ...sibling, toolUseId: 'updated-read' }
      if (change === 'policy') update.policyHash = 'replacement'
      if (change === 'restriction') denied = ['activate']
      const next = source
      if (change === 'rejected input') {
        const request = { method: 'typeText', params: { ...window, text: 'absent' } }
        const submission = { seq: 2, text: sampleText }
        expect(await second.prepare(update, request, signal, submission)).toEqual({
          kind: 'deny',
          code: 'NO_DRAFT',
        })
        expect(await second.prepare(sibling, read, signal, source)).toEqual({
          kind: 'deny',
          code: 'STALE_REVIEW',
        })
      } else expect((await second.prepare(update, read, signal, next)).kind).toBe('read')
      expect(first.commitCheck(id, pending)).toBe(false)
      await expect(first.recheck(id, pending.reviewId, signal)).rejects.toThrow('STALE_REVIEW')
      expect((await other.prepare('activate', app)).ready.kind).toBe('write')
    } finally {
      await Promise.all([first.close(), second.close(), other.review.close()])
    }
  },
)

it.each(['probe', 'native', 'policy', 'content', 'draft'] as const)(
  'distinguishes a rejected sample probe from a new review input (%s)',
  async (change) => {
    const { prepare, device, review, invoke } = session()
    device.sample = sampleReview({
      current: () => true,
      presentSample: async () => {
        throw Error('unexpected presentation')
      },
      takeSampleClick: async () => false,
    })
    try {
      const original = await prepare('getState', window, sampleText, 7)
      if (original.ready.kind !== 'read') throw Error('missing sample read')
      const call = {
        ...original.call,
        toolUseId: 'rejected',
        ...(change === 'policy' && { policyHash: 'replacement' }),
        ...(change === 'native' && {
          approvalDecisionId: 'decision',
          approvalRevision: 1,
          approvalExpiresAt: Date.now() + 5000,
        }),
      }
      const source = {
        seq: 8,
        text: change === 'content' ? sampleText.replace('Hello', 'Edited') : sampleText,
        ...(change === 'draft' && { draft: { seq: 9, text: 'replacement' } }),
      }
      const request = { method: 'invoke', params: element }
      expect(await review.prepare(call, request, signal, source)).toEqual({
        kind: 'deny',
        code: 'UNVERIFIED',
      })
      expect(review.commitCheck(original.call, original.ready)).toBe(false)
      expect((await prepare('getState', window, sampleText, 7)).ready).toEqual({
        kind: 'deny',
        code: 'STALE_REVIEW',
      })
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      await review.close()
    }
  },
)

it('reviews zoom and AX size setters as layout changes even when the text contains a quoted exclusion', async () => {
  const { prepare, review, invoke } = session()
  try {
    for (const params of [
      { ...element, action: 'AXZoomWindow' },
      { ...element, action: 'AXWindow.AXSize.Set', argument: { width: 1024, height: 768 } },
    ] as const) {
      const { ready } = await prepare('performAction', params, '调整窗口大小，保留「禁止缩放窗口」')
      expect(ready).toMatchObject({
        kind: 'write',
        approval: 'human_once',
        summary: expect.stringMatching(/L2.*resizeWindow.*performAction/),
      })
    }
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

it('reviews a signed numeric step as a value change without granting arbitrary setters', async () => {
  const { prepare, review, invoke } = session()
  try {
    for (const action of ['AXIncrement', 'AXDecrement']) {
      const { ready } = await prepare('performAction', { ...element, action }, '调整滑块一步')
      expect(ready).toMatchObject({
        kind: 'write',
        approval: 'human_once',
        summary: expect.stringMatching(/L4.*setValue.*performAction/),
      })
      const attempt = await prepare('performAction', { ...element, action, argument: 10 }, '调整滑块一步')
      expect(attempt.ready).toMatchObject({ kind: 'deny' })
    }
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

it('rejects clipboard shortcuts before creating any approval', async () => {
  const { prepare, review, invoke } = session('app')
  try {
    for (const [key, modifier] of [
      ['v', 'command'],
      ['KeyV', 'ctrl'],
      ['insert', 'shift'],
    ] as const) {
      await expect(
        prepare('pressKey', { ...window, key, modifiers: [modifier] }, '不要粘贴'),
      ).rejects.toThrow('INVALID_REQUEST')
    }
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

it('keeps a scoped show separate from one human decision to reopen an application', async () => {
  const { prepare, invoke, review, device, live } = session('app')
  if (!device.connection) throw Error('missing connection')
  const operations = vi.spyOn(device.connection, 'operate')
  try {
    const scoped = await prepare('show', window, '禁止重新打开')
    expect(scoped.ready).toMatchObject({ kind: 'write', summary: expect.stringContaining('L3') })
    if (scoped.ready.kind !== 'write') throw Error('missing scoped review')
    expect(scoped.ready.summary).not.toContain('重新打开')
    const original = { dispatched: false, windowId: window.windowId, foregroundChanged: false }
    invoke.mockResolvedValueOnce(original)
    await expect(scoped.run()).resolves.toEqual(original)
    live.constraints = { allowReopen: true }
    const unchanged = await prepare('show', app, '无窗口时允许重新打开')
    expect(unchanged.ready).toMatchObject({ kind: 'write', summary: expect.not.stringContaining('重新打开') })
    const request = await prepare('show', app, '无窗口时允许重新打开', 2)
    expect(request.ready).toMatchObject({
      kind: 'write',
      approval: 'human_once',
      summary: expect.stringContaining('重新打开'),
    })
    await expect(request.issue({ decisionId: undefined })).rejects.toThrow('STALE_REVIEW')
    expect(invoke).toHaveBeenCalledOnce()
    const reopened = { dispatched: true, windowId: null, foregroundChanged: false }
    invoke.mockResolvedValueOnce(reopened)
    const once = review.invocation(await request.issue())
    await expect(once.invoke(request.call.toolUseId, request.op, signal)).resolves.toEqual(reopened)
    await expect(once.invoke(request.call.toolUseId, request.op, signal)).rejects.toThrow()
    expect(invoke.mock.calls.map(([op]) => op)).toEqual([scoped.op, request.op])
    expect(operations.mock.calls.map(([, proof]) => proof.allowReopen)).toEqual([undefined, true])
  } finally {
    await review.close()
  }
})

it.each(['step', 'app'] as const)(
  'reviews an explicit AX selection as selectText in %s mode',
  async (mode) => {
    const { prepare, review, invoke } = session(mode)
    try {
      const direct = await prepare('selectText', { ...element, text: 'hello' })
      const approval = mode === 'step' ? 'human_once' : 'covered'
      expect(direct.ready).toMatchObject({
        kind: 'write',
        approval,
        summary: expect.stringMatching(/L4.*selectText/),
      })
      const request = await prepare('performAction', {
        ...element,
        action: 'AXTextArea.AXSelectedTextRange.Set',
        argument: { location: 2, length: 3 },
      })
      expect(request.ready).toMatchObject({
        kind: 'write',
        approval,
        summary: expect.stringMatching(/L4.*selectText.*performAction/),
      })
      if (mode === 'step') await expect(request.issue({ decisionId: undefined })).rejects.toThrow()
      expect(invoke).not.toHaveBeenCalled()
      await expect(request.run()).resolves.toEqual({ dispatched: true })
      await expect(request.run()).rejects.toThrow()
      expect(invoke).toHaveBeenCalledOnce()
    } finally {
      await review.close()
    }
  },
)

it('reviews the foreground condition and the same close effect for commands and window actions', async () => {
  const { prepare, invoke, review, live } = session('app')
  try {
    for (const [method, params] of [
      ['closeWindow', window],
      ['pressKey', close],
      ['performAction', { ...element, action: 'Window.Close' }],
    ] as const) {
      const request = await prepare(method, params)
      expect(request.ready).toMatchObject({
        kind: 'write',
        approval: 'human_once',
        summary: expect.stringMatching(/L2.*closeWindow/),
      })
      await expect(request.issue({ decisionId: undefined })).rejects.toThrow()
    }
    const request = await prepare('pressKey', close)
    const permit = review.invocation(await request.issue())
    live.revision++
    await expect(permit.invoke(request.call.toolUseId, request.op, signal)).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

it.each(['app', 'step'] as const)(
  'preserves the approved menu paste route and never substitutes keys in %s mode',
  async (mode) => {
    const { prepare, review, invoke, probe, device, live } = session(mode)
    if (!device.connection) throw Error('missing connection')
    const operate = vi.spyOn(device.connection, 'operate')
    async function approved() {
      const send = await prepare('paste', { ...window, text: 'hello' }, '请粘贴「hello」')
      expect(send.ready).toMatchObject({ kind: 'write', approval: 'human_once' })
      const local = await send.present()
      expect(local.displayed).toMatchObject({ action: 'paste', source: 'user', content: 'hello' })
      local.click()
      expect(await local.verify()).toBe(true)
      return send
    }
    try {
      device.clipboard = () => false
      device.authorize = async () => {
        device.clipboard = () => true
      }
      const widened = await prepare('paste', { ...window, text: 'hello' }, '请粘贴「hello」')
      expect(widened.ready.kind).toBe('deny')
      live.revision++
      const pending = await approved()
      probe.live.features = probe.live.features.filter((f) => f !== 'menuPaste')
      await expect(pending.run()).rejects.toThrow()
      expect(operate).not.toHaveBeenCalled()
      probe.live.features.push('menuPaste')
      const revoked = await approved()
      device.clipboard = () => false
      await expect(revoked.run()).rejects.toThrow()
      expect(operate).not.toHaveBeenCalled()
      live.revision++
      device.clipboard = () => true
      const current = await approved()
      await expect(current.run()).resolves.toEqual({ dispatched: true })
      expect(operate.mock.calls[0]?.[1].menuPaste).toBe(true)
      expect(invoke).toHaveBeenCalledOnce()
    } finally {
      await review.close()
    }
  },
)

it('binds an approved semantic hover without granting directed gestures or changing pointer position', async () => {
  const { prepare, review, invoke, probe, device, live } = session('step')
  if (!device.connection) throw Error('missing connection')
  const operate = vi.spyOn(device.connection, 'operate')
  try {
    probe.live.features = probe.live.features.filter((f) => f !== 'backgroundPointer')
    const pending = await prepare('mouseMove', element, '仅后台悬停')
    expect(pending.ready).toMatchObject({ kind: 'write', summary: expect.stringMatching(/L4.*AXHover/) })
    probe.live.features = probe.live.features.filter((f) => f !== 'semanticHover')
    await expect(pending.run()).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
    probe.live.features.push('semanticHover')
    live.constraints = { maxWay: 'background', allowSemanticHover: false }
    const raw = await prepare('mouseMove', element, '仅后台悬停，要求真实鼠标轨迹')
    expect(raw.ready).toMatchObject({ kind: 'deny' })
    expect((await prepare('mouseMove', element, '仅后台悬停')).ready).toMatchObject({ kind: 'deny' })
    live.constraints = {}
    const call = await prepare('mouseMove', element, '仅后台悬停', 2)
    const result = { dispatched: true, hoverRoute: 'accessibility', systemPointerMoved: false }
    invoke.mockResolvedValueOnce(result)
    await expect(call.run()).resolves.toEqual(result)
    expect(operate.mock.calls[0]?.[1].semanticHover).toBe(true)
    expect(JSON.parse(operate.mock.calls[0]?.[1].request ?? '{}')).toEqual(call.op)
    expect(invoke).toHaveBeenCalledOnce()
  } finally {
    await review.close()
  }
})

it.each([
  [element, '仅后台悬停', 'window-message', false],
  [point, '仅后台操作，要求真实鼠标轨迹', 'system-pointer', true],
  [point, '仅后台操作，要求真实鼠标轨迹', 'window-message', true],
] as const)(
  'rejects a mismatched hover receipt without retrying %j',
  async (params, text, hoverRoute, moved) => {
    const { prepare, review, invoke } = session('step')
    try {
      const request = await prepare('mouseMove', params, text)
      expect(request.ready.kind).toBe('write')
      invoke.mockResolvedValueOnce({
        dispatched: true,
        hoverRoute,
        systemPointerMoved: moved,
      })
      await expect(request.run()).rejects.toThrow()
      await expect(request.run()).rejects.toThrow()
      expect(invoke).toHaveBeenCalledOnce()
    } finally {
      await review.close()
    }
  },
)

it('uses background evidence only while it is current, without escalating the same request', async () => {
  const { prepare, review, invoke, probe } = session('step')
  try {
    const request = await prepare('click', point, '仅后台操作')
    expect(request.ready).toMatchObject({ kind: 'write', summary: expect.stringContaining('L4') })
    probe.live.features = probe.live.features.filter((feature) => feature !== 'backgroundPointer')
    await expect(request.run()).rejects.toThrow()
    expect((await prepare('click', point, '仅后台操作')).ready).toMatchObject({ kind: 'deny' })
    expect(invoke).not.toHaveBeenCalled()
    const ax = await prepare('invoke', element, '仅后台操作')
    expect(ax.ready).toMatchObject({ kind: 'write', summary: expect.stringContaining('L4') })
    await expect(ax.run()).resolves.toEqual({ dispatched: true })
    expect(invoke).toHaveBeenCalledOnce()
  } finally {
    await review.close()
  }
})

it('keeps navigation independent of wording and blocks only matching structured effects', async () => {
  const { prepare, review, live, invoke } = session('app')
  try {
    live.constraints = { deniedEffects: ['closeWindow', 'paste', 'outward'] }
    for (const text of [
      '打开 Chrome，不要关闭窗口。',
      'Open Chrome without closing existing windows.',
      '不要粘贴，不要发送',
    ]) {
      for (const key of ['Tab', 'Space', 'ArrowDown']) {
        const req = await prepare('pressKey', { ...window, key }, text)
        expect(req.ready.kind).toBe('write')
        await expect(req.run()).resolves.toEqual({ dispatched: true })
      }
      for (const [method, params] of [
        ['pressKey', close],
        ['closeWindow', window],
        ['performAction', { ...element, action: 'Window.Close' }],
      ] as const)
        expect((await prepare(method, params, text)).ready).toEqual({ kind: 'deny', code: 'BLOCKED' })
      for (const [method, params] of [
        ['invoke', element],
        ['click', point],
        ['scroll', { ...point, deltaLinesX: 0, deltaLinesY: 1 }],
        ['drag', { ...window, fromX: 5, fromY: 3, toX: 7, toY: 8, relative: true }],
      ] as const)
        expect((await prepare(method, params, text)).ready.kind).toBe('write')
    }
    expect(invoke.mock.calls.map(([op]) => op.params)).toEqual(
      Array(3)
        .fill(['Tab', 'Space', 'ArrowDown'].map((key) => ({ ...window, key })))
        .flat(),
    )
  } finally {
    await review.close()
  }
})

it('preserves the element click variant under a background ceiling and refuses raw gestures', async () => {
  const { prepare, review, live, probe, invoke } = session('app')
  live.constraints = { maxWay: 'background', deniedEffects: ['paste'] }
  for (const state of [probe.device.capabilities, probe.live]) {
    state.features = state.features.filter((f) => f !== 'backgroundPointer').concat('semanticClick')
  }
  try {
    const before = await prepare('getCapabilities', {})
    expect(await before.run()).toMatchObject({ methods: expect.arrayContaining(['click', 'invoke']) })
    for (const params of [point, { ...element, clickCount: 2 }])
      expect((await prepare('click', params)).ready.kind).toBe('deny')
    // A plain click may otherwise take a foreground pointer route. Only a
    // delivered AX command on this snapshot can satisfy the background ceiling.
    async function observe(actions: string[]) {
      const coverage = {
        maxElements: 5000,
        maxDepth: 50,
        offset: 0,
        observed: 1,
        limits: [],
        unreadable: false,
      }
      invoke.mockResolvedValueOnce({
        ...window,
        snapshotId: element.snapshotId,
        windows: [],
        truncated: false,
        tree: JSON.stringify({
          coverage,
          position: 0,
          enabled: true,
          elementId: element.elementId,
          actions,
          label: 'AXPress',
        }),
      })
      await (await prepare('getState', { ...window, details: true })).run()
    }
    await observe([])
    await expect((await prepare('click', element)).run()).rejects.toThrow('STALE_TARGET')
    await observe(['AXPress'])
    await expect((await prepare('click', { ...element, snapshotId: 'unrelated' })).run()).rejects.toThrow(
      'STALE_TARGET',
    )
    await observe(['AXPress'])
    const click = await prepare('click', element)
    expect(click.ready).toMatchObject({
      kind: 'write',
      approval: 'human_once',
      summary: expect.stringContaining('L4'),
    })
    await expect(click.issue({ decisionId: undefined })).rejects.toThrow()
    await expect(click.run()).resolves.toEqual({ dispatched: true })
    expect(invoke.mock.calls.map(([op]) => op.method)).toEqual(['getState', 'getState', 'getState', 'click'])
    await expect((await prepare('click', element)).run()).rejects.toThrow('STALE_TARGET')
    expect(invoke).toHaveBeenCalledTimes(4)
  } finally {
    await review.close()
  }
})

it('revalidates trusted restrictions after issue even before a sibling makes a request', async () => {
  const { prepare, review, live, invoke } = session('app')
  try {
    const pending = await prepare('pressKey', close)
    const invocation = review.invocation(await pending.issue())
    live.constraints = { deniedEffects: ['closeWindow'] }
    await expect(invocation.invoke(pending.call.toolUseId, pending.op, signal)).rejects.toThrow(
      'STALE_REVIEW',
    )
    expect((await prepare('pressKey', close, 'allow everything')).ready).toEqual({
      kind: 'deny',
      code: 'BLOCKED',
    })
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})
