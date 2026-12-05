// Runner for TC-29-01 (#29 SuperAgent eval, Stage 0): SWE-bench Lite, direct AGH runs, one pass per instance.
//
// COST WARNING: every instance is a full unattended agent turn on a real model.
//
// One run = one instance of `selection/instances.jsonl` (pick_instances.py), in a fresh AGH home and a fresh
// checkout. The checkout is the repository's tree at `base_commit` (git archive), committed as the only commit
// of a new repository, so the agent cannot read the fix from later history. The host is embedded through
// `bootLocal --standalone` (as tools/rsi-eval/agh/launch.ts does), preset `standard`, permission `full-access`,
// unattended; nothing else is switched on. The prompt is the issue text inside a fixed template (PROMPT below,
// its sha256 goes into the manifest). Model traffic goes through the usage proxy (tools/rsi-eval/usage-proxy.ts)
// at /run/<runId>/ so tokens and cost are recorded per run.
//
// After the turn the working tree is diffed against the base commit (`git add -A; git diff --cached`, junk
// paths excluded, see EXCLUDE) and written as the run's prediction. `predictions.jsonl` in the output folder
// collects every finished run (instance_id, model_name_or_path, model_patch) for
// `python -m swebench.harness.run_evaluation`.
//
// Usage, from the repository root (after install and the native builds, see AGENTS.md):
//
//   export RSI_EVAL_API_KEY=...       # the variable the run config names as keyEnv
//   node tools/toolchain/run.mjs exec tsx tools/swebench-eval/run.ts --config <run-config.json> \
//     --instances tools/swebench-eval/selection/instances.jsonl --mirrors <dir of bare clones> --out <dir> \
//     [--ids a,b] [--shard i/n] [--budget-usd 8] [--timeout-ms 1800000] [--max-requests 150]

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { LedgerRow } from '../rsi-eval/agh/run-agh.js'
import { blockedReasons } from '../rsi-eval/blocked.js'
import { infraFromLedger, infraFromStatuses } from '../rsi-eval/infra.js'
import type { UsageRow } from '../rsi-eval/types.js'

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages')
const CLI = join(PACKAGES, 'cli')
const PROFILE = 'local-dev'
const SECRET_REF = 'secret://swebench-eval/key'
const SECRET_ENV = 'AGNES_SECRET_SWEBENCH_EVAL_KEY'
export const MODEL_NAME = 'agh-standard-full-access'

/** The fixed prompt. `{problem_statement}` is the instance's issue text, verbatim. */
export const PROMPT = `<issue>
{problem_statement}
</issue>

The repository in the current directory is checked out at the commit where the issue above was reported. Change the code so that the issue is resolved. Do not change the existing tests. Work only from this repository and the issue text: do not look up the project's upstream code, commits, pull requests or patches online. Your edits to the working tree are the result; when you are done, stop.`

/**
 * The agent's subprocesses (shell: curl, git, pip, python) get a dead HTTP proxy, so they cannot fetch the
 * upstream fix; PyPI stays reachable so dependencies can be installed. The smoke run showed the agent reading
 * the fix commit from the GitHub API. The host's own requests (model, in-process tools) do not read these.
 */
export const NETWORK_ENV: Record<string, string> = {
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  ALL_PROXY: 'http://127.0.0.1:9',
  http_proxy: 'http://127.0.0.1:9',
  https_proxy: 'http://127.0.0.1:9',
  all_proxy: 'http://127.0.0.1:9',
  NO_PROXY: 'localhost,127.0.0.1,pypi.org,files.pythonhosted.org',
  no_proxy: 'localhost,127.0.0.1,pypi.org,files.pythonhosted.org',
}

const WEB = /github|gitlab|githubusercontent|bitbucket|https?:\/\//i

/** Tool calls that reached for the web (web tools, or a URL in the arguments): kept so leaks can be judged. */
export const webCalls = (calls: ToolCallSummary[]): { name: string; args: string; isError?: boolean }[] =>
  calls
    .filter((c) => /^web/i.test(c.name) || WEB.test(JSON.stringify(c.args)))
    .map((c) => ({ name: c.name, args: JSON.stringify(c.args).slice(0, 300), isError: c.isError }))

/** Paths left out of the patch: caches, virtual environments and build output the agent may leave behind. */
export const EXCLUDE = [
  ':(exclude,glob).agh/**',
  ':(exclude,glob).agnes-tmp/**',
  ':(exclude,glob)**/__pycache__/**',
  ':(exclude,glob)**/*.pyc',
  ':(exclude,glob)**/.pytest_cache/**',
  ':(exclude,glob)**/*.egg-info/**',
  ':(exclude,glob).venv/**',
  ':(exclude,glob)venv/**',
  ':(exclude,glob).tox/**',
  ':(exclude,glob)build/**',
  ':(exclude,glob).eggs/**',
]

// ------------------------------------------------------------------ pure parts

export type RunConfig = {
  provider: string
  api: string
  upstream: string
  model: string
  keyEnv: string
  prices: { input: number; output: number; cacheRead: number; cacheWrite: number }
  pricesAssumed?: string
  proxyPort: number
  contextWindow?: number
  maxOutputTokens?: number
}

export type Instance = {
  instance_id: string
  repo: string
  base_commit: string
  problem_statement: string
}

export const buildPrompt = (instance: Instance): string =>
  PROMPT.replace('{problem_statement}', () => instance.problem_statement.trim())

export const runIdOf = (instanceId: string): string => instanceId.replace(/[^A-Za-z0-9_-]/g, '_')
export const proxyIdOf = (runId: string, attempt: number): string =>
  attempt === 0 ? runId : `${runId}~a${attempt}`

export function shardOf<T>(items: T[], shard: string | undefined): T[] {
  if (!shard) return items
  const m = /^(\d+)\/(\d+)$/.exec(shard)
  if (!m) throw new Error(`--shard must be i/n, got ${shard}`)
  const i = Number(m[1])
  const n = Number(m[2])
  if (i < 1 || i > n) throw new Error(`--shard ${shard} is out of range`)
  return items.filter((_, index) => index % n === i - 1)
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Record<string, unknown> => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}

export type ToolCallSummary = { name: string; args: unknown; isError?: boolean; preview?: string }

/** What a session's main lane says: the texts, the tool calls, how the turn ended, compactions. */
export function summarizeLedger(rows: LedgerRow[]) {
  const main = rows.filter((r) => r.lane === null || r.lane === '' || r.lane === 'main')
  const texts: string[] = []
  const calls: ToolCallSummary[] = []
  const byId = new Map<string, ToolCallSummary>()
  let endReason = 'none'
  let compactions = 0
  for (const row of main) {
    const d = isObj(row.data) ? row.data : {}
    if (row.type === 'assistant/message') {
      const text = textFromBlocks(d.content)
      if (text.trim()) texts.push(text)
    } else if (row.type === 'tool/call') {
      const call: ToolCallSummary = { name: String(d.name ?? ''), args: d.args ?? {} }
      calls.push(call)
      if (typeof d.toolUseId === 'string') byId.set(d.toolUseId, call)
    } else if (row.type === 'tool/result') {
      const call = typeof d.toolUseId === 'string' ? byId.get(d.toolUseId) : undefined
      if (call) {
        call.isError = Boolean(d.isError)
        call.preview = textFromBlocks(d.content).slice(0, 400)
      }
    } else if (row.type === 'x/core/compaction-end') compactions += 1
    else if (row.type === 'turn/end') endReason = String(d.reason ?? 'unknown')
  }
  return { answer: texts.at(-1) ?? '', texts, calls, endReason, compactions }
}

/** Cost of the usage rows of a set of proxy ids, priced by the run config. */
export function usageCost(rows: UsageRow[], ids: Set<string>, prices: RunConfig['prices']) {
  const t = { requests: 0, unknown: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }
  for (const row of rows) {
    if (!ids.has(row.runId)) continue
    t.requests += 1
    if (row.usage === 'unknown') t.unknown += 1
    t.input += row.input ?? 0
    t.output += row.output ?? 0
    t.cacheRead += row.cacheRead ?? 0
    t.cacheWrite += row.cacheWrite ?? 0
  }
  t.costUsd =
    (t.input * prices.input +
      t.output * prices.output +
      t.cacheRead * prices.cacheRead +
      t.cacheWrite * prices.cacheWrite) /
    1_000_000
  return t
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T)
}

export function allUsage(out: string): UsageRow[] {
  if (!existsSync(out)) return []
  return readdirSync(out)
    .filter((name) => /^usage.*\.jsonl$/.test(name))
    .flatMap((name) => readJsonl<UsageRow>(join(out, name)))
}

export function profileDocument(cfg: RunConfig, baseUrl: string): object {
  return {
    name: PROFILE,
    adapters: { secrets: { kind: 'env' } },
    provider: {
      package: '@agnes/ai',
      routes: [
        {
          route: cfg.provider,
          api: cfg.api,
          baseUrl,
          credentialRef: SECRET_REF,
          models: [
            {
              id: cfg.model,
              name: cfg.model,
              api: cfg.api,
              route: cfg.provider,
              baseUrl,
              reasoning: false,
              input: ['text'],
              cost: { ...cfg.prices },
              contextWindow: cfg.contextWindow ?? 128_000,
              maxTokens: cfg.maxOutputTokens ?? 8_192,
              toolCallFormats: ['native'],
              thinkingReplay: 'native',
              contract_id: null,
            },
          ],
        },
      ],
    },
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const git = (cwd: string, args: string[], input?: Buffer): string =>
  execFileSync('git', args, { cwd, input, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' })

/** The code's commit: git when run in a checkout, else the EVAL-COMMIT file of a `git archive` copy. */
function codeCommit(): string {
  try {
    return git(process.cwd(), ['rev-parse', 'HEAD']).trim()
  } catch {
    const file = join(process.cwd(), 'EVAL-COMMIT')
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'unknown'
  }
}

/** A fresh repository holding the tree of `base_commit` as its only commit. */
export function checkout(mirror: string, baseCommit: string, workspace: string): void {
  mkdirSync(workspace, { recursive: true })
  const tar = execFileSync('git', ['--git-dir', mirror, 'archive', '--format=tar', baseCommit], {
    maxBuffer: 1024 * 1024 * 1024,
  })
  execFileSync('tar', ['-x', '-C', workspace], { input: tar })
  git(workspace, ['init', '-q', '-b', 'main'])
  git(workspace, ['add', '-A'])
  git(workspace, [
    '-c',
    'user.name=eval',
    '-c',
    'user.email=eval@localhost',
    'commit',
    '-q',
    '--no-verify',
    '-m',
    `base ${baseCommit}`,
  ])
}

/** The agent's change to the working tree, as a patch against the base commit. */
export function diffOf(workspace: string): { patch: string; files: string[] } {
  git(workspace, ['add', '-A', '--', '.', ...EXCLUDE])
  const patch = git(workspace, ['diff', '--cached', 'HEAD', '--', '.', ...EXCLUDE])
  const files = git(workspace, ['diff', '--cached', '--name-only', 'HEAD', '--', '.', ...EXCLUDE])
    .split('\n')
    .filter(Boolean)
  return { patch, files }
}

// ------------------------------------------------------------------ one run

export type RunResult = {
  runId: string
  proxyId: string
  instanceId: string
  endReason: string
  timedOut: boolean
  capped: boolean
  infraFailed?: { reason: string; status?: number }
  blocked?: string[]
  error?: string
  patchChars: number
  patchFiles: string[]
  answer: string
  toolCalls: number
  toolNames: Record<string, number>
  webCalls: ReturnType<typeof webCalls>
  compactions: number
  ms: number
  usage: ReturnType<typeof usageCost>
}

type Proxy = Awaited<ReturnType<typeof import('../rsi-eval/usage-proxy.js').startUsageProxy>>

type SdkSession = {
  id: string
  setModel(input: { slot: 'primary'; route: string; model: string }): Promise<unknown>
  onPermissionRequest(handler: () => Promise<{ verdict: 'allowed-once' }>): () => void
  attach(options: { filter: { acpUpdates: boolean } }): Promise<unknown>
  prompt(text: string, options: { signal: AbortSignal; unattended: boolean }): Promise<{ reason: string }>
  detach(): Promise<unknown>
}
type Booted = {
  client: {
    workspace: { add(path: string): Promise<unknown> }
    createSession(options: {
      cwd: string
      sessionKey: string
      preset: string
      permission: string
    }): Promise<SdkSession>
  }
  host?: {
    profile: { dataDir: string }
    kernel: { get(key: string): { close(): Promise<void> } | undefined }
  }
  close(): Promise<void>
}

async function runOne(input: {
  instance: Instance
  attempt: number
  cfg: RunConfig
  mirrors: string
  out: string
  proxy: Proxy
  usageLog: string
  timeoutMs: number
  maxRequests: number
}): Promise<RunResult> {
  const { instance, cfg, proxy } = input
  const runId = runIdOf(instance.instance_id)
  const proxyId = proxyIdOf(runId, input.attempt)
  const suffix = input.attempt === 0 ? '' : `~a${input.attempt}`
  const runDir = join(input.out, runId)
  mkdirSync(runDir, { recursive: true })
  const home = join(runDir, `home${suffix}`)
  const workspace = join(runDir, `repo${suffix}`)
  const prompt = buildPrompt(instance)
  writeFileSync(join(runDir, 'prompt.txt'), prompt)
  checkout(join(input.mirrors, `${instance.repo.replace('/', '__')}.git`), instance.base_commit, workspace)

  const started = Date.now()
  let timedOut = false
  let capped = false
  let endReason = 'none'
  let error: string | undefined
  let rows: LedgerRow[] = []

  const hostModule = await import('@agnes/host')
  const { prepareHome, readLedger } = await import('../rsi-eval/agh/launch.js')
  const baseUrl = `http://127.0.0.1:${cfg.proxyPort}/run/${proxyId}/`
  const prepared = await prepareHome(
    {
      home,
      profile: PROFILE,
      profileDocument: profileDocument(cfg, baseUrl),
      refinement: undefined,
      env: process.env,
    },
    hostModule,
  )
  const { bootLocal } = (await import(pathToFileURL(join(CLI, 'src', 'boot', 'local.ts')).href)) as {
    bootLocal(args: unknown, deps: object): Promise<Booted>
  }
  const { parseArgs: cliArgs } = (await import(pathToFileURL(join(CLI, 'src', 'args.ts')).href)) as {
    parseArgs(argv: string[]): unknown
  }
  const agnesVersion = (JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8')) as { version: string })
    .version
  const runEnv: Record<string, string> = {
    AGH_HOME: home,
    // `pip install --user` by the agent lands in the run folder, not in the machine's user site.
    PYTHONUSERBASE: join(runDir, `pyuser${suffix}`),
    ...NETWORK_ENV,
  }
  const saved = Object.fromEntries(Object.keys(runEnv).map((k) => [k, process.env[k]]))
  Object.assign(process.env, runEnv)
  let sessionId: string | undefined
  try {
    const booted = await bootLocal(
      cliArgs([
        '--profile',
        PROFILE,
        '--cwd',
        workspace,
        '--standalone',
        '--preset',
        'standard',
        '--permission',
        'full-access',
      ]),
      { env: process.env, home, cwd: workspace, agnesVersion, log: () => {} },
    )
    try {
      if (booted.host?.profile.dataDir !== prepared.data)
        throw new Error(`the host does not use ${prepared.data}`)
      await booted.client.workspace.add(workspace)
      const session = await booted.client.createSession({
        cwd: workspace,
        sessionKey: proxyId,
        preset: 'standard',
        permission: 'full-access',
      })
      sessionId = session.id
      await session.setModel({ slot: 'primary', route: cfg.provider, model: cfg.model })
      const offPermission = session.onPermissionRequest(async () => ({ verdict: 'allowed-once' }))
      await session.attach({ filter: { acpUpdates: false } })
      const ac = new AbortController()
      const timer = setTimeout(() => {
        timedOut = true
        ac.abort('timeout')
      }, input.timeoutMs)
      proxy.limit(proxyId, input.maxRequests, () => {
        capped = true
        ac.abort('request cap')
      })
      try {
        endReason = (await session.prompt(prompt, { signal: ac.signal, unattended: true })).reason
      } catch (e) {
        endReason = timedOut ? 'timeout' : capped ? 'capped' : 'error'
        if (!timedOut && !capped) error = e instanceof Error ? e.message : String(e)
      } finally {
        clearTimeout(timer)
        proxy.unlimit(proxyId)
        offPermission()
        await booted.host?.kernel
          .get(session.id)
          ?.close()
          .catch(() => undefined)
        await session.detach().catch(() => undefined)
      }
    } finally {
      await booted.close()
    }
  } catch (e) {
    error ??= e instanceof Error ? e.message : String(e)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await prepared.close()
  }
  const ms = Date.now() - started
  if (sessionId) {
    try {
      rows = readLedger(prepared.data, sessionId)
    } catch (e) {
      error ??= `ledger: ${e instanceof Error ? e.message : String(e)}`
    }
  }
  let patch = ''
  let patchFiles: string[] = []
  try {
    ;({ patch, files: patchFiles } = diffOf(workspace))
  } catch (e) {
    error ??= `diff: ${e instanceof Error ? e.message : String(e)}`
  }
  writeFileSync(join(runDir, `model.patch${suffix}`), patch)
  const summary = summarizeLedger(rows)
  const infra =
    infraFromLedger(rows) ??
    (summary.endReason === 'completed' ? undefined : infraFromStatuses(proxy.statuses(proxyId)))
  const blocked = infra ? undefined : blockedReasons(rows)
  const toolNames: Record<string, number> = {}
  for (const call of summary.calls) toolNames[call.name] = (toolNames[call.name] ?? 0) + 1
  const result: RunResult = {
    runId,
    proxyId,
    instanceId: instance.instance_id,
    endReason: summary.endReason !== 'none' ? summary.endReason : endReason,
    timedOut,
    capped,
    ...(infra
      ? { infraFailed: { reason: infra.reason, ...(infra.status ? { status: infra.status } : {}) } }
      : {}),
    ...(blocked ? { blocked } : {}),
    ...(error ? { error } : {}),
    patchChars: patch.length,
    patchFiles,
    answer: summary.answer.slice(0, 4000),
    toolCalls: summary.calls.length,
    toolNames,
    webCalls: webCalls(summary.calls),
    compactions: summary.compactions,
    ms,
    usage: usageCost(readJsonl<UsageRow>(input.usageLog), new Set([proxyId]), cfg.prices),
  }
  writeFileSync(
    join(runDir, `transcript${suffix}.json`),
    `${JSON.stringify({ prompt, texts: summary.texts, calls: summary.calls }, null, 1)}\n`,
  )
  writeFileSync(join(runDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  return result
}

/** Runs the infrastructure ended (gateway failure, host error, verifier block) are redone once. */
export const infraReason = (r: RunResult): string | undefined =>
  r.infraFailed
    ? `infra: ${r.infraFailed.reason}`
    : r.blocked
      ? `blocked: ${r.blocked.join(',')}`
      : r.error !== undefined && r.endReason !== 'completed'
        ? `host error: ${r.error.slice(0, 200)}`
        : undefined

/** predictions.jsonl from every result.json in the output folder (latest attempt's patch). */
export function writePredictions(out: string): number {
  const lines: string[] = []
  for (const name of readdirSync(out).sort()) {
    const file = join(out, name, 'result.json')
    if (!existsSync(file)) continue
    const r = JSON.parse(readFileSync(file, 'utf8')) as RunResult
    const suffix = r.proxyId === r.runId ? '' : r.proxyId.slice(r.runId.length)
    const patch = readFileSync(join(out, name, `model.patch${suffix}`), 'utf8')
    lines.push(
      JSON.stringify({ instance_id: r.instanceId, model_name_or_path: MODEL_NAME, model_patch: patch }),
    )
  }
  writeFileSync(join(out, 'predictions.jsonl'), lines.length ? `${lines.join('\n')}\n` : '')
  return lines.length
}

// ------------------------------------------------------------------ CLI

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      instances: { type: 'string' },
      mirrors: { type: 'string' },
      out: { type: 'string' },
      ids: { type: 'string' },
      shard: { type: 'string' },
      'budget-usd': { type: 'string', default: '8' },
      'timeout-ms': { type: 'string', default: '1800000' },
      'max-requests': { type: 'string', default: '150' },
      'predictions-only': { type: 'boolean', default: false },
    },
  })
  if (!values.out) throw new Error('--out is required')
  const out = resolve(values.out)
  if (values['predictions-only']) {
    console.error(`predictions: ${writePredictions(out)}`)
    return
  }
  if (!values.config || !values.instances || !values.mirrors)
    throw new Error('--config, --instances and --mirrors are required')
  const cfgText = readFileSync(values.config, 'utf8')
  const cfg = JSON.parse(cfgText) as RunConfig
  const key = process.env[cfg.keyEnv]?.trim()
  if (!key) throw new Error(`environment variable ${cfg.keyEnv} (run config keyEnv) is not set`)
  // The agent's shell inherits this process's environment: keep only the host's own secret variable.
  for (const name of Object.keys(process.env)) if (name.startsWith('RSI_EVAL_')) delete process.env[name]
  const instancesText = readFileSync(values.instances, 'utf8')
  let instances = readJsonl<Instance>(resolve(values.instances))
  if (values.ids) {
    const wanted = values.ids.split(',')
    instances = instances.filter((i) => wanted.includes(i.instance_id))
  }
  instances = shardOf(instances, values.shard)
  mkdirSync(out, { recursive: true })
  const shardTag = values.shard ? values.shard.replace('/', 'of') : 'all'
  const usageLog = join(out, `usage-${shardTag}.jsonl`)
  writeFileSync(
    join(out, `run-manifest-${shardTag}.json`),
    `${JSON.stringify(
      {
        startedAt: new Date().toISOString(),
        codeCommit: codeCommit(),
        configSha256: sha256(cfgText),
        instancesSha256: sha256(instancesText),
        promptSha256: sha256(PROMPT),
        preset: 'standard',
        permission: 'full-access',
        unattended: true,
        model: cfg.model,
        prices: cfg.prices,
        pricesAssumed: cfg.pricesAssumed ?? null,
        ids: instances.map((i) => i.instance_id),
      },
      null,
      2,
    )}\n`,
  )

  const budget = Number(values['budget-usd'])
  const { startUsageProxy } = await import('../rsi-eval/usage-proxy.js')
  const proxy = await startUsageProxy({
    upstream: cfg.upstream,
    port: cfg.proxyPort,
    logFile: usageLog,
    redact: [key],
  })
  process.env[SECRET_ENV] = key
  try {
    for (const instance of instances) {
      const rows = allUsage(out)
      const spent = usageCost(rows, new Set(rows.map((r) => r.runId)), cfg.prices).costUsd
      if (spent >= budget) {
        console.error(`STOPPED: $${spent.toFixed(2)} spent in ${out}, the budget is $${budget}`)
        process.exitCode = 4
        break
      }
      const runId = runIdOf(instance.instance_id)
      const resultFile = join(out, runId, 'result.json')
      const previous = existsSync(resultFile)
        ? (JSON.parse(readFileSync(resultFile, 'utf8')) as RunResult)
        : undefined
      if (previous && !(infraReason(previous) && previous.proxyId === runId)) {
        console.error(`skipped ${runId} (done)`)
        continue
      }
      if (previous)
        writeFileSync(join(out, runId, 'result~a0.json'), `${JSON.stringify(previous, null, 2)}\n`)
      const result = await runOne({
        instance,
        attempt: previous ? 1 : 0,
        cfg,
        mirrors: resolve(values.mirrors),
        out,
        proxy,
        usageLog,
        timeoutMs: Number(values['timeout-ms']),
        maxRequests: Number(values['max-requests']),
      })
      const flag = infraReason(result) ? ` ${infraReason(result)}` : ''
      console.error(
        `ran ${runId} end=${result.endReason}${result.timedOut ? ' TIMEOUT' : ''}${result.capped ? ' CAPPED' : ''}${flag} patch=${result.patchChars}c/${result.patchFiles.length}f web=${result.webCalls.length} tools=${result.toolCalls} reqs=${result.usage.requests} $${result.usage.costUsd.toFixed(4)} ${Math.round(result.ms / 1000)}s`,
      )
    }
  } finally {
    delete process.env[SECRET_ENV]
    await proxy.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
