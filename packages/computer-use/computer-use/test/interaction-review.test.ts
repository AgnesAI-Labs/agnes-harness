import type { JsonValue } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { sampleReview } from '../src/diagnostics/sample.js'
import { writeGuard } from '../src/runtime/input.js'
import { methodReview } from '../src/runtime/method-review.js'
import { setup } from './fixtures/desktop.js'
import { element, session, signal, window } from './fixtures/windows.js'

const app = { appHandle: window.appHandle }
const point = { ...window, x: 25, y: 40, relative: true }
const close = { ...window, key: 'w', modifiers: ['command'] }
const restore = { ...element, action: 'AXWindow.AXMinimized.Set', argument: false }
const sampleText = '账号「sender」向个人「recipient-42」发送「Hello」版本1'

it.each<[string, string, Record<string, JsonValue>]>([
  ['仅后台操作', 'activate', app],
  ['仅后台操作', 'show', window],
  ['不打扰用户', 'restoreWindow', window],
  ['不打扰用户', 'toggleMouse', { ...window, direction: 'down', mouseButton: 'left' }],
  ['禁止激活', 'activate', app],
  ['禁止激活', 'click', point],
  ['请勿悬停', 'mouseMove', element],
  ['禁止恢复窗口', 'invoke', element],
  ['禁止覆盖', 'performAction', { ...element, action: 'AXTextField.AXValue.Set', argument: true }],
  ['禁止替换', 'performAction', { ...element, action: 'AXIncrement' }],
  ['不要覆盖', 'performAction', { ...element, action: 'AXDecrement' }],
  ['禁止激活', 'performAction', { ...element, action: 'AXRaise' }],
  ['仅后台操作', 'performAction', { ...element, action: 'AXZoomWindow' }],
  ['不要调整窗口大小', 'performAction', { ...element, action: 'AXZoomWindow' }],
  ['禁止缩放窗口', 'resizeWindow', { ...window, width: 1024, height: 768 }],
  [
    'do not resize the window',
    'performAction',
    {
      ...element,
      action: 'AXWindow.AXSize.Set',
      argument: { width: 1024, height: 768 },
    },
  ],
  [
    '不要移动窗口',
    'performAction',
    {
      ...element,
      action: 'AXWindow.AXPosition.Set',
      argument: { x: 24, y: 48 },
    },
  ],
  ['do not move the window', 'moveWindow', { ...window, x: 24, y: 48 }],
  ['不要最小化', 'performAction', { ...element, action: 'AXWindow.AXMinimized.Set', argument: true }],
  ['不要改变窗口布局', 'minimizeWindow', window],
  ['不要恢复窗口', 'show', window],
  ['禁止恢复窗口', 'performAction', restore],
  ['不要取消隐藏', 'show', window],
  ['不要重新打开', 'show', app],
  ['不允许新建文档', 'show', app],
  ['禁止关闭窗口', 'pressKey', close],
  ['禁止关闭窗口', 'click', point],
  ['禁止关闭窗口', 'invoke', element],
  ['禁止关闭窗口', 'performAction', { ...element, action: 'AXPress' }],
  ['不要删除', 'sendKeyEvent', { ...window, key: 'Backspace', direction: 'down' }],
  ['禁止覆盖', 'pressKey', { ...window, key: 's', modifiers: ['meta'] }],
  ['禁止新建', 'pressKey', { ...window, key: 'n', modifiers: ['command'] }],
  ['禁止外发', 'pressKey', { ...window, key: 'Enter' }],
  ['不要粘贴', 'paste', { ...window, text: 'test' }],
  ['inspect', 'sendKeyEvent', { ...window, key: 'v', direction: 'down' }],
  ['inspect', 'performAction', { ...element, action: 'AXTextField.AXValue.Set', argument: 'text' }],
  ['输入「text」', 'performAction', { ...element, action: 'VendorPreview', argument: 'text' }],
  ['输入「text」', 'performAction', { ...element, action: 'AXVendorPanel.AXValue.Set', argument: 'text' }],
  ['输入「text」', 'performAction', { ...element, action: 'AXTextField.AXValue.Set', argument: 'text' }],
])('stops %s at %s review before a helper operation (%j)', async (text, method, params) => {
  const { prepare, review, invoke, device } = session('app')
  const probe = vi.spyOn(device, 'resolveAction')
  try {
    expect((await prepare(method, params, text)).ready).toMatchObject({ kind: 'deny' })
    expect(probe).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

it.each<[string, string, Record<string, JsonValue>]>([
  ['仅后台操作', 'activate', app],
  ['禁止恢复窗口', 'performAction', restore],
  ['禁止关闭窗口', 'pressKey', close],
  ['禁止关闭窗口', 'invoke', element],
])('keeps %s across a same-task rewrite to %s', async (restriction, method, params) => {
  const { prepare, review, invoke } = session('app')
  try {
    const first = await prepare('getState', window, restriction, 7)
    expect(first.ready.kind).toBe('read')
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
    const writes = writeGuard()
    const row = (name: string) => {
      const { device } = session('app')
      device.identity = name
      return methodReview(
        { instanceId: 'mount', integrity: 'verified', generation: id.generation },
        writes,
        async () => device,
        () => true,
        device.target.platform,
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
      const next = change === 'restriction' ? { ...source, text: '仅后台操作' } : source
      if (change === 'rejected input') {
        const request = { method: 'invoke', params: element }
        const submission = { seq: 2, text: sampleText }
        expect(await second.prepare(update, request, signal, submission)).toEqual({
          kind: 'deny',
          code: 'UNVERIFIED',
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
      if (change === 'probe') {
        expect((await prepare('getState', window, sampleText, 7)).ready.kind).toBe('read')
        expect((await prepare('getState', window, sampleText, 8)).ready.kind).toBe('read')
      }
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
  const { prepare, invoke, review, device } = session('app')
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
    expect((await prepare('show', app, '无窗口时允许重新打开')).ready).toMatchObject({ kind: 'deny' })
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
  const { prepare, review, invoke, probe, device } = session('step')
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
    const raw = await prepare('mouseMove', element, '仅后台悬停，要求真实鼠标轨迹')
    expect(raw.ready).toMatchObject({ kind: 'deny' })
    expect((await prepare('mouseMove', element, '仅后台悬停')).ready).toMatchObject({ kind: 'deny' })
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
