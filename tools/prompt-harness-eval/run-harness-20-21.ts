import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { launchArm, lockArms, provenance, verifyModules, verifyRevision } from './lib/arm-runner.js'
import { assertCoverage, type CellKey } from './lib/env-failures.js'
import type { Observation } from './lib/paired-stats.js'
import { external, inside as insideWorktree, moduleRoot } from './lib/paths.js'
import { EVAL_EFFORT, EVAL_MODEL, EVAL_UPSTREAM, resolveApiKey, startEvalProxy } from './lib/proxy.js'
import { cacheRatio, renderBaseline, renderComparison } from './lib/report-render.js'
import { runModes, selectedTaskIds, selectSuite } from './lib/task-selection.js'
import {
  datasetDigest,
  formats,
  json,
  observation,
  rescore,
  type ScoredItem,
  save,
  type VersionLock,
  verifyComparable,
  verifyFrozenInputs,
} from './lib/version-gate.js'
import {
  type Axis,
  type RepWire,
  verifyControlRepetitions,
  verifyInferenceRepetitions,
  verifyRepetitions,
} from './lib/wire.js'

const { values: v } = parseArgs({
  options: {
    mode: { type: 'string', default: 'smoke' },
    suite: { type: 'string' },
    profile: { type: 'string' },
    arms: { type: 'string' },
    reps: { type: 'string', default: '1' },
    in: { type: 'string' },
    out: { type: 'string' },
    'out-dir': { type: 'string' },
    'worktree-a': { type: 'string' },
    'worktree-b': { type: 'string' },
    axis: { type: 'string', default: 'prompt' },
    model: { type: 'string', default: EVAL_MODEL },
    api: { type: 'string', default: 'openai-completions' },
    effort: { type: 'string', default: EVAL_EFFORT },
    upstream: { type: 'string', default: EVAL_UPSTREAM },
    'api-key-env': { type: 'string' },
    concurrency: { type: 'string', default: '4' },
  },
})
function positive(value: string) {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Expected positive integer: ' + value)
  return n
}
function newDir(path: string) {
  if (existsSync(path)) throw new Error('Output directory already exists: ' + path)
  mkdirSync(path, { recursive: true })
}

interface RunSnapshot {
  source: ReturnType<typeof provenance>
  lock: VersionLock
  reports: RepWire[]
  gateway: ReturnType<typeof cacheRatio>
}
async function main() {
  const mode = v.mode,
    out = external(v['out-dir'] ?? v.out)
  if (mode === 'rescore') {
    rescore(external(v.in), out)
    return
  }
  if (!runModes.includes(mode)) throw new Error('Unknown mode ' + mode)
  const suite = v.suite ?? v.profile ?? (mode === 'controls' ? 'ifeval,longbench' : 'prompt-focus')
  const withMemory = ['all', 'memory'].includes(suite)
  const selection = selectSuite(suite, mode)
  const { suites, limit, toolKeys } = selection
  const model = v.model,
    protocol = v.api,
    effort = v.effort
  if (protocol !== 'openai-completions' && protocol !== 'openai-responses')
    throw new Error('Unknown protocol')
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high' && effort !== 'max')
    throw new Error('Unknown effort')
  const concurrency = positive(v.concurrency),
    reps = positive(v.reps)
  const arms = (v.arms ?? (mode === 'controls' ? 'a0,a05' : 'a')).split(',')
  if (
    mode !== 'compare' &&
    ((mode !== 'controls' && arms.length !== 1) ||
      new Set(arms).size !== arms.length ||
      arms.some((a) => !(mode === 'controls' ? ['a0', 'a05'] : ['a', 'b']).includes(a)))
  )
    throw new Error('Invalid arms')
  if (mode === 'controls' && (withMemory || suites.some((b) => b !== 'ifeval' && b !== 'longbench')))
    throw new Error('Controls support IFEval and LongBench')
  if (suites.length) await resolveApiKey(v['api-key-env'])
  if (mode === 'compare') {
    const axis = v.axis as Axis
    if (!['prompt', 'tool', 'live-note', 'combined', 'a-a'].includes(axis)) throw new Error('Invalid axis')
    const roots = [v['worktree-a'], v['worktree-b']]
    if (!roots[0] || !roots[1] || !suites.length)
      throw new Error('Compare requires two worktrees and a model suite')
    const locked = lockArms([roots[0], roots[1]])
    for (const source of locked)
      if (insideWorktree(source.worktree, out)) throw new Error('Output inside arm worktree')
    newDir(out)
    const probe = mkdtempSync(join(tmpdir(), 'agh-eval-probe-'))
    const snapshots: RunSnapshot[] = [],
      rows: Observation[][] = [],
      plan: CellKey[] = []
    try {
      for (const [index, source] of locked.entries()) {
        const arm = index === 0 ? 'a' : 'b',
          dest = join(out, arm)
        const args = [
          '--mode',
          'baseline',
          '--arms',
          arm,
          '--suite',
          suite,
          '--reps',
          v.reps,
          '--model',
          model,
          '--api',
          protocol,
          '--effort',
          effort,
          '--upstream',
          v.upstream,
          '--out-dir',
          dest,
          '--concurrency',
          v.concurrency,
          ...(v['api-key-env'] ? ['--api-key-env', v['api-key-env']] : []),
        ]
        launchArm(source, args, probe)
        const snap: RunSnapshot = json(join(dest, 'config-snapshot.json'))
        verifyRevision(source, snap.source)
        verifyModules(source.worktree, snap.source.modules)
        snapshots.push(snap)
        rows.push(json(join(dest, 'observations.json')))
        plan.push(...json(join(dest, 'plan.json')))
      }
      const [a, b] = snapshots as [RunSnapshot, RunSnapshot]
      if (a.source.pid === b.source.pid) throw new Error('Incomplete process isolation evidence')
      verifyComparable(a.lock, b.lock)
      verifyRepetitions(a.reports, b.reports, reps, axis)
      assertCoverage(plan, rows.flat())
      for (const source of locked) verifyRevision(source)
      save(join(out, 'plan.json'), plan)
      renderComparison(out, rows[0]!, rows[1]!, { a: a.gateway, b: b.gateway })
      save(join(out, 'config-snapshot.json'), { axis, arms: snapshots })
    } finally {
      rmSync(probe, { recursive: true, force: true })
    }
    return
  }
  const source = provenance()
  if (process.env.AGH_EVAL_EXPECTED_REVISION) {
    const expected = JSON.parse(process.env.AGH_EVAL_EXPECTED_REVISION)
    verifyRevision(expected, source)
  }
  newDir(out)
  if (withMemory) {
    await (await import('./runners/run-scifact.js')).runSciFactEval(out)
    if (!suites.length) {
      verifyRevision(source)
      save(join(out, 'config-snapshot.json'), { source, mode, suite, node: process.version })
      return
    }
  }
  const upstreamInputs = suites.map((suite) => [suite, verifyFrozenInputs(suite)])
  const plan: CellKey[] = [],
    actual: Observation[] = []
  for (const arm of arms)
    for (let rep = 1; rep <= reps; rep++)
      for (const benchmark of suites) {
        for (const taskId of selectedTaskIds(benchmark, selection))
          plan.push({ arm, rep, model, benchmark, taskId })
      }
  save(join(out, 'plan.json'), plan)
  const lock: VersionLock = {
    dataset: datasetDigest(suites),
    model,
    protocol,
    effort,
    scorer: sha256Hex(
      [
        'scorers/score-ifeval.py',
        'scorers/score-longbench.py',
        'scorers/score-bfcl.py',
        'scorers/eval_common.py',
        'runners/run-zh20.ts',
        'lib/zh-boundary.ts',
        'lib/zh-shell.ts',
        'lib/zh-archived.ts',
        'lib/scored-items.ts',
        'lib/env-failures.ts',
        'lib/turn-evidence.ts',
      ]
        .map((f) => readFileSync(join(moduleRoot, f), 'utf8'))
        .join('') + JSON.stringify(upstreamInputs),
    ),
  }
  const usage = [],
    reports = []
  for (const arm of arms)
    for (let rep = 1; rep <= reps; rep++) {
      const dest = join(out, arm, 'rep-' + rep)
      newDir(dest)
      const proxy = await startEvalProxy({
        usageLogPath: join(dest, 'usage.jsonl'),
        errorsLogPath: join(dest, 'errors.jsonl'),
        model,
        api: protocol,
        reasoningEffort: effort,
        upstreamBaseUrl: v.upstream,
        maxConcurrency: concurrency,
        captureControl: mode === 'controls',
        ...(v['api-key-env'] ? { apiKeyEnv: v['api-key-env'] } : {}),
      })
      try {
        let system: string | undefined
        if (arm === 'a0') system = ''
        else {
          const audit = await (await import('./runners/audit-prompt-tools.js')).runPromptToolsAudit(
            dest,
            proxy,
          )
          if (arm === 'a05') system = audit.unattended.systemTextFull
        }
        for (const benchmark of suites) {
          const opts = {
            concurrency,
            ...(limit ? { limit } : {}),
            ...(system === undefined ? {} : { system }),
            ...(toolKeys ? { keys: toolKeys } : {}),
          }
          if (benchmark === 'ifeval')
            await (await import('./runners/run-ifeval.js')).runIfeval(dest, proxy, opts)
          else if (benchmark === 'longbench')
            await (await import('./runners/run-longbench.js')).runLongBench(dest, proxy, opts)
          else if (benchmark === 'bfcl')
            await (await import('./runners/run-bfcl.js')).runBfcl(dest, proxy, opts)
          else
            await (await import('./runners/run-zh20.js')).runZh20(dest, proxy, {
              ...opts,
              unseen: benchmark === 'zh-unseen-15',
            })
          const items: ScoredItem[] = json(join(dest, formats[benchmark][0] + '.json')).items
          for (const row of items) actual.push(observation({ arm, rep, model }, benchmark, row))
        }
        const drain = await proxy.drain()
        usage.push(...proxy.records())
        reports.push({
          arm,
          rep,
          wire: proxy.fingerprint(),
          drain,
          gateway: cacheRatio(proxy.records().filter((r) => r.benchmark !== 'audit')),
        })
      } finally {
        await proxy.close()
      }
    }
  verifyRevision(source)
  if (mode === 'controls') verifyControlRepetitions(reports, arms, reps)
  else verifyInferenceRepetitions(reports)
  assertCoverage(plan, actual)
  renderBaseline(out, actual, reports)
  save(join(out, 'observations.json'), actual)
  save(
    join(out, 'env-failures.json'),
    actual.filter((r) => !r.scored || r.outcome.startsWith('TIMEOUT_')),
  )
  save(join(out, 'config-snapshot.json'), {
    source,
    lock,
    mode,
    reps,
    suite,
    upstreamInputs,
    proxyPolicy:
      'All Host request bodies pass through. Primary model and effort are selected on the session. Aux model and effort are preserved.',
    gateway: cacheRatio(usage.filter((r) => r.benchmark !== 'audit')),
    reports,
    node: process.version,
    crossBenchmarkComposite: 'FORBIDDEN',
  })
  if (arms.length === 2)
    renderComparison(
      out,
      actual.filter((r) => r.arm === arms[0]),
      actual.filter((r) => r.arm === arms[1]),
      reports,
    )
}

await main()
