import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { OpStatePhase } from '@agnes/core-common/step/op-state'
import { toolSchemaHash } from '../../request/tool-schema.js'
import { calibrationRouteFingerprint } from '../../step/calibrate.js'
import type { SessionImpl } from '../../step/session.js'
import type { primaryProjection } from './compaction-projection.js'
import { contextTokens } from './gate.js'
import { resolveModel } from './inference.js'
import type { Planning } from './structured-compaction.js'
import { measuredToolInput } from './tool-planning.js'
import { toolExchangeReserve, toolPlanningInput } from './tool-result-records.js'

type Reading = Awaited<ReturnType<typeof primaryProjection>>
type Compaction = Extract<OpStatePhase, { kind: 'compaction' }>

/** A failed summary can release its planning reserve, never the actual
 * output or the guard against a locally undercounted tool exchange. */
export function fitsAfterFailure(s: SessionImpl, p: Planning, phase: Compaction, reading: Reading) {
  if (!p.budget) return false
  const reserve = p.budget.reserve
  const window = p.room + reserve
  const next = phase.resumeAfter as OpStatePhase
  const exchange =
    next.kind === 'checkpoint' && next.continuation === 'need_assistant'
      ? toolExchangeReserve(s, reading.wire, reading.output)
      : 0
  const planned = toolPlanningInput(
    s,
    reading.wire,
    reading,
    window,
    reading.output,
    exchange,
    reserve,
    p.history,
  )
  if (planned <= window - reading.output) return true
  if (exchange <= reserve || reading.source !== 'local-tokenizer') return false
  const limit = window - Math.max(exchange, reading.output)
  if (Math.max(reading.tokens, contextTokens(s)) > limit) return false
  const calibrated = measuredToolInput(s, p.history, reading.wire)
  return calibrated !== undefined && calibrated <= limit
}

// Only a scheduling hint for this open writer. No content, count, permission
// or candidate survives here. A restart simply permits another attempt.
const delays = new WeakMap<SessionImpl['contextWriter'], { basis: string; through: number; delay: number }>()
const MAX_SKIPPED_TURNS = 8

function basis(p: Planning, reading: Reading, summaryRoute: string) {
  return sha256Hex(
    canonicalJson([
      p.stamps.configHash,
      p.stamps.baseGeneration,
      p.stamps.abortRevision,
      p.history.authEpoch,
      reading.routeFingerprint,
      reading.modelSnapshot,
      reading.output,
      toolSchemaHash(reading.wire.tools),
      summaryRoute,
    ]),
  )
}

export function rememberRetryableFailure(
  s: SessionImpl,
  p: Planning,
  reading: Reading,
  summaryRoute: string,
  turn: number,
) {
  const key = basis(p, reading, summaryRoute)
  const prior = delays.get(s.contextWriter)
  // An immediate failed probe doubles the pause. A longer quiet period
  // or a successful replacement starts a new run at the shortest delay.
  const delay =
    prior?.basis === key && turn === prior.through + 1 ? Math.min(MAX_SKIPPED_TURNS, prior.delay * 2) : 1
  delays.set(s.contextWriter, { basis: key, through: turn + delay, delay })
}

export function deferRetry(s: SessionImpl, p: Planning, phase: Compaction, reading: Reading, turn: number) {
  const prior = delays.get(s.contextWriter)
  if (!prior || turn > prior.through) return false
  const route = calibrationRouteFingerprint(s, resolveModel(s, 'compaction'))
  if (prior.basis === basis(p, reading, route) && fitsAfterFailure(s, p, phase, reading)) return true
  // A change or a necessary attempt ends this run of consecutive failures.
  delays.delete(s.contextWriter)
  return false
}
