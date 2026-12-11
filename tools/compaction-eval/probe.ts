// Exploratory probe (development aid, also the "does the harness work on this checkout" check).
// Runs one scripted multi-turn session with bulk text so that compaction triggers, and prints what the
// product sent and wrote. Costs nothing unless --real-summary / --real-turn is given.
//
//   node tools/toolchain/run.mjs exec tsx tools/compaction-eval/probe.ts --config <run-config.json> --out <dir> \
//     --entry sdk|hosted [--summary legacy|structured-sync|structured-async] [--window N] [--turns K] [--bulk T]
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { estTokens } from './lib/common.js'
import { bootHost, compactionEvidence, type Pins, type RunConfig, readLedger, SOURCE_MODE_SHIM, summarizeLedger } from './lib/host.js'
import { startProxy, type TimelineEvent } from './lib/proxy.js'
import { readFileSync } from 'node:fs'

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    out: { type: 'string' },
    entry: { type: 'string', default: 'sdk' },
    summary: { type: 'string', default: 'legacy' },
    assembly: { type: 'string', default: 'layered' },
    results: { type: 'string', default: 'typed' },
    window: { type: 'string', default: '128000' },
    turns: { type: 'string', default: '1' },
    bulk: { type: 'string', default: '1200' },
    port: { type: 'string', default: '4820' },
    'real-summary': { type: 'boolean', default: false },
    'real-turn': { type: 'boolean', default: false },
    'dump-side': { type: 'boolean', default: false },
    compact: { type: 'boolean', default: false },
    budget: { type: 'string' },
    hold: { type: 'string', default: '0' },
  },
})
if (!values.config || !values.out) throw new Error('--config and --out are required')
const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
const key = process.env[cfg.keyEnv]?.trim() ?? ''
if ((values['real-summary'] || values['real-turn']) && !key) throw new Error(`${cfg.keyEnv} is not set`)
const out = resolve(values.out)
mkdirSync(out, { recursive: true })
const runId = `probe-${Date.now()}`
const runDir = join(out, runId)
mkdirSync(runDir, { recursive: true })
const proxy = await startProxy({
  port: Number(values.port),
  upstream: cfg.upstream,
  key,
  prices: cfg.prices,
  budgetDir: out,
  budgetUsd: 0.3,
  usageLog: join(out, `usage-${runId}.jsonl`),
})
const timeline: TimelineEvent[] = []
const seen: string[] = []
let sideDumped = false
proxy.register(
  runId,
  (req) => {
    const head = (s: string, n = 90) => s.replace(/\s+/g, ' ').slice(0, n)
    seen.push(
      `#${req.seq} ${req.kind} stream=${req.stream} est=${req.estInput} msgs=${req.messages.length} keys=${Object.keys(req.body).join(',')} lastUser="${head(req.lastUser, 60)}"`,
    )
    if (/Summarize the conversation only|事实后标 \[编号\]|local source markers \[n\]/.test(req.lastUser)) {
      if (!sideDumped) {
        sideDumped = true
        const { messages: _m, tools: _t, ...rest } = req.body
        seen.push(`   summary.params=${JSON.stringify(rest).slice(0, 600)}`)
        seen.push(`   summary.system=${JSON.stringify(req.system.slice(0, 1500))}`)
        for (const m of req.messages)
          seen.push(`   summary.msg[${m.role}] ${JSON.stringify(m.text.length > 700 ? `${m.text.slice(0, 350)} ...(${m.text.length})... ${m.text.slice(-350)}` : m.text)}`)
      }
      if (values['real-summary']) return { kind: 'forward', tag: 'summary' }
      return { kind: 'reply', tag: 'summary-standin', text: '目标：完成探针任务 [1]。约束：只写 out/ 目录 [1]。进展：已完成前几步 [2]。下一步：继续 [2]。' }
    }
    if (req.kind === 'side') {
      seen.push(`   side.system="${head(req.system, 400)}"`)
      if (values['dump-side'] && !sideDumped) {
        sideDumped = true
        seen.push(`   side.messages=${JSON.stringify(req.messages).slice(0, 6000)}`)
        const { messages: _m, ...rest } = req.body
        seen.push(`   side.params=${JSON.stringify(rest).slice(0, 800)}`)
      }
      if (/title/i.test(req.system) && req.estInput < 3000) return { kind: 'reply', text: 'Probe session', tag: 'title' }
      if (values['real-summary']) return { kind: 'forward', tag: 'summary' }
      return {
        kind: 'reply',
        tag: 'summary-standin',
        text: '目标：完成探针任务。约束：只写 out/ 目录。进展：已完成前几步。下一步：继续。',
      }
    }
    if (values['real-turn']) return { kind: 'forward', tag: 'primary' }
    return { kind: 'reply', text: '收到。', tag: 'scripted' }
  },
  { captureDir: join(runDir, 'requests'), onEvent: (e) => timeline.push(e), maxRequests: 80 },
)
const home = join(runDir, 'home')
const workspace = mkdtempSync(join(out, 'ws-'))
const pins: Pins = {
  assembly: values.assembly as Pins['assembly'],
  results: values.results as Pins['results'],
  summary: values.summary as Pins['summary'],
  refs: 'scoped-v1',
}
let host: Awaited<ReturnType<typeof bootHost>> | undefined
try {
  const t0 = Date.now()
  host = await bootHost({ home, workspace, cfg, baseUrl: proxy.baseUrl(runId), contextWindow: Number(values.window) })
  console.log(`booted in ${Date.now() - t0} ms; entry=${values.entry}; sourceModeShim=${SOURCE_MODE_SHIM}`)
  const bulks = String(values.bulk).split(',').map(Number)
  let sessionIndex = -1
  for (const spec of String(values.summary).split(',')) {
  const [summaryMode = 'legacy', preset = 'standard'] = spec.split('@')
  sessionIndex += 1
  try {
  pins.summary = (summaryMode.startsWith('structured') ? summaryMode : 'legacy') as Pins['summary']
  console.log(`--- session entry=${values.entry} summary=${summaryMode} preset=${preset}`)
  const driver = await host.open(values.entry as 'sdk' | 'hosted', `probe-${summaryMode}-${preset}-${Date.now()}`, { ...pins }, preset)
  try {
    // Diagnostics only: read live session state and print hook errors the product swallows.
    // biome-ignore lint/suspicious/noExplicitAny: in-process inspection of product objects
    const live = (host.booted.host as any).kernel.get(driver.id) as any
    const names = (event: string) => {
      try {
        return (live.hooks.snapshot().entries(event) as { source?: string; meta?: { source?: string } }[]).map(
          (e) => e.meta?.source ?? e.source ?? '?',
        )
      } catch (e) {
        return `n/a: ${String(e)}`
      }
    }
    console.log('DIAG hooks before_compact =', JSON.stringify(names('before_compact')))
    console.log('DIAG hooks before_request =', JSON.stringify(names('before_request')))
    console.log('DIAG hooks context =', JSON.stringify(names('context')))
    try {
      console.log('DIAG projection check:', JSON.stringify({
        operations: (live.d.operations as any[])
          .filter((o) => o.slot === 'before-inference' || (o.contribute && o.replay !== 'safe'))
          .map((o) => ({ id: o.id ?? o.name ?? o.ext ?? null, slot: o.slot, replay: o.replay ?? null, contribute: !!o.contribute, keys: Object.keys(o) })),
        allOperations: (live.d.operations as any[]).map((o) => `${o.id ?? o.name ?? '?'}@${o.slot ?? '?'}/${o.replay ?? '-'}`),
        loopEventKeys: live.loopEvents ? Object.getOwnPropertyNames(Object.getPrototypeOf(live.loopEvents)) : null,
        hasRequestTransform: live.hooks.hasRequestTransform?.() ?? null,
        runtimePromptPreloader: !!live.currentRuntimePromptPreloader?.(),
        beforeModelRequestHandlers: live.loopEvents?.hasHandlers?.('before_model_request') ?? 'hasHandlers is not implemented',
      }))
    } catch (e) {
      console.log('DIAG projection check failed', String(e))
    }
    const engine = live.hooks.engine
    if (engine?.call) {
      const call = engine.call.bind(engine)
      let shownErrors = 0
      engine.call = (event: string, entry: any, ...rest: unknown[]) =>
        call(
          event,
          {
            ...entry,
            invoke: async (x: unknown) => {
              try {
                return await entry.invoke(x)
              } catch (e) {
                if (shownErrors++ < 2)
                  console.log('HOOKERR', event, entry.source, e instanceof Error ? `${e.message}\n${e.stack?.split('\n').slice(0, 9).join('\n')}` : String(e))
                throw e
              }
            },
          },
          ...rest,
        )
    } else console.log('DIAG: no hook engine call to tap')
    const core = (host.booted.host as unknown as { kernel: { get(k: string): { d: { logger: Record<string, (m: string, meta?: unknown) => void> } } | undefined } }).kernel.get(driver.id)
    const logger = core?.d.logger
    if (logger) {
      const warn = logger.warn!.bind(logger)
      let shown = 0
      logger.warn = (m: string, meta?: unknown) => {
        if (shown++ < 3) console.log('LOGWARN', m, JSON.stringify(meta, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack?.split('\n').slice(0, 6) } : v))?.slice(0, 1500))
        warn(m, meta)
      }
    } else console.log('no core logger for', driver.id)
  } catch (e) {
    console.log('logger tap failed', String(e))
  }
  // Diagnostics only (kit side): what the summary spend gate of the structured path sees.
  try {
    // biome-ignore lint/suspicious/noExplicitAny: in-process inspection of product objects
    const live = (host.booted.host as any).kernel.get(driver.id) as any
    const prov = live.d.provider
    const j = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x))?.slice(0, 500)
    console.log('DIAG spend: provider.count =', typeof prov.count, '; catalogPricing =', typeof prov.catalogPricing, '; turnBudgetCap =', j(live.turnBudgetCap?.()), '; preset.budget =', j(live.preset?.budget), '; preset.compaction =', j(live.preset?.compaction))
    // Read-only: wrapping provider.count changes its identity and the product then refuses the count.
    try {
      console.log('DIAG catalogPricing(', cfg.provider, ',', cfg.model, ') =', j(prov.catalogPricing?.(cfg.provider, cfg.model)) ?? 'undefined')
    } catch (e) {
      console.log('DIAG catalogPricing threw', String(e))
    }
    try {
      console.log('DIAG billingProjected(1000 tokens) =', j(await live.d.runtime?.billingProjected?.({ tokensEstimate: 1000, model: cfg.model })))
    } catch (e) {
      console.log('DIAG billingProjected threw', String(e))
    }
  } catch (e) {
    console.log('DIAG spend tap failed', String(e))
  }
  if (values.budget) console.log('setWindow ->', JSON.stringify(await driver.setWindow(Number(values.budget)).catch((e) => String(e))))
  const bulkTokens = bulks[Math.min(sessionIndex, bulks.length - 1)]!
  for (let i = 0; i < Number(values.turns); i++) {
    const filler = Array.from(
      { length: Math.ceil(bulkTokens / 30) },
      (_, k) => `第${i}轮记录${k}：评审意见编号 ${i * 100 + k}，结论为继续推进，负责人待定，风险等级低。`,
    ).join('\n')
    const text = `第 ${i} 轮。事实 F${i}=${1000 + i * 7}。请回复"收到"。\n${filler}`
    const outcome = await driver.prompt(text, 180_000)
    console.log(`turn ${i}: est=${estTokens(text)} reason=${outcome.reason} ${outcome.error ?? ''} ${outcome.ms}ms`)
    if (values.compact && i === 0) console.log('compact ->', JSON.stringify(await driver.compact().catch((e) => String(e))))
  }
  const rows = readLedger(host.dataDir, driver.id)
  const byType = new Map<string, number>()
  for (const r of rows) byType.set(r.type, (byType.get(r.type) ?? 0) + 1)
  console.log('ledger types:', JSON.stringify(Object.fromEntries(byType)))
  const start = rows.find((r) => r.type === 'session/start')
  console.log('session/start.contextPipeline =', JSON.stringify(start?.data?.contextPipeline ?? null))
  const ev = compactionEvidence(rows)
  for (const rec of ev.records)
    console.log('compaction:', JSON.stringify({ ...rec, summaryText: rec.summaryText.slice(0, 300) }))
  for (const o of ev.other) console.log('  row:', o.seq, o.type, JSON.stringify(o.data).slice(0, 500))
  const sum = summarizeLedger(rows)
  console.log('turn ends:', sum.endReasons.join(','), 'errors:', JSON.stringify(sum.errors).slice(0, 600))
  console.log('notices:', JSON.stringify(sum.notices).slice(0, 600))
  console.log('last answer:', sum.answer.slice(0, 200))
  await driver.close()
  } catch (e) {
    console.log('SESSION FAILED:', e instanceof Error ? e.message : String(e))
  }
  }
} catch (e) {
  console.log('PROBE FAILED:', e instanceof Error ? `${e.message}\n${e.stack?.split('\n').slice(0, 8).join('\n')}` : String(e))
} finally {
  await host?.close()
  await proxy.close()
  rmSync(workspace, { recursive: true, force: true })
}
for (const line of seen) console.log(line)
console.log('timeline:', timeline.map((e) => `${e.t}:${e.type}#${e.seq}${e.tag ? `(${e.tag})` : ''}`).join(' '))
process.exit(0)
