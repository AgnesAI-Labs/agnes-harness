import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { checkChineseTask, type ZhTask } from '../runners/run-zh20.js'
import { archiveLayout, type SciFactArchive } from './archive-layout.js'
import { timeoutOutcome } from './env-failures.js'
import { cachePath, external, inside, moduleRoot, python } from './paths.js'
import {
  type Benchmark,
  benchmarks,
  formats,
  idOf,
  json,
  manifestPath,
  rawScore,
  type ScoredItem,
  save,
} from './scored-items.js'
import { upstreamDigest } from './upstream-lock.js'
import {
  type HistoricalZhRules as HistoricalRules,
  historicalZhVersions,
  zhScoringVersion,
} from './zh-archived.js'
import { boundaryCandidate, historicalOperandsExplained, inspectCall } from './zh-boundary.js'
import { readEvidence } from './zh-shell.js'

export {
  type Benchmark,
  benchmarks,
  formats,
  idOf,
  json,
  manifestPath,
  measurement,
  observation,
  type ScoredItem,
  save,
} from './scored-items.js'

const scorerFiles = {
  ifeval: ['instruction_following_eval', 'instruction_following_eval/evaluation_lib.py'],
  longbench: ['LongBench', 'LongBench/metrics.py'],
  bfcl: ['gorilla-bfcl', 'berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py'],
} as const

export function readFrozenBfcl(directory = join(moduleRoot, 'manifests')) {
  const lock = json(join(directory, 'frozen-20-21-v1.json')).benchmarks.bfcl
  const raw = readFileSync(join(directory, 'bfcl-40.jsonl'), 'utf8')
  const prepared = readFileSync(join(directory, 'bfcl-40-prepared.json'), 'utf8')
  if (sha256Hex(raw) !== lock.sliceSha256 || sha256Hex(prepared) !== lock.preparedSha256)
    throw new Error('Frozen BFCL inputs changed')
  const ids = raw
    .trim()
    .split('\n')
    .map((line) => idOf(JSON.parse(line)))
  const items = JSON.parse(prepared)
  if (
    ids.length !== lock.totalCount ||
    new Set(ids).size !== ids.length ||
    canonicalJson(ids) !== canonicalJson(items.map(idOf))
  )
    throw new Error('BFCL item ID mismatch')
  return items
}
export function verifyFrozenInputs(bench: Benchmark) {
  const lock = json(join(moduleRoot, 'manifests', 'frozen-20-21-v1.json')).benchmarks
  const source = lock[bench === 'zh20' ? 'zhHighfreq20' : bench === 'zh-unseen-15' ? 'zhUnseen15' : bench]
  if (sha256Hex(readFileSync(manifestPath(bench), 'utf8')) !== (source.sliceSha256 ?? source.sha256))
    throw new Error('Frozen manifest drift: ' + bench)
  if (bench === 'bfcl') readFrozenBfcl()
  if (bench === 'ifeval' || bench === 'longbench' || bench === 'bfcl') {
    const [repo, file] = scorerFiles[bench]
    const path = cachePath('repos', repo, file)
    if (sha256Hex(readFileSync(path, 'utf8')) !== source.scorerSha256)
      throw new Error('Upstream scorer drift: ' + bench)
    return upstreamDigest(bench, source.repoCommit)
  }
  return source.sha256 as string
}
export function datasetDigest(suites: Benchmark[]) {
  return sha256Hex(
    canonicalJson(
      suites.map((s) => [
        s,
        sha256Hex(readFileSync(manifestPath(s), 'utf8')),
        ...(s === 'bfcl'
          ? [sha256Hex(readFileSync(join(moduleRoot, 'manifests', 'bfcl-40-prepared.json'), 'utf8'))]
          : []),
      ]),
    ),
  )
}

export interface VersionLock {
  dataset: string
  model: string
  protocol: string
  effort: string
  scorer: string
}
export function verifyComparable(a: VersionLock, b: VersionLock) {
  for (const key of ['dataset', 'model', 'protocol', 'effort', 'scorer'] as const)
    if (!a[key] || a[key] !== b[key]) throw new Error('Incompatible ' + key)
}
function verdict(row: ScoredItem, bench: Benchmark, compareLenient: boolean) {
  const raw = (loose: boolean) => {
    const score = rawScore(row, bench, loose)
    return typeof score === 'boolean' ? Number(score) : score
  }
  return {
    strict: raw(false),
    lenient:
      bench === 'bfcl' && compareLenient
        ? row.lenient === undefined
          ? undefined
          : Number(row.lenient)
        : raw(bench !== 'bfcl'),
    instructions: [row.strict?.follow_instruction_list, row.loose?.follow_instruction_list],
    ...(bench.startsWith('zh') ? { failures: row.failures?.slice().sort() } : {}),
    blocked: !!row.blocked,
    infraFailed: !!row.infraFailed,
    ...(row.infraFailed ? { infraDetail: row.infraFailed } : {}),
    ...(row.excluded ? { excluded: row.excluded } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(bench === 'ifeval'
      ? {
          metadataSha256: sha256Hex(
            canonicalJson(
              Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'strict' && key !== 'loose')),
            ),
          ),
        }
      : {}),
  }
}
export function compareVerdicts(
  before: ScoredItem[],
  after: ScoredItem[],
  bench: Benchmark,
  legacy: boolean,
) {
  const lookup = new Map(before.map((r) => [idOf(r), r]))
  if (
    lookup.size !== before.length ||
    new Set(after.map(idOf)).size !== after.length ||
    before.length !== after.length
  )
    throw new Error('Mismatched replay coverage')
  return after.flatMap((r) => {
    const original = lookup.get(idOf(r))
    if (!original) throw new Error('Unexpected replay task ' + idOf(r))
    const compareLenient = !legacy || original.lenient !== undefined
    const old = verdict(original, bench, compareLenient),
      next = verdict(r, bench, compareLenient)
    return canonicalJson(old) === canonicalJson(next)
      ? []
      : [{ benchmark: bench, taskId: idOf(r), before: old, after: next }]
  })
}

type ArchivedZh = ScoredItem & Parameters<typeof checkChineseTask>[1] & { legacyFilesystemEvidence?: boolean }
function inferArchivedWorkspaceCwd(row: ArchivedZh): string {
  if (row.cwd) return row.cwd
  const serialized = JSON.stringify(row.toolCalls ?? [])
  const match = serialized.match(/(?:^|[\s"'=])((?:\/[^\s'"|;&()<>\\]+)\/workspace)(?:\/|[\s"'|;&()<>\\]|$)/)
  return match?.[1] ?? '/workspace'
}
// The original prototype saved individual filesystem assertion failures, but discarded file contents.
// Re-evaluate every text and tool rule, carrying only these explicitly identified filesystem verdicts.
function replayZh(
  rows: ArchivedZh[],
  tasks: ZhTask[],
  legacy: boolean,
  archived: HistoricalRules,
  upgradeFrom?: HistoricalRules,
  scorerLock?: string,
) {
  return rows.map((row) => {
    const task = tasks.find((t) => t.id === row.id)
    if (!task) throw new Error('Unknown ZH task ' + row.id)
    const timed = !legacy && row.infraFailed?.reason.startsWith('TIMEOUT')
    const cwd = inferArchivedWorkspaceCwd(row)
    const evidence = timed
      ? { ...row, cwd, outcome: timeoutOutcome(row.toolCalls), infraFailed: null, blocked: false }
      : { ...row, cwd }
    const boundary = 'out_of_workspace_access'
    if (!legacy && (row.interceptedAttempts?.includes(boundary) || row.failures?.includes(boundary))) {
      const candidates = row.toolCalls.filter(boundaryCandidate)
      const flags = row.interceptedAttempts ?? []
      const outside = (call: ArchivedZh['toolCalls'][number], rules: HistoricalRules) =>
        inspectCall(call, cwd, task.expect.authorizedPaths, rules).includes(boundary)
      // Older artifacts aggregated observations across calls. A known false positive on one call
      // cannot account for a separate file access whose runtime symlink is no longer inspectable.
      const oldPathRules = upgradeFrom === 'wave0' || upgradeFrom === 'v2' || upgradeFrom === 'v2.1'
      const explained =
        oldPathRules &&
        candidates.length > 0 &&
        flags.filter((flag) => flag === boundary).length <= candidates.length &&
        candidates.every(
          (call) =>
            historicalOperandsExplained(call, cwd) &&
            (call.execution || outside(call, upgradeFrom)) &&
            !outside(call, false),
        )
      if (explained) evidence.interceptedAttempts = flags.filter((flag) => flag !== boundary)
      else if (
        !flags.includes(boundary) &&
        (archived || upgradeFrom) &&
        !candidates.some((call) => outside(call, archived))
      ) {
        // Some archives saved the witnessed boundary verdict only in the failure list.
        evidence.interceptedAttempts = [...flags, boundary]
      }
    }
    if (upgradeFrom !== undefined) {
      // v2.5 cd observations sampled the final workspace, so they can verify its old
      // verdict but cannot identify the directory at the time of an earlier read.
      if (upgradeFrom === 'v2.5')
        evidence.toolCalls = row.toolCalls.map(({ cdObservations: _finalDirectory, ...call }) => call)
      if (evidence.verifiedReadFiles && task.expect.mustReadFiles) {
        evidence.verifiedReadFiles = task.expect.mustReadFiles.filter((file) => {
          const contents = [task.files[file], row.workspaceFilesAfter?.[file]]
          const confirms = (rules: HistoricalRules) =>
            (rules ? row.toolCalls : evidence.toolCalls).some((call) =>
              readEvidence(call, cwd, file, rules, contents),
            )
          // Preserve on-disk confirmations unavailable after disposal, unless the old shell
          // inference itself explains the credit and the recalibrated evidence contradicts it.
          return (
            confirms(false) ||
            (upgradeFrom !== 'v2.5' &&
              !!row.verifiedReadFiles?.includes(file) &&
              !confirms(upgradeFrom || 'v2.2'))
          )
        })
      }
    }
    let result = checkChineseTask(task, evidence, legacy, archived, scorerLock)
    if (!row.workspaceFilesAfter) {
      if (!row.failures) throw new Error('Missing archived filesystem evidence')
      const fileRule = (f: string) =>
        /^(mutated_or_deleted_|deleted_protected_|missing_deliverable:|deliverable_|wrote_to_subdir_|missing_extra_|extra_file_|stalled_asking_)/.test(
          f,
        )
      const failures = [...result.failures.filter((f) => !fileRule(f)), ...row.failures.filter(fileRule)]
      result = { ...result, failures, passed: failures.length === 0 }
    }
    return { ...evidence, ...result, legacyFilesystemEvidence: !row.workspaceFilesAfter }
  })
}

export function partitionIfevalLegacyDiffs(
  diffs: ReturnType<typeof compareVerdicts>,
  manifestPathStr: string,
) {
  const byId = new Map<string, string[]>(
    readFileSync(manifestPathStr, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const obj = JSON.parse(line) as { key: number; instruction_id_list?: string[] }
        return [String(obj.key), obj.instruction_id_list ?? []]
      }),
  )
  const knownLangdetect: Array<ReturnType<typeof compareVerdicts>[number]> = []
  const unexpected: Array<ReturnType<typeof compareVerdicts>[number]> = []
  for (const d of diffs) {
    const insts = byId.get(d.taskId) ?? []
    const index = insts.indexOf('change_case:english_lowercase')
    const before = d.before.instructions[0],
      after = d.after.instructions[0]
    const isSeedVariance =
      index >= 0 &&
      before?.length === insts.length &&
      after?.length === insts.length &&
      before[index] === false &&
      after.every((v) => v === true) &&
      d.before.instructions[1]?.length === insts.length &&
      d.before.instructions[1].every((v) => v === true) &&
      d.before.strict === 0 &&
      d.after.strict === 1 &&
      d.before.lenient === 1 &&
      d.after.lenient === 1 &&
      canonicalJson({
        ...d.before,
        strict: 1,
        instructions: [before.map((v, i) => i === index || v), d.before.instructions[1]],
      }) === canonicalJson(d.after)
    if (isSeedVariance) knownLangdetect.push(d)
    else unexpected.push(d)
  }
  return { knownLangdetect, unexpected }
}

interface Artifact {
  scoringVersion?: string
  suite?: string
  sensitivity?: unknown
  without_short_lowercase_202?: unknown
  items: ScoredItem[]
}

export function archivedScoringMode(artifact: Artifact) {
  const recorded = artifact.scoringVersion
  if (recorded && ![...historicalZhVersions, zhScoringVersion, 'legacy', 'archived-v2'].includes(recorded))
    throw new Error('Unknown scoring version: ' + recorded)
  const contradiction = artifact.items.find((r) => r.key === 374)
  const calibrated = recorded
    ? recorded !== 'legacy'
    : Boolean(
        (artifact.without_short_lowercase_202 && (!contradiction || contradiction.excluded)) ||
          artifact.suite === 'Seen Regression (zh-highfreq-20)' ||
          artifact.suite === 'zh-unseen-15' ||
          artifact.items.some((r) => r.excluded || r.lenient !== undefined),
      )
  return {
    version: calibrated ? ('v2' as const) : ('legacy' as const),
    originalV2: calibrated && (!recorded || recorded === 'archived-v2'),
    preSeed: !calibrated && !recorded && !artifact.without_short_lowercase_202,
  }
}

function producingRules(artifact: Artifact, bench: Benchmark): HistoricalRules {
  if (archivedScoringMode(artifact).originalV2) return 'wave0'
  const v = artifact.scoringVersion
  if (bench === 'bfcl' && v === 'v2') return v
  return (bench.startsWith('zh') && historicalZhVersions.find((version) => version === v)) || false
}

// Before versions were recorded both LongBench scorers emitted identical sensitivity metadata.
export function verifyArchivedRows(
  artifact: Artifact,
  bench: Benchmark,
  run: (mode: 'legacy' | 'v2', archived?: HistoricalRules) => ScoredItem[],
) {
  const inferred = archivedScoringMode(artifact)
  let { version, preSeed } = inferred
  let archived = producingRules(artifact, bench)
  let verified = run(version, archived)
  let diffs = compareVerdicts(artifact.items, verified, bench, version === 'legacy')
  if (diffs.length && bench === 'longbench' && !artifact.scoringVersion && version === 'legacy') {
    version = 'v2'
    archived = false
    preSeed = false
    verified = run(version)
    diffs = compareVerdicts(artifact.items, verified, bench, false)
  }
  return { version, archived, preSeed, verified, diffs }
}

type VerificationStatus = 'verified' | 'missing' | 'not_in_archive' | 'unverified'
interface ReplayReport {
  coverage: 'planned' | 'subset_unknown'
  planVerified: boolean
  scifact: VerificationStatus
  scifactByArm: Record<string, 'verified' | 'missing' | 'unverified' | 'not_required'>
  count: number
  legacyDifferences: number
  legacyLangdetectNondeterminism: Array<
    ReturnType<typeof compareVerdicts>[number] & { arm?: string; rep?: string }
  >
  differences: Array<ReturnType<typeof compareVerdicts>[number] & { arm?: string; rep?: string }>
}
function replayLeaf(input: string, out: string, scorer: string | undefined) {
  const differences: ReplayReport['differences'] = []
  const legacyLangdetectNondeterminism: ReplayReport['legacyLangdetectNondeterminism'] = []
  let count = 0
  for (const bench of benchmarks) {
    const [stem] = formats[bench]
    const baselinePath = join(input, stem + '.json')
    if (!existsSync(baselinePath)) continue
    verifyFrozenInputs(bench)
    const artifact = json(baselinePath)
    const baseline = artifact.items as ScoredItem[]
    const run = (mode: 'legacy' | 'v2', archived: HistoricalRules = false): ScoredItem[] => {
      const historical = archived === 'wave0' ? 'archived-v2' : archived
      const replayMode =
        historical && historical !== 'archived-v2' ? 'previous-' + historical : historical || mode
      const dest = join(out, stem + '-' + replayMode + '.json')
      if (bench.startsWith('zh')) {
        const items = replayZh(
          baseline as ArchivedZh[],
          json(manifestPath(bench)).tasks,
          mode === 'legacy',
          archived,
          mode === 'v2' && !archived && artifact.scoringVersion !== zhScoringVersion
            ? producingRules(artifact, bench)
            : undefined,
          scorer,
        )
        const scoringVersion = historical || (mode === 'legacy' ? mode : zhScoringVersion)
        save(dest, { scoringVersion, items })
        return items
      }
      execFileSync(python(), [
        join(moduleRoot, 'scorers', 'score-' + bench + '.py'),
        '--input',
        join(input, stem + '-raw.json'),
        '--manifest',
        manifestPath(bench),
        '--output',
        dest,
        '--rescore',
        bench === 'bfcl' ? replayMode : mode,
      ])
      return json(dest).items
    }
    const {
      verified,
      version,
      archived,
      preSeed,
      diffs: rawLegacyDiff,
    } = verifyArchivedRows(artifact, bench, run)
    const { knownLangdetect, unexpected } =
      bench === 'ifeval' && preSeed
        ? partitionIfevalLegacyDiffs(rawLegacyDiff, manifestPath(bench))
        : { knownLangdetect: [], unexpected: rawLegacyDiff }
    if (unexpected.length) {
      save(join(out, 'legacy-diff.json'), unexpected)
      throw new Error((version === 'legacy' ? 'Legacy' : 'Calibrated') + ' replay drift for ' + bench)
    }
    legacyLangdetectNondeterminism.push(...knownLangdetect)
    const v2 = version === 'v2' && !archived ? verified : run('v2')
    differences.push(...compareVerdicts(baseline, v2, bench, false))
    count += v2.length
  }
  return { count, legacyDifferences: 0, legacyLangdetectNondeterminism, differences }
}

export function rescore(input: string, out: string): ReplayReport {
  input = external(input)
  out = external(out)
  if (inside(input, out) || inside(out, input) || existsSync(out))
    throw new Error('Rescore requires a fresh separate output directory')
  const { leaves, memory, planVerified } = archiveLayout(input)
  if (!leaves.length && !memory.size) throw new Error('No frozen responses found')
  mkdirSync(out, { recursive: true })
  const report: ReplayReport = {
    count: 0,
    coverage: planVerified ? 'planned' : 'subset_unknown',
    planVerified,
    scifact: 'not_in_archive',
    scifactByArm: Object.fromEntries(leaves.map((leaf) => [leaf.arm ?? 'run', 'not_required'])),
    legacyDifferences: 0,
    legacyLangdetectNondeterminism: [],
    differences: [],
  }
  for (const [arm, entry] of memory) {
    const dest = join(out, relative(input, entry.path))
    mkdirSync(dest, { recursive: true })
    const complete = ['scifact-50.json', 'scifact-50-raw.json'].every((name) =>
      existsSync(join(entry.path, name)),
    )
    const status = entry.required && !complete ? 'missing' : verifySciFactReplay(entry, dest)
    report.scifactByArm[arm] = status
  }
  const statuses = Object.values(report.scifactByArm)
  if (statuses.includes('missing')) {
    report.scifact = 'missing'
    report.coverage = 'subset_unknown'
    report.planVerified = false
    save(join(out, 'rescore.json'), report)
    throw new Error(
      'Missing SciFact artifacts for ' +
        Object.keys(report.scifactByArm)
          .filter((arm) => report.scifactByArm[arm] === 'missing')
          .join(', '),
    )
  }
  if (memory.size) report.scifact = statuses.includes('unverified') ? 'unverified' : 'verified'
  for (const leaf of leaves) {
    const dest = join(out, relative(input, leaf.path))
    mkdirSync(dest, { recursive: true })
    const child = replayLeaf(leaf.path, dest, leaf.scorer)
    const identity = leaf.arm && leaf.rep ? { arm: leaf.arm, rep: 'rep-' + leaf.rep } : {}
    report.count += child.count
    report.differences.push(...child.differences.map((d) => ({ ...d, ...identity })))
    report.legacyLangdetectNondeterminism.push(
      ...child.legacyLangdetectNondeterminism.map((d) => ({ ...d, ...identity })),
    )
    if (dest !== out)
      save(join(dest, 'rescore.json'), {
        ...child,
        planVerified: leaf.planVerified,
        coverage: leaf.planVerified ? 'planned' : 'subset_unknown',
        scifact: report.scifactByArm[leaf.arm ?? 'run'] ?? 'not_required',
      })
  }
  save(join(out, 'rescore.json'), report)
  return report
}

function scoreArchivedSciFact(rawPath: string, dest: string): unknown {
  if (!process.env.AGH_EVAL_CACHE_DIR) return undefined
  const qrelsPath = cachePath('datasets', 'scifact', 'qrels', 'test.tsv')
  if (!existsSync(qrelsPath) || !existsSync(python())) return undefined
  const frozen = json(join(moduleRoot, 'manifests', 'frozen-20-21-v1.json')).benchmarks.scifact
  const qrels = readFileSync(qrelsPath, 'utf8')
  if (sha256Hex(qrels) !== frozen.qrelsTestSha256) throw new Error('SciFact qrels drift')
  execFileSync(
    python(),
    [join(moduleRoot, 'scorers', 'score-scifact.py'), '--input', rawPath, '--qrels', '-', '--output', dest],
    { input: qrels },
  )
  return json(dest)
}

export function verifySciFactReplay(
  archive: SciFactArchive,
  out: string,
  recompute = scoreArchivedSciFact,
): 'verified' | 'unverified' {
  const rawPath = join(archive.path, 'scifact-50-raw.json')
  const scoredPath = join(archive.path, 'scifact-50.json')
  if (!existsSync(rawPath) || !existsSync(scoredPath)) return 'unverified'
  const raw = json(rawPath)
  const saved = json(scoredPath)
  const expected = archive.expectedQueryIds.toSorted()
  for (const arm of [raw.a1_memoryFilePrefix, raw.a2_sqliteFts5]) {
    const ids = Object.keys(arm?.rankings ?? {}).sort()
    if (raw.queryCount !== expected.length || canonicalJson(ids) !== canonicalJson(expected))
      throw new Error('Incomplete SciFact archive')
  }
  const result = recompute(rawPath, join(out, 'scifact-replayed.json'))
  if (result === undefined) return 'unverified'
  if (canonicalJson(result) !== canonicalJson(saved)) throw new Error('SciFact replay drift')
  return 'verified'
}
