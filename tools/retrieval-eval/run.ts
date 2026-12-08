/**
 * #23 retrieval evaluation. No model calls. Every run builds its indexes in fresh temp directories.
 *
 *   node --import tsx tools/retrieval-eval/run.ts --arm A --out <dir> [--data <scifact-dir>] [--only scifact,zh,lifecycle]
 *
 * --arm A  develop as it is: SciFact arms R, A, A-noalias, A-mem, A-hist; Chinese set; TC-23-02..05.
 *          SciFact arms KB, KB-chunks, KB-revised run when the checkout has the knowledge plugin
 *          (lib/kb.ts); otherwise they are reported unavailable and not scored.
 * --arm B  the same, plus SciFact arm B (the fix branch's source index) paired with A.
 * --data   SciFact files (corpus.jsonl, queries.jsonl, qrels/test.tsv); default ~/.cache/agh-retrieval-eval/scifact.
 *          Missing files are downloaded from the pinned revision and checked against manifests/scifact.json.
 * --python Python with ranx==0.3.21; default <data>/../venv/bin/python, or AGH_RETRIEVAL_EVAL_PYTHON.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { environment, TOOL_ROOT, writeJson } from './lib/common.js'
import { knowledgeArms } from './lib/kb.js'
import { runLifecycle } from './lib/lifecycle.js'
import {
  type ArmRun,
  armA,
  armAHist,
  armAMem,
  armB,
  armR,
  fetchSciFact,
  loadSciFact,
  manifest,
} from './lib/scifact.js'
import { runChinese } from './lib/zh.js'

const { values } = parseArgs({
  options: {
    arm: { type: 'string', default: 'A' },
    out: { type: 'string' },
    data: { type: 'string', default: join(homedir(), '.cache', 'agh-retrieval-eval', 'scifact') },
    python: { type: 'string' },
    only: { type: 'string', default: 'scifact,zh,lifecycle' },
    'no-fetch': { type: 'boolean', default: false },
  },
})
const arm = values.arm?.toUpperCase()
if (arm !== 'A' && arm !== 'B') throw new Error('--arm must be A or B')
if (!values.out) throw new Error('--out <dir> is required')
const out = resolve(values.out)
const data = resolve(values.data ?? '')
const python =
  values.python ?? process.env.AGH_RETRIEVAL_EVAL_PYTHON ?? join(data, '..', 'venv', 'bin', 'python')
const parts = new Set((values.only ?? '').split(','))
mkdirSync(out, { recursive: true })
const env = environment(arm)
writeJson(join(out, 'environment.json'), env)
console.log(`arm ${arm} at ${env.commit} (${env.branch}); node ${env.node}, ICU ${env.icu}; out ${out}`)

if (parts.has('scifact')) {
  if (!values['no-fetch']) await fetchSciFact(data)
  const loaded = loadSciFact(data)
  if (loaded.status !== 'ok') throw new Error(`SciFact input: ${loaded.reason}`)
  const { corpus, queries } = loaded
  const arms: Record<string, ArmRun> = {}
  const step = (name: string, run: () => ArmRun) => {
    console.log(`scifact arm ${name} …`)
    arms[name] = run()
  }
  step('R', () => armR(corpus, queries))
  step('A', () => armA(corpus, queries))
  step('A-noalias', () => armA(corpus, queries, 'noalias'))
  step('A-noporter', () => armA(corpus, queries, 'noporter'))
  step('A-mem', () => armAMem(corpus, queries))
  step('A-hist', () => armAHist(corpus, queries))
  console.log('scifact knowledge arms …')
  Object.assign(arms, await knowledgeArms(corpus, queries))
  if (arm === 'B') {
    console.log('scifact arm B …')
    arms.B = await armB(corpus, queries)
  }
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
    ...(arm === 'B' ? [['B', 'A']] : []),
  ]
  const rankingsPath = join(out, 'scifact-rankings.json')
  writeJson(rankingsPath, {
    dataset: {
      source: manifest().source,
      hashes: loaded.hashes,
      corpusDocs: corpus.length,
      queries: queries.length,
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
  console.log(JSON.stringify(zh.summary))
}

if (parts.has('lifecycle')) {
  console.log('lifecycle TC-23-03/04/05 …')
  const checks = await runLifecycle()
  writeJson(join(out, 'lifecycle.json'), checks)
  for (const c of checks)
    console.log(`${c.pass === null ? 'INFO' : c.pass ? 'PASS' : 'FAIL'} ${c.id} ${c.observed}`)
}
