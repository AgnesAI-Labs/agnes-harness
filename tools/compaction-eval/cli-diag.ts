// Diagnostic: does auto compaction complete when the product is driven through its real CLI binary
// (one-shot print mode) instead of this kit's in-process boot? Offline: the model is scripted.
//
//   scripts/kit.sh <a|b> cli-diag.ts --config <run-config.json> --out <dir> [--port 4822] [--window 29000]
//     [--cli <path to agnes.mjs>]   default: packages/cli/dist/local/agnes.mjs of this checkout
//
// One turn: the scripted model reads two workspace files, so the context crosses the trigger line in the
// middle of the turn. The ledger then says whether compaction began, ended or failed.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { PROFILE, prepareHome, REPO, type RunConfig, SECRET_ENV_NAME } from './lib/host.js'
import { startProxy } from './lib/proxy.js'

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    out: { type: 'string' },
    port: { type: 'string', default: '4822' },
    window: { type: 'string', default: '29000' },
    cli: { type: 'string' },
  },
})
if (!values.config || !values.out) throw new Error('--config and --out are required')
const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
const out = resolve(values.out)
mkdirSync(out, { recursive: true })
const cli = values.cli ?? join(REPO, 'packages', 'cli', 'dist', 'local', 'agnes.mjs')
if (!existsSync(cli)) throw new Error(`no CLI build at ${cli}`)
const run = `cli-${Date.now()}`
const home = join(out, run, 'home')
const workspace = join(out, run, 'ws')
const proxy = await startProxy({
  port: Number(values.port),
  upstream: cfg.upstream,
  key: 'offline',
  prices: cfg.prices,
  budgetDir: out,
  budgetUsd: 0,
  usageLog: join(out, `usage-${run}.jsonl`),
})
const seen: string[] = []
let primary = 0
proxy.register(run, (req) => {
  const summary = /Summarize the conversation only|事实后标 \[编号\]|local source markers \[n\]/.test(req.lastUser)
  seen.push(`#${req.seq} ${summary ? 'summary' : req.kind} est=${req.estInput} msgs=${req.messages.length}`)
  if (summary) return { kind: 'reply', text: '摘要替身：目标是读完两个文件并回复完成；已读 big1.txt。', tag: 'summary-standin' }
  if (req.kind === 'side') return { kind: 'reply', text: 'CLI diagnostic', tag: 'side' }
  primary += 1
  if (primary === 1) return { kind: 'reply', toolCalls: [{ name: 'read', args: { path: 'big1.txt' } }], tag: 'script' }
  if (primary === 2) return { kind: 'reply', toolCalls: [{ name: 'read', args: { path: 'big2.txt' } }], tag: 'script' }
  return { kind: 'reply', text: '完成。', tag: 'script' }
})
let code: number | null = null
let output = ''
try {
  await prepareHome({ home, workspace, cfg, baseUrl: proxy.baseUrl(run), contextWindow: Number(values.window) })
  for (const name of ['big1.txt', 'big2.txt'])
    writeFileSync(
      join(workspace, name),
      Array.from({ length: 420 }, (_, i) => `${name} 第 ${i + 1} 行：评审记录编号 ${1000 + i}，结论为继续推进。`).join('\n'),
    )
  const child = spawn(
    process.execPath,
    [
      cli,
      '-p',
      '请用 read 工具依次读取 big1.txt 和 big2.txt，然后只回复"完成"。',
      '--profile',
      PROFILE,
      '--cwd',
      workspace,
      '--standalone',
      '--preset',
      'standard',
      '--permission',
      'full-access',
      '--model',
      `primary=${cfg.provider}/${cfg.model}`,
    ],
    {
      cwd: workspace,
      env: { ...process.env, AGH_HOME: home, [SECRET_ENV_NAME]: 'compaction-eval-placeholder' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  child.stdout.on('data', (d) => (output += String(d)))
  child.stderr.on('data', (d) => (output += String(d)))
  const timer = setTimeout(() => child.kill('SIGKILL'), 420_000)
  code = await new Promise<number | null>((done) => child.on('close', (c) => done(c)))
  clearTimeout(timer)
} catch (e) {
  console.log('CLI DIAG FAILED:', e instanceof Error ? e.message : String(e))
}
console.log(`cli=${cli}`)
console.log(`exit=${code} output tail: ${JSON.stringify(output.slice(-600))}`)
for (const line of seen) console.log(line)
try {
  const dbFile = [join(home, 'data', 'sessions.db'), join(home, 'profiles', PROFILE, 'data', 'sessions.db')].find((f) =>
    existsSync(f),
  )
  if (!dbFile) console.log('no ledger found under', home)
  else {
    const db = new DatabaseSync(dbFile, { readOnly: true })
    const rows = db
      .prepare(
        `SELECT session_key AS k, seq, type, substr(data, 1, 300) AS data FROM events
         WHERE type LIKE 'x/core/compaction%' OR type = 'turn/end' OR type = 'session/start' ORDER BY rowid`,
      )
      .all() as { k: string; seq: number; type: string; data: string }[]
    for (const r of rows)
      console.log(`ledger ${r.k.slice(0, 18)} ${r.seq} ${r.type} ${r.type === 'session/start' ? '' : r.data}`)
    db.close()
  }
} catch (e) {
  console.log('ledger read failed:', String(e))
}
await proxy.close()
rmSync(join(out, run), { recursive: true, force: true })
process.exit(0)
