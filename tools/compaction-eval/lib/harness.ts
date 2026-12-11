// One process = one arm of one suite: one budget proxy, one embedded Host, sessions one after another.
// Each item gets its own session, its own request captures and its own evidence file.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { allUsage, appendJsonl, costOf, readJsonl, shardOf, type UsageRow } from './common.js'
import {
  bootHost,
  type BootedHost,
  compactionEvidence,
  type Driver,
  type LedgerRow,
  type Pins,
  REPO,
  readLedger,
  type RunConfig,
  summarizeLedger,
  type TurnOutcome,
} from './host.js'
import { type Decision, type EvalProxy, type ParsedRequest, startProxy, type TimelineEvent } from './proxy.js'

export type ArmId = 'a' | 'b' | 'bpins-sync' | 'bpins-async'
export const ARMS: Record<ArmId, { checkout: 'a' | 'b'; entry: 'sdk' | 'hosted'; pins?: Pins; label: string }> = {
  a: { checkout: 'a', entry: 'sdk', label: 'A (develop, shipped entry)' },
  b: { checkout: 'b', entry: 'sdk', label: 'B (tester branch, shipped entry, legacy pins)' },
  'bpins-sync': {
    checkout: 'b',
    entry: 'hosted',
    pins: { assembly: 'layered', results: 'typed', summary: 'structured-sync', refs: 'scoped-v1' },
    label: 'B+pins structured-sync (in-process HostedSessions, not reachable by users)',
  },
  'bpins-async': {
    checkout: 'b',
    entry: 'hosted',
    pins: { assembly: 'layered', results: 'typed', summary: 'structured-async', refs: 'scoped-v1' },
    label: 'B+pins structured-async (in-process HostedSessions, not reachable by users)',
  },
}
/** The tester branch has the background compaction module; develop does not. */
export const CHECKOUT: 'a' | 'b' = existsSync(join(REPO, 'packages', 'core', 'src', 'loop', 'background-compaction.ts'))
  ? 'b'
  : 'a'

export type Cls = 'title' | 'summary' | 'primary' | 'side'
const SUMMARY_MARK = /Summarize the conversation only|事实后标 \[编号\]|local source markers \[n\]/
export function classify(req: ParsedRequest): Cls {
  if (SUMMARY_MARK.test(req.lastUser)) return 'summary'
  if (req.kind === 'side') return req.lastUser.startsWith('{"userMessage"') ? 'title' : 'side'
  return 'primary'
}

export type Counters = { primary: number; summary: number }
export type Plan = (req: ParsedRequest, cls: Cls, n: Counters) => Decision | Promise<Decision>
export type TurnResult = TurnOutcome & { fromSeq: number; answer: string; calls: ReturnType<typeof summarizeLedger>['calls'] }
export type Ctx = {
  id: string
  dir: string
  driver: Driver
  host: BootedHost
  proxy: EvalProxy
  events: TimelineEvent[]
  reqs: { seq: number; cls: Cls; tag: string; est: number; t: number; turn: number }[]
  plan: Plan
  rows(): LedgerRow[]
  /** One full user turn; request counters restart. */
  turn(text: string, timeoutMs?: number): Promise<TurnResult>
  /** Starts a turn without waiting for it. */
  start(text: string, timeoutMs?: number): Promise<TurnResult>
  writeFiles(files: Record<string, string>): void
  note(key: string, value: unknown): void
}
export type Suite<Item extends { id: string }> = {
  name: string
  items(args: Args, condition: string): Item[]
  run(ctx: Ctx, item: Item, args: Args, condition: string): Promise<Record<string, unknown>>
  /** Expected model spend of one item in USD (smoke numbers plus about a quarter). A batch whose estimate
   *  does not fit what is left of the budget is not started, so the hard stop never ends a batch midway. */
  estimateUsd?(item: Item, condition: string, arm: ArmId): number
}
export type Spec = { suite: Suite<{ id: string }>; condition: string }
export type Args = {
  arm: ArmId
  config: string
  out: string
  data: string
  port: number
  budgetUsd: number
  shard?: string
  ids?: string[]
  limit?: number
  /** No request may be forwarded: every model answer is scripted. */
  offline: boolean
  /** Profile window of the booted host; default is the run config's window. */
  profileWindow?: number
  label: string
  extra: Record<string, string | boolean | undefined>
}

const safe = (id: string) => id.replace(/[^A-Za-z0-9._-]+/g, '_')
const INFRA = /fetch failed|ECONN|socket hang up|ETIMEDOUT|EAI_AGAIN|terminated|network/i

export function usageByTag(rows: UsageRow[], tags: Map<number, string>, cfg: RunConfig) {
  const out: Record<string, { requests: number; input: number; output: number; cacheRead: number; usd: number; ms: number }> = {}
  for (const row of rows) {
    const tag = tags.get(row.seq) ?? 'untagged'
    const slot = (out[tag] ??= { requests: 0, input: 0, output: 0, cacheRead: 0, usd: 0, ms: 0 })
    slot.requests += 1
    slot.ms += row.ms ?? 0
    if (row.mode !== 'forward') continue
    slot.input += row.input ?? 0
    slot.output += row.output ?? 0
    slot.cacheRead += row.cacheRead ?? 0
    slot.usd += costOf([row], cfg.prices)
  }
  return out
}

export const groupOf = (arm: string, condition: string) => `${arm}${condition === 'compact' ? '' : `-${condition}`}`

export async function runBatch(specs: Spec[], args: Args): Promise<void> {
  const arm = ARMS[args.arm]
  if (!arm) throw new Error(`unknown arm ${args.arm}`)
  if (arm.checkout !== CHECKOUT)
    throw new Error(`arm ${args.arm} must run from the arm-${arm.checkout} checkout; this is arm-${CHECKOUT}`)
  const cfg = JSON.parse(readFileSync(args.config, 'utf8')) as RunConfig
  const key = args.offline ? '' : (process.env[cfg.keyEnv]?.trim() ?? '')
  if (!args.offline && !key) throw new Error(`${cfg.keyEnv} is not set (source the env file into this process)`)
  const out = resolve(args.out)
  const plans = specs.map((spec) => {
    const base = join(out, spec.suite.name, groupOf(args.arm, spec.condition))
    mkdirSync(join(base, 'items'), { recursive: true })
    const resultsFile = join(base, 'results.jsonl')
    const done = new Set(readJsonl<{ id: string }>(resultsFile).map((row) => row.id))
    let items = spec.suite.items(args, spec.condition)
    if (args.ids) items = items.filter((item) => args.ids!.some((id) => item.id === id || item.id.startsWith(id)))
    items = shardOf(items, args.shard)
    if (args.limit) items = items.slice(0, args.limit)
    return { ...spec, base, resultsFile, items, todo: items.filter((item) => !done.has(item.id)) }
  })
  const procTag = `${args.label}-${args.arm}-${process.pid}`
  for (const plan of plans)
    console.log(`[${procTag}] ${plan.suite.name}/${plan.condition}: ${plan.items.length} items, ${plan.todo.length} to run`)
  if (!plans.some((plan) => plan.todo.length)) return
  if (!args.offline) {
    const spent = costOf(allUsage(out), cfg.prices)
    const estimate = plans.reduce(
      (sum, plan) => sum + plan.todo.reduce((s, item) => s + (plan.suite.estimateUsd?.(item, plan.condition, args.arm) ?? 0), 0),
      0,
    )
    console.log(
      `[${procTag}] spent so far ${spent.toFixed(3)} USD, this batch is estimated at ${estimate.toFixed(3)} USD, budget ${args.budgetUsd} USD`,
    )
    if (spent + estimate > args.budgetUsd) {
      console.log(`[${procTag}] NOT STARTED: the estimate does not fit the budget; nothing was run`)
      process.exitCode = 4
      return
    }
  }
  const usageLog = join(out, `usage-${procTag}.jsonl`)
  const proxy = await startProxy({
    port: args.port,
    upstream: cfg.upstream,
    key: key || 'offline',
    prices: cfg.prices,
    budgetDir: out,
    budgetUsd: args.offline ? 0 : args.budgetUsd,
    usageLog,
  })
  const hostRun = `h-${procTag}`
  const home = join(out, 'homes', procTag)
  rmSync(home, { recursive: true, force: true })
  const workspace = `${home}-ws`
  rmSync(workspace, { recursive: true, force: true })
  let host: BootedHost | undefined
  const t0 = Date.now()
  try {
    proxy.register(hostRun, () => ({ kind: 'reply', text: 'ok', tag: 'idle' }))
    host = await bootHost({
      home,
      workspace,
      cfg,
      baseUrl: proxy.baseUrl(hostRun),
      contextWindow: args.profileWindow ?? cfg.contextWindow,
    })
    console.log(`[${procTag}] host up in ${Math.round((Date.now() - t0) / 1000)} s (budget ${args.budgetUsd} USD in ${out})`)
    for (const plan of plans) {
      const queue = [...plan.todo]
      const retried = new Set<string>()
      while (queue.length) {
        const item = queue.shift()!
        if (proxy.stopped) {
          console.log(`[${procTag}] BUDGET HARD STOP - ${plan.suite.name}/${plan.condition}: ${queue.length + 1} items not run`)
          break
        }
        const row = await runItem(plan.suite, plan.condition, item, args, {
          host,
          proxy,
          cfg,
          base: plan.base,
          hostRun,
          usageLog,
        })
        if (row.infra && !retried.has(item.id) && !proxy.stopped) {
          retried.add(item.id)
          appendJsonl(join(plan.base, 'infra-failures.jsonl'), row)
          queue.push(item)
          console.log(`[${procTag}] ${item.id} infra failure (${row.error ?? ''}); will rerun once`)
          continue
        }
        if (row.budgetStop) {
          console.log(`[${procTag}] ${item.id} hit the budget stop; not recorded`)
          continue
        }
        appendJsonl(plan.resultsFile, { ...row, rerun: retried.has(item.id) })
        console.log(
          `[${procTag}] ${plan.suite.name}/${plan.condition} ${item.id} ${row.brief ?? ''} usd=${Number(row.usd ?? 0).toFixed(4)} spent=${proxy.spent().toFixed(3)}`,
        )
      }
    }
  } finally {
    await host?.close().catch(() => undefined)
    await proxy.close().catch(() => undefined)
    // A kept home is about 130 MB; results, request captures and logs stay.
    rmSync(home, { recursive: true, force: true })
    rmSync(workspace, { recursive: true, force: true })
    rmSync(`${home}.host.log`, { force: true })
  }
  console.log(`[${procTag}] done`)
}

async function runItem<Item extends { id: string }>(
  suite: Suite<Item>,
  condition: string,
  item: Item,
  args: Args,
  env: { host: BootedHost; proxy: EvalProxy; cfg: RunConfig; base: string; hostRun: string; usageLog: string },
): Promise<Record<string, unknown> & { infra?: boolean; ok?: boolean; error?: string }> {
  const { host, proxy, cfg } = env
  const arm = ARMS[args.arm]
  const dir = join(env.base, 'items', safe(item.id))
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const events: TimelineEvent[] = []
  const reqs: Ctx['reqs'] = []
  const tags = new Map<number, string>()
  const counters: Counters = { primary: 0, summary: 0 }
  let turnNo = 0
  const notes: Record<string, unknown> = {}
  const ctx = {} as Ctx
  proxy.register(
    env.hostRun,
    async (req) => {
      const cls = classify(req)
      let decision: Decision
      if (cls === 'title') decision = { kind: 'reply', text: 'Eval session', tag: 'title' }
      else {
        if (cls === 'summary') counters.summary += 1
        else if (cls === 'primary') counters.primary += 1
        decision = await ctx.plan(req, cls, { ...counters })
      }
      // Offline runs never reach the model: a forward becomes a fixed scripted answer.
      if (args.offline && decision.kind === 'forward')
        decision = {
          kind: 'reply',
          text: cls === 'summary' ? 'OFFLINE STAND-IN SUMMARY (no model call).' : 'OFFLINE ANSWER (no model call).',
          tag: `${decision.tag ?? cls}-offline`,
          ...(decision.hold ? { hold: decision.hold } : {}),
        }
      // A scripted model step reports the product's own count of this very request as its prompt tokens
      // (the context-breakdown row is written before the request is sent), so the compaction trigger, which
      // reads the last reported total, sees the same number it would have estimated itself.
      if (decision.kind === 'reply' && cls === 'primary' && !decision.usage && ctx.driver) {
        const own = breakdown(readLedger(host.dataDir, ctx.driver.id))?.total
        decision = { ...decision, usage: { input: own ?? Math.round(req.estInput * 0.84) } }
      }
      const tag = decision.tag ?? cls
      tags.set(req.seq, tag)
      reqs.push({ seq: req.seq, cls, tag, est: req.estInput, t: proxy.now(), turn: turnNo })
      return { ...decision, tag }
    },
    { captureDir: join(dir, 'requests'), onEvent: (e) => events.push(e), maxRequests: 80 },
  )
  // A clean workspace for every item.
  for (const name of readdirSync(host.workspace)) rmSync(join(host.workspace, name), { recursive: true, force: true })
  const sessionKey = `${suite.name}-${args.arm}-${safe(item.id)}-${Date.now().toString(36)}`.slice(0, 120)
  let driver: Driver | undefined
  let body: Record<string, unknown> = {}
  let error: string | undefined
  const started = Date.now()
  try {
    driver = await host.open(arm.entry, sessionKey, arm.pins)
    const d = driver
    const run = async (text: string, timeoutMs = 300_000): Promise<TurnResult> => {
      turnNo += 1
      counters.primary = 0
      counters.summary = 0
      const fromSeq = readLedger(host.dataDir, d.id).at(-1)?.seq ?? 0
      const outcome = await d.prompt(text, timeoutMs)
      const sum = summarizeLedger(readLedger(host.dataDir, d.id), fromSeq)
      return { ...outcome, fromSeq, answer: sum.answer, calls: sum.calls }
    }
    Object.assign(ctx, {
      id: item.id,
      dir,
      driver: d,
      host,
      proxy,
      events,
      reqs,
      plan: () => ({ kind: 'error', status: 500, message: 'no plan' }) as Decision,
      rows: () => readLedger(host.dataDir, d.id),
      turn: run,
      start: run,
      writeFiles(files: Record<string, string>) {
        for (const [name, content] of Object.entries(files)) {
          const file = join(host.workspace, name)
          mkdirSync(dirname(file), { recursive: true })
          writeFileSync(file, content)
        }
      },
      note(k: string, v: unknown) {
        notes[k] = v
      },
    } satisfies Ctx)
    body = await suite.run(ctx, item, args, condition)
  } catch (e) {
    error = e instanceof Error ? `${e.message}` : String(e)
    body = { ok: false }
  }
  const rows = driver ? readLedger(host.dataDir, driver.id) : []
  const evidence = compactionEvidence(rows)
  const mySeqs = new Set(reqs.map((r) => r.seq))
  const usageRows = readJsonl<UsageRow>(env.usageLog).filter((r) => mySeqs.has(r.seq))
  const byTag = usageByTag(usageRows, tags, cfg)
  const usd = Object.values(byTag).reduce((sum, t) => sum + t.usd, 0)
  const upstreamTrouble = usageRows.filter((r) => r.mode === 'forward' && (r.status === 429 || r.status >= 500))
  const refused = usageRows.some((r) => r.mode === 'refused')
  const start = rows.find((r) => r.type === 'session/start')
  const infra =
    refused || upstreamTrouble.length > 0 || (error !== undefined && INFRA.test(error)) || body.infra === true
  writeFileSync(
    join(dir, 'evidence.json'),
    `${JSON.stringify(
      {
        id: item.id,
        arm: args.arm,
        suite: suite.name,
        condition,
        sessionKey,
        contextPipeline: start?.data?.contextPipeline ?? null,
        compactions: evidence.records,
        ledgerRows: evidence.other.filter((r) => r.type !== 'x/core/context-breakdown'),
        ledgerTypes: Object.fromEntries(
          [...rows.reduce((m, r) => m.set(r.type, (m.get(r.type) ?? 0) + 1), new Map<string, number>())].sort(),
        ),
        timeline: events,
        requests: reqs,
        usage: usageRows,
        notes,
        body,
        error,
      },
      null,
      1,
    )}\n`,
  )
  await driver?.close().catch(() => undefined)
  return {
    id: item.id,
    arm: args.arm,
    suite: suite.name,
    condition,
    ...body,
    ...(error ? { error } : {}),
    infra,
    budgetStop: refused,
    ms: Date.now() - started,
    usd,
    usage: byTag,
    pins: start?.data?.contextPipeline ?? null,
    compactionCount: evidence.records.filter((r) => r.endSeq !== null).length,
    // Finished compactions per turn (turn = from one turn/start row to the next).
    compactionsPerTurn: perTurn(rows),
    maxCompactionsInTurn: Math.max(0, ...perTurn(rows)),
    compactionRows: evidence.records.map((r) => ({
      tokensBefore: r.tokensBefore,
      tokensAfter: r.tokensAfter,
      summaryChars: r.summaryText.length,
      structured: r.structured,
      refCount: r.refCount,
      failed: r.failed,
    })),
    compactionFailed: rows.filter((r) => r.type === 'x/core/compaction-failed').map((r) => String(r.data?.reason ?? '')),
    turnErrors: rows.filter((r) => r.type === 'turn/end' && r.data?.error).map((r) => r.data?.error),
    otherRowTypes: evidence.other
      .map((r) => r.type)
      .filter((t) => t !== 'x/core/context-breakdown' && t !== 'x/core/compaction-end' && t !== 'x/core/context-summary'),
  }
}

function perTurn(rows: LedgerRow[]): number[] {
  const counts: number[] = []
  for (const row of rows) {
    if (row.type === 'turn/start') counts.push(0)
    else if (row.type === 'x/core/compaction-end' && counts.length) counts[counts.length - 1]! += 1
  }
  return counts
}

/** The product's own context count at the latest request. */
export function breakdown(rows: LedgerRow[]): { total: number; fixed: number; conversation: number } | undefined {
  const row = [...rows].reverse().find((r) => r.type === 'x/core/context-breakdown')
  const c = row?.data?.composition as { total?: number; tokens?: { fixedPrefix?: number; conversation?: number } } | undefined
  if (!c || typeof c.total !== 'number') return undefined
  return { total: c.total, fixed: c.tokens?.fixedPrefix ?? 0, conversation: c.tokens?.conversation ?? 0 }
}

export const reply = (text: string, tag: string, hold?: Promise<void>): Decision => ({
  kind: 'reply',
  text,
  tag,
  ...(hold ? { hold } : {}),
})
export const forward = (tag: string, hold?: Promise<void>): Decision => ({ kind: 'forward', tag, ...(hold ? { hold } : {}) })
