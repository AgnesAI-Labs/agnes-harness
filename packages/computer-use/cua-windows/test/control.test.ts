import { expect, it, vi } from 'vitest'
import { stopWindowsDesktop, windowsControlStamp } from '../src/control.js'

const state = vi.hoisted(() => ({ value: '', args: [] as string[] }))
vi.mock('node:child_process', () => ({
  execFileSync(_bin: string, args: string[]) {
    state.args = args
    return Buffer.from(state.value)
  },
}))

it('reads and validates the Windows desktop control stamp', () => {
  state.value = JSON.stringify({ instance: 'a'.repeat(32), controlEpoch: 0 })
  expect(windowsControlStamp('helper.exe')).toEqual({ instance: 'a'.repeat(32), controlEpoch: 0 })
  expect(state.args).toEqual(['--control-epoch'])
  for (const value of [
    { instance: '1.2.3.4', controlEpoch: 0 },
    { instance: 'A'.repeat(32), controlEpoch: 0 },
    { instance: 'a'.repeat(31), controlEpoch: 0 },
    { instance: 'a'.repeat(32), controlEpoch: -1 },
    { instance: 'a'.repeat(32), controlEpoch: 1.5 },
    { instance: 'a'.repeat(32) },
    null,
  ]) {
    state.value = JSON.stringify(value)
    expect(() => windowsControlStamp('helper.exe')).toThrow('DESKTOP_UNAVAILABLE')
  }
})

it('validates the stop-all receipt and identifies unknown cleanup', () => {
  state.value = JSON.stringify({
    stopped: true,
    controlEpoch: 2,
    cleanup: 'clear',
    isolated: false,
    outcome: 'unknown',
    inFlight: 'unknown',
  })
  expect(stopWindowsDesktop('helper.exe')).toEqual({
    stopped: true,
    controlEpoch: 2,
    cleanup: 'clear',
    isolated: false,
    outcome: 'unknown',
    inFlight: 'unknown',
  })
  expect(state.args).toEqual(['--stop-all'])
  state.value = JSON.stringify({
    stopped: true,
    controlEpoch: 1,
    cleanup: 'unknown',
    isolated: true,
    outcome: 'unknown',
    inFlight: 'unknown',
  })
  expect(stopWindowsDesktop('helper.exe')).toMatchObject({
    controlEpoch: 1,
    cleanup: 'unknown',
    isolated: true,
  })
  for (const patch of [
    { stopped: false },
    { controlEpoch: 0 },
    { inFlight: 'active' },
    { outcome: 'clear' },
    { cleanup: 'failed' },
    { cleanup: 'clear', isolated: true },
    { cleanup: 'unknown', isolated: false },
  ]) {
    state.value = JSON.stringify({
      stopped: true,
      controlEpoch: 2,
      cleanup: 'clear',
      isolated: false,
      outcome: 'unknown',
      inFlight: 'unknown',
      ...patch,
    })
    expect(() => stopWindowsDesktop('helper.exe')).toThrow('DESKTOP_UNAVAILABLE')
  }
})
