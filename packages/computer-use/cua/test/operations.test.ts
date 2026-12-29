import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { approvalFor, createCuaApi, permitsInteraction } from '../src/index.js'
import { type CuaOperation, operationKind, validateOperation } from '../src/protocol.js'

it('snapshots parameters before handing a method to the invocation port', async () => {
  const seen: CuaOperation[] = []
  const api = createCuaApi(async (op) => {
    await Promise.resolve()
    seen.push(op)
    return { dispatched: true }
  })
  const params = { appHandle: 'editor', key: 'a', modifiers: ['command'] }
  const pending = api.pressKey(params)
  params.modifiers.push('shift')
  params.appHandle = 'other'
  await expect(pending).resolves.toEqual({ dispatched: true })
  expect(seen).toEqual([
    { method: 'pressKey', params: { appHandle: 'editor', key: 'a', modifiers: ['command'] } },
  ])
  expect(Object.isFrozen(api)).toBe(true)
  expect(Object.isFrozen(seen[0]?.params)).toBe(true)
  expect(Object.keys(api)).toHaveLength(32)
  expect(() => createCuaApi({} as never)).toThrow('INVALID_REQUEST')
})

it('checks the current scope on every invocation and refuses visual requests in text mode', async () => {
  let current = 'original'
  const api = createCuaApi(async (op) => {
    if (op.method !== 'invoke' || op.params.snapshotId !== current) throw Error('STALE_TARGET')
    return { dispatched: true }
  }, 'text')
  const window = { appHandle: 'editor', windowId: 'window' }
  const element = { ...window, snapshotId: current, elementId: 'button' }
  await expect(api.invoke(element)).resolves.toEqual({ dispatched: true })
  current = 'replacement'
  await expect(api.invoke(element)).rejects.toThrow('STALE_TARGET')
  await expect(api.screenshot(window)).rejects.toThrow('INVALID_REQUEST')
  await expect(api.wait({ ...window, after: 'shot', condition: 'pixels', timeoutMs: 10 })).rejects.toThrow(
    'INVALID_REQUEST',
  )
  await expect(api.invoke({ ...element, method: 'getState' } as never)).rejects.toThrow('INVALID_REQUEST')
})

const window = { appHandle: 'app', windowId: 'window' }

it.each([
  ['getApp', { selector: 'Editor' }, 'covered', 'human_once'],
  ['launchApp', { appHandle: 'app' }, 'covered', 'human_once'],
  ['closeWindow', window, 'covered', 'human_once'],
  ['paste', { ...window, text: 'hello' }, 'covered', 'human_once'],
  ['toggleMouse', { ...window, direction: 'up', mouseButton: 'left' }, 'covered', 'covered'],
  ['sendKeyEvent', { ...window, direction: 'up', key: 'shift' }, 'covered', 'covered'],
  ['sendKeyEvent', { ...window, direction: 'down', key: 'shift' }, 'covered', 'human_once'],
  ['click', { ...window, x: 1, y: 1 }, 'covered', 'human_once'],
] as const)('classifies side effects and approvals for %s %j', (method, params, app, step) => {
  const op = validateOperation({ method, params })
  expect(operationKind(op.method)).toBe('write')
  expect(approvalFor('app', 'ordinary', op)).toBe(app)
  expect(approvalFor('step', 'ordinary', op)).toBe(step)
  expect(approvalFor('app', 'outward', op)).toBe('covered')
  const selected = { alreadySelected: true }
  expect(approvalFor('step', 'ordinary', op, selected)).toBe(method === 'getApp' ? 'covered' : step)
  expect(approvalFor('step', 'critical', op, selected)).toBe(step)
  expect(approvalFor('step', 'outward', op, selected)).toBe('outward_once')
})

it('requires clipboard access even for an app-authorized paste', () => {
  const {
    state: { facts },
  } = syntheticDesktop()
  const paste: CuaOperation = { method: 'paste', params: { ...window, text: 'hello' } }
  expect(permitsInteraction(paste, facts)).toBe(false)
  expect(permitsInteraction(paste, { ...facts, allowClipboard: true })).toBe(true)
})

it.each(['darwin', 'win32'] as const)('never escalates directed input on %s', (platform) => {
  const system = {
    way: 'system_input',
    maxWay: 'system_input',
    allowClipboard: true,
    allowSystemInput: false,
  } as const
  const op = validateOperation(
    { method: 'pressKey', params: { ...window, key: 'A', useSystemInput: true } },
    'vision',
    { platform, systemInput: ['pressKey'] },
  )
  expect(permitsInteraction(op, system)).toBe(false)
  expect(permitsInteraction(op, { ...system, allowSystemInput: true })).toBe(true)
  expect(
    permitsInteraction(
      { method: 'pressKey', params: { ...window, key: 'A' } },
      { ...system, allowSystemInput: true },
    ),
  ).toBe(false)
})

it.each([
  ['activate', { appHandle: 'app' }, 'focus', 'allowActivation'],
  ['restoreWindow', window, 'focus', 'allowWindowRestore'],
  ['show', window, 'restore', 'allowWindowRestore'],
  ['show', window, 'restore', 'allowUnhide'],
  ['show', { appHandle: 'app' }, 'restore', 'allowReopen'],
] as const)('checks %s against %s and its own scope (%s, %s)', (method, params, way, permission) => {
  const op = validateOperation({ method, params })
  const facts = {
    ...syntheticDesktop().state.facts,
    way,
    allowActivation: true,
    allowWindowRestore: true,
    allowUnhide: true,
    allowReopen: true,
  }
  expect(permitsInteraction(op, facts)).toBe(true)
  for (const value of [false, undefined, 'false', 1])
    expect(permitsInteraction(op, { ...facts, [permission]: value })).toBe(false)
  expect(permitsInteraction(op, { ...facts, way: 'background' })).toBe(false)
})
