import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Observation, pairedStats } from './paired-stats.js'

export function cacheRatio(
  rows: {
    promptTokens: number | null
    cachedTokens: number | null
    costUsd: number | null
    usageReported: boolean
  }[],
) {
  const measured = rows.filter((row) => row.promptTokens !== null && row.cachedTokens !== null)
  const costs = rows.flatMap((row) => (row.costUsd === null ? [] : [row.costUsd]))
  const inputTokens = measured.reduce((sum, row) => sum + (row.promptTokens ?? 0), 0)
  const cachedTokens = measured.reduce((sum, row) => sum + (row.cachedTokens ?? 0), 0)
  return {
    requests: rows.length,
    usageReported: rows.filter((row) => row.usageReported).length,
    cacheMeasured: measured.length,
    costMeasured: costs.length,
    costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    cachedTokens: measured.length ? cachedTokens : null,
    inputTokens: measured.length ? inputTokens : null,
    ratio: inputTokens ? cachedTokens / inputTokens : null,
  }
}

export function renderComparison(out: string, a: Observation[], b: Observation[], gateway: unknown) {
  const groups = new Map(a.map((r) => [JSON.stringify([r.model, r.benchmark, r.rep]), r]))
  const results = [...groups.values()].flatMap(({ model, benchmark, rep }) => {
    const match = (r: Observation) => r.model === model && r.benchmark === benchmark && r.rep === rep
    const modes =
      benchmark === 'longbench'
        ? ['all', 'withoutAmbiguousQasper']
        : benchmark === 'ifeval'
          ? ['all', 'without202']
          : ['all']
    return modes.map((sample) => {
      const use = (r: Observation) =>
        match(r) &&
        !(sample === 'withoutAmbiguousQasper' && r.taskId.startsWith('c2df5ec4')) &&
        !(sample === 'without202' && r.taskId === '202')
      const pair = (field: 'strict' | 'lenient') =>
        pairedStats(a.filter(use), b.filter(use), field, benchmark !== 'longbench')
      return { model, benchmark, rep, sample, strict: pair('strict'), lenient: pair('lenient') }
    })
  })
  const report = { crossBenchmarkComposite: 'FORBIDDEN', gateway, results }
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  const fmt = (n: number | null) => (n === null ? '—' : n.toFixed(4))
  const rows = results.map((r) =>
    [
      r.model,
      r.benchmark,
      r.rep,
      r.sample,
      r.strict.armA,
      r.strict.armB,
      r.strict.intersection,
      fmt(r.strict.meanPairedDelta),
      fmt(r.lenient.meanPairedDelta),
      fmt(r.strict.pExact),
      r.strict.label,
    ].join(' | '),
  )
  writeFileSync(
    join(out, 'report.md'),
    [
      '# Paired evaluation',
      '',
      'Model | Benchmark | Rep | Sample | Arm A n | Arm B n | Intersection n | Strict Δ | Lenient Δ | Exact p (strict) | Interpretation',
      Array(11).fill('---').join(' | '),
      ...rows,
      '',
      'Gateway cached tokens / input tokens',
      '',
      '```json',
      JSON.stringify(gateway, null, 2),
      '```',
      '',
    ].join('\n'),
  )
}

export function renderBaseline(out: string, rows: Observation[], gateway: unknown) {
  const groups = new Map(rows.map((r) => [JSON.stringify([r.arm, r.model, r.benchmark]), r]))
  const results = [...groups.values()].map(({ arm, model, benchmark }) => {
    const sample = rows.filter((r) => r.arm === arm && r.model === model && r.benchmark === benchmark)
    const valid = sample.filter((r) => r.scored)
    const scores = new Map<string, number[]>()
    for (const r of valid) scores.set(r.taskId, [...(scores.get(r.taskId) ?? []), Number(r.strict)])
    const repeated = [...scores.values()].filter((v) => v.length > 1)
    const changed = repeated.filter((v) => new Set(v).size > 1).length
    const mean = (field: 'strict' | 'lenient') =>
      valid.length ? valid.reduce((s, r) => s + Number(r[field]), 0) / valid.length : null
    return {
      arm,
      model,
      benchmark,
      planned: sample.length,
      scored: valid.length,
      uniqueItems: scores.size,
      strict: mean('strict'),
      lenient: mean('lenient'),
      repeatedItems: repeated.length,
      changedItems: changed,
      changedFraction: repeated.length ? changed / repeated.length : null,
      label: scores.size < 30 ? 'TREND_ONLY' : 'DESCRIPTIVE',
    }
  })
  writeFileSync(
    join(out, 'summary.json'),
    JSON.stringify({ crossBenchmarkComposite: 'FORBIDDEN', gateway, results }, null, 2) + '\n',
  )
  const lines = results.map((r) =>
    [
      r.arm,
      r.model,
      r.benchmark,
      r.scored,
      r.planned,
      r.strict?.toFixed(4) ?? '—',
      r.lenient?.toFixed(4) ?? '—',
      r.repeatedItems ? r.changedItems + '/' + r.repeatedItems : '—',
      r.label,
    ].join(' | '),
  )
  writeFileSync(
    join(out, 'summary.md'),
    [
      '# Evaluation results',
      '',
      'Arm | Model | Benchmark | Scored | Planned | Strict | Lenient | Changed / repeated items | Interpretation',
      Array(9).fill('---').join(' | '),
      ...lines,
      '',
    ].join('\n'),
  )
}
