import { assertPlannedKeys, type CellKey, cellKey } from './env-failures.js'
import type { Observation } from './paired-stats.js'
import { runModes, selectedTaskIds, selectSuite } from './task-selection.js'

export interface Snapshot {
  mode?: string
  runMode?: string
  manifestVersion?: string
  axis?: string
  arms?: (string | Snapshot)[]
  arm?: string
  reps?: number
  reports?: { arm: string; rep: number }[]
  suite?: string
  lock?: { model?: string; scorer?: string }
}
const validArm = (arm: unknown): arm is string => typeof arm === 'string' && /^(a|b|a0|a05)$/.test(arm)
export function validateSnapshotMode(snapshot: Snapshot) {
  if (snapshot.mode !== undefined && !runModes.includes(snapshot.mode))
    throw new Error('Invalid archive run mode: ' + String(snapshot.mode))
}
export function comparison(snapshot: Snapshot) {
  return (
    !!snapshot.axis ||
    snapshot.mode === 'compare' ||
    snapshot.arms?.some((a) => typeof a !== 'string') ||
    (!snapshot.mode && snapshot.arms?.includes('a') && snapshot.arms.includes('b'))
  )
}

export function comparisonArms(snapshot: Snapshot) {
  if (!Array.isArray(snapshot.arms) || snapshot.arms.length !== 2)
    throw new Error('Missing comparison arm declaration')
  return snapshot.arms.map((entry, index) => {
    const arm =
      typeof entry === 'string' ? entry : (entry.arm ?? entry.reports?.[0]?.arm ?? (index === 0 ? 'a' : 'b'))
    if (arm !== (index === 0 ? 'a' : 'b')) throw new Error('Unexpected comparison arm ' + arm)
    return { arm, snapshot: typeof entry === 'string' ? {} : entry }
  })
}

export function snapshotArms(snapshot: Snapshot, arm: string | undefined, plan: CellKey[] | undefined) {
  const reports = snapshot.reports ?? []
  if (!Array.isArray(reports)) throw new Error('Invalid repetition reports')
  const declared = snapshot.arms?.filter((a): a is string => typeof a === 'string') ?? []
  const names = new Set([
    ...declared,
    ...reports.map((r) => r.arm),
    ...(arm ? [arm] : []),
    ...(plan ?? []).map((k) => k.arm),
  ])
  if (
    [...names].some((a) => !validArm(a) || (arm && a !== arm) || (declared.length && !declared.includes(a)))
  )
    throw new Error('Invalid archive arm scope')
  return [...names]
}

// A run selects the same frozen suite for every model and repetition of each arm.
function frozenPlan(rows: CellKey[], suite: string, mode: string) {
  const selection = selectSuite(suite, mode)
  const tasks = selection.suites.flatMap((benchmark) =>
    selectedTaskIds(benchmark, selection).map((taskId) => ({ benchmark, taskId })),
  )
  const plan: CellKey[] = []
  for (const arm of new Set(rows.map((r) => r.arm))) {
    const armRows = rows.filter((r) => r.arm === arm)
    const models = new Set(armRows.map((r) => r.model))
    for (const rep of new Set(armRows.map((r) => r.rep))) {
      for (const model of models) plan.push(...tasks.map((task) => ({ ...task, arm, model, rep })))
    }
  }
  return plan
}

export function recognizedSelection(rows: CellKey[], suite?: string, mode?: string) {
  if (!rows.length) return false
  const benches = [...new Set(rows.map((r) => r.benchmark))]
  const suites = suite ? [suite] : [benches.join(',')]
  if (!suite && benches.includes('ifeval'))
    suites.push(benches.map((b) => (b === 'ifeval' ? 'ifeval-tools' : b)).join(','))
  const actual = new Set(rows.map(cellKey))
  return suites.some((s) =>
    (mode ? [mode] : ['full', 'smoke']).some((m) => {
      const expected = frozenPlan(rows, s, m)
      return (
        expected.length === actual.size &&
        actual.size === rows.length &&
        expected.every((r) => actual.has(cellKey(r)))
      )
    }),
  )
}

// Production snapshots describe reports by (arm, rep), independently of the rows
// and files that survived export. A partial directory listing cannot define the scope.
export function verifySnapshot(
  snapshot: Snapshot,
  arm: string | undefined,
  plan: CellKey[] | undefined,
  rows: Observation[],
) {
  if (snapshot.suite === 'memory') {
    if (rows.length) throw new Error('Unexpected model tasks in memory suite')
    return { knownRepetitions: true, knownSelection: true }
  }
  const declaredNames = snapshotArms(snapshot, arm, plan)
  const names = declaredNames.length ? declaredNames : [...new Set(rows.map((row) => row.arm))]
  if (rows.some((row) => !names.includes(row.arm))) throw new Error('Unexpected arm in archive')
  const reports = snapshot.reports
  const suites = snapshot.suite ? selectSuite(snapshot.suite).suites : []
  const tuples = new Set(reports?.map((r) => JSON.stringify([r.arm, r.rep])))
  if (reports && tuples.size !== reports.length) throw new Error('Duplicate repetition reports')
  for (const name of names) {
    const armRows = rows.filter((r) => r.arm === name)
    if (!armRows.length) throw new Error('Missing planned terminal rows for arm ' + name)
    const declared = reports?.filter((r) => r.arm === name)
    const reps =
      snapshot.reps ??
      (declared ? Math.max(0, ...declared.map((r) => r.rep)) : Math.max(...armRows.map((r) => r.rep)))
    if (
      !Number.isSafeInteger(reps) ||
      reps < 1 ||
      (declared && declared.length !== reps) ||
      armRows.some((r) => r.rep > reps)
    )
      throw new Error('Inconsistent repetition count for ' + name)
    const observed = new Map<number, Set<string>>()
    for (const row of armRows) {
      const present = observed.get(row.rep) ?? new Set<string>()
      present.add(row.benchmark)
      observed.set(row.rep, present)
    }
    if (observed.size !== reps) throw new Error('Missing repetition for ' + name)
    for (const [rep, present] of observed) {
      if (declared && !tuples.has(JSON.stringify([name, rep]))) throw new Error('Missing repetition report')
      if (suites.length && (present.size !== suites.length || suites.some((s) => !present.has(s))))
        throw new Error('Missing or unexpected suite for ' + name + ' rep ' + rep)
    }
  }
  const knownRepetitions = !!declaredNames.length && (snapshot.reps !== undefined || !!reports?.length)
  if (snapshot.mode && snapshot.suite) {
    assertPlannedKeys(
      frozenPlan(rows, snapshot.suite, snapshot.mode),
      rows,
      'frozen ' + snapshot.mode + ' ' + snapshot.suite,
    )
    return { knownRepetitions, knownSelection: true }
  }
  return { knownRepetitions, knownSelection: recognizedSelection(rows, snapshot.suite, snapshot.mode) }
}

export function verifyArmParity(declared: Iterable<string>, rows: CellKey[]) {
  const arms = new Set([...declared, ...rows.map((row) => row.arm)])
  // Old archives can retain the paired arm labels without a top-level snapshot.
  for (const [a, b] of [
    ['a', 'b'],
    ['a0', 'a05'],
  ] as const) {
    if (!arms.has(a) || !arms.has(b)) continue
    const expected = rows.filter((row) => row.arm === a).map((row) => ({ ...row, arm: b }))
    assertPlannedKeys(
      expected,
      rows.filter((row) => row.arm === b),
      'paired arms ' + a + ' and ' + b,
    )
  }
}
