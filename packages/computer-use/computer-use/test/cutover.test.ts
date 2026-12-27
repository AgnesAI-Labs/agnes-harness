import { expect, it } from 'vitest'
import { type DesktopCutover, desktopCutoverAllows, desktopCutoverReady } from '../src/runtime/cutover.js'

const instance = 'native-instance'
const ready: DesktopCutover = {
  instanceId: instance,
  nativeOptIn: 'local-user',
  drain: {
    intake: 'fenced',
    inventory: 'complete',
    activeHosts: 0,
    activeExecutors: 0,
    inFlight: 0,
    reconciliation: 'complete',
  },
  legacy: 'absent',
  organization: 'all',
  native: 'all',
}

function denied(value: unknown) {
  const evidence = value as DesktopCutover
  expect(desktopCutoverReady(evidence, instance)).toBe(false)
  expect(desktopCutoverAllows(evidence, instance, 'editor')).toBe(false)
}

it('requires a complete drain for this instance again at permit time', () => {
  expect(desktopCutoverReady(ready, instance)).toBe(true)
  expect(desktopCutoverAllows(ready, instance, 'editor')).toBe(true)
  denied(undefined)
  denied(null)
  denied({ ...ready, instanceId: 'previous' })
  denied(Object.create(ready))
  denied({ ...ready, drain: { ...ready.drain, oldHostRunning: true } })
  denied({ ...ready, drain: { drained: true } })
  for (const key of Object.keys(ready.drain)) {
    denied({ ...ready, drain: { ...ready.drain, [key]: undefined } })
  }
  for (const change of [
    { intake: 'open' },
    { inventory: 'partial' },
    { activeHosts: 1 },
    { activeExecutors: 1 },
    { activeExecutors: false },
    { inFlight: 1 },
    { reconciliation: 'unknown' },
  ]) {
    denied({ ...ready, drain: { ...ready.drain, ...change } })
  }
})

it('never derives local consent from a legacy setting or trust record', () => {
  for (const nativeOptIn of [undefined, false, true, 'unknown', 'disabled', 'legacy']) {
    denied({ ...ready, nativeOptIn, legacy: 'all' })
  }
  denied({ ...ready, legacy: { enabled: true, appAccess: 'all' } })
  denied({ ...ready, legacy: { trusted: true } })
  denied({ ...ready, legacy: 'all', appAllowlist: ['different'] })
  expect(desktopCutoverReady({ ...ready, legacy: 'all' }, instance)).toBe(true)
})

it('requires an explicit, interpretable decision from every policy layer', () => {
  for (const layer of ['legacy', 'organization', 'native']) {
    for (const value of [
      undefined,
      null,
      'unknown',
      'disabled',
      '*',
      [],
      ['editor', ''],
      ['editor', '*'],
      ['editor', 'unknown'],
      ['editor', null],
      ['editor', 'unmapped app'],
      ['editor', { bundleId: 'editor' }],
    ]) {
      denied({ ...ready, [layer]: value })
    }
  }
  denied({ ...ready, native: 'absent' })
  denied({ ...ready, organization: 'absent' })
})

it('only permits the exact intersection of legacy, organization and Native identities', () => {
  const restricted = { ...ready, legacy: ['editor'] }
  expect(desktopCutoverAllows(restricted, instance, 'editor')).toBe(true)
  expect(desktopCutoverAllows(restricted, instance, 'other')).toBe(false)
  const evidence = {
    ...ready,
    legacy: ['editor', 'a', 'b'],
    organization: ['editor', 'b', 'c'],
    native: ['editor', 'c', 'a'],
  }
  expect(desktopCutoverReady(evidence, instance)).toBe(true)
  expect(desktopCutoverAllows(evidence, instance, 'editor')).toBe(true)
  for (const app of ['a', 'b', 'c', 'Editor', 'editor-copy', 'other']) {
    expect(desktopCutoverAllows(evidence, instance, app)).toBe(false)
  }
  denied({ ...evidence, native: ['c', 'a'] })
  for (const app of [undefined, '', '*', 'unknown', ' editor']) {
    expect(desktopCutoverAllows(ready, instance, app)).toBe(false)
  }
})
