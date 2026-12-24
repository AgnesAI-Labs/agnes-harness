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
