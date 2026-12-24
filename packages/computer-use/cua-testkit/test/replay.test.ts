import { expect, it } from 'vitest'
import { virtualClock } from '../src/index.js'
import { inputWait } from '../src/input-gap.js'
import { replay } from '../src/replay.js'

const initial = { method: 'getState', window: 1, focused: 1, truncated: true, occluded: true } as const
const edit = { method: 'typeText', window: 1, operation: 7, receipt: 'lost' } as const
const check = { ...initial, truncated: false, readbackOf: 7, focused: 2 }

it.each([
  ['darwin', 'show', 'restore', 500, 2000],
  ['win32', 'show', 'restore', 0, 0],
  ['darwin', 'show', 'focus', 1000, 4000],
  ['win32', 'activate', 'focus', 1000, 4000],
  ['win32', 'getApp', 'focus', 1000, 4000],
  ['darwin', 'launchApp', 'background', 0, 0],
  ['darwin', 'typeText', 'background', 0, 0],
  ['win32', 'typeText', 'background', 500, 1000],
  ['win32', 'paste', 'background', 500, 1000],
  ['win32', 'scroll', 'background', 500, 1000],
  ['darwin', 'paste', 'foreground', 500, 1000],
  ['darwin', 'click', 'system_input', 500, 1000],
  ['win32', 'scroll', 'system_input', 500, 1000],
  ['win32', 'getState', 'background', 0, 0],
] as const)('checks %s %s %s quiet and deadline boundaries', (platform, method, mechanism, quiet, budget) => {
  const clock = virtualClock()
  const controller = new AbortController()
  const step = inputWait({ platform, method, mechanism }, clock.now, 5000, controller.signal)
  const recent = { keyboard: 0, pointer: 0, target: 'clear' } as const
  expect(step(recent)).toBe(quiet)
  if (!quiet) return
  clock.advance(quiet - 1)
  expect(step(recent)).toBe(1)
  clock.advance(1)
  expect(step(recent)).toBe(0)
  const reset = { ...recent, keyboard: clock.now() }
  expect(step(reset)).toBe(quiet)
  clock.advance(budget - quiet)
  expect(step(reset)).toBe(0)
  expect(() => step({ ...recent, keyboard: clock.now() })).toThrow('USER_BUSY')
})

it('respects the call deadline, ignores unrelated pointer movement and prioritizes owned releases', () => {
  const clock = virtualClock()
  const controller = new AbortController()
  const config = { platform: 'darwin', method: 'show', mechanism: 'restore' } as const
  const step = inputWait(config, clock.now, 650, controller.signal)
  const sample = { keyboard: 0, pointer: 600, target: 'clear' } as const
  clock.advance(600)
  expect(step(sample)).toBe(0)
  expect(step({ ...sample, keyboard: 600 })).toBe(50)
  for (const target of ['busy', 'unknown', 'handoff', 'locked', 'revoked'] as const)
    expect(() => step({ ...sample, target })).toThrow()
  clock.advance(50)
  expect(() => step({ ...sample, keyboard: 600 })).toThrow('USER_BUSY')
  controller.abort()
  expect(() => step(sample)).toThrow('CANCELLED')
  const release = inputWait(
    { ...config, method: 'toggleMouse', mechanism: 'release' },
    clock.now,
    650,
    controller.signal,
  )
  expect(release({ ...sample, target: 'revoked' })).toBe(0)
})

it('counts only original-window readbacks and keeps receiver evidence separate from lost receipts', () => {
  expect(
    replay([initial, { ...edit, dispatched: true, sideEffects: 1 }, { ...check, window: 2 }, check]),
  ).toMatchObject({
    reads: 3,
    truncatedReads: 1,
    occludedReads: 3,
    focusChanges: 1,
    dispatches: 1,
    lostReceipts: 1,
    readbacks: 1,
    sideEffects: 1,
  })
})

it('keeps missing counters unknown even alongside measured zeros and a successful dispatch', () => {
  const summary = replay([
    { ...initial, focused: null },
    edit,
    { ...edit, operation: 8, receipt: { dispatched: true }, sideEffects: 0 },
    { method: 'getState', window: 1, focused: 1, truncated: false },
  ])
  expect(summary).toMatchObject({
    reads: 2,
    focusChanges: 'unknown',
    occludedReads: 'unknown',
    dispatches: 'unknown',
    sideEffects: 'unknown',
    readbacks: 0,
    lostReceipts: 1,
  })
})

it.each(['DENIED', 'NOT_RUNNING', 'USER_BUSY'] as const)(
  'requires explicit dispatch evidence for %s and retains measured zeros',
  (receipt) => {
    const refusal = { ...edit, receipt }
    expect(replay([refusal])).toMatchObject({ dispatches: 'unknown', sideEffects: 'unknown' })
    expect(replay([{ ...refusal, dispatched: false, sideEffects: 0 }])).toMatchObject({
      dispatches: 0,
      readbacks: 0,
      sideEffects: 0,
    })
  },
)

it('rejects conflicting or invalid evidence without echoing the input', () => {
  const extra = { ...edit, text: 'private', dispatched: true, sideEffects: 1 }
  expect(JSON.stringify(replay([extra]))).not.toContain('private')
  expect(() => replay([edit, edit])).toThrow(/duplicate/)
  expect(() => replay([{ ...extra, receipt: { dispatched: false } }])).toThrow(/dispatch/)
  expect(() => replay([{ ...extra, sideEffects: -1 }])).toThrow(/side effects/)
})
