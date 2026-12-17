import type { Candidate } from '@agnes/core-common/context-pipeline'
import { expect, it } from 'vitest'
import { compactionGate, SpeculationHistory } from '../src/loop/background-compaction.js'

const pressure = { input: 930, window: 1000, reserve: 60 }
const empty = { state: 'empty' } as const

it('uses one strict decision for sync, async, real overflow, manual, budget and cancellation', () => {
  const over = { ...pressure, input: 941 }
  expect(compactionGate({ ...pressure, input: 940 }, empty)).toEqual({ choice: 'continue-original' })
  expect(compactionGate(over, empty)).toEqual({ choice: 'takeover', reason: 'must-compact' })
  expect(compactionGate(over, { state: 'running' })).toEqual({ choice: 'await-running' })
  expect(compactionGate(over, { state: 'ready', candidate: {} as Candidate })).toEqual({
    choice: 'apply-ready',
  })
  expect(compactionGate({ ...pressure, providerOverflow: true }, empty)).toEqual({
    choice: 'takeover',
    reason: 'provider-overflow',
  })
  expect(compactionGate({ ...pressure, manual: true }, empty)).toEqual({
    choice: 'takeover',
    reason: 'manual',
  })
  expect(compactionGate({ ...over, budget: false }, empty)).toEqual({ choice: 'stop', reason: 'budget' })
  expect(compactionGate({ ...over, safeRange: false }, empty)).toEqual({
    choice: 'stop',
    reason: 'no-safe-range',
  })
  expect(compactionGate({ ...over, providerOverflow: true }, { state: 'closed' })).toEqual({
    choice: 'stop',
    reason: 'cancelled',
  })
})

it('pauses on wasted spend above twenty percent or two consecutive equal discards, then admits one probe', () => {
  const history = new SpeculationHistory()
  history.settle('adopted', 4, 1)
  history.settle('stale', 1, 2)
  expect(history.allowed(2)).toBe(true)
  history.settle('cancelled', 1, 3)
  expect(history.allowed(4)).toBe(false)
  expect(history.allowed(5)).toBe(true)
  const rolling = new SpeculationHistory()
  rolling.settle('adopted', 5, 1)
  for (let i = 0; i < 18; i++) rolling.settle('adopted', 0, 1)
  rolling.settle('stale', 1, 1)
  expect(rolling.allowed(1)).toBe(true)
  rolling.settle('adopted', 1, 2)
  expect(rolling.allowed(3)).toBe(false)
  expect(rolling.allowed(4)).toBe(true)
  const repeated = new SpeculationHistory()
  repeated.settle('budget', 0, 0)
  repeated.settle('busy', 0, 1)
  expect(repeated.allowed(1)).toBe(true)
  repeated.settle('busy', 0, 2)
  expect(repeated.allowed(3)).toBe(false)
  expect(repeated.allowed(4)).toBe(true)
})
