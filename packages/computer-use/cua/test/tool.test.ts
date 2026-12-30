import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  actionDescription,
  actionSchema,
  createActionApi,
  snapshotOperation,
  validateActionResult,
  validateOperation,
} from '@agnes/cua/protocol'
import { Check } from '@sinclair/typebox/value'
import { expect, it, vi } from 'vitest'

const window = { appHandle: 'app', windowId: 'window' }
const text = actionSchema('text')

it.each(['text', 'vision'] as const)('leaves method choice to the model in the %s guide', (view) => {
  const guide = actionDescription(view, { platform: 'darwin', expandedState: true, statePages: true })
  expect(guide).not.toMatch(
    /Check getCapabilities\.|then getApp|listWindows then getState|prefer invoke|before show|nextCursor first|mouseMove before toggleMouse/i,
  )
  expect(guide).toMatch(/keyboard[^.]*app[^.]*windowId/i)
  expect(guide).not.toMatch(/never submit[.,]/i)
  expect(guide).not.toMatch(/separate human confirmation|confirm closeWindow separately/i)
  expect(guide).toMatch(/independent evidence[^.]*accept/i)
  expect(guide).not.toMatch(/handoff for login or identity verification/i)
  expect(guide).toMatch(/dispatched is absent[^.]*unknown/i)
  expect(guide).toMatch(/never ask the user[^.]*handoff[^.]*past action/i)
  expect(guide).toMatch(/nextCursor[^.]*cursor/)
  expect(guide).toContain('coverage.limits')
  if (view === 'text') expect(guide).not.toMatch(/screenshot|pixel|image|frame/i)
  else {
    expect(guide).toMatch(/another Space[^.]*screenshot[^.]*click/i)
    expect(guide).toMatch(/without show or activate/i)
    expect(guide).toMatch(/verify [^.]*focus[^.]*app-scoped/i)
    expect(guide).toMatch(/screenshot\. Use its call ID as wait\.after/)
    expect(guide).toContain('only for the next inference')
    expect(
      actionDescription(view, {
        platform: 'darwin',
        expandedState: true,
        statePages: true,
        systemInput: ['pressKey', 'mouseMove'],
      }).length,
    ).toBeLessThanOrEqual(4096)
  }
})

it('distinguishes recoverable failures from refusals and uncertain writes', () => {
  const guide = actionDescription('text')
  expect(guide).toMatch(/NOT_RUNNING[^.]*existing/i)
  expect(guide).toMatch(/USER_BUSY[^.]*wait/i)
  expect(guide).toMatch(/STALE_TARGET[^.]*discard/i)
  expect(guide).toMatch(/technical failure[^.]*no dispatch[^.]*no side effects[^.]*cleanup is complete/i)
  expect(guide).toMatch(/changed conditions[^.]*authorized alternative/i)
  expect(guide).toMatch(/refus[^.]*another (method|tool)/i)
  expect(guide).toMatch(/uncertain[^.]*read.only[^.]*original target/i)
  expect(guide).toMatch(/never replay/i)
})

it('projects only approved per-method variants into the tool and typed client', async () => {
  const wheel = {
    method: 'scroll',
    params: { ...window, x: 1, y: 2, relative: true, deltaLinesX: 0, deltaLinesY: 1 },
  }
  const key = { method: 'pressKey', params: { ...window, key: 'a' } }
  const win = { platform: 'win32', systemInput: ['scroll'] } as const
  const mac = { platform: 'darwin', systemInput: ['pressKey', 'scroll'] } as const
  expect(text.anyOf).toHaveLength(31)
  expect(actionSchema('vision').anyOf).toHaveLength(32)
  expect(actionDescription('text')).not.toContain('useSystemInput')
  expect(actionDescription('vision', { ...mac, systemInput: ['scroll'] })).not.toContain('useSystemInput')
  expect(actionDescription('vision', mac)).toContain('useSystemInput')
  expect(actionDescription('text', win)).not.toMatch(/nextCursor|coverage\.limits|scroll requires/)
  for (const useSystemInput of [false, true]) {
    const op = { ...wheel, params: { ...wheel.params, useSystemInput } }
    const press = { ...key, params: { ...key.params, useSystemInput } }
    expect(Check(actionSchema('text', win), op)).toBe(true)
    expect(Check(actionSchema('text', win), press)).toBe(false)
    expect(Check(actionSchema('vision', mac), press)).toBe(true)
    expect(Check(actionSchema('vision', mac), op)).toBe(false)
    expect(() => validateOperation(op, 'vision', mac)).toThrow('INVALID_REQUEST')
    expect(() => validateOperation(press, 'text', win)).toThrow('INVALID_REQUEST')
    const invoke = vi.fn(async () => ({ dispatched: true }))
    await expect(createActionApi(invoke, 'text', mac).scroll(op.params)).rejects.toThrow('INVALID_REQUEST')
    expect(invoke).not.toHaveBeenCalled()
    await createActionApi(invoke, 'text', win).scroll(op.params)
    expect(invoke).toHaveBeenCalledWith(op)
  }
  const only = { ...win, directedScroll: false }
  expect(actionDescription('text', only)).toMatch(/scroll requires useSystemInput=true/)
  expect(actionDescription('text', { ...only, systemInput: [] })).not.toMatch(/scroll|useSystemInput/)
  for (const extra of [{}, { useSystemInput: false }, { useSystemInput: true }]) {
    const op = { ...wheel, params: { ...wheel.params, ...extra } }
    expect(Check(actionSchema('text', only), op)).toBe(extra.useSystemInput === true)
    if (!extra.useSystemInput) expect(() => validateOperation(op, 'text', only)).toThrow('INVALID_REQUEST')
  }
  expect(actionSchema('text', { ...only, systemInput: [] }).anyOf).toHaveLength(30)
})

it('shares Mac read limits and cursor vectors with Swift while keeping the portable view bounded', () => {
  const vectors = JSON.parse(
    readFileSync(
      createRequire(import.meta.url).resolve('@agnes/cua-testkit/vectors/state-read.json'),
      'utf8',
    ),
  )
  const mac = { platform: 'darwin', expandedState: true, statePages: true } as const
  for (const [decision, op] of vectors) {
    expect(Check(actionSchema('vision', mac), op)).toBe(decision === 'allow')
    if (decision === 'allow') expect(validateOperation(op, 'vision', mac)).toEqual(op)
    else expect(() => validateOperation(op, 'vision', mac)).toThrow('INVALID_REQUEST')
    expect(Check(actionSchema('vision', { ...mac, platform: 'win32' }), op)).toBe(false)
    expect(() => validateOperation(op)).toThrow('INVALID_REQUEST')
  }
})
it.each([
  { method: 'screenshot', params: window },
  { method: 'mouseMove', params: { ...window, x: 1, y: 2 } },
  { method: 'click', params: { ...window, x: 1, y: 2, relative: false } },
  { method: 'scroll', params: { ...window, x: 1, y: 2, deltaLinesX: 0, deltaLinesY: 1 } },
  { method: 'drag', params: { ...window, fromX: 1, fromY: 2, toX: 3, toY: 4 } },
  { method: 'wait', params: { ...window, after: 'frame', condition: 'pixels', timeoutMs: 1 } },
  {
    method: 'wait',
    params: { ...window, after: 'frame', condition: 'stable', source: 'pixels', quietMs: 1, timeoutMs: 5 },
  },
])('does not expose a pixel operation to a text-only model %j', (op) => {
  expect(() => validateOperation(op, 'text')).toThrow('INVALID_REQUEST')
  expect(Check(text, op)).toBe(false)
  expect(validateOperation(op, 'vision')).toEqual(op)
})
it.each([
  { request: { action: 'list_apps' } },
  { action: 'list_apps' },
  { method: 'listApps', params: {}, request: {} },
  { method: 'listApps' },
  { method: 'click', params: { ...window, x: 1, y: 1, clickCount: 2, mouseButton: 'right' } },
  { method: 'drag', params: { ...window, fromX: 1, fromY: 1, toX: 1, toY: 1 } },
  { method: 'pressKey', params: { ...window, key: 'v', modifiers: ['command'] } },
  { method: 'pressKey', params: { ...window, key: 'insert', modifiers: ['shift'] } },
  { method: 'mouseMove', params: { ...window, x: 1000, y: 1, relative: true } },
  { method: 'pressKey', params: { ...window, key: 'A', useSystemInput: true } },
])('refuses invalid or unauthorized calls %j', (op) =>
  expect(() => validateOperation(op)).toThrow('INVALID_REQUEST'),
)
it('snapshots only inert JSON and rejects executable and hidden properties', () => {
  const op = {
    method: 'setValue',
    params: { ...window, snapshotId: 'obs', elementId: 'item', value: { list: [1] } },
  }
  const frozen = snapshotOperation(op)
  op.params.value.list[0] = 2
  expect(frozen.params).toMatchObject({ value: { list: [1] } })
  expect(Object.isFrozen(frozen.params)).toBe(true)
  const getter = vi.fn(() => op.params)
  for (const params of [
    Object.create(window),
    Object.defineProperty({ ...window }, 'extra', { value: 1 }),
    { ...window, [Symbol()]: 1 },
    {
      ...window,
      get x() {
        return getter()
      },
    },
  ])
    expect(() => snapshotOperation({ method: 'getState', params })).toThrow('INVALID_REQUEST')
  expect(getter).not.toHaveBeenCalled()
})
it('only accepts live window results scoped to the request', async () => {
  const row = {
    windowId: 'w',
    bounds: { x: -1, y: 0, width: 1, height: 1 },
    appName: 'Editor',
    title: '',
    onCurrentSpace: null,
    isOnScreen: true,
  }
  const api = createActionApi(async () => [row, row])
  await expect(api.listWindows({ appHandle: 'app' })).rejects.toThrow('INVALID_RESULT')
  const state = { ...window, snapshotId: 'obs', tree: '', windows: [row], truncated: false }
  for (const value of [
    { ...state, appHandle: 'other' },
    { ...state, windowId: 'wrong' },
    { ...state, privateImage: 'raw' },
  ])
    expect(() => validateActionResult({ method: 'getState', params: window }, value)).toThrow(
      'INVALID_RESULT',
    )
  const schema = actionSchema('vision')
  schema.anyOf.length = 0
  expect(actionSchema('vision').anyOf).toHaveLength(32)
})
