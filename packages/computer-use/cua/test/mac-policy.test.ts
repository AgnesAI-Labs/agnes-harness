import { approvalFor, createRuntime, permitsInteraction } from '@agnes/cua'
import { type CuaOperation, operationKind, validateOperation } from '@agnes/cua/protocol'
import { syntheticCall as call, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'

const window = { appHandle: 'app', windowId: 'window' }
const signal = new AbortController().signal
it.each([
  ['getApp', { selector: 'Editor' }, 'covered', 'human_once'],
  ['launchApp', { appHandle: 'app' }, 'human_once', 'human_once'],
  ['closeWindow', window, 'human_once', 'human_once'],
  ['paste', { ...window, text: 'hello' }, 'human_once', 'human_once'],
  ['toggleMouse', { ...window, direction: 'up', mouseButton: 'left' }, 'covered', 'covered'],
  ['sendKeyEvent', { ...window, direction: 'up', key: 'shift' }, 'covered', 'covered'],
  ['sendKeyEvent', { ...window, direction: 'down', key: 'shift' }, 'covered', 'human_once'],
  ['click', { ...window, x: 1, y: 1 }, 'covered', 'human_once'],
] as const)('classifies side effects and approvals for %s %j', (method, params, app, step) => {
  const op = validateOperation({ method, params })
  expect(operationKind(op.method)).toBe('write')
  expect(approvalFor('app', 'ordinary', op)).toBe(app)
  expect(approvalFor('step', 'ordinary', op)).toBe(step)
  expect(approvalFor('app', 'outward', op)).toBe('outward_once')
})
it.each([
  'missing',
  'weak',
  'denied',
  'wrong mode',
  'foreign session',
  'other identity',
  'persistent',
] as const)('scopes grants to the live identity (%s)', async (reason) => {
  const { state, ports, helper } = syntheticDesktop()
  const grant = state.grant
  if (grant.access !== 'granted') throw Error('fixture')
  if (reason === 'missing' || reason === 'weak' || reason === 'denied')
    state.grant = { access: reason === 'denied' ? 'denied' : 'missing', revision: 1 }
  if (reason === 'wrong mode') Object.assign(grant.scope, { mode: 'app' })
  if (reason === 'foreign session') Object.assign(grant.term, { session: 'other' })
  if (reason === 'other identity') Object.assign(grant, { identity: 'other' })
  if (reason === 'persistent') Object.assign(grant, { term: { lifetime: 'persistent' } })
  if (reason === 'weak' || reason === 'persistent') state.facts.strong = false
  const runtime = createRuntime(ports, helper)
  const result = await runtime.prepare(call, { method: 'listWindows', params: { appHandle: 'app' } }, signal)
  expect(result).toMatchObject(
    ['denied', 'persistent'].includes(reason)
      ? { kind: 'deny' }
      : { kind: 'access', options: { canPersist: reason !== 'weak' } },
  )
  expect(state.opens).toBe(0)
  await runtime.close()
})
it('requires an independent clipboard or system-input decision and never escalates directed input', () => {
  const {
    state: { facts },
  } = syntheticDesktop()
  const paste: CuaOperation = { method: 'paste', params: { ...window, text: 'hello' } }
  expect(permitsInteraction(paste, facts)).toBe(false)
  expect(permitsInteraction(paste, { ...facts, allowClipboard: true })).toBe(true)
  const op = validateOperation(
    { method: 'pressKey', params: { ...window, key: 'A', useSystemInput: true } },
    'vision',
    { platform: 'darwin', systemInput: ['pressKey'] },
  )
  const system = { ...facts, way: 'system_input' as const, maxWay: 'system_input' as const }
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

it.each([
  ['pressKey', { ...window, key: 'w', modifiers: ['command'] }],
  ['invoke', { ...window, snapshotId: 'obs', elementId: 'close' }],
  ['click', { ...window, x: 2, y: 3, relative: true }],
  ['performAction', { ...window, snapshotId: 'obs', elementId: 'close', action: 'AXPress' }],
] as const)('enforces denied effects and rechecks the grant for %s', async (method, params) => {
  const owner = { ...call, permissionMode: 'app' as const }
  const { ports, helper, state } = syntheticDesktop(owner)
  const runtime = createRuntime(ports, helper)
  const deniedEffects: string[] = ['closeWindow']
  Object.assign(state.facts, { way: 'focus', deniedEffects })
  state.subject.effects = ['closeWindow']
  try {
    const input = { method, params }
    expect(await runtime.prepare(owner, input, signal)).toMatchObject({ kind: 'deny' })
    deniedEffects.length = 0
    const ready = await runtime.prepare(owner, input, signal)
    expect(ready).toMatchObject({ kind: 'write', approval: 'human_once' })
    if (ready.kind !== 'write') throw Error('missing approval')
    deniedEffects.push('closeWindow')
    await expect(runtime.recheck(owner, ready.reviewId, signal)).rejects.toThrow()
    expect(state.operations).toEqual([])
  } finally {
    await runtime.close()
    expect(state.stopped).toBe(true)
  }
})
