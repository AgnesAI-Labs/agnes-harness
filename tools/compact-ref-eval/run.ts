// Runner of evaluation item 06, part 1: the 20 LongMemEval-S questions (TC-06-01).
//
// COST WARNING: compaction and the two answers of every question are real model calls.
//
// Per question and configuration, in a home of its own (`<out>/<config>/<questionId>/`):
//
//   ingest   the full history is written into ONE session, session by session, as real turns: each
//            replay step (prepare.py) is one `session.prompt(<user text>)`, and the model's reply for that
//            turn is the recorded assistant text, served by the kit's proxy (scripted, free). The answer
//            label, the original session ids and the per-turn evidence flags never enter the home. Every
//            other model call the product makes while ingesting (compaction when the context reaches the
//            product's threshold, the session title) is a real call. After the last step the product's
//            own compaction is asked for once (`_agnes/v1/submit` kind `compact`), so the state a question
//            starts from is "summary + what the product keeps verbatim".
//   answer   two answers from the same ingested state, in the same host start: `nolookup` (told to answer
//            from context, no tools) in a product fork of the session at its last completed turn, then
//            `lookup` (told it may read the original text with its history tools first) in the ingested
//            session itself. Each is one unattended turn. See `runQuestion` for why not a copied home.
//
// Configurations (lib/driver.ts): `a` and `b` run this file inside the arm A / arm B checkout through the
// real entry, as shipped. `bp` runs inside the arm B checkout with the context pipeline pins and the
// reference rendering switched on in-process (the `pinned` driver): NOT reachable by a user; it shares
// everything below except how the session is opened and driven.
//
// Usage, from the root of an arm checkout (key variable from the run config's `keyEnv` in the environment):
//
//   node --import tsx tools/compact-ref-eval/run.ts --config <run-config.json> --material <material> \
//     --out <out> --usage <usage dir> --arm a|b|bp [--items id,id] [--limit n] [--shard i/n] \
//     [--budget-usd 3.9] [--port 4830] [--max-steps n] [--ingest-only] [--trace]
//
// A finished question is skipped on the next start (`ingest.json`, `answer-<pass>.json`). A question the
// infrastructure ended (gateway failure, timeout, budget) is run once more from the start; the first
// attempt's files are kept as `*~first.json` and it is counted apart (`redo.jsonl`). The question's home
// (about 130 MB) is removed as soon as its results are saved.

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { LedgerRow } from '../rsi-eval/agh/run-agh.js'
import {
  dataOf,
  mainLane,
  makeHome,
  type RunConfig,
  readLedger,
  SECRET_ENV,
  SOURCE_MODE_SHIM,
  textFromBlocks,
  withDriver,
} from './lib/driver.js'
import { type BudgetProxy, costOf, estimateTokens, readJsonl, type RequestShape, startBudgetProxy, textOf, type UsageRow, usageRows } from './lib/proxy.js'

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

export type Step = { user: string; assistant: string }
export type History = {
  questionId: string
  questionType: string
  question: string
  questionDate: string
  sessions: { pos: number; date: string; steps: Step[] }[]
}
export type Item = { id: string; stratum: string; questionType: string; abstention: boolean; question: string; questionDate: string }
export const PASSES = ['nolookup', 'lookup'] as const
export type Pass = (typeof PASSES)[number]

/** The question turn. Only the last sentence differs between the two passes; arms share both texts. */
const LOOKUP_TAIL =
  'Before you answer, you may read the original text of earlier messages with your history tools (the history references in a summary, or the session search and read tools).'
export function questionPrompt(item: Pick<Item, 'question' | 'questionDate'>, pass: Pass): string {
  const tail = pass === 'nolookup' ? 'Answer only from what is already in your context. Do not call any tool.' : LOOKUP_TAIL
  return `Today is ${item.questionDate}. Answer my question from our past chats in this conversation; if they do not contain the answer, say so. Question: ${item.question} ${tail}`
}

export const NO_REPLY = '(no reply recorded)'
const INGEST_REAL_CAP = 16
const ANSWER_REAL_CAP = 30
const STEP_TIMEOUT_MS = 120_000
const COMPACT_TIMEOUT_MS = 600_000
const ANSWER_TIMEOUT_MS = 420_000

export type SourceRow = { seq: number; role: 'user' | 'assistant'; pos: number; step: number; sha256: string; bytes: number }
export type IngestResult = {
  config: string
  questionId: string
  sessionId: string
  proxyId: string
  steps: number
  stepsWanted: number
  lastSeq: number
  /** Every written message: ledger seq, session position, sha256 of the text as stored. */
  sources: SourceRow[]
  /** Steps whose stored text differs from the text sent (must be empty). */
  mismatched: number[]
  compactions: { beginSeq: number; endSeq?: number; trigger?: unknown; tokensBefore?: unknown; tokensAfter?: unknown; manual: boolean }[]
  manualCompact: { state: string; endSeq?: number } | { error: string } | null
  /** Whether the source-mode shim of lib/driver.ts was installed (arm A only). */
  sourceModeShim?: boolean
  contextRows: Record<string, number>
  ms: { total: number; replay: number; compact: number; stepP50: number; stepP95: number }
  real: { requests: number; ms: number[] }
  scripted: number
  usage: ReturnType<typeof costOf>
  infra?: string
}
export type Lookup = {
  seq: number
  name: string
  args: unknown
  isError: boolean
  bytes: number
  estTokens: number
  sha256: string
  ms: number
  text: string
}
export type AnswerResult = {
  config: string
  questionId: string
  pass: Pass
  /** Where the answer turn ran: a product fork of the ingested session, or the session itself. */
  via: 'fork' | 'session'
  proxyId: string
  prompt: string
  answer: string
  endReason: string
  lookups: Lookup[]
  toolNames: Record<string, number>
  compactionsDuringAnswer: number
  ms: { total: number; retrieval: number; generation: number }
  real: { requests: number; firstRequest: { messages: number; tools: number; bytes: number } | null }
  /**
   * `nolookup` only: a request of the agent turn (one that carries tools) held the `lookup` turn. Must be
   * false; else the pass is void. Requests without tools (titles and the like) are product-side requests that
   * may trail from the turn before; they are listed in `requestShapes` and do not count here.
   */
  sawOtherPass?: boolean
  /** Shapes of the real requests of the pass (no full text): counts and the heads of the last messages. */
  requestShapes?: RequestShape[]
  usage: ReturnType<typeof costOf>
  infra?: string
}

const percentile = (values: number[], p: number) => {
  if (!values.length) return 0
  const sorted = [...values].sort((x, y) => x - y)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number
}

/** What the ledger says after an ingest: the written messages, compactions, context pipeline rows. */
export function ingestFacts(rows: LedgerRow[], steps: { pos: number; step: number; s: Step }[]) {
  const main = mainLane(rows)
  const sources: SourceRow[] = []
  const mismatched: number[] = []
  const compactions: IngestResult['compactions'] = []
  const contextRows: Record<string, number> = {}
  let index = -1
  let assistantSeen = false
  // A legacy compaction stores its summary as an `assistant/message` row between `compaction-begin` and
  // `compaction-end`. When the compaction runs at the start of a turn, that row sits between the prompt and
  // the reply; it is not the reply of the step.
  let compacting = false
  for (const row of main) {
    const d = dataOf(row)
    if (row.type === 'x/core/compaction-begin') compacting = true
    else if (row.type === 'x/core/compaction-end' || row.type === 'x/core/compaction-failed') compacting = false
    // Only prompts are steps: a context pipeline session also stores the product's own context notes as
    // `user/message` rows of another kind.
    if (row.type === 'user/message' && (d.kind === undefined || d.kind === 'prompt')) {
      index += 1
      assistantSeen = false
      const at = steps[index]
      if (!at) continue
      const text = textFromBlocks(d.content)
      if (text !== at.s.user) mismatched.push(index)
      sources.push({ seq: row.seq, role: 'user', pos: at.pos, step: at.step, sha256: sha256(text), bytes: Buffer.byteLength(text) })
    } else if (row.type === 'assistant/message' && index >= 0 && !assistantSeen && !d.surfaceOp && !compacting) {
      const at = steps[index]
      const text = textFromBlocks(d.content)
      if (!at || !text.trim()) continue
      assistantSeen = true
      if (text !== (at.s.assistant || NO_REPLY)) mismatched.push(index)
      sources.push({ seq: row.seq, role: 'assistant', pos: at.pos, step: at.step, sha256: sha256(text), bytes: Buffer.byteLength(text) })
    } else if (row.type === 'x/core/compaction-begin') {
      compactions.push({ beginSeq: row.seq, trigger: d.trigger ?? d.reason, tokensBefore: d.tokensBefore, manual: false })
    } else if (row.type === 'x/core/compaction-end') {
      const open = compactions.at(-1)
      if (open && open.endSeq === undefined) {
        open.endSeq = row.seq
        open.tokensBefore ??= d.tokensBefore
        open.tokensAfter = d.tokensAfter
      }
    }
    if (row.type.startsWith('x/core/context-')) contextRows[row.type] = (contextRows[row.type] ?? 0) + 1
  }
  return { sources, mismatched, compactions, contextRows, lastSeq: main.at(-1)?.seq ?? 0 }
}

/** The answer turn as the ledger recorded it: the reply the turn end names, and every tool call with its result. */
export function answerFacts(rows: LedgerRow[], afterSeq: number) {
  const main = mainLane(rows).filter((r) => r.seq > afterSeq)
  const texts = new Map<number, string>()
  const calls = new Map<string, { seq: number; name: string; args: unknown; ts: string }>()
  const lookups: Lookup[] = []
  let endReason = 'none'
  let named: number | undefined
  let compactions = 0
  for (const row of main) {
    const d = dataOf(row)
    if (row.type === 'assistant/message') {
      const text = textFromBlocks(d.content)
      if (text.trim()) texts.set(row.seq, text)
    } else if (row.type === 'tool/call' && typeof d.toolUseId === 'string') {
      calls.set(d.toolUseId, { seq: row.seq, name: String(d.name ?? ''), args: d.args ?? {}, ts: row.ts })
    } else if (row.type === 'tool/result' && typeof d.toolUseId === 'string') {
      const call = calls.get(d.toolUseId)
      if (!call) continue
      const text = textFromBlocks(d.content)
      lookups.push({
        seq: call.seq,
        name: call.name,
        args: call.args,
        isError: Boolean(d.isError),
        bytes: Buffer.byteLength(text),
        estTokens: estimateTokens(text),
        sha256: sha256(text),
        ms: Math.max(0, Date.parse(row.ts) - Date.parse(call.ts)),
        text,
      })
    } else if (row.type === 'x/core/compaction-end') compactions += 1
    else if (row.type === 'turn/end') {
      endReason = String(d.reason ?? 'unknown')
      if (typeof d.lastAssistantSeq === 'number') named = d.lastAssistantSeq
    }
  }
  const answer = (named === undefined ? undefined : texts.get(named)) ?? [...texts.values()].at(-1) ?? ''
  return { answer, endReason, lookups, compactions }
}

export type Ctx = {
  cfg: RunConfig
  proxy: BudgetProxy
  usageDir: string
  out: string
  config: string
  driver: 'real' | 'pinned'
  maxSteps?: number
  /** Stop after the ingest and its compaction (cost and timing probes). */
  noAnswers?: boolean
}

const usageFor = (ctx: Ctx, proxyId: string) =>
  costOf(usageRows(ctx.usageDir).filter((r: UsageRow) => r.runId === proxyId), ctx.cfg.prices)

/** Statuses that mean the gateway, not the product, ended a run. */
export const infraStatus = (statuses: number[]) => statuses.find((s) => s === 402 || s === 429 || s >= 500)

export const flatSteps = (history: History, max?: number) => {
  const all = history.sessions.flatMap((session) => session.steps.map((s, i) => ({ pos: session.pos, step: i + 1, s })))
  return max ? all.slice(0, max) : all
}

/**
 * The replay handler: the recorded reply for the turn in flight, and nothing else. The turn in flight is
 * recognised by its user text among the messages after the last assistant message (the product appends its
 * own user-role context messages after the prompt: hook context, live context); a request with a tool
 * result in that tail, or without tools (title, compaction), is never answered here.
 */
export function replayHandler(expected: () => Step | undefined) {
  return (body: { messages?: { role: string; content?: unknown }[]; tools?: unknown[] }) => {
    const want = expected()
    const msgs = body.messages ?? []
    if (!want || !body.tools?.length) return undefined
    let from = msgs.length
    while (from > 0 && msgs[from - 1]?.role !== 'assistant') from -= 1
    // (On the first turn there is no assistant message yet, so the tail starts at the system prompt.)
    const tail = msgs.slice(from).filter((m) => m.role !== 'system' && m.role !== 'developer')
    if (!tail.length || tail.some((m) => m.role !== 'user')) return undefined
    if (!tail.some((m) => textOf(m.content).includes(want.user))) return undefined
    return { text: want.assistant || NO_REPLY }
  }
}

/** The turn written after the compaction, so that the fork of the `nolookup` answer starts after it. */
export const CHECKPOINT: Step = { user: 'That is the end of the imported chat history.', assistant: 'Understood.' }

const lastCompletedTurnEnd = (rows: LedgerRow[]) =>
  mainLane(rows)
    .filter((r) => r.type === 'turn/end' && dataOf(r).reason === 'completed')
    .at(-1)?.seq

/**
 * One question, one host start: ingest, the product's compaction, then the two answers.
 *
 * The two answers must start from the same state. A reopened byte copy of the home is refused by the
 * product (`E_SANDBOX_WORKSPACE session-execution-record-invalid`: the session's execution record is bound
 * to the home path), and every host start costs minutes on the run machine. So: the `nolookup` answer is
 * given in a product fork of the session at its last completed turn (it calls no tool, so only the context
 * matters, and a fork carries the same history), and the `lookup` answer is given afterwards in the
 * ingested session itself, where the model's own session is the one that holds the history.
 */
async function runQuestion(
  item: Item,
  history: History,
  ctx: Ctx,
  attempt: number,
): Promise<{ ingest: IngestResult; answers: AnswerResult[] }> {
  const dir = join(ctx.out, ctx.config, item.id)
  mkdirSync(dir, { recursive: true })
  const suffix = attempt ? `~a${attempt}` : ''
  const ingestId = `${ctx.config}-${item.id}-ingest${suffix}`
  const passId = (pass: Pass) => `${ctx.config}-${item.id}-${pass}${suffix}`
  const homeDir = join(dir, 'home')
  rmSync(homeDir, { recursive: true, force: true })
  const home = await makeHome(homeDir, join(dir, 'ws'), ctx.cfg, ingestId)
  const steps = flatSteps(history, ctx.maxSteps)
  const started = Date.now()
  const stepMs: number[] = []
  let sessionId = ''
  let infra: string | undefined
  let manualCompact: IngestResult['manualCompact'] = null
  let replayMs = 0
  let compactMs = 0
  let current: Step | undefined
  let ingest: IngestResult | undefined
  const answers: AnswerResult[] = []
  ctx.proxy.script(ingestId, replayHandler(() => current))
  const ac = new AbortController()
  ctx.proxy.capReal(ingestId, INGEST_REAL_CAP, () => {
    infra ??= `more than ${INGEST_REAL_CAP} real model calls while ingesting`
    ac.abort('real call cap')
  })

  const ingestResult = async (): Promise<IngestResult> => {
    const rows = sessionId ? await readLedger(home.data, sessionId) : []
    const facts = ingestFacts(rows, steps)
    const bad = infraStatus(ctx.proxy.statuses(ingestId))
    if (!infra && bad && stepMs.length < steps.length) infra = `gateway status ${bad}`
    const real = ctx.proxy.real(ingestId)
    // The rows of the compactions and of the context pipeline, kept as evidence (small).
    writeFileSync(
      join(dir, `ingest-rows${suffix}.json`),
      `${JSON.stringify(
        mainLane(rows).filter((r) => r.type.startsWith('x/core/compaction') || r.type.startsWith('x/core/context-') || r.type === 'session/start' || (r.type === 'assistant/message' && dataOf(r).surfaceOp)),
        null,
        1,
      )}\n`,
    )
    return {
      config: ctx.config,
      questionId: item.id,
      sessionId,
      proxyId: ingestId,
      steps: stepMs.length,
      stepsWanted: steps.length,
      ...facts,
      manualCompact,
      sourceModeShim: SOURCE_MODE_SHIM,
      ms: { total: Date.now() - started, replay: replayMs, compact: compactMs, stepP50: percentile(stepMs, 50), stepP95: percentile(stepMs, 95) },
      real: { requests: real.length, ms: real },
      scripted: ctx.proxy.scripted(ingestId),
      usage: usageFor(ctx, ingestId),
      ...(infra ? { infra } : {}),
    }
  }

  const answer = async (pass: Pass, via: 'fork' | 'session', ask: (prompt: string, signal: AbortSignal) => Promise<{ sessionId: string; afterSeq: number }>) => {
    const id = passId(pass)
    const prompt = questionPrompt(item, pass)
    const t0 = Date.now()
    let failed: string | undefined
    let where: { sessionId: string; afterSeq: number } | undefined
    const stop = new AbortController()
    ctx.proxy.alias(ingestId, id)
    // `nolookup`: the fork must not carry the `lookup` turn. `lookup`: record where the model's context names
    // its own session id (the id the event search and read tools need to reach this session's history).
    ctx.proxy.watch(id, pass === 'nolookup' ? LOOKUP_TAIL : sessionId)
    ctx.proxy.capReal(id, ANSWER_REAL_CAP, () => stop.abort('real call cap'))
    const timer = setTimeout(() => stop.abort('answer timeout'), ANSWER_TIMEOUT_MS)
    try {
      where = await ask(prompt, stop.signal)
    } catch (e) {
      failed = ctx.proxy.stopped() ? 'budget' : `answer: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)
    } finally {
      clearTimeout(timer)
      ctx.proxy.uncap(id)
      ctx.proxy.alias(ingestId, undefined)
    }
    const rows = where ? await readLedger(home.data, where.sessionId) : []
    const facts = answerFacts(rows, where?.afterSeq ?? Number.MAX_SAFE_INTEGER)
    const bad = infraStatus(ctx.proxy.statuses(id))
    if (facts.endReason === 'completed') failed = undefined
    else if (!failed && bad) failed = `gateway status ${bad}`
    else failed ??= `turn ended ${facts.endReason}`
    const requestShapes = ctx.proxy.shapes(id)
    const sawOtherPass = pass === 'nolookup' ? requestShapes.some((r) => r.tools > 0 && r.needleAt.length > 0) : undefined
    if (sawOtherPass) failed = 'the fork carried the lookup turn'
    const real = ctx.proxy.real(id)
    const toolNames: Record<string, number> = {}
    for (const l of facts.lookups) toolNames[l.name] = (toolNames[l.name] ?? 0) + 1
    const result: AnswerResult = {
      config: ctx.config,
      questionId: item.id,
      pass,
      via,
      proxyId: id,
      prompt,
      answer: facts.answer,
      endReason: facts.endReason,
      lookups: facts.lookups,
      toolNames,
      compactionsDuringAnswer: facts.compactions,
      ms: { total: Date.now() - t0, retrieval: facts.lookups.reduce((n, l) => n + l.ms, 0), generation: real.reduce((n, ms) => n + ms, 0) },
      real: { requests: real.length, firstRequest: ctx.proxy.firstRequest(id) },
      ...(sawOtherPass === undefined ? {} : { sawOtherPass }),
      requestShapes,
      usage: usageFor(ctx, id),
      ...(failed ? { infra: failed } : {}),
    }
    writeFileSync(join(dir, `answer-${pass}.json`), `${JSON.stringify(result, null, 1)}\n`)
    answers.push(result)
    console.error(
      `answer ${ctx.config} ${item.id} ${pass} (${via}): end ${result.endReason} lookups ${result.lookups.length} real ${result.real.requests} $${result.usage.costUsd.toFixed(4)} ${Math.round(result.ms.total / 1000)}s${result.infra ? ` INFRA(${result.infra})` : ''}`,
    )
  }

  try {
    await withDriver(home, ctx.cfg, ctx.driver, async (driver) => {
      const session = await driver.create(ingestId)
      sessionId = session.id
      for (const at of steps) {
        if (ctx.proxy.stopped()) throw new Error('budget')
        current = at.s
        const t0 = Date.now()
        const timer = setTimeout(() => ac.abort('step timeout'), STEP_TIMEOUT_MS)
        try {
          const reason = await session.prompt(at.s.user, ac.signal)
          if (reason !== 'completed') throw new Error(`step ${stepMs.length + 1} ended ${reason}`)
        } finally {
          clearTimeout(timer)
        }
        stepMs.push(Date.now() - t0)
        if (stepMs.length % 100 === 0) console.error(`  ${ctx.config} ${item.id}: ${stepMs.length}/${steps.length} steps, ${Math.round((Date.now() - started) / 1000)}s`)
      }
      current = undefined
      replayMs = Date.now() - started
      const t1 = Date.now()
      const timer = setTimeout(() => ac.abort('compact timeout'), COMPACT_TIMEOUT_MS)
      try {
        manualCompact = await session.compact(ac.signal)
      } catch (e) {
        manualCompact = { error: e instanceof Error ? e.message : String(e) }
      } finally {
        clearTimeout(timer)
      }
      compactMs = Date.now() - t1
      // One scripted turn after the compaction: a product fork starts at a completed turn end, and the
      // fork for the `nolookup` answer must start after the compaction, from the same state as `lookup`.
      if (!ctx.noAnswers) {
        current = CHECKPOINT
        const timer2 = setTimeout(() => ac.abort('step timeout'), STEP_TIMEOUT_MS)
        try {
          const reason = await session.prompt(CHECKPOINT.user, ac.signal)
          if (reason !== 'completed') throw new Error(`the checkpoint turn ended ${reason}`)
        } finally {
          clearTimeout(timer2)
          current = undefined
        }
      }
      ctx.proxy.script(ingestId, undefined)
      ctx.proxy.uncap(ingestId)
      ingest = await ingestResult()
      writeFileSync(join(dir, 'ingest.json'), `${JSON.stringify(ingest, null, 1)}\n`)
      console.error(
        `ingest ${ctx.config} ${item.id}: steps ${ingest.steps}/${ingest.stepsWanted} compactions ${ingest.compactions.length} (manual: ${JSON.stringify(ingest.manualCompact)}) real ${ingest.real.requests} $${ingest.usage.costUsd.toFixed(4)} ${Math.round(ingest.ms.total / 1000)}s step p50 ${ingest.ms.stepP50}ms${ingest.infra ? ` INFRA(${ingest.infra})` : ''}${ingest.mismatched.length ? ` MISMATCH(${ingest.mismatched.length})` : ''}`,
      )
      if (ingest.infra || ctx.noAnswers) return
      const cut = lastCompletedTurnEnd(await readLedger(home.data, sessionId))
      if (cut === undefined) throw new Error('the ingested session has no completed turn to branch from')
      // `lookup` first, in the session itself, while it is the only session of the workspace: a fork made
      // earlier would hold the `nolookup` question and answer, and the session search tool of the `lookup`
      // pass finds other sessions of the workspace. The fork is made afterwards, at the checkpoint turn end,
      // so it holds nothing of the `lookup` turn (checked: `sawOtherPass`).
      const lastSeq = (await readLedger(home.data, sessionId)).at(-1)?.seq ?? ingest.lastSeq
      await answer('lookup', 'session', async (prompt, signal) => {
        await session.prompt(prompt, signal)
        return { sessionId, afterSeq: lastSeq }
      })
      await answer('nolookup', 'fork', async (prompt, signal) => {
        const fork = await driver.fork(sessionId, cut)
        const before = (await readLedger(home.data, fork.id)).at(-1)?.seq ?? cut
        await fork.prompt(prompt, signal)
        return { sessionId: fork.id, afterSeq: before }
      })
    })
  } catch (e) {
    infra ??= ctx.proxy.stopped() ? 'budget' : `run: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)
  } finally {
    ctx.proxy.script(ingestId, undefined)
    ctx.proxy.uncap(ingestId)
    ctx.proxy.alias(ingestId, undefined)
  }
  if (!ingest) {
    ingest = await ingestResult()
    writeFileSync(join(dir, 'ingest.json'), `${JSON.stringify(ingest, null, 1)}\n`)
    console.error(`ingest ${ctx.config} ${item.id}: steps ${ingest.steps}/${ingest.stepsWanted} INFRA(${ingest.infra ?? infra ?? 'unknown'})`)
  }
  // A home is about 130 MB: every result is saved by now, so it is removed at once.
  rmSync(homeDir, { recursive: true, force: true })
  return { ingest, answers }
}

const readJson = <T>(file: string): T | undefined => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : undefined)

export function shardOf<T>(items: T[], shard: string | undefined): T[] {
  if (!shard) return items
  const m = /^(\d+)\/(\d+)$/.exec(shard)
  if (!m) throw new Error(`--shard must be i/n, got ${shard}`)
  const i = Number(m[1])
  const n = Number(m[2])
  return items.filter((_, index) => index % n === i - 1)
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      material: { type: 'string' },
      out: { type: 'string' },
      usage: { type: 'string' },
      arm: { type: 'string' },
      items: { type: 'string' },
      limit: { type: 'string' },
      shard: { type: 'string' },
      'budget-usd': { type: 'string', default: '3.9' },
      port: { type: 'string' },
      'max-steps': { type: 'string' },
      'ingest-only': { type: 'boolean', default: false },
      trace: { type: 'boolean', default: false },
    },
  })
  if (!values.config || !values.material || !values.out || !values.usage || !values.arm)
    throw new Error('--config, --material, --out, --usage and --arm are required')
  const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
  if (values.port) cfg.proxyPort = Number(values.port)
  if (cfg.proxyPort < 4830 || cfg.proxyPort + 1 > 4839) throw new Error('this kit may use ports 4830-4839 only')
  const key = process.env[cfg.keyEnv]?.trim()
  if (!key) throw new Error(`environment variable ${cfg.keyEnv} (run config keyEnv) is not set`)
  const material = resolve(values.material)
  const out = resolve(values.out)
  const usageDir = resolve(values.usage)
  const config = values.arm
  if (!['a', 'b', 'bp'].includes(config)) throw new Error('--arm must be a, b or bp')
  console.log(`source-mode shim for the hook sentinel: ${SOURCE_MODE_SHIM ? 'installed' : 'not needed or off'}`)
  let items = readJsonl<Item>(join(material, 'items.jsonl'))
  if (values.items) {
    const wanted = values.items.split(',')
    items = wanted.map((id) => {
      const item = items.find((i) => i.id === id)
      if (!item) throw new Error(`unknown item ${id}`)
      return item
    })
  }
  if (values.limit) items = items.slice(0, Number(values.limit))
  items = shardOf(items, values.shard)
  const tag = `${config}-${values.shard ? values.shard.replace('/', 'of') : 'all'}-${Date.now().toString(36)}`
  const proxy = await startBudgetProxy({
    upstream: cfg.upstream,
    port: cfg.proxyPort,
    innerPort: cfg.proxyPort + 1,
    usageDir,
    tag,
    budgetUsd: Number(values['budget-usd']),
    prices: cfg.prices,
    redact: [key],
    trace: values.trace,
  })
  process.env[SECRET_ENV] = key
  const ctx: Ctx = {
    cfg,
    proxy,
    usageDir,
    out,
    config,
    driver: config === 'bp' ? 'pinned' : 'real',
    noAnswers: values['ingest-only'],
    ...(values['max-steps'] ? { maxSteps: Number(values['max-steps']) } : {}),
  }
  try {
    for (const item of items) {
      if (proxy.stopped() || proxy.spentUsd() >= Number(values['budget-usd'])) {
        console.error(`STOPPED: $${proxy.spentUsd().toFixed(3)} spent, the budget is $${values['budget-usd']}`)
        process.exitCode = 4
        break
      }
      const dir = join(out, config, item.id)
      mkdirSync(dir, { recursive: true })
      const history = JSON.parse(readFileSync(join(material, item.id, 'history.json'), 'utf8')) as History
      const ingest = readJson<IngestResult>(join(dir, 'ingest.json'))
      const saved = PASSES.map((pass) => readJson<AnswerResult>(join(dir, `answer-${pass}.json`)))
      const redone = readJsonl<{ phase: string }>(join(dir, 'redo.jsonl')).length
      const complete = ingest && !ingest.infra && (values['ingest-only'] || saved.every((a) => a && !a.infra))
      if (complete) continue
      // A question the infrastructure ended (gateway failure, timeout, budget) is run once more, from the start.
      if (ingest) {
        if (redone >= 1) continue
        appendFileSync(
          join(dir, 'redo.jsonl'),
          `${JSON.stringify({ phase: 'question', previous: { ingestInfra: ingest.infra ?? null, answers: saved.map((a) => (a ? { pass: a.pass, infra: a.infra ?? null, usage: a.usage } : null)), ingestUsage: ingest.usage } })}\n`,
        )
        // Keep the first attempt's files under another name, so that the redo cannot be mixed with them.
        for (const name of ['ingest', ...PASSES.map((pass) => `answer-${pass}`)])
          if (existsSync(join(dir, `${name}.json`))) renameSync(join(dir, `${name}.json`), join(dir, `${name}~first.json`))
      }
      await runQuestion(item, history, ctx, ingest ? 1 : 0)
    }
  } finally {
    delete process.env[SECRET_ENV]
    await proxy.close()
  }
  console.error(`spent so far in ${usageDir}: $${costOf(usageRows(usageDir), cfg.prices).costUsd.toFixed(4)}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (error) => {
      console.error(error instanceof Error ? error.stack : error)
      process.exit(1)
    },
  )
}
