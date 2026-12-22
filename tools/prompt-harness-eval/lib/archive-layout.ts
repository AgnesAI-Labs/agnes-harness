import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  comparison,
  comparisonArms,
  recognizedSelection,
  type Snapshot,
  snapshotArms,
  validateSnapshotMode,
  verifyArmParity,
  verifySnapshot,
} from './archive-scope.js'
import {
  assertCoverage,
  assertPlannedKeys,
  assertTerminalState,
  type CellKey,
  cellKey,
  timeoutOutcome,
} from './env-failures.js'
import type { Observation } from './paired-stats.js'
import { moduleRoot } from './paths.js'
import { benchmarks, formats, json, observation, type ScoredItem } from './scored-items.js'

export interface SciFactArchive {
  path: string
  required: boolean
  expectedQueryIds: readonly string[]
}

export interface ArchiveLeaf {
  path: string
  arm: string | undefined
  rep: number | undefined
  scorer: string | undefined
  planned: boolean
  planVerified: boolean
}

function verifySaved(path: string, expected: Observation[]) {
  if (!existsSync(path)) return
  const cells: Observation[] = json(path)
  assertPlannedKeys(expected, cells)
  const byKey = new Map(expected.map((row) => [cellKey(row), row]))
  for (const cell of cells) {
    const actual = byKey.get(cellKey(cell))!
    if (
      cell.excludedDiagnostics !== undefined &&
      !isDeepStrictEqual(cell.excludedDiagnostics, actual.excludedDiagnostics)
    )
      throw new Error('Archive exclusion diagnostics mismatch for ' + cellKey(cell))
    if (actual.excluded && cell.excluded === undefined) {
      // The original writer computed these flags from the producing turn, even
      // for key 374. Compare every field before migrating that exact representation.
      const diag = actual.excludedDiagnostics ?? { outcome: 'completed', infraFailed: false, blocked: false }
      if (
        cell.outcome === diag.outcome &&
        cell.infraFailed === diag.infraFailed &&
        cell.blocked === diag.blocked &&
        cell.scored === (!diag.infraFailed && !diag.blocked) &&
        cell.excludedReason === undefined &&
        cell.strict === null &&
        cell.lenient === null
      )
        continue
    }
    assertTerminalState(cell)
    for (const key of [
      'outcome',
      'scored',
      'blocked',
      'infraFailed',
      'excludedReason',
      'strict',
      'lenient',
    ] as const)
      if (cell[key] !== actual[key]) throw new Error('Archive terminal state mismatch')
    if (!!cell.excluded !== !!actual.excluded) throw new Error('Archive exclusion mismatch')
  }
}

export function archiveLayout(input: string) {
  const leaves: ArchiveLeaf[] = []
  const memory = new Map<string, SciFactArchive>()
  const frozenIds: string[] = json(join(moduleRoot, 'manifests', 'frozen-20-21-v1.json')).benchmarks.scifact
    .queryIds
  function visit(
    path: string,
    inherited?: CellKey[],
    arm?: string,
    rep?: number,
    model?: string,
    embedded: Snapshot[] = [],
    scorer?: string,
  ): { rows: Observation[]; verified: boolean } {
    const firstLeaf = leaves.length
    const local: CellKey[] | undefined = existsSync(join(path, 'plan.json'))
      ? json(join(path, 'plan.json'))
      : undefined
    if (local !== undefined && (!Array.isArray(local) || !local.length))
      throw new Error('Invalid or empty archive plan')
    const plan = local ?? inherited
    if (local && inherited) assertPlannedKeys(inherited, local)
    const snapshots = [...embedded]
    if (existsSync(join(path, 'config-snapshot.json')))
      snapshots.push(json(join(path, 'config-snapshot.json')))
    const children = readdirSync(path, { withFileTypes: true }).filter(
      (d) => d.isDirectory() && /^(?:a|b|a0|a05|rep-\d+)$/.test(d.name),
    )
    // Phase 0 produced a flat snapshot without modern run declarations.
    const rootSnapshot = path === input ? snapshots[0] : undefined
    const standaloneLegacy =
      rootSnapshot &&
      !children.length &&
      !plan &&
      !['mode', 'lock', 'suite', 'axis', 'arm', 'arms', 'reps', 'reports'].some((key) =>
        Object.hasOwn(rootSnapshot, key),
      )
    if (!standaloneLegacy && snapshots.some((s) => s.runMode === 'smoke'))
      throw new Error('Conflicting SciFact smoke declarations')
    const phase0Mode =
      standaloneLegacy && rootSnapshot.manifestVersion === 'frozen-20-21-v1'
        ? rootSnapshot.runMode
        : undefined
    const declarations = new Map<string, Snapshot[]>()
    for (const snapshot of snapshots) {
      validateSnapshotMode(snapshot)
      if (snapshot.lock?.model) {
        if (model && model !== snapshot.lock.model) throw new Error('Archive model mismatch')
        model = snapshot.lock.model
      }
      if (snapshot.lock?.scorer) {
        if (scorer && scorer !== snapshot.lock.scorer) throw new Error('Archive scorer lock mismatch')
        scorer = snapshot.lock.scorer
      }
      if (comparison(snapshot))
        for (const child of comparisonArms(snapshot)) {
          const declared = declarations.get(child.arm) ?? []
          const defaults = {
            ...(snapshot.suite ? { suite: snapshot.suite } : {}),
            ...(snapshot.reps ? { reps: snapshot.reps } : {}),
            ...(snapshot.reports ? { reports: snapshot.reports.filter((r) => r.arm === child.arm) } : {}),
          }
          declared.push(defaults, child.snapshot)
          declarations.set(child.arm, declared)
        }
    }
    // Each compare child is launched as a baseline. Older snapshots may only name its suite.
    const scopes = snapshots
      .filter((s) => !comparison(s))
      .map((s) => (embedded.length && s.suite && !s.mode ? { ...s, mode: 'baseline' } : s))
    const required =
      phase0Mode === 'smoke' ||
      phase0Mode === 'full' ||
      scopes.some((s) => s.suite === 'all' || s.suite === 'memory')
    const expectedQueryIds = phase0Mode === 'smoke' ? frozenIds.slice(0, 5) : frozenIds
    const hasScored = existsSync(join(path, 'scifact-50.json')),
      hasRaw = existsSync(join(path, 'scifact-50-raw.json'))
    if (required || hasScored || hasRaw) {
      const name = arm ?? scopes.flatMap((s) => snapshotArms(s, arm, plan))[0] ?? plan?.[0]?.arm ?? 'run'
      if (memory.has(name)) throw new Error('Duplicate SciFact archive for ' + name)
      memory.set(name, { path, required, expectedQueryIds })
    }
    const suites = benchmarks.filter((b) => existsSync(join(path, formats[b][0] + '.json')))
    const rows: Observation[] = []
    if (suites.length) {
      const keys = new Set(plan?.map((p) => JSON.stringify([p.arm, p.rep, p.model])))
      if (plan && keys.size !== 1) throw new Error('Ambiguous archive leaf scope')
      const scope = plan?.[0]
      const context = { arm: arm ?? scope?.arm, rep: rep ?? scope?.rep, model: model ?? scope?.model }
      leaves.push({ path, scorer, arm: context.arm, rep: context.rep, planned: !!plan, planVerified: !!plan })
      for (const suite of suites) {
        const artifact = json(join(path, formats[suite][0] + '.json'))
        if (!Array.isArray(artifact.items) || !artifact.items.length)
          throw new Error('Empty archive suite ' + suite)
        for (const item of artifact.items as (ScoredItem & { toolCalls?: unknown[] })[]) {
          // Old pre-calibration timeout records were stored as infrastructure failures.
          const historicalTimeout =
            !plan &&
            (artifact.scoringVersion === undefined || artifact.scoringVersion === 'legacy') &&
            /^TIMEOUT(?:_MODEL_LATENCY|_TOOL_LOOP)?$/.test(item.infraFailed?.reason ?? '')
          const row = historicalTimeout
            ? { ...item, infraFailed: null, outcome: timeoutOutcome(item.toolCalls ?? []) }
            : item
          rows.push(
            observation(
              {
                arm: context.arm ?? row.arm ?? 'unknown',
                rep: context.rep ?? row.rep ?? 1,
                model: context.model ?? row.model ?? 'unknown',
              },
              suite,
              row,
            ),
          )
        }
      }
    }
    if (suites.length && children.length) throw new Error('Mixed flat and nested archive')
    for (const name of declarations.keys())
      if (!children.some((d) => d.name === name)) throw new Error('Missing comparison arm ' + name)
    let childrenVerified = true
    for (const child of children) {
      const repetition = /^rep-(\d+)$/.exec(child.name)
      const nextArm = repetition ? arm : child.name,
        nextRep = repetition ? Number(repetition[1]) : rep
      if ((arm && nextArm !== arm) || (declarations.size && !declarations.has(child.name)))
        throw new Error('Archive arm mismatch')
      const expected = plan?.filter((p) => (!nextArm || p.arm === nextArm) && (!nextRep || p.rep === nextRep))
      const result = visit(
        join(path, child.name),
        expected,
        nextArm,
        nextRep,
        model,
        declarations.get(child.name),
        scorer,
      )
      const retrieval = memory.get(nextArm ?? 'run')
      if (!result.rows.length && !(retrieval?.required && retrieval.path === join(path, child.name)))
        throw new Error('Empty archive arm or repetition ' + child.name)
      rows.push(...result.rows)
      childrenVerified &&= result.verified
    }
    verifyArmParity(declarations.keys(), rows)
    if (plan) assertCoverage(plan, rows)
    let knownRepetitions = false
    const scopedLeaves = leaves.slice(firstLeaf)
    const applicable = scopes.filter((s) => Object.keys(s).length)
    // Inherited and standalone plans without snapshots must also match a legal selection.
    let knownSelection = !plan || applicable.length > 0 || recognizedSelection(rows)
    for (const snapshot of applicable) {
      // Missing mandatory retrieval artifacts are reported per arm by rescore.
      if (required && (!hasScored || !hasRaw)) continue
      const scope = verifySnapshot(snapshot, arm, plan, rows)
      knownRepetitions ||= scope.knownRepetitions
      knownSelection &&= scope.knownSelection
    }
    if (!knownSelection) for (const leaf of scopedLeaves) leaf.planVerified = false
    verifySaved(join(path, 'observations.json'), rows)
    const verified =
      !!plan ||
      (!!declarations.size && childrenVerified) ||
      (knownRepetitions && scopedLeaves.length > 0 && scopedLeaves.every((leaf) => leaf.planned))
    if (!verified && knownRepetitions && rows.length)
      throw new Error('Missing plan for declared repetition scope')
    return { rows, verified }
  }
  const root = visit(input)
  const planVerified = root.verified && !!leaves.length && leaves.every((leaf) => leaf.planVerified)
  return { leaves, memory, planVerified }
}
