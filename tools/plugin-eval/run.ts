// Runs the #01 plugin-lifecycle evaluation: the 24-scenario matrix and TC-01-01..05.
//
//   node --import tsx tools/plugin-eval/run.ts --out <dir> [--k 1] [--only <regex>] [--keep] [--force]
//
// Every run gets a fresh test root under the system temp dir (short path: Unix socket limit) and its
// own daemon, which is stopped and the root deleted afterwards (kept on error or with --keep). Results
// go to <out>/runs/<id>.k<n>.json as each run finishes; a rerun skips finished files unless --force,
// so an interrupted run resumes. Then <out>/summary.json and <out>/summary.md are written.
// Uses the offline demo model only (scripted adapter, compat.demo); no network model, no keys.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { arch, platform, release } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { newRunBase, PRODUCT_REPO, REAL_TMP, REPO } from './driver.ts'
import { writeSummary } from './report.ts'
import { type Context, listAll } from './scenarios.ts'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const flag = (name: string) => process.argv.includes(`--${name}`)

const out = resolve(arg('out') ?? join(REPO, 'tools/plugin-eval/out'))
const k = Number(arg('k') ?? '1')
const only = arg('only') ? new RegExp(arg('only')!) : undefined
const keep = flag('keep')
const force = flag('force')
const userHome = resolve(arg('user-home') ?? join(REAL_TMP, 'ae01-userhome'))
const whitelistFile = arg('whitelist') ?? join(REPO, 'tools/plugin-eval/noise-whitelist.json')
const whitelist = existsSync(whitelistFile)
  ? (JSON.parse(readFileSync(whitelistFile, 'utf8')) as { patterns: { pattern: string }[] }).patterns.map(
      (p) => new RegExp(p.pattern),
    )
  : []

mkdirSync(join(out, 'runs'), { recursive: true })
const git = (args: string[], cwd = PRODUCT_REPO) => {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}
const evalRoot = join(REPO, 'tools/plugin-eval')
const evalFiles = [
  ...readdirSync(evalRoot),
  ...readdirSync(join(evalRoot, 'probes')).map((name) => 'probes/' + name),
]
  .filter((f) => f.endsWith('.ts') || f.endsWith('.mjs') || f.endsWith('.json'))
  .sort()
const frozen = Object.fromEntries(
  evalFiles.map((f) => [
    f,
    createHash('sha256')
      .update(readFileSync(join(evalRoot, f)))
      .digest('hex'),
  ]),
)
const meta = {
  commit: git(['rev-parse', 'HEAD']),
  runnerCommit: git(['rev-parse', 'HEAD'], REPO),
  // Dirty when anything outside tools/plugin-eval (the evaluated product) differs from the commit.
  productDirty: git(['status', '--porcelain', '--', '.', ':!tools/plugin-eval']) !== '',
  os: `${platform()} ${release()} ${arch()}`,
  node: process.version,
  k,
  only: only?.source ?? null,
  startedAt: new Date().toISOString(),
  frozen,
  whitelist: whitelistFile,
}
const metaPath = join(out, 'meta.json')
if (existsSync(metaPath)) {
  const previous = JSON.parse(readFileSync(metaPath, 'utf8')) as typeof meta
  if (
    previous.commit !== meta.commit ||
    previous.runnerCommit !== meta.runnerCommit ||
    previous.k !== meta.k ||
    JSON.stringify(previous.frozen) !== JSON.stringify(meta.frozen)
  )
    throw new Error('Use a new output directory when product, runner, or k changes')
}
writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

const base = newRunBase()
const ctx: Context = { base, userHome, keep, whitelist }
const all = listAll().filter((s) => !only || only.test(s.id))
console.log(`plugin-eval: ${all.length} runs × k=${k} → ${out} (roots under ${base})`)
for (let rep = 1; rep <= k; rep++) {
  for (const s of all) {
    const file = join(out, 'runs', `${s.id}.k${rep}.json`)
    if (existsSync(file) && !force) {
      console.log(`skip ${s.id} k${rep} (done)`)
      continue
    }
    const t = Date.now()
    process.stdout.write(`run ${s.id} k${rep} ... `)
    let record = await s.run(ctx)
    if (record.counters.infraFailures > 0) {
      mkdirSync(join(out, 'attempts'), { recursive: true })
      writeFileSync(join(out, 'attempts', `${s.id}.k${rep}.json`), JSON.stringify(record) + '\n')
      record = await s.run(ctx)
    }
    // Raw CLI exports are large; they go to one archive next to the runs, the run file keeps the
    // normalized view the counters use.
    const { rawExports, ...kept } = record as typeof record & { rawExports?: unknown }
    writeFileSync(file, `${JSON.stringify({ ...kept, rep }, null, 2)}\n`)
    if (rawExports !== undefined) {
      mkdirSync(join(out, 'raw'), { recursive: true })
      writeFileSync(join(out, 'raw', `${s.id}.k${rep}.json.gz`), gzipSync(JSON.stringify(rawExports)))
    }
    const failed = record.checks.filter((c) => !c.ok && c.counter === 'drift').length
    console.log(
      `${Math.round((Date.now() - t) / 1000)}s failedChecks=${failed} counters=${JSON.stringify(record.counters)}${record.error ? ` ERROR ${record.error}` : ''}`,
    )
  }
}
try {
  if (!keep) rmSync(base, { recursive: true, force: true })
} catch {}
writeSummary(out)
console.log(`summary: ${join(out, 'summary.md')}`)
