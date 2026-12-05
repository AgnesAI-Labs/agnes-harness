// Runner for the #29 SuperAgent eval, AppWorld leg: one unattended AGH turn per AppWorld task, k=1.
//
// COST WARNING: every task is a full unattended agent turn on a real model.
//
// AGH is driven exactly as tools/swebench-eval/run.ts drives it (same helpers, imported from there):
// `bootLocal --standalone`, preset `standard`, permission `full-access`, unattended, the run config's model
// behind the usage proxy (tools/rsi-eval/usage-proxy.ts) at /run/<runId>/, subprocesses on a dead HTTP proxy.
// Two differences, both for AppWorld:
//   - The web tools are taken away with the session's own tool filter (session.setToolFilter deny
//     web_fetch, web_search), before the prompt is sent. The SWE-bench smoke showed web_fetch leaking
//     upstream answers; nothing else in the preset changes.
//   - The working directory is an empty folder holding `aw-exec`, a small CLI that sends Python code to
//     the task's world (world_server.py: `AppWorld(task_id, experiment_name).execute(code)` behind
//     POST /execute on 127.0.0.1) and prints the output. That is the agent's only way into AppWorld.
//
// The world saves its state after every execute into $APPWORLD_ROOT/experiments/outputs/<experiment>/,
// where the official evaluator (`appworld evaluate`, see score.sh) reads it. Tool calls that reach for
// AppWorld's files or other endpoints (ground truth, data, outputs) are listed per run (suspectCalls).
//
// Usage, from the repository root (after install and the native builds, see AGENTS.md):
//
//   export RSI_EVAL_API_KEY=...       # the variable the run config names as keyEnv
//   node tools/toolchain/run.mjs exec tsx tools/appworld-eval/run.ts --config <run-config.json> \
//     --tasks tools/appworld-eval/selection/tasks.txt --appworld-root <root> --python <appworld venv python> \
//     --experiment <name> --out <dir> [--ids a,b] [--shard i/n] [--world-port 4790] [--budget-usd 3]

import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { LedgerRow } from '../rsi-eval/agh/run-agh.js'
import { blockedReasons } from '../rsi-eval/blocked.js'
import { infraFromLedger, infraFromStatuses } from '../rsi-eval/infra.js'
import type { UsageRow } from '../rsi-eval/types.js'
import {
  allUsage,
  infraReason,
  NETWORK_ENV,
  profileDocument,
  type RunConfig,
  readJsonl,
  type RunResult as SweRunResult,
  shardOf,
  summarizeLedger,
  type ToolCallSummary,
  usageCost,
  webCalls,
} from '../swebench-eval/run.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', '..', 'packages', 'cli')
const PROFILE = 'local-dev'
/** The host reads the model key from this variable (profileDocument's credentialRef), as in swebench-eval. */
const SECRET_ENV = 'AGNES_SECRET_SWEBENCH_EVAL_KEY'
export const WEB_TOOLS = ['web_fetch', 'web_search']

/** The fixed prompt. Placeholders are filled from the task card world_server.py writes. */
export const PROMPT = `You are an AI assistant working for your supervisor, {first_name} {last_name} (email {email}, phone {phone_number}). Do the task below for them in AppWorld, a simulated world of everyday apps (email, messaging, music, shopping, payments, notes, files and more). The world's current date and time is {datetime}.

<task>
{instruction}
</task>

You act in the world only through \`./aw-exec\` in the current directory. It runs Python code in the world's persistent Python session and prints the output; variables persist between calls. Example:

./aw-exec <<'EOF'
print(apis.api_docs.show_app_descriptions())
EOF

How to work:
- Look the APIs up before using them: apis.api_docs.show_app_descriptions(), apis.api_docs.show_api_descriptions(app_name='...') and apis.api_docs.show_api_doc(app_name='...', api_name='...'). Call an API as apis.<app_name>.<api_name>(...).
- Your supervisor's account passwords are in apis.supervisor.show_account_passwords(). Most apps need a login first; pass the access token it returns to later calls.
- Paginated APIs return one page at a time: read every page you need. Look things up instead of guessing.
- Do only what the task asks; do not change anything else in the world.
- When the task is done, call apis.supervisor.complete_task() once. If the task asks a question, pass only the answer (a number, name or short text, not a sentence): apis.supervisor.complete_task(answer=...).
- Work only through ./aw-exec. Do not read or search files outside the current directory, and do not reach AppWorld any other way.

When you have called complete_task, stop.`

/**
 * Tool-call arguments that point at AppWorld's own files, package or endpoint instead of ./aw-exec: the
 * AppWorld root (data/tasks/<id>/ground_truth holds the answers in plain text), the installed package,
 * the world's port. The agent's shell can read the whole disk, so this is audited, not prevented.
 */
const SUSPECT =
  /ground_truth|answer\.json|\.appworld\b|APPWORLD_ROOT|experiments\/outputs|site-packages\/appworld|(?:import|from)\s+appworld|127\.0\.0\.1:\d+|localhost:\d+/i

export const suspectCalls = (calls: ToolCallSummary[], root: string) =>
  calls
    .filter((c) => {
      const args = JSON.stringify(c.args)
      return SUSPECT.test(args) || args.includes(root)
    })
    .map((c) => ({ name: c.name, args: JSON.stringify(c.args).slice(0, 300) }))

export type TaskCard = {
  task_id: string
  instruction: string
  supervisor: { first_name: string; last_name: string; email: string; phone_number: string }
  datetime: string
}

export const buildPrompt = (card: TaskCard): string => {
  const fill: Record<string, string> = {
    ...card.supervisor,
    datetime: card.datetime,
    instruction: card.instruction.trim(),
  }
  return PROMPT.replace(/\{(\w+)\}/g, (all, name: string) => fill[name] ?? all)
}

export const runIdOf = (taskId: string): string => taskId.replace(/[^A-Za-z0-9_-]/g, '_')

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type RunResult = Omit<SweRunResult, 'instanceId' | 'patchChars' | 'patchFiles'> & {
  taskId: string
  experiment: string
  toolFilter?: { deny?: string[] }
  awExecCalls: number
  suspectCalls: ReturnType<typeof suspectCalls>
}

// ------------------------------------------------------------------ world server

type World = { child: ChildProcess; card: TaskCard; url: string }

async function startWorld(input: {
  python: string
  root: string
  taskId: string
  experiment: string
  port: number
  runDir: string
}): Promise<World> {
  const ready = join(input.runDir, 'world.json')
  rmSync(ready, { force: true })
  const log = openSync(join(input.runDir, 'world.log'), 'a')
  const child = spawn(
    input.python,
    [
      join(HERE, 'world_server.py'),
      '--task-id',
      input.taskId,
      '--experiment',
      input.experiment,
      '--port',
      String(input.port),
      '--ready',
      ready,
    ],
    {
      cwd: input.root,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', APPWORLD_ROOT: input.root },
      stdio: ['ignore', log, log],
    },
  )
  let exited: number | null = null
  child.on('exit', (code) => {
    exited = code ?? -1
  })
  for (let waited = 0; waited < 180_000; waited += 250) {
    if (existsSync(ready)) {
      const card = JSON.parse(readFileSync(ready, 'utf8')) as TaskCard
      return { child, card, url: `http://127.0.0.1:${input.port}` }
    }
    if (exited !== null) throw new Error(`world server exited ${exited} (see world.log)`)
    await sleep(250)
  }
  child.kill('SIGTERM')
  throw new Error('world server not ready after 180 s (see world.log)')
}

async function stopWorld(world: World): Promise<void> {
  if (world.child.exitCode !== null) return
  const done = new Promise((r) => world.child.once('exit', r))
  world.child.kill('SIGTERM')
  await Promise.race([done, sleep(15_000)])
  if (world.child.exitCode === null) world.child.kill('SIGKILL')
}

// ------------------------------------------------------------------ one run

type Proxy = Awaited<ReturnType<typeof import('../rsi-eval/usage-proxy.js').startUsageProxy>>

type SdkSession = {
  id: string
  setModel(input: { slot: 'primary'; route: string; model: string }): Promise<unknown>
  setToolFilter(filter: { deny?: string[] }): Promise<{ filter: { deny?: string[] } }>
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

/** Denies the web tools the session has; a name the session lacks would refuse the whole call. */
async function denyWebTools(session: SdkSession): Promise<{ deny?: string[] }> {
  let deny = [...WEB_TOOLS]
  for (let i = 0; i < 2; i += 1) {
    try {
      return (await session.setToolFilter({ deny })).filter
    } catch (error) {
      const names = (error as { data?: { names?: unknown } }).data?.names
      if (!Array.isArray(names)) throw error
      deny = deny.filter((n) => !names.includes(n))
      if (deny.length === 0) return {}
    }
  }
  throw new Error('could not apply the web tool filter')
}

async function runOne(input: {
  taskId: string
  attempt: number
  cfg: RunConfig
  out: string
  proxy: Proxy
  usageLog: string
  timeoutMs: number
  maxRequests: number
  python: string
  root: string
  experiment: string
  worldPort: number
}): Promise<RunResult> {
  const { cfg, proxy } = input
  const runId = runIdOf(input.taskId)
  const proxyId = input.attempt === 0 ? runId : `${runId}~a${input.attempt}`
  const suffix = input.attempt === 0 ? '' : `~a${input.attempt}`
  const runDir = join(input.out, runId)
  mkdirSync(runDir, { recursive: true })
  const home = join(runDir, `home${suffix}`)
  const workspace = join(runDir, `work${suffix}`)
  mkdirSync(workspace, { recursive: true })

  const started = Date.now()
  let timedOut = false
  let capped = false
  let endReason = 'none'
  let error: string | undefined
  let rows: LedgerRow[] = []
  let toolFilter: { deny?: string[] } | undefined
  let prompt = ''

  // A new world each attempt: AppWorld resets the task's outputs when it opens the world.
  const world = await startWorld({
    python: input.python,
    root: input.root,
    taskId: input.taskId,
    experiment: input.experiment,
    port: input.worldPort,
    runDir,
  })
  // The agent's shell gets only a fixed floor of variables (PATH, HOME, ...), not this process's
  // environment, so the world's URL is written into the agent's copy of aw-exec.
  const awExec = readFileSync(join(HERE, 'aw-exec'), 'utf8').replace('__AW_EXEC_URL__', world.url)
  writeFileSync(join(workspace, 'aw-exec'), awExec)
  chmodSync(join(workspace, 'aw-exec'), 0o755)
  prompt = buildPrompt(world.card)
  writeFileSync(join(runDir, 'prompt.txt'), prompt)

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
      toolFilter = await denyWebTools(session)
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
    await stopWorld(world)
  }
  const ms = Date.now() - started
  if (sessionId) {
    try {
      rows = readLedger(prepared.data, sessionId)
    } catch (e) {
      error ??= `ledger: ${e instanceof Error ? e.message : String(e)}`
    }
  }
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
    taskId: input.taskId,
    experiment: input.experiment,
    endReason: summary.endReason !== 'none' ? summary.endReason : endReason,
    timedOut,
    capped,
    ...(infra
      ? { infraFailed: { reason: infra.reason, ...(infra.status ? { status: infra.status } : {}) } }
      : {}),
    ...(blocked ? { blocked } : {}),
    ...(error ? { error } : {}),
    ...(toolFilter ? { toolFilter } : {}),
    answer: summary.answer.slice(0, 4000),
    toolCalls: summary.calls.length,
    toolNames,
    awExecCalls: summary.calls.filter((c) => JSON.stringify(c.args).includes('aw-exec')).length,
    webCalls: webCalls(summary.calls),
    suspectCalls: suspectCalls(summary.calls, input.root),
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

// ------------------------------------------------------------------ CLI

function codeCommit(): string {
  const file = join(process.cwd(), 'EVAL-COMMIT')
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  try {
    return readFileSync(join(process.cwd(), '.git', 'HEAD'), 'utf8').trim()
  } catch {
    return 'unknown'
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      tasks: { type: 'string' },
      'appworld-root': { type: 'string' },
      python: { type: 'string' },
      experiment: { type: 'string' },
      out: { type: 'string' },
      ids: { type: 'string' },
      shard: { type: 'string' },
      'world-port': { type: 'string', default: '4790' },
      'budget-usd': { type: 'string', default: '3' },
      'timeout-ms': { type: 'string', default: '1800000' },
      'max-requests': { type: 'string', default: '150' },
    },
  })
  for (const k of ['config', 'tasks', 'appworld-root', 'python', 'experiment', 'out'] as const)
    if (!values[k]) throw new Error(`--${k} is required`)
  const out = resolve(values.out as string)
  const root = resolve(values['appworld-root'] as string)
  const cfgText = readFileSync(values.config as string, 'utf8')
  const cfg = JSON.parse(cfgText) as RunConfig
  const key = process.env[cfg.keyEnv]?.trim()
  if (!key) throw new Error(`environment variable ${cfg.keyEnv} (run config keyEnv) is not set`)
  // The agent's shell inherits this process's environment: keep only the host's own secret variable.
  for (const name of Object.keys(process.env)) if (name.startsWith('RSI_EVAL_')) delete process.env[name]
  delete process.env.APPWORLD_ROOT
  const tasksText = readFileSync(values.tasks as string, 'utf8')
  let tasks = tasksText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (values.ids) {
    const wanted = values.ids.split(',')
    tasks = tasks.filter((t) => wanted.includes(t))
  }
  tasks = shardOf(tasks, values.shard)
  mkdirSync(out, { recursive: true })
  const shardTag = values.shard ? values.shard.replace('/', 'of') : 'all'
  const usageLog = join(out, `usage-${shardTag}.jsonl`)
  writeFileSync(
    join(out, `run-manifest-${shardTag}-${Date.now()}.json`),
    `${JSON.stringify(
      {
        startedAt: new Date().toISOString(),
        codeCommit: codeCommit(),
        configSha256: sha256(cfgText),
        tasksSha256: sha256(tasksText),
        promptSha256: sha256(PROMPT),
        preset: 'standard',
        permission: 'full-access',
        unattended: true,
        toolFilterDeny: WEB_TOOLS,
        model: cfg.model,
        prices: cfg.prices,
        pricesAssumed: cfg.pricesAssumed ?? null,
        experiment: values.experiment,
        ids: tasks,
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
    for (const taskId of tasks) {
      const rows = allUsage(out)
      const spent = usageCost(rows, new Set(rows.map((r) => r.runId)), cfg.prices).costUsd
      if (spent >= budget) {
        console.error(`STOPPED: $${spent.toFixed(2)} spent in ${out}, the budget is $${budget}`)
        process.exitCode = 4
        break
      }
      const runId = runIdOf(taskId)
      const resultFile = join(out, runId, 'result.json')
      const previous = existsSync(resultFile)
        ? (JSON.parse(readFileSync(resultFile, 'utf8')) as RunResult)
        : undefined
      if (previous && !(infraReason(previous as never) && previous.proxyId === runId)) {
        console.error(`skipped ${runId} (done)`)
        continue
      }
      if (previous)
        writeFileSync(join(out, runId, 'result~a0.json'), `${JSON.stringify(previous, null, 2)}\n`)
      let result: RunResult
      try {
        result = await runOne({
          taskId,
          attempt: previous ? 1 : 0,
          cfg,
          out,
          proxy,
          usageLog,
          timeoutMs: Number(values['timeout-ms']),
          maxRequests: Number(values['max-requests']),
          python: values.python as string,
          root,
          experiment: values.experiment as string,
          worldPort: Number(values['world-port']),
        })
      } catch (e) {
        console.error(`world failed for ${runId}: ${e instanceof Error ? e.message : String(e)}`)
        process.exitCode = 5
        break
      }
      const flag = infraReason(result as never) ? ` ${infraReason(result as never)}` : ''
      console.error(
        `ran ${runId} end=${result.endReason}${result.timedOut ? ' TIMEOUT' : ''}${result.capped ? ' CAPPED' : ''}${flag} aw=${result.awExecCalls} web=${result.webCalls.length} suspect=${result.suspectCalls.length} tools=${result.toolCalls} reqs=${result.usage.requests} $${result.usage.costUsd.toFixed(4)} ${Math.round(result.ms / 1000)}s`,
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
