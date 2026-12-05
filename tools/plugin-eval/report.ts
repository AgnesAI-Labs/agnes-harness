// Builds <out>/summary.json and <out>/summary.md from <out>/runs/*.json: counters per plugin kind,
// the matrix end-state table, every failed check, and the A/A comparison when two outputs are given:
//   node --import tsx tools/plugin-eval/report.ts <out> [<other-out-for-A/A>]
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Counters, RunRecord } from './scenarios.ts'

type Rec = RunRecord & { rep: number }
const COUNTERS: (keyof Counters)[] = [
  'drift',
  'wrongVersionCalls',
  'lostResults',
  'duplicateRegistrations',
  'upgradeFailNotReverted',
  'missingDependencyFalseSuccess',
  'outsideWrites',
  'infraFailures',
]

export function readRuns(out: string): Rec[] {
  const dir = join(out, 'runs')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Rec)
}

/** The comparable fingerprint of a run: counters, check outcomes, restart drift (A/A, k consistency). */
export function fingerprint(r: Rec): string {
  return JSON.stringify({
    counters: r.counters,
    checks: r.checks.map((c) => [c.name, c.ok, c.actual]),
    restartDrift: r.restartDrift,
    turns: r.turns.map((t) => [t.label, t.ok, t.versions]),
  })
}

export function writeSummary(out: string, other?: string): void {
  const runs = readRuns(out)
  const byKind: Record<string, Counters & { runs: number }> = {}
  for (const r of runs) {
    const key = r.kind
    const acc =
      byKind[key] ??
      ({ runs: 0, ...Object.fromEntries(COUNTERS.map((c) => [c, 0])) } as Counters & { runs: number })
    byKind[key] = acc
    acc.runs++
    for (const c of COUNTERS) acc[c] += r.counters[c] ?? 0
  }
  // k consistency: same id across reps must have the same fingerprint.
  const groups = new Map<string, string[]>()
  for (const r of runs) groups.set(r.id, [...(groups.get(r.id) ?? []), fingerprint(r)])
  const flaky = [...groups.entries()].filter(([, f]) => new Set(f).size > 1).map(([id]) => id)
  let aa: { same: string[]; differ: { id: string; paths: string[] }[] } | undefined
  if (other) {
    const otherRuns = new Map(readRuns(other).map((r) => [`${r.id}.k${r.rep}`, r]))
    aa = { same: [], differ: [] }
    for (const r of runs) {
      const o = otherRuns.get(`${r.id}.k${r.rep}`)
      if (!o) continue
      if (fingerprint(r) === fingerprint(o)) aa.same.push(r.id)
      else {
        const a = JSON.parse(fingerprint(r)) as Record<string, unknown>
        const b = JSON.parse(fingerprint(o)) as Record<string, unknown>
        aa.differ.push({
          id: r.id,
          paths: Object.keys(a).filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key])),
        })
      }
    }
  }
  const summary = {
    runs: runs.length,
    byKind,
    flaky,
    consistency: groups.size ? (groups.size - flaky.length) / groups.size : 1,
    aa,
    failedChecks: runs.flatMap((r) =>
      r.checks.filter((c) => !c.ok && c.counter === 'drift').map((c) => ({ run: r.id, rep: r.rep, ...c })),
    ),
    restartDrift: runs
      .filter((r) => r.restartDrift?.length)
      .map((r) => ({ run: r.id, drift: r.restartDrift })),
    errors: runs.filter((r) => r.error).map((r) => ({ run: r.id, error: r.error, root: r.facts?.root })),
    outside: runs
      .filter((r) => r.outsideRaw?.length)
      .map((r) => ({ run: r.id, counted: r.outside, raw: r.outsideRaw })),
  }
  writeFileSync(join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  const lines: string[] = []
  lines.push(`# plugin-eval summary (${runs.length} runs)`, '')
  lines.push(
    `| kind | runs | ${COUNTERS.join(' | ')} |`,
    `| --- | --- | ${COUNTERS.map(() => '---').join(' | ')} |`,
  )
  for (const [kind, c] of Object.entries(byKind))
    lines.push(`| ${kind} | ${c.runs} | ${COUNTERS.map((n) => c[n]).join(' | ')} |`)
  lines.push(
    '',
    `k-consistency: ${(summary.consistency * 100).toFixed(0)}% (flaky: ${flaky.join(', ') || 'none'})`,
    '',
  )
  if (aa)
    lines.push(
      `A/A: ${aa.same.length} same, ${aa.differ.length} differ`,
      ...aa.differ.map((d) => `- ${d.id}: ${d.paths.join(', ')}`),
      '',
    )
  lines.push(
    '## Matrix end state',
    '',
    '| scenario | failed checks | restart drift | counters ≠ 0 |',
    '| --- | --- | --- | --- |',
  )
  for (const r of runs.filter((x) => x.group === 'matrix')) {
    const failed = r.checks
      .filter((c) => !c.ok && c.counter === 'drift')
      .map((c) => `${c.name}: want ${JSON.stringify(c.expected)} got ${JSON.stringify(c.actual)}`)
    const nonzero = COUNTERS.filter((n) => r.counters[n]).map((n) => `${n}=${r.counters[n]}`)
    lines.push(
      `| ${r.id} | ${failed.join('<br>') || '—'} | ${r.restartDrift?.join('<br>') || '—'} | ${nonzero.join(', ') || '—'} |`,
    )
  }
  lines.push('', '## TC runs', '', '| run | failed checks | counters ≠ 0 |', '| --- | --- | --- |')
  for (const r of runs.filter((x) => x.group === 'tc')) {
    const failed = r.checks
      .filter((c) => !c.ok && c.counter === 'drift')
      .map((c) => `${c.name}: want ${JSON.stringify(c.expected)} got ${JSON.stringify(c.actual)}`)
    const nonzero = COUNTERS.filter((n) => r.counters[n]).map((n) => `${n}=${r.counters[n]}`)
    lines.push(`| ${r.id} | ${failed.join('<br>') || '—'} | ${nonzero.join(', ') || '—'} |`)
  }
  if (summary.errors.length)
    lines.push('', '## Runner errors', '', ...summary.errors.map((e) => `- ${e.run}: ${e.error}`))
  writeFileSync(join(out, 'summary.md'), `${lines.join('\n')}\n`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [out, other] = process.argv.slice(2)
  if (!out) throw new Error('usage: report.ts <out> [<other-out>]')
  writeSummary(out, other)
  console.log(readFileSync(join(out, 'summary.md'), 'utf8'))
}
