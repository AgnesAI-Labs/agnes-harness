import { createCuaApi } from '@agnes/cua'
import * as P from '@agnes/cua/protocol'
import type * as Tool from '@agnes/cua/tool'
import { Check } from '@sinclair/typebox/value'
import { expect, expectTypeOf, it } from 'vitest'

const app = { appHandle: 'a' }
const window = { ...app, windowId: 'w' }
const element = { ...app, snapshotId: 's', elementId: 'e' }
const position = { ...window, x: 1.5, y: 0 }
const baseline = { after: 's', timeoutMs: 5000 }
const examples = {
  getCapabilities: {},
  listApps: {},
  findApps: { query: null },
  getApp: { selector: 'Editor' },
  launchApp: app,
  activate: app,
  show: window,
  listWindows: app,
  getState: {
    ...window,
    includeMenus: true,
    details: false,
    showDiff: true,
    maxDepth: 101,
    maxElements: 12000,
  },
  listActions: element,
  getActionSchema: { action: 'expand' },
  performAction: { ...element, action: 'expand', argument: { items: [null, true, 12, 'ok'] } },
  invoke: element,
  toggleMouse: { ...window, mouseButton: 'middle', direction: 'up' },
  mouseMove: position,
  click: { ...element, clickCount: 2, holdMs: 0, modifiers: ['command', 'fn'] },
  setValue: { ...element, value: null },
  selectText: { ...element, text: 'word', prefix: '', suffix: '', selectionType: 'cursor_before' },
  typeText: { ...app, text: '' },
  paste: { ...window, text: 'example', format: 'html' },
  pressKey: { ...window, key: 'A', modifiers: ['control'] },
  sendKeyEvent: { ...app, key: 'shift', direction: 'down' },
  scroll: { ...window, relative: true, x: 999, y: 0, deltaLinesX: -10, deltaLinesY: 10 },
  drag: { ...window, fromX: 1, fromY: 2, toX: 3, toY: 4 },
  screenshot: window,
  wait: { ...window, ...baseline },
  handoff: { ...window, reason: 'login' },
  moveWindow: { ...window, x: -65535, y: 65535 },
  resizeWindow: { ...window, width: 1, height: 65535 },
  minimizeWindow: window,
  restoreWindow: window,
  closeWindow: window,
} satisfies { [M in P.CuaMethod]: P.CuaParameters<M> }

it('separates portable, system-input and native-only methods', () => {
  const system = new Set(['toggleMouse', 'mouseMove', 'click', 'pressKey', 'sendKeyEvent', 'drag', 'scroll'])
  for (const [method, params] of Object.entries(examples)) {
    const operation = { method, params }
    expect(Check(P.Request, operation), method).toBe(true)
    expect(Check(P.SystemInputRequest, operation), method).toBe(true)
    expect(Check(P.Request, { ...operation, extra: true })).toBe(false)
    expect(Check(P.Request, { method, params: { ...params, extra: true } })).toBe(false)
    const explicit = { method, params: { ...params, useSystemInput: false } }
    expect(Check(P.Request, explicit)).toBe(false)
    expect(Check(P.SystemInputRequest, explicit), method).toBe(system.has(method))
  }
  for (const [method, params] of Object.entries({
    permissionStatus: {},
    applicationIcons: { paths: ['app'] },
    requestPermission: { permission: 'screenRecording' },
    openPermissionSettings: { permission: 'accessibility' },
    getHeldInputs: {},
    releaseHeldInputs: {},
  })) {
    expect(P.NativeOnlyOperations.some((schema) => Check(schema, { method, params }))).toBe(true)
    expect(Check(P.SystemInputRequest, { method, params })).toBe(false)
  }
})

it('validates coordinate variants and keeps host limits out of public requests', () => {
  for (const [method, params] of [
    ['mouseMove', element],
    ['click', position],
    ['click', { ...position, x: 999, relative: true }],
    ['drag', { ...examples.drag, relative: true }],
    ['setValue', { ...element, value: { nested: [1, false] } }],
  ])
    expect(Check(P.Request, { method, params })).toBe(true)
  for (const [method, params] of [
    ['listWindows', { instance: 'i' }],
    ['listWindows', { ...app, layout: true }],
    ['findApps', {}],
    ['click', { ...position, relative: true }],
    ['mouseMove', { ...element, ...position }],
    ['click', { ...element, modifiers: ['meta'] }],
    ['getState', { ...app, maxDepth: 1.5 }],
    ['scroll', { ...examples.scroll, deltaLinesX: 11 }],
    ['drag', { ...examples.drag, durationMs: 250 }],
    ['drag', { ...examples.drag, relative: true, fromY: 1000 }],
    ['invoke', { ...element, snapshotId: '' }],
    ['setValue', { ...element, value: [Infinity] }],
    ['setValue', { ...element, value: { 'line\nbreak': undefined } }],
    ['performAction', { ...element, action: 'a', argument: [undefined] }],
  ])
    expect(Check(P.SystemInputRequest, { method, params }), String(method)).toBe(false)
  const limits = P.NativeResourceParameters
  expect(Check(limits.getState, { maxDepth: 100, maxElements: 10000 })).toBe(true)
  const clipboard = { maxClipboardBytes: 1024, pasteReadTimeoutMs: 1 }
  expect(Check(limits.paste, { ...clipboard, maxDepth: 100, maxElements: 10000 })).toBe(true)
  expect(Check(limits.paste, { ...clipboard, maxDepth: 101, maxElements: 10000 })).toBe(false)
  expect(Check(limits.paste, { ...clipboard, maxDepth: 100, maxElements: 10001 })).toBe(false)
  expect(Check(limits.drag, { durationMs: 5000, steps: 240 })).toBe(true)
  expect(Check(limits.findApps, { maxAppMatches: 1001 })).toBe(false)
  expect(
    Check(limits.paste, { maxClipboardBytes: 1024, pasteReadTimeoutMs: 1, maxDepth: 1, maxElements: 1 }),
  ).toBe(true)
})

it('bounds initial reads independently of strict continuation requests', () => {
  const method = 'getState'
  const continuation = { method, params: { ...window, cursor: 'opaque' } } as const
  expectTypeOf(continuation).toMatchTypeOf<P.CuaOperation<'getState'>>()
  expectTypeOf<P.CuaResult<'getState'>['nextCursor']>().toEqualTypeOf<string | undefined>()
  expectTypeOf({ ...examples.scroll, useSystemInput: true }).toMatchTypeOf<Tool.CuaParameters<'scroll'>>()
  expectTypeOf<P.CuaParameters<'getState'>>().toEqualTypeOf<Tool.CuaParameters<'getState'>>()
  for (const [maxElements, maxDepth, valid] of [
    [1, 1, true],
    [5000, 50, true],
    [100000, 512, true],
    [100001, 512, false],
    [100000, 513, false],
    [0, 1, false],
    [1, 0, false],
  ] as const) {
    const limits = { maxElements, maxDepth }
    expect(Check(P.NativeResourceParameters.getState, limits)).toBe(valid)
    expect(Check(P.Request, { method, params: { ...window, ...limits } })).toBe(valid)
  }
  for (const surface of [app, window]) {
    const params = { ...surface, cursor: 'opaque' }
    expect(Check(P.Request, { method, params })).toBe(true)
    for (const extra of [
      { cursor: '' },
      { cursor: null },
      { maxDepth: 1 },
      { maxElements: 1 },
      { includeMenus: false },
      { details: false },
      { showDiff: false },
    ])
      expect(Check(P.SystemInputRequest, { method, params: { ...params, ...extra } })).toBe(false)
  }
})

it('requires a partial result for every delivered page including the last', () => {
  const op = { method: 'getState', params: window } as const
  const page = { ...window, snapshotId: 's', tree: '', windows: [], truncated: true }
  const next = { ...op, params: { ...window, cursor: 'p2' } }
  const mac = { platform: 'darwin', statePages: true } as const
  expect(P.validateActionResult(op, { ...page, nextCursor: 'p2' }, mac).nextCursor).toBe('p2')
  expect(() => P.validateActionResult(op, { ...page, nextCursor: 'p2' })).toThrow('INVALID_RESULT')
  expect(P.validateActionResult(next, page)).toEqual(page)
  expect(() => P.validateActionResult(next, { ...page, truncated: false })).toThrow('INVALID_RESULT')
  for (const extra of [{ nextCursor: '' }, { nextCursor: 'p2', truncated: false }])
    expect(() => P.validateActionResult(op, { ...page, ...extra }, mac)).toThrow('INVALID_RESULT')
})

it('accepts both coordinate variants for an explicit system wheel and rejects a zero delta', () => {
  for (const target of [position, examples.scroll]) {
    const params = { ...target, deltaLinesX: 1, deltaLinesY: 0, useSystemInput: true }
    expect(Check(P.SystemInputRequest, { method: 'scroll', params })).toBe(true)
    expect(Check(P.Request, { method: 'scroll', params })).toBe(false)
  }
  expect(() =>
    P.validateOperation({
      method: 'scroll',
      params: { ...position, deltaLinesX: 0, deltaLinesY: 0 },
    }),
  ).toThrow('INVALID_REQUEST')
})

it('checks wait scopes, handoff reasons and native window geometry', () => {
  const stable = { ...examples.wait, condition: 'stable', source: 'pixels', quietMs: 1 }
  for (const params of [
    { ...app, ...baseline, condition: 'windows' },
    ...['tree', 'pixels', 'state', 'focus'].map((condition) => ({ ...examples.wait, condition })),
    stable,
    { ...stable, source: 'tree', quietMs: 5000 },
  ])
    expect(Check(P.Request, { method: 'wait', params })).toBe(true)
  for (const [method, params] of [
    ['wait', { ...examples.wait, condition: 'windows' }],
    ['wait', { ...app, ...baseline, condition: 'tree' }],
    ['wait', { ...examples.wait, condition: 'stable' }],
    ['wait', { ...stable, source: 'focus' }],
    ['wait', { ...stable, quietMs: 0 }],
    ['wait', { ...examples.wait, timeoutMs: 5001 }],
    ['wait', { ...examples.wait, after: '' }],
    ['handoff', { ...window, reason: 'unknown' }],
    ['moveWindow', position],
    ['moveWindow', { ...examples.moveWindow, x: -65536 }],
    ['resizeWindow', { ...examples.resizeWindow, height: 0 }],
    ['minimizeWindow', app],
    ['restoreWindow', app],
    ['closeWindow', { ...window, force: true }],
  ])
    expect(Check(P.Request, { method, params }), String(method)).toBe(false)
})

const bounds = { x: -1, y: 0, width: 10, height: 20 }
it('distinguishes wait outcomes, user handoff and window readback', () => {
  const delta = { added: 0, removed: 0, updated: ['e'], reordered: false, partial: true }
  const match = { matched: true, timedOut: false, changed: true, observationId: 'o', delta }
  const timeout = { matched: false, timedOut: true, changed: false, snapshotId: 's' }
  expect(P.parseResult(P.WaitResult, { ...match, private: true })).toEqual(match)
  expect(P.parseResult(P.WaitResult, timeout)).toEqual(timeout)
  expect(Check(P.WaitResult, { ...match, timedOut: true })).toBe(false)
  expect(Check(P.WaitResult, { ...timeout, changed: true })).toBe(false)
  expect(Check(P.WaitResult, { ...match, delta: { ...delta, added: -1 } })).toBe(false)
  const tree = P.validateOperation({ method: 'wait', params: examples.wait })
  expect(P.validateActionResult(tree, match)).toEqual(match)
  expect(() => P.validateActionResult(tree, { ...timeout, delta })).toThrow('INVALID_RESULT')
  expect(P.validateActionResult(tree, { ...timeout, delta: { ...delta, updated: [] } })).toEqual({
    ...timeout,
    delta: { ...delta, updated: [] },
  })
  for (const change of [{ added: 1 }, { removed: 1 }, { reordered: true }]) {
    expect(() => P.validateActionResult(tree, { ...match, delta: { ...delta, ...change } })).toThrow(
      'INVALID_RESULT',
    )
  }
  for (const params of [
    { ...app, ...baseline, condition: 'windows' },
    ...['state', 'pixels', 'focus'].map((condition) => ({ ...examples.wait, condition })),
    { ...examples.wait, condition: 'stable', source: 'pixels', quietMs: 1 },
  ])
    expect(() => P.validateActionResult(P.validateOperation({ method: 'wait', params }), match)).toThrow(
      'INVALID_RESULT',
    )
  const handoff = { handoffId: 'h', state: 'waiting_for_user' }
  expect(P.parseResult(P.HandoffResult, handoff)).toEqual(handoff)
  expect(Check(P.HandoffResult, { ...handoff, state: 'done' })).toBe(false)
  const result = { dispatched: true, windowId: 'w', onCurrentSpace: null, focusChanged: false }
  for (const schema of [P.MoveWindowResult, P.ResizeWindowResult, P.RestoreWindowResult]) {
    expect(P.parseResult(schema, { ...result, bounds })).toEqual({ ...result, bounds })
    expect(Check(schema, result)).toBe(false)
  }
  for (const schema of [P.MinimizeWindowResult, P.CloseWindowResult]) {
    expect(P.parseResult(schema, result)).toEqual(result)
    expect(Check(schema, { ...result, bounds })).toBe(false)
  }
})

it('normalizes result defaults and strips private fields without altering the input', () => {
  const native = [{ name: 'Editor', pid: 1, identity: null }]
  expect(P.parseResult(P.NativeAppsResult, native)).toEqual([{ ...native[0], isRunning: true }])
  expect(native[0]).not.toHaveProperty('isRunning')
  expect(() => P.parseResult(P.NativeAppsResult, [{ name: 'Editor', identity: null }])).toThrow()
  const stopped = { id: 'app', identity: null, displayName: 'Editor', isRunning: false }
  expect(P.parseResult(P.AppsResult, [{ ...stopped, pid: 5 }])).toEqual([stopped])
  const caps = {
    platform: 'windows',
    permissions: { accessibility: true, screenRecording: false },
    appLevelAccessibility: true,
    keyboard: ['window'],
    sessionLocked: null,
    methods: ['listWindows'],
    coordinateSpace: 'screenshot-pixels',
    browser: false,
  }
  expect(P.parseResult(P.CapabilitiesResult, caps)).toEqual({ ...caps, systemInput: false })
  const row = { windowId: 'w', appName: 'Editor', title: '', bounds, isOnScreen: true, onCurrentSpace: null }
  const state = {
    ...app,
    windowId: null,
    snapshotId: 's',
    tree: '',
    windows: [{ ...row, cacheOnly: true }],
    truncated: false,
  }
  const result = P.parseResult(P.StateResult, state)
  expect(result).toEqual({ ...state, windows: [row] })
  expectTypeOf(result.appHandle).not.toEqualTypeOf(result.snapshotId)
  expect(() => P.parseResult(P.StateResult, { ...state, snapshotId: '' })).toThrow()
  expect(() => P.parseResult(P.AppResult, { appHandle: '', name: 'Editor', running: true })).toThrow()
  expect(P.parseResult(P.AppResult, { ...app, name: 'Editor', running: true })).toMatchObject(app)
})

it('checks action and image results including strict action schemas and canonical base64', () => {
  const schema = {
    type: 'object',
    properties: { argument: { type: 'string' } },
    required: ['argument'],
    additionalProperties: false,
  }
  expect(P.parseResult(P.ActionSchemaResult, schema)).toEqual(schema)
  expect(() => P.parseResult(P.ActionSchemaResult, { ...schema, extra: true })).toThrow()
  expect(Check(P.ActionNamesResult, ['expand'])).toBe(true)
  expect(Check(P.ActionResult, { dispatched: false })).toBe(true)
  expect(Check(P.ShowResult, { dispatched: true, foregroundChanged: null, windowId: null })).toBe(true)
  expect(
    Check(P.HoverResult, { dispatched: true, hoverRoute: 'window-message', systemPointerMoved: false }),
  ).toBe(true)
  const move = { method: 'mouseMove', params: position } as const
  const system = { ...move, params: { ...position, useSystemInput: true } } as const
  const pointer = { dispatched: true, hoverRoute: 'system-pointer', systemPointerMoved: true }
  expect(P.validateActionResult(system, pointer)).toEqual(pointer)
  // A system request can already be at its destination.
  const stationary = { ...pointer, systemPointerMoved: false }
  expect(P.validateActionResult(system, stationary)).toEqual(stationary)
  expect(() => P.validateActionResult(system, { ...pointer, dispatched: false })).toThrow('INVALID_RESULT')
  for (const hoverRoute of ['window-message', 'accessibility']) {
    const directed = { ...stationary, hoverRoute }
    expect(P.validateActionResult(move, directed)).toEqual(directed)
    expect(() => P.validateActionResult(system, directed)).toThrow('INVALID_RESULT')
    expect(() => P.validateActionResult(move, { ...pointer, hoverRoute })).toThrow('INVALID_RESULT')
  }
  for (const params of [position, { ...position, useSystemInput: false }]) {
    for (const reply of [pointer, stationary])
      expect(() => P.validateActionResult({ ...move, params }, reply)).toThrow('INVALID_RESULT')
  }
  const image = {
    mimeType: 'image/png',
    data: 'AQ==',
    pixelWidth: 1,
    pixelHeight: 1,
    windowId: 'w',
    bounds,
    coordinateSpace: 'window-points',
  }
  expect(Check(P.NativeScreenshotResult, image)).toBe(true)
  expect(Check(P.ScreenshotResult, image)).toBe(false)
  expect(
    Check(P.ScreenshotResult, { ...image, coordinateSpace: 'screenshot-pixels', mimeType: 'image/webp' }),
  ).toBe(true)
  for (const data of ['', 'AA', 'AB==', 'AAB=', 'AA== ', 'AA==\n']) {
    expect(Check(P.NativeScreenshotResult, { ...image, data })).toBe(false)
  }
  expect(Check(P.ApplicationIcon, 'data:image/png;base64,AQ==')).toBe(true)
})

it('executes every method with its own parameters and exact native result', async () => {
  const action = { dispatched: true }
  const layout = { ...action, windowId: 'w', onCurrentSpace: null }
  const withBounds = { ...layout, bounds }
  const result = {
    getCapabilities: {
      platform: 'darwin',
      permissions: { accessibility: true, screenRecording: true },
      appLevelAccessibility: false,
      systemInput: false,
      keyboard: ['window'],
      sessionLocked: false,
      methods: Object.keys(examples),
      coordinateSpace: 'screenshot-pixels',
      browser: false,
    },
    listApps: [],
    findApps: [],
    getApp: P.parseResult(P.AppResult, { ...app, name: 'Editor', running: true }),
    launchApp: action,
    activate: action,
    show: { ...action, windowId: 'w', foregroundChanged: false },
    listWindows: [],
    getState: P.parseResult(P.StateResult, {
      ...window,
      snapshotId: 's',
      tree: '',
      truncated: false,
      windows: [],
    }),
    listActions: ['expand'],
    getActionSchema: {
      type: 'object',
      properties: { argument: {} },
      required: [],
      additionalProperties: false,
    },
    invoke: action,
    performAction: action,
    toggleMouse: action,
    mouseMove: { ...action, hoverRoute: 'accessibility', systemPointerMoved: false },
    click: action,
    setValue: action,
    selectText: action,
    typeText: action,
    paste: action,
    pressKey: action,
    sendKeyEvent: action,
    scroll: action,
    drag: action,
    screenshot: {
      mimeType: 'image/png',
      data: 'AQ==',
      pixelWidth: 1,
      pixelHeight: 1,
      windowId: 'w',
      bounds,
      coordinateSpace: 'screenshot-pixels',
    },
    wait: { matched: false, timedOut: true, changed: false },
    handoff: { handoffId: 'h', state: 'waiting_for_user' },
    moveWindow: withBounds,
    resizeWindow: withBounds,
    minimizeWindow: layout,
    restoreWindow: withBounds,
    closeWindow: layout,
  } satisfies { [M in P.CuaMethod]: P.CuaResult<M> }
  const options = { platform: 'darwin', expandedState: true } as const
  const api = createCuaApi(
    async (op) => {
      expect(op).toEqual({ method: op.method, params: examples[op.method] })
      return result[op.method]
    },
    'vision',
    options,
  )
  expectTypeOf(api).toEqualTypeOf<Tool.CuaActionApi>()
  expectTypeOf(api.listWindows).returns.resolves.toEqualTypeOf<P.CuaWindowInfo[]>()
  expectTypeOf(api.getCapabilities).returns.resolves.toEqualTypeOf<P.CuaCapabilities>()
  expectTypeOf<Tool.CuaOperation<'moveWindow'>['params']>().toEqualTypeOf<typeof examples.moveWindow>()
  expectTypeOf<Tool.CuaParameters<'resizeWindow'>>().not.toMatchTypeOf<typeof examples.moveWindow>()
  for (const method of Object.keys(examples) as P.CuaMethod[]) {
    const invoke = api[method] as (params: unknown) => Promise<unknown>
    expect(await invoke(examples[method])).toBe(result[method])
    await expect(invoke({ ...examples[method], legacy: true })).rejects.toThrow('INVALID_REQUEST')
    const invalid = P.createActionApi(
      async () => ({ v: 1, ok: true, data: result[method] }),
      'vision',
      options,
    )
    await expect(
      (invalid[method] as (params: unknown) => Promise<unknown>)(examples[method]),
    ).rejects.toThrow('INVALID_RESULT')
  }
  expect(() => P.validateOperation({ action: 'list_windows', instance: 'a' })).toThrow()
  expect(() =>
    P.validateOperation({
      method: 'wait',
      params: { ...examples.wait, condition: 'stable', source: 'tree', timeoutMs: 1, quietMs: 2 },
    }),
  ).toThrow()
  expect(() => P.validateOperation({ method: 'screenshot', params: window }, 'text')).toThrow()
  expect(() =>
    P.validateOperation({ method: 'click', params: { ...position, useSystemInput: true } }),
  ).toThrow()
  expect(() =>
    P.validateOperation({
      method: 'listApps',
      get params() {
        throw Error('getter')
      },
    }),
  ).toThrow('INVALID_REQUEST')
  await expect(P.createActionApi(async () => ({ windows: [] })).listWindows(app)).rejects.toThrow(
    'INVALID_RESULT',
  )
  await expect(
    P.createActionApi(async () => ({ ...layout, windowId: 'wrong' })).closeWindow(window),
  ).rejects.toThrow('INVALID_RESULT')
  await expect(P.createActionApi(async () => ({ ...action, extra: true })).invoke(element)).rejects.toThrow(
    'INVALID_RESULT',
  )
})
