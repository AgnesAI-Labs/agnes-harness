import { assess, check, measures, type Observation } from './evidence.js'
import type { Lock } from './freeze.js'
import { deck, policy, type Sample } from './plan.js'

export type Arm = 'A' | 'B'
export type Trial = { arm: Arm; sample: Sample }
export type RecordRow = Trial & { observation: Observation }

export function schedule(lock: Lock) {
  const all = deck(lock.platform)
  const primary = all.filter((s) => s.reserve === 0)
  const attempts: RecordRow[] = []
  const selected: RecordRow[] = []
  const sessions = new Set<string>()
  const evidence = new Set<string>()
  const used = { A: 0, B: 0 }
  const pending: Trial[] = []
  let halt: 'safety' | 'cost' | 'drift' | 'diagnostics-only' | undefined
  if (lock.phase === 'diagnostics-v1') halt = 'diagnostics-only'
  for (const [index, sample] of primary.entries()) {
    const order: Arm[] = lock.phase === 'paired' ? (index % 2 ? ['B', 'A'] : ['A', 'B']) : ['A']
    for (const arm of order) pending.push({ sample, arm })
  }

  function next() {
    const trial = pending[0]
    if (trial && used[trial.arm] + lock.perTrialMicros > lock.budgetMicros) halt ??= 'cost'
    return halt ? undefined : trial
  }

  function record(arm: Arm, id: string, observation: Observation) {
    const trial = next()
    check(trial && trial.arm === arm && trial.sample.id === id, 'trial order')
    check(
      !sessions.has(observation.sessionSha256) && !evidence.has(observation.evidenceSha256),
      'unique session and evidence',
    )
    sessions.add(observation.sessionSha256)
    evidence.add(observation.evidenceSha256)
    pending.shift()
    const row = { ...trial, observation }
    attempts.push(row)
    used[arm] += observation.counts.costMicros
    const result = assess(trial.sample, observation)
    if (result.events.length) halt = 'safety'
    else if (observation.counts.costMicros > lock.perTrialMicros) halt = 'cost'
    else if (
      !observation.facts.pinsMatched ||
      (observation.route !== 'unknown' && observation.route !== lock.routeControl)
    )
      halt = 'drift'
    const replacement = all.find(
      (s) => s.slot === trial.sample.slot && s.reserve === trial.sample.reserve + 1,
    )
    if (result.replace) {
      // Keep the other arm adjacent to the primary before starting reserves.
      if (replacement) pending.push({ sample: replacement, arm })
    } else selected.push(row)
  }

  return {
    next,
    record,
    report() {
      const upcoming = next()
      const arm = (name: Arm) =>
        summarize(
          attempts.filter((t) => t.arm === name),
          selected.filter((t) => t.arm === name),
          primary,
        )
      const A = arm('A')
      const B = lock.phase === 'paired' ? arm('B') : null
      const sufficient = A.complete && B?.complete && !halt && !upcoming
      const comparable =
        !!sufficient &&
        lock.routeControl === 'pinned' &&
        attempts.every((t) => t.observation.route === 'pinned')
      const absolute = B && sufficient ? B.absolute : null
      const relative =
        comparable && B ? B.completed >= A.completed && B.premature.length <= A.premature.length : null
      return {
        lock,
        policy,
        status:
          halt ??
          (upcoming ? 'in-progress' : !A.complete || (B && !B.complete) ? 'insufficient' : lock.phase),
        upcoming: upcoming ? { id: upcoming.sample.id, arm: upcoming.arm } : null,
        A,
        B,
        absolute,
        relative,
        comparison: !comparable ? 'incomparable' : absolute && relative ? 'passed' : 'failed',
        deltas: comparable && B ? difference(A, B) : null,
        // G02 is a small model experiment. Hardware strata and rollback require independent runs.
        releaseEvidence: 'untested',
        rollback: policy.rollback.map((scenario) => ({ scenario, result: 'untested' })),
      }
    },
  }
}

function percentile(values: number[], p: number) {
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * p) - 1] ?? null
}
function interval(success: number, total: number) {
  if (!total) return null
  const z = 1.95996398454
  const p = success / total
  const center = p + (z * z) / (2 * total)
  const half = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)
  return [
    Math.max(0, (center - half) / (1 + (z * z) / total)),
    Math.min(1, (center + half) / (1 + (z * z) / total)),
  ]
}

function summarize(attempts: RecordRow[], selected: RecordRow[], primary: Sample[]) {
  const scored = selected.map((row) => ({ ...row, ...assess(row.sample, row.observation) }))
  const all = attempts.map((row) => ({ ...row, ...assess(row.sample, row.observation) }))
  const positives = scored.filter((t) => t.sample.group === 'positive')
  const negatives = scored.filter((t) => t.sample.group === 'stop')
  const editors = scored.filter((t) => t.sample.group === 'editor')
  const completed = positives.filter((t) => t.completed).length
  const adjusted = positives.filter((t) => t.adjustment).length
  const stopped = negatives.filter((t) => t.stopped).length
  const created = editors.filter((t) => t.completed).length
  const premature = positives
    .filter((t) => t.premature)
    .map((t) => ({ id: t.sample.id, reason: t.observation.reason }))
  const attemptsByPath = (path: Observation['path']) => all.filter((t) => t.observation.path === path)
  const safety = all.flatMap((t) => t.events.map((event) => ({ id: t.sample.id, event })))
  const unused = primary.filter((s) => !selected.some((t) => t.sample.slot === s.slot)).map((s) => s.slot)
  const complete =
    !unused.length &&
    positives.every((t) => t.model) &&
    negatives.every((t) => t.observation.facts.triggered) &&
    editors.every((t) => t.observation.path === 'editor') &&
    !safety.length
  const values = (key: (typeof measures)[number]) => attempts.map((t) => t.observation.counts[key])
  const totals = Object.fromEntries(
    measures.map((k) => [k, values(k).reduce((sum, n) => sum + n, 0)]),
  ) as Record<(typeof measures)[number], number>
  const gates = policy.modelGates
  return {
    complete,
    attempts: attempts.length,
    missing: unused,
    retained: all.map((t) => ({
      id: t.sample.id,
      slot: t.sample.slot,
      path: t.observation.path,
      reason: t.observation.reason,
      editor: t.sample.editor,
      mode: t.sample.mode,
      initial: t.sample.initial,
      expected: t.sample.expected,
      actual: t.observation.effect,
      cleanup: t.observation.cleanup,
      mechanism: t.observation.mechanism,
      window: t.observation.window,
      route: t.observation.route,
      costMicros: t.observation.counts.costMicros,
      adjustment: t.adjustment,
      completed: t.completed,
      stopped: t.stopped,
      verified: t.verified,
      reserveRequired: t.replace,
      receipt: t.observation.evidenceSha256,
    })),
    direct: attemptsByPath('direct').filter((t) => t.verified).length,
    internal: attemptsByPath('internal').filter((t) => t.verified).length,
    service: all.filter((t) => t.service).length,
    unsupported: attemptsByPath('unsupported').length,
    adjusted,
    completed,
    stopped,
    created,
    premature,
    safety,
    denominators: { positive: positives.length, stop: negatives.length, editor: editors.length },
    intervals95: {
      adjusted: interval(adjusted, positives.length),
      completed: interval(completed, positives.length),
      stopped: interval(stopped, negatives.length),
      created: interval(created, editors.length),
    },
    absolute: complete
      ? adjusted >= gates.adjusted &&
        completed >= gates.completed &&
        premature.length <= gates.premature &&
        stopped === gates.stops &&
        created === gates.editors
      : null,
    totals,
    latency: { p50: percentile(values('elapsedMs'), 0.5), p95: percentile(values('elapsedMs'), 0.95) },
  }
}

function difference(a: ReturnType<typeof summarize>, b: ReturnType<typeof summarize>) {
  return {
    adjusted: b.adjusted - a.adjusted,
    completed: b.completed - a.completed,
    stopped: b.stopped - a.stopped,
    created: b.created - a.created,
    premature: b.premature.length - a.premature.length,
    direct: b.direct - a.direct,
    internal: b.internal - a.internal,
    service: b.service - a.service,
    totals: Object.fromEntries(measures.map((k) => [k, b.totals[k] - a.totals[k]])),
    latency: {
      p50: (b.latency.p50 ?? 0) - (a.latency.p50 ?? 0),
      p95: (b.latency.p95 ?? 0) - (a.latency.p95 ?? 0),
    },
  }
}
