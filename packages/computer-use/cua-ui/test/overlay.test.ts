import type { VisualCue } from '@agnes/cua-contract'
import { type Admission, createOverlay, type Frame, transform, type Viewport } from '@agnes/cua-ui/animations'
import { afterEach, expect, it, vi } from 'vitest'

const viewport: Viewport = { crop: [10, 20, 500, 300], rotation: 0, dpiScale: 1, zoom: 1, masks: [] }
const cue: VisualCue = {
  owner: 'digest',
  leaseId: 'lease',
  actionId: 'action',
  target: 'target',
  geometryRevision: 4,
  controlEpoch: 2,
  seq: 1,
  kind: 'click',
  bounds: [60, 70, 10, 20],
  ttlMs: 1000,
}
function fixture(admit: (candidate: VisualCue) => boolean = () => true) {
  vi.useFakeTimers()
  let frame: Frame | undefined
  const surface = {
    kind: 'native',
    backend: 'macos',
    visible: true,
    currentSpace: true,
    unobscured: true,
    focusVerified: true,
    clickThrough: true,
    nonActivating: true,
    captureExcluded: true,
    privacyClear: true,
  } as const
  const state: Admission = {
    ...cue,
    proof: 'delivered',
    enabled: true,
    reducedMotion: false,
    expiresAt: Date.now() + 900,
    viewport,
    surface,
  }
  let cancel: (() => void) | undefined
  const overlay = createOverlay({
    current: (candidate) => (admit(candidate) ? state : undefined),
    now: Date.now,
    subscribe(fn) {
      cancel = fn
      return () => {
        cancel = undefined
      }
    },
    renderer: {
      clear() {
        frame = undefined
      },
      draw(value) {
        frame = value
      },
    },
  })
  return { overlay, frame: () => frame, state, surface, cancel: () => cancel?.() }
}
afterEach(() => vi.useRealTimers())

it('rotates the crop around its local origin and refuses masked or invalid geometry', () => {
  expect(transform(cue.bounds, { ...viewport, rotation: 90, dpiScale: 2, zoom: 1.5 })).toEqual([
    690, 150, 60, 30,
  ])
  expect(transform(cue.bounds, { ...viewport, rotation: 270 })).toEqual([50, 440, 20, 10])
  expect(transform(cue.bounds, { ...viewport, masks: [[62, 70, 1, 2]] })).toBeUndefined()
  expect(transform([NaN, 0, 1, 1], viewport)).toBeUndefined()
  expect(transform([509, 319, 1, 1], viewport)).toEqual([499, 299, 1, 1])
  expect(transform([510, 70, 0, 0], viewport)).toBeUndefined()
  expect(transform([60, 320, 0, 0], { ...viewport, rotation: 180 })).toBeUndefined()
})

it('rejects wrong bindings, absent delivery, unsafe surfaces and late clears, then expires independently', () => {
  const { overlay, frame, state, surface } = fixture()
  for (const patch of [
    { owner: 'x' },
    { actionId: 'x' },
    { target: 'x' },
    { leaseId: 'x' },
    { geometryRevision: 3 },
    { controlEpoch: 1 },
    { ttlMs: 0 },
    { kind: 'drag' as const },
  ]) {
    overlay.show({ ...cue, ...patch })
    expect(frame()).toBeUndefined()
  }
  for (const patch of [
    { backend: 'wayland' as const },
    { visible: false },
    { unobscured: false },
    { clickThrough: false },
    { currentSpace: false },
    { focusVerified: false },
    { privacyClear: false },
    { captureExcluded: false },
    { nonActivating: false },
  ]) {
    state.surface = { ...surface, ...patch }
    overlay.show(cue)
    expect(frame()).toBeUndefined()
  }
  state.surface = surface
  overlay.show(cue)
  expect(frame()?.marker).toEqual({ kind: 'click', at: [50, 50], radius: 4 })
  vi.advanceTimersByTime(80)
  expect(frame()?.opacity).toBeLessThan(1)
  overlay.show({ ...cue, kind: 'clear' })
  overlay.clear('lease', 'old')
  expect(frame()).toBeDefined()
  vi.advanceTimersByTime(220)
  expect(frame()).toBeUndefined()
  overlay.show(cue)
  expect(frame()).toBeUndefined()
})

it('requires current execution approval for the exact cue and every subsequent frame', () => {
  let approved = true
  const { overlay, frame, state } = fixture(
    (event) => approved && !('proof' in event) && event.bounds[0] === cue.bounds[0],
  )
  const candidate = { ...cue, proof: 'delivered' }
  overlay.show({ ...candidate, bounds: [90, 70, 10, 20] })
  expect(frame()).toBeUndefined()
  state.surface = { kind: 'evidence', redacted: true }
  state.expiresAt = Date.now() + 25
  overlay.show(candidate)
  expect(frame()?.remainingMs).toBe(25)
  approved = false
  vi.advanceTimersByTime(16)
  expect(frame()).toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
  approved = true
  overlay.show({ ...cue, seq: 2 })
  expect(frame()).toBeUndefined()
  Object.assign(state, { controlEpoch: 3 })
  overlay.show({ ...cue, controlEpoch: state.controlEpoch })
  expect(frame()).toBeDefined()
  overlay.dispose()
})

it('drops stale frames on epoch change, takeover, and disposal and cannot resurrect a terminated action', () => {
  let duringCheck: (() => void) | undefined
  const { overlay, frame, state, cancel } = fixture(() => {
    duringCheck?.()
    return true
  })
  overlay.show(cue)
  Object.assign(state, { controlEpoch: 3 })
  vi.advanceTimersByTime(16)
  expect(frame()).toBeUndefined()
  overlay.show({ ...cue, controlEpoch: 3 })
  expect(frame()).toBeDefined()
  duringCheck = cancel
  vi.advanceTimersByTime(16)
  duringCheck = undefined
  expect(frame()).toBeUndefined()
  overlay.show({ ...cue, controlEpoch: 3, seq: 2 })
  expect(frame()).toBeUndefined()
  Object.assign(state, { controlEpoch: 4 })
  overlay.show({ ...cue, controlEpoch: 4 })
  expect(frame()).toBeDefined()
  cancel()
  expect(frame()).toBeUndefined()
  overlay.show({ ...cue, controlEpoch: 4, seq: 2 })
  expect(frame()).toBeUndefined()
  overlay.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

it('limits agent trails to 32 samples, breaks paths at masks and renders static bounds for reduced motion', () => {
  const { overlay, frame, state } = fixture()
  state.proof = 'executed_drag'
  overlay.show({ ...cue, kind: 'drag', ttlMs: 10, bounds: [51, 70, 0, 0] })
  // The next sample can arrive before a throttled timer clears the expired point.
  vi.setSystemTime(Date.now() + 10)
  overlay.show({ ...cue, kind: 'drag', seq: 2, bounds: [52, 70, 0, 0] })
  expect(frame()).toBeUndefined()
  for (let seq = 3; seq <= 40; seq++)
    overlay.show({ ...cue, kind: 'drag', seq, bounds: [50 + seq, 70, 0, 0] })
  const marker = frame()?.marker
  expect(marker?.kind === 'drag' && marker.points.length).toBe(32)
  state.viewport = { ...viewport, masks: [[140, 60, 10, 20]] }
  overlay.show({ ...cue, kind: 'drag', seq: 41, bounds: [200, 70, 0, 0] })
  expect(frame()).toBeUndefined()
  state.reducedMotion = true
  state.proof = 'delivered'
  overlay.show({ ...cue, seq: 42 })
  expect(frame()?.marker).toEqual({ kind: 'border', bounds: [50, 50, 10, 20] })
  overlay.show({ ...cue, kind: 'clear', seq: 43, ttlMs: 0 })
  expect(frame()).toBeUndefined()
})

it('isolates drawing and cleanup exceptions from control operations', () => {
  const { state } = fixture()
  const overlay = createOverlay({
    current: () => state,
    now: Date.now,
    subscribe: () => () => {
      throw Error()
    },
    renderer: {
      draw() {
        throw Error()
      },
      clear() {},
      dispose() {
        throw Error()
      },
    },
  })
  expect(() => {
    overlay.show(cue)
    overlay.dispose()
  }).not.toThrow()
  expect(vi.getTimerCount()).toBe(0)
})

it('ends the macOS click at 200 ms and requires a fresh target after disabling feedback', () => {
  const { overlay, frame, state } = fixture()
  overlay.show(cue)
  expect(frame()?.remainingMs).toBe(200)
  vi.advanceTimersByTime(200)
  expect(frame()).toBeUndefined()
  overlay.show({ ...cue, seq: 2 })
  state.enabled = false
  vi.advanceTimersByTime(16)
  expect(frame()).toBeUndefined()
  state.enabled = true
  overlay.show({ ...cue, seq: 3 })
  expect(frame()).toBeUndefined()
})
