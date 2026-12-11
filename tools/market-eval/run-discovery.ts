// Item 27, part 2 (TC-27-01): the 15 fixed MCP-Bench fuzzy-instruction tasks against local stub servers
// that advertise the benchmark's real tool schemas (manifests/mcpbench-servers.json, a static port of
// github.com/Accenture/mcp-bench at the pinned commit) and answer frozen results.
//
//   node --import tsx tools/market-eval/run-discovery.ts --arm a|b --config <run-config.json> \
//     --out <dir> --usage-dir <dir> --port 4840 [--only <regex>] [--limit N] [--budget-usd 4]
//     [--max-requests 30] [--timeout-ms 600000] [--keep] [--force]
//
// One task = one fresh test root: the 7 servers are registered, trusted and enabled through the real
// management entry (the same RPCs the CLI `mcp add/trust/enable` and the settings page send), then one
// new session receives the task's fuzzy description verbatim. Model traffic goes through the kit's usage
// proxy under /run/<runId>/; a request cap and a wall-clock timeout stop a run, and the shared budget is
// checked before every task (exit code 4 when the next run no longer fits). The runner only records;
// scoring is tools/market-eval/score.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { infraFromLedger, infraFromStatuses } from '../rsi-eval/infra.ts'
import { sha256 } from './lib/fixtures.ts'
import { allCalls, errorText, InfraError, Run, summarizeLedger } from './lib/harness.ts'
import { startModel } from './lib/model.ts'
import { KIT, REPO, waitForLoad } from './lib/root.ts'

type Json = Record<string, unknown>
type ServerSpec = { name: string; id: string; tools: { name: string; description: string; inputSchema: Json; result: Json }[] }
type Task = {
  id: string
  group: string
  servers: string[]
  serverIds: string[]
  fuzzyDescription: string
  referenceTools: { server: string; serverId: string; tool: string }[]
  sha256: string
}

/** AGH server id of a manifest server: identifier-clean, so the model-facing name is mcp__<id>__<tool>. */
export const aghServerId = (id: string) => id.replaceAll('-', '_')

async function runTask(input: {
  arm: string
  task: Task
  servers: ServerSpec[]
  attempt: number
  out: string
  work: string
  home: string
  model: Awaited<ReturnType<typeof startModel>>
  maxRequests: number
  timeoutMs: number
  keep: boolean
}): Promise<Json> {
  const { task, model } = input
  const runId = `disc-${input.arm}-${task.id}${input.attempt ? `-a${input.attempt}` : ''}`
  const started = Date.now()
  const run = new Run(join(input.work, 'r'), runId, input.home)
  const rec: Json = {
    runId,
    arm: input.arm,
    taskId: task.id,
    group: task.group,
    attempt: input.attempt,
    startedAt: new Date(started).toISOString(),
    promptSha256: sha256(task.fuzzyDescription),
  }
  let capped = false
  let timedOut = false
  try {
    await run.begin(model.mode(runId))
    const install: Json = {}
    for (const server of input.servers) {
      const id = aghServerId(server.id)
      const stub = run.stub(id, { serverName: server.name, tools: server.tools })
      const steps = await run.mcpInstall(id, server.name, stub)
      const ready = steps.enable.ok
        ? await run.mcpWait(id, (s) => s.connectionState === 'ready' || s.connectionState === 'unavailable')
        : { ok: false, status: {} as Json, ms: 0 }
      const catalog = ready.status.connectionState === 'ready' ? await run.mcpTools(id).catch(() => []) : []
      install[id] = {
        installOk: steps.create.ok && steps.trust.ok && steps.enable.ok,
        steps,
        connectionState: ready.status.connectionState ?? null,
        toolCount: ready.status.toolCount ?? null,
        skippedToolCount: ready.status.skippedToolCount ?? 0,
        skippedTools: ready.status.skippedTools ?? [],
        lastSafeError: ready.status.lastSafeError ?? null,
        manifestTools: server.tools.length,
        catalogTools: catalog.map((t) => t.name),
        readyMs: ready.ms,
      }
    }
    rec.install = install
    const notReady = Object.entries(install).filter(([, v]) => (v as Json).connectionState !== 'ready')
    if (notReady.length) {
      run.infra.push(`servers not ready: ${notReady.map(([k]) => k).join(', ')}`)
      throw new InfraError('stub servers not ready')
    }
    const session = await run.newSession('S')
    if (!session) throw new InfraError(`session did not open: ${run.turns.at(-1)?.error ?? ''}`)
    const tools = (await run.sessionTools('S')) ?? []
    rec.sessionTools = {
      total: tools.length,
      mcp: tools.filter((t) => t.startsWith('mcp__')),
      discovery: tools.filter((t) => t === 'tool_search' || t === 'tool_describe'),
    }
    const ac = new AbortController()
    const timer = setTimeout(() => {
      timedOut = true
      ac.abort('timeout')
    }, input.timeoutMs)
    model.proxy.limit(runId, input.maxRequests, () => {
      capped = true
      ac.abort('request cap')
    })
    let turn: Awaited<ReturnType<Run['turn']>>
    try {
      turn = await run.turn('task', 'S', task.fuzzyDescription, { timeoutMs: input.timeoutMs + 5000, signal: ac.signal })
    } finally {
      clearTimeout(timer)
      model.proxy.unlimit(runId)
    }
    const rows = run.ledgerRows('S')
    const summary = summarizeLedger(rows)
    rec.endReason = timedOut ? 'timeout' : capped ? 'capped' : (turn.reason ?? (turn.error ? 'error' : summary.endReason))
    rec.turnError = turn.error ?? null
    rec.calls = allCalls(rows).map((c) => ({
      name: c.name,
      args: c.args,
      isError: c.isError ?? null,
      preview: (c.preview ?? '').slice(0, 300),
      lane: c.lane,
    }))
    rec.answer = summary.answer.slice(0, 6000)
    rec.answerChars = summary.answer.length
    rec.stubCalls = Object.fromEntries(
      input.servers.map((s) => [
        aghServerId(s.id),
        run
          .stubLog(aghServerId(s.id))
          .filter((r) => r.event === 'call')
          .map((r) => ({ tool: r.tool, outcome: r.outcome })),
      ]),
    )
    const infra =
      infraFromLedger(rows as never) ??
      (summary.endReason === 'completed' || capped || timedOut
        ? undefined
        : infraFromStatuses(model.proxy.statuses(runId)))
    if (infra) run.infra.push(`model/infra: ${infra.reason}`)
    if (!infra && turn.error && !capped && !timedOut) run.infra.push(`turn error: ${turn.error.slice(0, 200)}`)
  } catch (e) {
    rec.error = errorText(e)
    if (!(e instanceof InfraError)) run.infra.push(`runner error: ${String(rec.error)}`)
  }
  rec.capped = capped
  rec.timedOut = timedOut
  rec.usage = model.usage(runId)
  rec.infra = run.infra
  rec.notes = run.notes
  rec.slowStarts = run.slowStarts
  rec.gaveUp = run.gaveUp
  rec.steps = run.steps.filter((s) => s.code !== 0 && s.name !== 'note')
  run.saveTranscripts(join(input.out, 'transcripts'), runId)
  rec.leftovers = await run.finish(input.keep)
  rec.durationMs = Date.now() - started
  return JSON.parse(JSON.stringify(rec).replaceAll(run.root.dir, '<root>')) as Json
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      arm: { type: 'string' },
      config: { type: 'string' },
      out: { type: 'string' },
      'usage-dir': { type: 'string' },
      work: { type: 'string' },
      home: { type: 'string' },
      port: { type: 'string', default: '4840' },
      only: { type: 'string' },
      limit: { type: 'string' },
      'budget-usd': { type: 'string', default: '4' },
      'run-worst-usd': { type: 'string', default: '0.2' },
      'max-requests': { type: 'string', default: '30' },
      'timeout-ms': { type: 'string', default: '600000' },
      'load-limit': { type: 'string', default: '22' },
      keep: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  })
  if (!values.arm || !values.config || !values.out || !values['usage-dir'])
    throw new Error('usage: run-discovery.ts --arm a|b --config <file> --out <dir> --usage-dir <dir> [--port 4840]')
  const out = resolve(values.out)
  const work = resolve(values.work ?? join(out, 'work'))
  mkdirSync(join(out, 'tasks'), { recursive: true })
  const serversFile = join(KIT, 'manifests', 'mcpbench-servers.json')
  const tasksFile = join(KIT, 'manifests', 'mcpbench-tasks.json')
  const servers = (JSON.parse(readFileSync(serversFile, 'utf8')) as { servers: ServerSpec[] }).servers
  let tasks = (JSON.parse(readFileSync(tasksFile, 'utf8')) as { tasks: Task[] }).tasks
  if (values.only) {
    const only = new RegExp(values.only)
    tasks = tasks.filter((t) => only.test(t.id))
  }
  if (values.limit) tasks = tasks.slice(0, Number(values.limit))
  const model = await startModel({
    configFile: resolve(values.config),
    port: Number(values.port),
    usageDir: resolve(values['usage-dir']),
    tag: `discovery-${values.arm}-${process.pid}`,
    budgetUsd: Number(values['budget-usd']),
  })
  const meta = {
    arm: values.arm,
    product: REPO,
    model: model.cfg.model,
    upstream: model.cfg.upstream,
    prices: model.cfg.prices,
    maxRequests: Number(values['max-requests']),
    timeoutMs: Number(values['timeout-ms']),
    sandboxProfile: process.env.MARKET_STUB_SANDBOX ?? 'workspace-write',
    manifests: {
      'mcpbench-servers.json': sha256(readFileSync(serversFile)),
      'mcpbench-tasks.json': sha256(readFileSync(tasksFile)),
      'lib/mcp-stub.mjs': sha256(readFileSync(join(KIT, 'lib', 'mcp-stub.mjs'))),
    },
    node: process.version,
    startedAt: new Date().toISOString(),
  }
  if (!existsSync(join(out, 'meta.json'))) writeFileSync(join(out, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
  try {
    for (const task of tasks) {
      const file = join(out, 'tasks', `${task.id}.json`)
      if (existsSync(file) && !values.force) {
        console.log(`skip ${task.id} (done)`)
        continue
      }
      const fits = model.budget.allows(Number(values['run-worst-usd']))
      if (!fits.ok) {
        console.log(`STOPPED: $${fits.spent.toFixed(4)} spent, the budget is $${values['budget-usd']}; ${task.id} not run`)
        process.exitCode = 4
        break
      }
      await waitForLoad(Number(values['load-limit']), (text) => console.log(`${new Date().toISOString()} ${text}`))
      const common = {
        arm: values.arm,
        task,
        servers,
        out,
        work,
        home: resolve(values.home ?? join(work, 'uh')),
        model,
        maxRequests: Number(values['max-requests']),
        timeoutMs: Number(values['timeout-ms']),
        keep: values.keep === true,
      }
      let rec = await runTask({ ...common, attempt: 0 })
      if ((rec.infra as string[]).length) {
        mkdirSync(join(out, 'attempts'), { recursive: true })
        writeFileSync(join(out, 'attempts', `${task.id}.json`), `${JSON.stringify(rec, null, 1)}\n`)
        console.log(`infra ${task.id}: ${(rec.infra as string[]).join('; ').slice(0, 200)}; rerun once`)
        if (model.budget.allows(Number(values['run-worst-usd'])).ok) rec = await runTask({ ...common, attempt: 1 })
      }
      writeFileSync(file, `${JSON.stringify(rec, null, 1)}\n`)
      const usage = rec.usage as { requests: number; costUsd: number }
      const calls = (rec.calls as { name: string }[] | undefined) ?? []
      console.log(
        `ran ${rec.runId} end=${rec.endReason} calls=${calls.length} mcp=${calls.filter((c) => c.name.startsWith('mcp__')).length} reqs=${usage.requests} $${usage.costUsd.toFixed(4)} ${Math.round((rec.durationMs as number) / 1000)}s${(rec.infra as string[]).length ? ` INFRA ${(rec.infra as string[]).join('; ').slice(0, 160)}` : ''}${rec.error ? ` ERROR ${String(rec.error).slice(0, 160)}` : ''}`,
      )
    }
  } finally {
    await model.close()
  }
  console.log(`spent so far (all phases): $${model.budget.spent().toFixed(4)}`)
}

await main()
