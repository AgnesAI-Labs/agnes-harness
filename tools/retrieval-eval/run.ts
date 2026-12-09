/**
 * Retrieval evaluation. No model calls. Every run builds its indexes in fresh temp directories.
 *
 *   node --import tsx tools/retrieval-eval/run.ts --arm A|B --out <dir> [--peer <other arm's out>]
 *        [--data <scifact-dir>] [--only scifact,zh,lifecycle,full,sources,cross]
 *
 * --arm    only labels the run: both arms run the same cases with the code of the checkout the tool sits in.
 *          SciFact arms R, A, A-noalias, A-noporter, A-mem (50 and all 300 test queries), A-hist; the
 *          knowledge arms KB, KB-chunks, KB-revised when the checkout has the knowledge plugin (lib/kb.ts),
 *          else unavailable and not scored. Timings: one warm-up pass, then every query 20 times.
 * full     complete outputs compared byte for byte by compare.ts (`<out>/full/`): kernel SciFact hits,
 *          the isolated-Han queries, `session_search` pages.
 * sources  file and web sources through the knowledge plugin (lib/sources.ts); untested without it.
 * cross    leaves this code's memory and history indexes in `<out>/artifacts/`; with --peer, opens the
 *          peer's indexes with this code (memory upgrade, history upgrade or refusal).
 * --data   SciFact files (corpus.jsonl, queries.jsonl, qrels/test.tsv); default ~/.cache/agh-retrieval-eval/scifact.
 *          Missing files are downloaded from the pinned revision and checked against manifests/scifact.json.
 * --python Python with ranx==0.3.21; default <data>/../venv/bin/python, or AGH_RETRIEVAL_EVAL_PYTHON.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type Check, environment, TOOL_ROOT, writeJson } from './lib/common.js'
import { peerCases, writeArtifacts } from './lib/cross.js'
import { historySearchPages, kernelIsolatedHan, writeFull } from './lib/full.js'
import { knowledgeArms } from './lib/kb.js'
import { runLifecycle } from './lib/lifecycle.js'
import {
  type ArmRun,
  armA,
  armAHist,
  armAMem,
  armR,
  DEEP,
  fetchSciFact,
  loadSciFact,
  manifest,
} from './lib/scifact.js'
import { loadSources, runSources } from './lib/sources.js'
import { runChinese } from './lib/zh.js'

const { values } = parseArgs({
  options: {
    arm: { type: 'string', default: 'A' },
    out: { type: 'string' },
    peer: { type: 'string' },
    data: { type: 'string', default: join(homedir(), '.cache', 'agh-retrieval-eval', 'scifact') },
    python: { type: 'string' },
    only: { type: 'string', default: 'scifact,zh,lifecycle,full,sources,cross' },
    'no-fetch': { type: 'boolean', default: false },
  },
})
const arm = values.arm?.toUpperCase()
if (arm !== 'A' && arm !== 'B') throw new Error('--arm must be A or B')
if (!values.out) throw new Error('--out <dir> is required')
const out = resolve(values.out)
const peer = values.peer ? resolve(values.peer) : undefined
if (peer && !existsSync(join(peer, 'environment.json'))) throw new Error(`--peer ${peer} is not a run output`)
const data = resolve(values.data ?? '')
const python =
  values.python ?? process.env.AGH_RETRIEVAL_EVAL_PYTHON ?? join(data, '..', 'venv', 'bin', 'python')
const parts = new Set((values.only ?? '').split(','))
mkdirSync(out, { recursive: true })
const env = environment(arm)
writeJson(join(out, 'environment.json'), env)
console.log(`arm ${arm} at ${env.commit} (${env.branch}); node ${env.node}, ICU ${env.icu}; out ${out}`)
const report = (checks: readonly Check[]) => {
  for (const c of checks)
    console.log(
      `${c.untested ? 'UNTESTED' : c.pass === null ? 'INFO' : c.pass ? 'PASS' : 'FAIL'} ${c.id} ${c.observed}`,
    )
}

if (parts.has('scifact')) {
  if (!values['no-fetch']) await fetchSciFact(data)
  const loaded = loadSciFact(data)
  if (loaded.status !== 'ok') throw new Error(`SciFact input: ${loaded.reason}`)
  const { corpus, queries, testQueries, queries100 } = loaded
  const arms: Record<string, ArmRun> = {}
  const step = (name: string, run: () => ArmRun) => {
    console.log(`scifact arm ${name} …`)
    arms[name] = run()
  }
  step('R', () => armR(corpus, queries))
  step('A', () => armA(corpus, queries, 'default', (rows) => writeFull(out, 'kernel-scifact', rows)))
  step('A-noalias', () => armA(corpus, queries, 'noalias'))
  step('A-noporter', () => armA(corpus, queries, 'noporter'))
  step('A-mem', () => armAMem(corpus, queries, undefined, true))
  step('A-mem-300', () => armAMem(corpus, testQueries))
  step('A-hist', () => armAHist(corpus, queries, undefined, true))
  // The weekly 100-query set, ranked to depth 100 for Recall@100 (history stops at 50, the store at 60).
  step('R-100q', () => armR(corpus, queries100, DEEP))
  step('A-100q', () => armA(corpus, queries100, 'default', undefined, DEEP))
  step('A-mem-100q', () => armAMem(corpus, queries100, DEEP))
  step('A-hist-100q', () => armAHist(corpus, queries100, DEEP))
  console.log('scifact knowledge arms …')
  Object.assign(arms, await knowledgeArms(corpus, queries))
  arms['KB-100q'] = (await knowledgeArms(corpus, queries100, DEEP)).KB
  // Fault injection: a missing corpus directory must be an env_failure, never a zero score.
  const missing = loadSciFact(join(tmpdir(), 'agh-retrieval-eval-no-such-corpus'))
  const pairs = [
    ['A', 'R'],
    ['A-mem', 'R'],
    ['A-hist', 'R'],
    ['A-noalias', 'A'],
    ['A-noporter', 'A'],
    ['A-hist', 'A-mem'],
    ['KB', 'KB-chunks'],
    ['KB', 'A'],
    ['KB-revised', 'KB'],
    ['A-100q', 'R-100q'],
    ['A-mem-100q', 'R-100q'],
    ['A-hist-100q', 'R-100q'],
    ['KB-100q', 'A-100q'],
  ]
  const rankingsPath = join(out, 'scifact-rankings.json')
  writeJson(rankingsPath, {
    dataset: {
      source: manifest().source,
      hashes: loaded.hashes,
      corpusDocs: corpus.length,
      queries: queries.length,
      testQueries: testQueries.length,
      queries100: queries100.length,
    },
    // Only the failure code is kept: the probed path is machine-specific.
    envFailureInjection:
      missing.status === 'env_failure'
        ? { status: 'env_failure', scored: false, reason: missing.reason.split(':')[0] }
        : { status: 'unexpected', scored: true },
    arms,
    pairs,
  })
  // Read from the verified dataset directory; dataset bytes are not copied into the output.
  const qrelsPath = join(data, 'qrels', 'test.tsv')
  if (!existsSync(python)) throw new Error(`Python with ranx==0.3.21 not found at ${python} (use --python)`)
  const scored = spawnSync(
    python,
    [
      join(TOOL_ROOT, 'score.py'),
      '--input',
      rankingsPath,
      '--qrels',
      qrelsPath,
      '--output',
      join(out, 'scifact-scored.json'),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, PYTHONWARNINGS: 'ignore' },
    },
  )
  if (scored.status !== 0) throw new Error(`score.py failed: ${scored.stderr || scored.stdout}`)
  console.log(scored.stdout.trim())
}

if (parts.has('zh')) {
  console.log('chinese set …')
  const zh = await runChinese()
  writeJson(join(out, 'zh-results.json'), zh)
  // The main set's top 10 per query on its own, for reading relevance by hand.
  writeJson(
    join(out, 'zh-top10.json'),
    zh.rows
      .filter((r) => r.set === 'main')
      .map(({ id, query, source, path, contains, session, boundary, tags, rank, top10 }) => ({
        id,
        query,
        source,
        expected: source === 'memory' ? { path, contains } : { session },
        ...(boundary ? { boundary } : {}),
        tags,
        rank,
        top10,
      })),
  )
  console.log(JSON.stringify(zh.summary))
}

if (parts.has('lifecycle')) {
  console.log('lifecycle: incremental, deletion and access, rebuilds, freshness …')
  const checks = await runLifecycle()
  writeJson(join(out, 'lifecycle.json'), checks)
  report(checks)
}

if (parts.has('full')) {
  console.log('full outputs: isolated-Han kernel queries, session_search pages …')
  const checks = kernelIsolatedHan(out)
  historySearchPages(out)
  writeJson(join(out, 'kernel.json'), checks)
  report(checks)
}

if (parts.has('sources')) {
  console.log('knowledge sources: files and web pages …')
  const { checks, rows } = await runSources()
  writeJson(join(out, 'sources.json'), { fixtures: loadSources().sha256, checks, rows })
  report(checks)
}

if (parts.has('cross')) {
  console.log('cross-arm: indexes for the peer run …')
  await writeArtifacts(out)
  const checks = peer ? await peerCases(peer) : []
  writeJson(join(out, 'cross.json'), { peer: peer ?? null, checks })
  report(checks)
}
