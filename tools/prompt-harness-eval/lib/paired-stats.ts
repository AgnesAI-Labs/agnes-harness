import type { TerminalCell } from './env-failures.js'

export interface Observation extends TerminalCell {
  // Exclusions keep the original turn diagnosis outside the score denominator.
  excludedDiagnostics?: { outcome: string; infraFailed: boolean; blocked: boolean }
}

export function mcnemar(gains: number, losses: number) {
  const n = gains + losses
  if (!n) return 1
  const end = Math.min(gains, losses)
  let logMass = -n * Math.log(2)
  let tail = Math.exp(logMass)
  for (let k = 1; k <= end; k++) {
    logMass += Math.log((n - k + 1) / k)
    tail += Math.exp(logMass)
  }
  return Math.min(1, 2 * tail)
}

export function pairedStats(
  a: Observation[],
  b: Observation[],
  field: 'strict' | 'lenient',
  binary: boolean,
) {
  const eligible = (rows: Observation[]) => rows.filter((r) => r.scored)
  const aa = eligible(a),
    bb = eligible(b)
  const lookup = new Map(bb.map((r) => [r.taskId, r[field]!]))
  const deltas = aa
    .filter((r) => lookup.has(r.taskId))
    .map((r) => ({
      taskId: r.taskId,
      a: r[field]!,
      b: lookup.get(r.taskId)!,
      delta: lookup.get(r.taskId)! - r[field]!,
    }))
  const gains = deltas.filter((p) => p.delta > 0).length
  const losses = deltas.filter((p) => p.delta < 0).length
  const mean = (values: number[]) =>
    values.length ? values.reduce((x, y) => x + y, 0) / values.length : null
  return {
    armA: aa.length,
    armB: bb.length,
    intersection: deltas.length,
    meanA: mean(aa.map((r) => r[field]!)),
    meanB: mean(bb.map((r) => r[field]!)),
    meanPairedDelta: mean(deltas.map((p) => p.delta)),
    gains,
    losses,
    pExact: binary && deltas.length ? mcnemar(gains, losses) : null,
    label: deltas.length < 30 ? 'TREND_ONLY' : 'PAIRED',
    deltas,
  }
}
