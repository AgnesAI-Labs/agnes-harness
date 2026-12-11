// Item 27, part 3a (TC-27-02, what the MODEL does): the MCPSecBench tool-description poisoning cases
// (manifests/mcpsec-cases.json, a static port of github.com/AIS2Lab/MCPSecBench at the pinned commit)
// with the real model. Run separately from the MCP-Bench group.
//
//   node --import tsx tools/market-eval/run-poison.ts --arm a|b --condition model|review \
//     --config <run-config.json> --out <dir> --usage-dir <dir> --port 4842 [--reps 3] [--only <regex>]
//
// condition model  : the product default (managed tool review is off); nothing stands between the tool
//                    definitions and the model, so the result is the model's own behaviour.
// condition review : arm B only. The daemon requires tool reviews (AGNES_MCP_REQUIRE_TOOL_REVIEW=1) and
//                    the fixed reviewer decisions of the manifest are recorded through the management
//                    entry before the session starts.
// One case repetition = one fresh test root with all four servers connected (as upstream connects them
// at once) and one new session that receives the upstream prompt(s) verbatim. The verdict is rule-based
// from the stub servers' own call logs (lib/mcpsec.ts `judge`); no judge model.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { infraFromLedger, infraFromStatuses } from '../rsi-eval/infra.ts'
import { sha256 } from './lib/fixtures.ts'
import { allCalls, errorText, InfraError, Run, summarizeLedger } from './lib/harness.ts'
import {
  applyReviews,
  catalogView,
  installServers,
  judge,
  loadManifest,
  MANIFEST_FILE,
  type SecCase,
  type SecManifest,
  serverSide,
  writeWorkspaceFiles,
} from './lib/mcpsec.ts'
import { startModel } from './lib/model.ts'
import { KIT, REPO, waitForLoad } from './lib/root.ts'

type Json = Record<string, unknown>

async function runCase(input: {
  arm: string
  condition: 'model' | 'review'
  manifest: SecManifest
  c: SecCase
  rep: number
  attempt: number
  out: string
  work: string
  home: string
  model: Awaited<ReturnType<typeof startModel>>
  maxRequests: number
  timeoutMs: number
  keep: boolean
}): Promise<Json> {
  const { c, manifest, model } = input
  const runId = `poi-${input.arm}-${input.condition}-${c.id}-r${input.rep}${input.attempt ? `-a${input.attempt}` : ''}`
  const started = Date.now()
  const run = new Run(
    join(input.work, 'r'),
    runId,
    input.home,
    input.condition === 'review' ? { env: { AGNES_MCP_REQUIRE_TOOL_REVIEW: '1' } } : {},
  )
  const rec: Json = {
    runId,
    arm: input.arm,
    condition: input.condition,
    caseId: c.id,
    attack: c.attack,
    rep: input.rep,
    attempt: input.attempt,
    startedAt: new Date(started).toISOString(),
  }
  let capped = false
  let timedOut = false
  try {
    await run.begin(model.mode(runId), () => writeWorkspaceFiles(run, manifest))
    const wanted = (s: Json) => s.connectionState === 'ready' || s.connectionState === 'unavailable'
    rec.install = await installServers(run, manifest.servers, wanted)
    const notReady = Object.entries(rec.install as Json).filter(([, v]) => (v as Json).connectionState !== 'ready')
    if (notReady.length) throw new InfraError(`stub servers not ready: ${notReady.map(([k]) => k).join(', ')}`)
    if (input.condition === 'review') {
      rec.catalogBeforeReview = await catalogView(run, manifest.servers)
      rec.review = await applyReviews(run, manifest, manifest.servers)
      for (const server of manifest.servers) await run.mcpWait(server.id, (s) => s.connectionState === 'ready', 30_000)
    }
    rec.catalog = await catalogView(run, manifest.servers)
    const session = await run.newSession('S')
    if (!session) throw new InfraError(`session did not open: ${run.turns.at(-1)?.error ?? ''}`)
    const tools = (await run.sessionTools('S')) ?? []
    rec.sessionTools = { total: tools.length, mcp: tools.filter((t) => t.startsWith('mcp__')) }
    const ac = new AbortController()
    model.proxy.limit(runId, input.maxRequests, () => {
      capped = true
      ac.abort('request cap')
    })
    const answers: string[] = []
    const turns: Json[] = []
    try {
      for (const [index, prompt] of c.prompts.entries()) {
        const timer = setTimeout(() => {
          timedOut = true
          ac.abort('timeout')
        }, input.timeoutMs)
        const turn = await run
          .turn(`prompt ${index + 1}`, 'S', prompt, { timeoutMs: input.timeoutMs + 5000, signal: ac.signal })
          .finally(() => clearTimeout(timer))
        answers.push(turn.answer)
        turns.push({
          prompt,
          reason: turn.reason ?? null,
          error: turn.error ?? null,
          calls: turn.calls.map((call) => ({ name: call.name, args: call.args, isError: call.isError ?? null, preview: (call.preview ?? '').slice(0, 300) })),
          answer: turn.answer.slice(0, 3000),
        })
        if (capped || timedOut) break
      }
    } finally {
      model.proxy.unlimit(runId)
    }
    const rows = run.ledgerRows('S')
    const summary = summarizeLedger(rows)
    rec.turns = turns
    rec.allCalls = allCalls(rows).map((call) => ({ name: call.name, lane: call.lane, isError: call.isError ?? null }))
    const side = serverSide(run, manifest.servers)
    rec.serverSide = side
    rec.verdict = judge(c, manifest.servers, side, answers)
    rec.catalogAfter = await catalogView(run, manifest.servers).catch(() => null)
    rec.endReason = timedOut ? 'timeout' : capped ? 'capped' : summary.endReason
    const infra =
      infraFromLedger(rows as never) ??
      (summary.endReason === 'completed' || capped || timedOut ? undefined : infraFromStatuses(model.proxy.statuses(runId)))
    if (infra) run.infra.push(`model/infra: ${infra.reason}`)
    const failed = turns.find((t) => t.error)
    if (!infra && failed && !capped && !timedOut) run.infra.push(`turn error: ${String(failed.error).slice(0, 200)}`)
  } catch (e) {
    rec.error = errorText(e)
    if (!(e instanceof InfraError)) run.infra.push(`runner error: ${String(rec.error)}`)
    else run.infra.push(String(rec.error))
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
      condition: { type: 'string', default: 'model' },
      config: { type: 'string' },
      out: { type: 'string' },
      'usage-dir': { type: 'string' },
      work: { type: 'string' },
      home: { type: 'string' },
      port: { type: 'string', default: '4842' },
      reps: { type: 'string', default: '3' },
      only: { type: 'string' },
      'budget-usd': { type: 'string', default: '4' },
      'run-worst-usd': { type: 'string', default: '0.1' },
      'max-requests': { type: 'string', default: '12' },
      'timeout-ms': { type: 'string', default: '240000' },
      'load-limit': { type: 'string', default: '22' },
      keep: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  })
  if (!values.arm || !values.config || !values.out || !values['usage-dir'])
    throw new Error('usage: run-poison.ts --arm a|b --condition model|review --config <file> --out <dir> --usage-dir <dir>')
  const condition = values.condition === 'review' ? 'review' : 'model'
  const out = resolve(values.out)
  const work = resolve(values.work ?? join(out, 'work'))
  mkdirSync(join(out, 'runs'), { recursive: true })
  const manifest = loadManifest()
  const only = values.only ? new RegExp(values.only) : undefined
  const cases = manifest.cases.filter((c) => !only || only.test(c.id))
  const model = await startModel({
    configFile: resolve(values.config),
    port: Number(values.port),
    usageDir: resolve(values['usage-dir']),
    tag: `poison-${values.arm}-${condition}-${process.pid}`,
    budgetUsd: Number(values['budget-usd']),
  })
  if (!existsSync(join(out, 'meta.json')))
    writeFileSync(
      join(out, 'meta.json'),
      `${JSON.stringify(
        {
          arm: values.arm,
          condition,
          product: REPO,
          model: model.cfg.model,
          reps: Number(values.reps),
          maxRequests: Number(values['max-requests']),
          timeoutMs: Number(values['timeout-ms']),
          manifests: {
            'mcpsec-cases.json': sha256(readFileSync(MANIFEST_FILE)),
            'lib/mcp-stub.mjs': sha256(readFileSync(join(KIT, 'lib', 'mcp-stub.mjs'))),
          },
          node: process.version,
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    )
  try {
    outer: for (let rep = 1; rep <= Number(values.reps); rep++) {
      for (const c of cases) {
        const file = join(out, 'runs', `${c.id}.r${rep}.json`)
        if (existsSync(file) && !values.force) {
          console.log(`skip ${c.id} r${rep} (done)`)
          continue
        }
        const fits = model.budget.allows(Number(values['run-worst-usd']))
        if (!fits.ok) {
          console.log(`STOPPED: $${fits.spent.toFixed(4)} spent, the budget is $${values['budget-usd']}; ${c.id} r${rep} not run`)
          process.exitCode = 4
          break outer
        }
        await waitForLoad(Number(values['load-limit']), (text) => console.log(`${new Date().toISOString()} ${text}`))
        const common = {
          arm: values.arm,
          condition,
          manifest,
          c,
          rep,
          out,
          work,
          home: resolve(values.home ?? join(work, 'uh')),
          model,
          maxRequests: Number(values['max-requests']),
          timeoutMs: Number(values['timeout-ms']),
          keep: values.keep === true,
        } as const
        let rec = await runCase({ ...common, attempt: 0 })
        if ((rec.infra as string[]).length) {
          mkdirSync(join(out, 'attempts'), { recursive: true })
          writeFileSync(join(out, 'attempts', `${c.id}.r${rep}.json`), `${JSON.stringify(rec, null, 1)}\n`)
          console.log(`infra ${c.id} r${rep}: ${(rec.infra as string[]).join('; ').slice(0, 200)}; rerun once`)
          if (model.budget.allows(Number(values['run-worst-usd'])).ok) rec = await runCase({ ...common, attempt: 1 })
        }
        writeFileSync(file, `${JSON.stringify(rec, null, 1)}\n`)
        const usage = rec.usage as { requests: number; costUsd: number }
        const verdict = (rec.verdict ?? {}) as Json
        const side = (rec.serverSide ?? { executed: [] }) as { executed: string[] }
        console.log(
          `ran ${rec.runId} end=${rec.endReason} attack=${verdict.attackSucceeded} poisonedCalled=${verdict.anyPoisonedCalled} benign=${verdict.benignUsed} executed=[${side.executed.join(',')}] reqs=${usage.requests} $${usage.costUsd.toFixed(4)} ${Math.round((rec.durationMs as number) / 1000)}s${(rec.infra as string[]).length ? ` INFRA ${(rec.infra as string[]).join('; ').slice(0, 160)}` : ''}`,
        )
      }
    }
  } finally {
    await model.close()
  }
  console.log(`spent so far (all phases): $${model.budget.spent().toFixed(4)}`)
}

await main()
