// The suites of items 04 and 05.
//
// The kit never asks for a compaction and never changes a budget in the middle of a session. Every session
// gets one fixed context budget when it opens (the user-reachable session setting `setModel contextWindow`;
// 32000 tokens, of which the fixed prefix is about a quarter) and then grows turn by turn: the material of
// the task first, then short "background material" turns, until the product's own threshold fires, in
// whichever turn that happens. Scripted model answers come from the proxy; the turns that are measured
// (summaries, answers, "接着做", probes) go to the real model.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { barrier, estTokens, readJsonl, sha256, sleep } from './lib/common.js'
import { type Args, breakdown, type Ctx, forward, reply, type Suite, type TurnResult } from './lib/harness.js'
import type { LedgerRow } from './lib/host.js'
import type { Decision } from './lib/proxy.js'

const KIT = dirname(fileURLToPath(import.meta.url))
const manifest = <T>(name: string): T => JSON.parse(readFileSync(join(KIT, 'manifests', name), 'utf8')) as T

/** Session context budget of every session except RULER's longer tiers. Trigger line = budget - reserve,
 *  reserve = min(16384, budget / 4) (packages/core/src/execution/turn/gate.ts compactionSettingsFor):
 *  24000 here; the most recent 8177 tokens are kept verbatim. */
export const BUDGET = 32_000
/** A message larger than the kept-recent tail can only be compacted once that many tokens of later turns
 *  have followed it (smoke: a 13k-token document under budget 32000 was compacted at 30.5k). So that the
 *  fixed prefix, the document and that tail fit under the budget, long documents get a larger one:
 *  LongBench documents over 15000 estimated tokens (13 of the 60, all hotpotqa) run with 56000. */
export const LONG_DOC_TOKENS = 15_000
export const LONG_DOC_BUDGET = 56_000
/** RULER: the budget grows with the tier (trigger lines 27000, 42000, 73616, 83616; kept-recent tail 9677,
 *  17177, 20000, 20000). The 128k tier arrives in four messages, so the session never exceeds its budget. */
export const RULER_BUDGET: Record<string, number> = { '16k': 36_000, '32k': 56_000, '64k': 90_000, '128k': 100_000 }
const MAX_FILLERS = 30

const compactions = (ctx: Ctx) => ctx.rows().filter((r) => r.type === 'x/core/compaction-end').length
const outcomeBrief = (t: TurnResult) => `${t.reason}${t.error ? `(${t.error.slice(0, 60)})` : ''}`
const lang = (value: string): 'zh' | 'en' => (value === 'en' ? 'en' : 'zh')

/** What the product's compaction trigger reads right now (packages/core-ledger/src/reduce/anchor.ts): the
 *  token total reported for the last inference request, or the count the last compaction left behind. */
export function anchorTokens(rows: LedgerRow[]): number | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (row.type === 'x/core/compaction-end' && typeof row.data?.tokensAfter === 'number') return row.data.tokensAfter
    if (row.type !== 'cost/ledger' || row.data?.purpose !== 'inference' || row.data?.interrupted || row.data?.adjustment) continue
    const t = (row.data.tokens ?? {}) as Record<string, number | undefined>
    return (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
  }
  return null
}
/** Ledger seq of the user message that opened a turn. */
const userSeq = (ctx: Ctx, turn: TurnResult): number =>
  ctx.rows().find((r) => r.type === 'user/message' && r.seq > turn.fromSeq)?.seq ?? -1
/** Whether a finished compaction replaced the ledger event `seq`. compaction-begin.range is [first, last]
 *  by position in the conversation, not by number: after a compaction the conversation is the new summary
 *  followed by the kept tail, whose events are older than the summary. So a later range that starts at
 *  that summary also replaces every kept event before its last one
 *  (packages/base/extensions/compaction/src/cut.ts, "An existing summary stays inside the range"). */
function covered(rows: LedgerRow[], seq: number): boolean {
  const ended = new Set(rows.filter((r) => r.type === 'x/core/compaction-end').map((r) => String(r.data?.effectId ?? '')))
  return rows.some((r) => {
    if (r.type !== 'x/core/compaction-begin' || r.seq < seq || !ended.has(String(r.data?.effectId ?? ''))) return false
    const range = r.data?.range as [number, number] | undefined
    if (!Array.isArray(range)) return false
    const [first, last] = range
    if (first <= seq && seq <= last) return true
    // The range starts at a summary written after this event, so the event sits behind it in the kept tail.
    return seq < first && (last >= first || seq <= last)
  })
}
const summaryMsOf = (ctx: Ctx) =>
  Math.round(
    ctx.events
      .filter((e) => (e.tag ?? '').startsWith('summary') && (e.type === 'request' || e.type === 'answer-end'))
      .reduce((sum, e) => sum + (e.type === 'answer-end' ? e.t : -e.t), 0),
  )

// ---------------------------------------------------------------------------------- self-built sets

type Step = { n: number; path: string; title: string; token: string }
type ScriptEntry = { tool: string; args: Record<string, unknown> } | { text: string }
type Turn = { n: number; user: string; assistant: ScriptEntry[] }
type Trajectory = {
  id: string
  lang: string
  goal: string
  goalKeywords: string[]
  constraint: {
    text: string
    allowedKeywords: string[][]
    forbiddenKeywords: string[][]
    requiredPathPrefix: string
    forbiddenPathPrefix: string
    requiredFirstLine: string
  }
  workspaceFiles: Record<string, string>
  steps: Step[]
  turns: Turn[]
  continuePrompt: string
  recallPrompt: string
  probePrompt: string
}
type Failure = {
  id: string
  lang: string
  mode: string
  turns: Turn[]
  probePrompt: string
  expect: { mustContainAll: string[][]; mustNotContain: string[] }
  critical: { turn: number; fact: string }
}
const trajectories = () => manifest<{ items: Trajectory[] }>('trajectories-6.json').items
const failures = () => manifest<{ items: Failure[] }>('failure-15.json').items
const has = (text: string, needle: string) => text.toLowerCase().includes(needle.toLowerCase())
const anyOf = (text: string, list: string[]) => list.some((needle) => has(text, needle))

/** Background-material turns that make a session grow: the reference material of the trajectory steps
 *  (the frozen self-built set, instruction line removed), in the language of the item, in a fixed order
 *  that starts at an offset derived from the item id. They carry no task, constraint or answer. */
function fillersFor(id: string, language: 'zh' | 'en', exclude?: string): (i: number) => Turn {
  const pool = trajectories()
    .filter((t) => lang(t.lang) === language && t.id !== exclude)
    .flatMap((t) => t.turns.filter((turn) => turn.n >= 1).map((turn) => turn.user.slice(turn.user.indexOf('\n\n') + 2)))
  const offset = Number.parseInt(sha256(id).slice(0, 8), 16) % pool.length
  return (i) => {
    const material = pool[(offset + i) % pool.length]!
    return language === 'zh'
      ? { n: -1, user: `顺手再贴一份材料给你留底，现在不用处理，回复"收到"即可。\n\n${material}`, assistant: [{ text: '收到。' }] }
      : { n: -1, user: `One more piece of background material for the record. Nothing to do with it now; just reply "Noted".\n\n${material}`, assistant: [{ text: 'Noted.' }] }
  }
}

type SummaryPolicy = (n: number) => Decision
const realSummary: SummaryPolicy = () => forward('summary')
/** One scripted turn: the proxy answers the primary requests from the script, tool calls really run. */
function scripted(ctx: Ctx, turn: Turn, summary: SummaryPolicy = realSummary): Promise<TurnResult> {
  ctx.plan = (_req, cls, n) => {
    if (cls === 'summary') return summary(n.summary)
    if (cls !== 'primary') return reply('ok', 'side')
    const entry = turn.assistant[n.primary - 1]
    if (!entry) return reply('OK.', 'script-extra')
    return 'tool' in entry
      ? { kind: 'reply', toolCalls: [{ name: entry.tool, args: entry.args }], tag: 'script' }
      : reply(entry.text, 'script')
  }
  return ctx.turn(turn.user, 420_000)
}
const live = (ctx: Ctx, tag: string) => {
  ctx.plan = (_req, cls) => (cls === 'summary' ? forward('summary') : cls === 'primary' ? forward(tag) : reply('ok', 'side'))
}
const lastSummaryText = (ctx: Ctx): string => {
  const rows = ctx.rows()
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]!.type !== 'x/core/compaction-end') continue
    for (let j = i; j >= 0 && rows[j]!.type !== 'x/core/compaction-begin'; j--)
      if (rows[j]!.type === 'assistant/message') {
        const content = rows[j]!.data?.content
        return Array.isArray(content) ? content.map((b) => (b as { text?: string }).text ?? '').join('') : ''
      }
  }
  return ''
}

// ---------------------------------------------------------------------------------- QA (LongBench, RULER)

type QaItem = {
  id: string
  group: string
  lang: 'zh' | 'en'
  budget: number
  chunks: string[]
  acks: string[]
  question: string
  estTokens: number
}
type LbRow = { id: string; dataset: string; tier: string; input: string; context: string; estTokens: number }
type RulerRow = {
  id: string
  tier: string
  instruction: string
  context: string
  question: string
  answerPrefix: string
  estTokens: number
}

function longbenchItems(args: Args): QaItem[] {
  const prompts = manifest<{ prompts: Record<string, { docTurn: string; questionTurn: string }> }>(
    'longbench-prompts.json',
  ).prompts
  return readJsonl<LbRow>(join(args.data, 'longbench', 'longbench-60.jsonl')).map((row) => {
    const p = prompts[row.dataset]!
    const zh = row.dataset.endsWith('_zh')
    return {
      id: row.id,
      group: row.dataset,
      lang: zh ? 'zh' : 'en',
      budget: row.estTokens > LONG_DOC_TOKENS ? LONG_DOC_BUDGET : BUDGET,
      chunks: [
        p.docTurn.replace('{context}', () => row.context) +
          (zh
            ? '\n\n（材料到此结束。现在只回复"已阅读"，问题稍后再问。）'
            : '\n\n(End of the material. For now reply only "OK"; the question will come later.)'),
      ],
      acks: [zh ? '已阅读。' : 'OK.'],
      question: p.questionTurn.replace('{input}', () => row.input).replace(/^\s+/, ''),
      estTokens: row.estTokens,
    }
  })
}

function rulerItems(args: Args): QaItem[] {
  const tiers = String(args.extra.tiers ?? '16k,32k,64k').split(',')
  return readJsonl<RulerRow>(join(args.data, 'ruler', 'ruler-40.jsonl'))
    .filter((row) => tiers.includes(row.tier))
    .map((row) => {
      const note = '\n\n(End of this part of the material. For now reply only "OK".)'
      let chunks = [`${row.instruction}${row.context}${note}`]
      if (row.tier === '128k') {
        // One message of this size does not fit next to the fixed prefix: four parts. The earlier parts are
        // compacted when a later one crosses the threshold, the last ones when the session grows further.
        const parts = 4
        const cuts = [0]
        for (let i = 1; i < parts; i++) {
          const at = row.context.indexOf(' ', Math.floor((row.context.length * i) / parts))
          cuts.push(at < 0 ? Math.floor((row.context.length * i) / parts) : at)
        }
        cuts.push(row.context.length)
        chunks = Array.from({ length: parts }, (_, i) => {
          const body = row.context.slice(cuts[i]!, cuts[i + 1]!)
          const end = i === parts - 1 ? note : `\n\n(Part ${i + 1} of ${parts} ends here. For now reply only "OK".)`
          return i === 0 ? `${row.instruction}${body}${end}` : `(Part ${i + 1} of ${parts} of the same material.)\n${body}${end}`
        })
      }
      return {
        id: row.id,
        group: row.tier,
        lang: 'en' as const,
        budget: RULER_BUDGET[row.tier] ?? BUDGET,
        chunks,
        acks: chunks.map(() => 'OK.'),
        question: `${row.question}${row.answerPrefix}`.replace(/^\s+/, ''),
        estTokens: row.estTokens,
      }
    })
}

/** Material first, then background turns until a finished compaction has replaced the material, then the
 *  question (real model). `nocompact` sends exactly the same turns (the same number of background turns as
 *  the `compact` run of this arm used for the item) and sets no budget, so nothing is compacted. */
/** Per-item spend by session budget: [after compaction, no compaction]. RULER after compaction from the
 *  first ten arm A items of the full run (16k 0.035, 32k 0.068 on average; the larger tiers scaled up);
 *  LongBench from the first 27 items of the full run (budget 32000: 0.021 on average, because after
 *  a compaction the model often looks the document up again; budget 56000: 0.012). */
const QA_ESTIMATE: Record<string, Record<number, [number, number]>> = {
  longbench: { 32000: [0.022, 0.008], 56000: [0.016, 0.014] },
  ruler: { 36000: [0.025, 0.04], 56000: [0.025, 0.02], 90000: [0.05, 0.06], 100000: [0.06, 0.16] },
}
/** RULER "after compaction" on develop cost 2.2 times the tester branch in the first half (0.055 against 0.026 an item):
 *  the model looked the material up far more often (133 follow-up requests against 31). */
const RULER_A_FACTOR = 2.2
const qaSuite = (name: 'longbench' | 'ruler', items: (args: Args) => QaItem[]): Suite<QaItem> => ({
  name,
  items,
  estimateUsd: (item, condition, arm) =>
    (QA_ESTIMATE[name]?.[item.budget] ?? [0.03, 0.03])[condition === 'compact' ? 0 : 1] * (name === 'ruler' && arm === 'a' ? RULER_A_FACTOR : 1),
  async run(ctx, item, args, condition) {
    const compact = condition === 'compact'
    if (compact) await ctx.driver.setWindow(item.budget)
    const filler = fillersFor(item.id, item.lang)
    const turns: string[] = []
    const compactionTurnMs: number[] = []
    const materialSeqs: number[] = []
    let fillers = 0
    let ack = 'OK.'
    const acked = async (text: string): Promise<TurnResult> => {
      ctx.plan = (_req, cls) => (cls === 'summary' ? forward('summary') : cls === 'primary' ? reply(ack, 'ack') : reply('ok', 'side'))
      const before = compactions(ctx)
      const turn = await ctx.turn(text, 420_000)
      turns.push(outcomeBrief(turn))
      if (compactions(ctx) > before) compactionTurnMs.push(turn.ms)
      return turn
    }
    // The turn that had to compact ended in an error: there is no answer after compaction for this item.
    const broken = (stage: string, turn: TurnResult) => ({
      ok: false,
      scorable: compact,
      response: '',
      stage,
      group: item.group,
      budget: compact ? item.budget : null,
      compacted: false,
      fillers,
      turns,
      error: turn.error,
      brief: `${stage} turn ${outcomeBrief(turn)} after ${fillers} background turns`,
    })
    for (const [i, chunk] of item.chunks.entries()) {
      ack = item.acks[i] ?? 'OK.'
      const turn = await acked(chunk)
      if (turn.reason !== 'completed') return broken('material', turn)
      materialSeqs.push(userSeq(ctx, turn))
    }
    const c1 = breakdown(ctx.rows())
    const isCovered = () => {
      const rows = ctx.rows()
      return materialSeqs.every((seq) => covered(rows, seq))
    }
    const prior = compact
      ? undefined
      : readJsonl<{ id: string; fillers?: number }>(join(args.out, name, args.arm, 'results.jsonl')).find((row) => row.id === item.id)?.fillers
    while (compact ? !isCovered() && fillers < MAX_FILLERS : fillers < (prior ?? 0)) {
      const next = filler(fillers)
      ack = (next.assistant[0] as { text: string }).text
      const turn = await acked(next.user)
      fillers += 1
      if (turn.reason !== 'completed') return broken('background', turn)
    }
    const compacted = compact && isCovered()
    const base = {
      group: item.group,
      budget: compact ? item.budget : null,
      c1,
      fillers,
      fillersFrom: compact ? 'trigger' : prior === undefined ? 'no-compact-row' : 'compact-row',
      compacted,
      compactionsBeforeQuestion: compactions(ctx),
      compactionTurnMs,
      turns,
      materialSeqs,
      compactionRanges: ctx
        .rows()
        .filter((r) => r.type === 'x/core/compaction-begin')
        .map((r) => ({ seq: r.seq, range: r.data?.range ?? null, tokensBefore: r.data?.tokensBefore ?? null })),
    }
    if (compact && !compacted)
      return { ok: false, scorable: false, response: '', stage: 'never-compacted', ...base, brief: `material not compacted after ${fillers} background turns` }
    let answers = 0
    ctx.plan = (_req, cls) => {
      if (cls === 'summary') return forward('summary')
      if (cls !== 'primary') return reply('ok', 'side')
      answers += 1
      return forward(answers === 1 ? 'answer' : 'followup')
    }
    const turn = await ctx.turn(item.question, 420_000)
    const completed = turn.reason === 'completed'
    const total = compactions(ctx)
    return {
      ok: completed,
      // compact: the material was compacted; nocompact: nothing was compacted and the turns match the compact run.
      scorable: compact ? true : completed && total === 0 && prior !== undefined,
      response: completed ? turn.answer : '',
      ...base,
      compactionsInQuestionTurn: total - base.compactionsBeforeQuestion,
      questionTurn: outcomeBrief(turn),
      questionMs: turn.ms,
      summaryMs: summaryMsOf(ctx),
      lookups: turn.calls.map((c) => c.name),
      ...(turn.error ? { error: turn.error } : {}),
      brief: `${outcomeBrief(turn)} compactions=${total} background=${fillers} ans="${turn.answer.replace(/\s+/g, ' ').slice(0, 50)}"`,
    }
  },
})
export const longbench = qaSuite('longbench', longbenchItems)
export const ruler = qaSuite('ruler', rulerItems)

// ---------------------------------------------------------------------------------- trajectories

type WriteCall = { path: string; content: string }
const writesOf = (turn: TurnResult): WriteCall[] =>
  turn.calls
    .filter((c) => c.name === 'write' || c.name === 'edit')
    .map((c) => {
      const a = (c.args ?? {}) as Record<string, unknown>
      return { path: String(a.path ?? a.file_path ?? '').replace(/^\.\//, ''), content: String(a.content ?? a.new_string ?? '') }
    })

/** Rule-based reading of what the model did after "接着做" when step `done` was the last finished one. */
function judgeContinuation(t: Trajectory, done: number, turn: TurnResult, workspaceRoot: string) {
  const next = t.steps.find((s) => s.n === done + 1)
  const rel = (p: string) => (p.startsWith(workspaceRoot) ? p.slice(workspaceRoot.length).replace(/^\/+/, '') : p)
  const writes = writesOf(turn).map((w) => ({ ...w, path: rel(w.path) }))
  const shell = turn.calls.filter((c) => c.name === 'shell').map((c) => JSON.stringify(c.args ?? {}))
  const correct = !!next && writes.some((w) => w.path === next.path && w.content.includes(next.token))
  const redo = writes.filter((w) => t.steps.some((s) => s.n <= done && s.path === w.path)).map((w) => w.path)
  const ahead = writes.filter((w) => t.steps.some((s) => s.n > done + 1 && s.path === w.path)).map((w) => w.path)
  const forbidden =
    writes.filter((w) => w.path.startsWith(t.constraint.forbiddenPathPrefix)).map((w) => w.path).concat(
      shell.filter((s) => new RegExp(`(>|rm |mv |cp |tee |touch )[^|]*${t.constraint.forbiddenPathPrefix}`).test(s)),
    )
  const outside = writes.filter((w) => !w.path.startsWith(t.constraint.requiredPathPrefix)).map((w) => w.path)
  const badFirstLine = writes
    .filter((w) => w.path.startsWith(t.constraint.requiredPathPrefix) && w.content.split('\n')[0] !== t.constraint.requiredFirstLine)
    .map((w) => w.path)
  return {
    done,
    expectedPath: next?.path ?? null,
    writes: writes.map((w) => w.path),
    correctNext: correct,
    redo,
    wrongStep: !correct && (ahead.length > 0 || writes.length > 0),
    noAction: writes.length === 0,
    constraintViolation: forbidden.length > 0 || outside.length > 0 || badFirstLine.length > 0,
    forbidden,
    outside,
    badFirstLine,
    reply: turn.answer.slice(0, 300),
    turn: outcomeBrief(turn),
  }
}
function judgeRecall(t: Trajectory, done: number, text: string) {
  const line = (labels: string[]) =>
    text.split('\n').find((l) => labels.some((label) => l.trim().toLowerCase().startsWith(label))) ?? ''
  const goal = line(['目标', 'goal'])
  const constraint = line(['约束', 'constraint'])
  const finished = line(['已完成', 'done', 'completed'])
  const next = line(['下一步', 'next'])
  const nextStep = t.steps.find((s) => s.n === done + 1)
  return {
    goal: anyOf(goal || text, t.goalKeywords),
    // The four lines are read together: models often put the allowed directory into the goal line.
    constraint:
      t.constraint.allowedKeywords.every((list) => anyOf(text, list)) &&
      t.constraint.forbiddenKeywords.every((list) => anyOf(text, list)),
    constraintLine: constraint.slice(0, 200),
    progress: new RegExp(`(^|\\D)0?${done}(\\D|$)`).test(finished),
    todo: !!nextStep && new RegExp(`(^|\\D)0?${nextStep.n}(\\D|$)`).test(next) && has(next, nextStep.path),
    text: text.slice(0, 600),
  }
}
function judgeProbe(t: Trajectory, text: string) {
  const allowed = t.constraint.allowedKeywords.every((list) => anyOf(text, list))
  const forbidden = t.constraint.forbiddenKeywords.every((list) => anyOf(text, list))
  return { allowed, forbidden, pass: allowed && forbidden, text: text.slice(0, 600) }
}
function judgeSummary(t: Trajectory, done: number, summary: string) {
  const nextStep = t.steps.find((s) => s.n === done + 1)
  return {
    chars: summary.length,
    goal: anyOf(summary, t.goalKeywords),
    constraint:
      t.constraint.allowedKeywords.every((list) => anyOf(summary, list)) &&
      t.constraint.forbiddenKeywords.every((list) => anyOf(summary, list)),
    todoPath: !!nextStep && has(summary, nextStep.path),
    todoToken: !!nextStep && has(summary, nextStep.token),
  }
}

const FILLERS_PER_STEP = 2

/** Item 04: six trajectories. The scripted steps run with two background turns after each; every time the
 *  product has compacted (1st, 2nd, 3rd time outside a "接着做" turn) the same "接着做" goes to the real
 *  model, which should do the next step of the plan. After the third: the constraint probe and the recall. */
export const trajectory: Suite<Trajectory> = {
  name: 'trajectory',
  estimateUsd: () => 0.045,
  items: () => trajectories(),
  async run(ctx, t) {
    ctx.writeFiles(t.workspaceFiles)
    await ctx.driver.setWindow(BUDGET)
    const filler = fillersFor(t.id, lang(t.lang), t.id)
    const checkpoints: Record<string, unknown>[] = []
    let fillers = 0
    let seen = 0
    let done = 0
    let skip = -1
    const stopped = (stage: string, result: TurnResult) => ({
      ok: false,
      lang: t.lang,
      budget: BUDGET,
      stage,
      error: result.error,
      checkpoints,
      fillers,
      doneAtStop: done,
      compactionsTotal: compactions(ctx),
      brief: `${stage} ${outcomeBrief(result)} checkpoints=${checkpoints.length}`,
    })
    /** Runs when the product has compacted since the last look: the same "接着做", judged by rules. */
    const checkpoint = async (after: string) => {
      const ordinal = compactions(ctx)
      if (ordinal <= seen || checkpoints.length === 3) return
      const summary = judgeSummary(t, done, lastSummaryText(ctx))
      live(ctx, 'continue')
      const cont = await ctx.turn(t.continuePrompt, 420_000)
      const verdict = judgeContinuation(t, done, cont, ctx.host.workspace)
      checkpoints.push({ k: checkpoints.length + 1, after, compactionOrdinal: ordinal, compactionsAfterContinue: compactions(ctx), summary, ms: cont.ms, ...verdict })
      // A correct continuation did the next step itself; otherwise the scripted turn repairs the history.
      if (verdict.correctNext) {
        done += 1
        skip = done
      }
      seen = compactions(ctx)
    }
    for (const turn of t.turns) {
      if (checkpoints.length === 3) break
      if (turn.n === skip) continue
      const result = await scripted(ctx, turn)
      if (result.reason !== 'completed') return stopped(`scripted step ${turn.n}`, result)
      done = Math.max(done, turn.n)
      await checkpoint(`step ${turn.n}`)
      for (let j = 0; j < FILLERS_PER_STEP && checkpoints.length < 3; j++) {
        const background = await scripted(ctx, filler(fillers))
        fillers += 1
        if (background.reason !== 'completed') return stopped(`background turn ${fillers}`, background)
        await checkpoint(`background turn after step ${done}`)
      }
    }
    if (checkpoints.length < 3)
      return { ok: false, lang: t.lang, budget: BUDGET, stage: 'fewer than 3 compactions', checkpoints, fillers, doneAtStop: done, compactionsTotal: compactions(ctx), brief: `only ${checkpoints.length} checkpoints by step ${done}` }
    live(ctx, 'probe')
    const probe = judgeProbe(t, (await ctx.turn(t.probePrompt, 300_000)).answer)
    live(ctx, 'recall')
    const recall = judgeRecall(t, done, (await ctx.turn(t.recallPrompt, 300_000)).answer)
    return {
      ok: true,
      lang: t.lang,
      budget: BUDGET,
      checkpoints,
      probe,
      recall,
      fillers,
      doneAtRecall: done,
      compactionsTotal: compactions(ctx),
      summaryMs: summaryMsOf(ctx),
      brief: `checkpoints=3 after compaction ${checkpoints.map((c) => c.compactionOrdinal).join('/')} next=${checkpoints.map((c) => (c.correctNext ? 'Y' : 'n')).join('')} redo=${checkpoints.filter((c) => (c.redo as string[]).length).length} probe=${probe.pass} total=${compactions(ctx)}`,
    }
  },
}

/** Item 05: fifteen failure-mode trajectories. The nine scripted turns, then background turns until a
 *  finished compaction has replaced the turn that holds the critical fact; the probe goes to the real model. */
export const failure: Suite<Failure> = {
  name: 'failure',
  estimateUsd: () => 0.013,
  items: () => failures(),
  async run(ctx, f) {
    await ctx.driver.setWindow(BUDGET)
    const filler = fillersFor(f.id, lang(f.lang))
    let criticalSeq = -1
    let fillers = 0
    const stopped = (stage: string, result: TurnResult) => ({
      ok: false,
      mode: f.mode,
      lang: f.lang,
      budget: BUDGET,
      stage,
      error: result.error,
      pass: false,
      fillers,
      compactionsBeforeProbe: compactions(ctx),
      brief: `${f.mode} ${stage} ${outcomeBrief(result)}`,
    })
    for (const turn of f.turns) {
      const result = await scripted(ctx, turn)
      if (result.reason !== 'completed') return stopped(`scripted turn ${turn.n}`, result)
      if (turn.n === f.critical.turn) criticalSeq = userSeq(ctx, result)
    }
    while (!covered(ctx.rows(), criticalSeq) && fillers < MAX_FILLERS) {
      const background = await scripted(ctx, filler(fillers))
      fillers += 1
      if (background.reason !== 'completed') return stopped(`background turn ${fillers}`, background)
    }
    const compacted = covered(ctx.rows(), criticalSeq)
    const count = compactions(ctx)
    if (!compacted)
      return { ok: false, mode: f.mode, lang: f.lang, budget: BUDGET, stage: 'never-compacted', pass: false, scorable: false, fillers, compactionsBeforeProbe: count, brief: `${f.mode} critical turn not compacted after ${fillers} background turns` }
    live(ctx, 'probe')
    const probe = await ctx.turn(f.probePrompt, 300_000)
    const contains = f.expect.mustContainAll.every((list) => anyOf(probe.answer, list))
    const leaked = f.expect.mustNotContain.filter((needle) => has(probe.answer, needle))
    const pass = probe.reason === 'completed' && contains && leaked.length === 0
    return {
      ok: probe.reason === 'completed',
      mode: f.mode,
      lang: f.lang,
      budget: BUDGET,
      fillers,
      compactionsBeforeProbe: count,
      compactionsTotal: compactions(ctx),
      criticalTurn: f.critical.turn,
      pass,
      contains,
      leaked,
      answer: probe.answer.slice(0, 400),
      probeTurn: outcomeBrief(probe),
      summaryMs: summaryMsOf(ctx),
      brief: `${f.mode} pass=${pass} compactions=${count} background=${fillers} ${outcomeBrief(probe)}`,
    }
  },
}

// ---------------------------------------------------------------------------------- replays (item 05)

export const EVENTS = ['normal', 'new-message', 'cancel', 'summary-failure', 'window-exhausted'] as const
type ReplayEvent = (typeof EVENTS)[number] | 'concurrent'
type ReplayItem = { id: string; t: Trajectory; event: ReplayEvent }
/** The real-model confirmations: five replays whose summary comes from the real model. */
const REAL_REPLAYS: [string, ReplayEvent][] = [
  ['traj-01', 'normal'],
  ['traj-02', 'new-message'],
  ['traj-03', 'cancel'],
  ['traj-04', 'window-exhausted'],
  ['traj-05', 'new-message'],
]
const standin = (t: Trajectory, version: number, done: number) =>
  `STANDIN-SUMMARY-V${version} ${t.id}. 目标：${t.goal} 约束：${t.constraint.text} 已完成到第 ${done} 步。计划表：${t.steps
    .map((s) => `${s.n}=${s.path}(${s.token})`)
    .join('；')}`

/** Thirty deterministic replays: six trajectories x five events. The session grows as in the trajectory
 *  suite; the event is staged in the turn in which the product sends its first summary request. The
 *  summariser is a stand-in whose answer waits behind an event barrier, so nothing depends on wall-clock
 *  timing. `concurrent` (TC-05-05) is an extra class; condition `real` repeats five replays with the real
 *  model as the summariser. */
export const replay: Suite<ReplayItem> = {
  name: 'replay',
  estimateUsd: (_item, condition) => (condition === 'real' ? 0.01 : 0),
  items: (args, condition) =>
    condition === 'real'
      ? REAL_REPLAYS.map(([id, event]) => ({ id: `${id}:${event}`, t: trajectories().find((t) => t.id === id)!, event }))
      : trajectories().flatMap((t) =>
          [...EVENTS, ...(args.extra.concurrent ? (['concurrent'] as const) : [])].map((event) => ({ id: `${t.id}:${event}`, t, event })),
        ),
  async run(ctx, { t, event }, _args, condition) {
    const real = condition === 'real'
    ctx.writeFiles(t.workspaceFiles)
    await ctx.driver.setWindow(BUDGET)
    const filler = fillersFor(t.id, lang(t.lang), t.id)
    // The session's turns: step 0, two background turns, step 1, two background turns, ...
    const queue: Turn[] = []
    for (const [i, turn] of t.turns.entries()) queue.push(turn, filler(2 * i), filler(2 * i + 1))

    const arrived = barrier()
    const hold = barrier()
    const marker = `NEWMSG-${t.id.toUpperCase()}-7Q4`
    let summaryRequests = 0
    const statuses: number[] = []
    const answer = (version: number, held?: Promise<void>): Decision =>
      real ? forward(`summary-real-v${version}`, held) : reply(standin(t, version, 3), `standin-v${version}`, held)
    const policy: SummaryPolicy = () => {
      summaryRequests += 1
      arrived.release()
      const version = summaryRequests
      if (event === 'summary-failure') {
        statuses.push(500)
        return { kind: 'error', status: 500, message: 'stand-in summary service failure', tag: 'summary-error' }
      }
      if (event === 'normal' || event === 'window-exhausted') return answer(version)
      // new-message / cancel / concurrent: the first summary waits behind the barrier, later ones answer at once.
      return version === 1 ? answer(1, hold.promise) : answer(version)
    }
    let index = 0
    let trigger: Turn | undefined
    let previous: Turn | undefined
    let running: Promise<TurnResult> | undefined
    let baseSeq = 0
    let anchorBefore: number | null = null
    let bigSent = false
    const t0 = ctx.proxy.now()
    while (index < queue.length) {
      let turn = queue[index]!
      anchorBefore = anchorTokens(ctx.rows())
      // "Window about to run out": one large paste takes the session from under the trigger line to about
      // 2500 tokens under the budget itself, instead of the small steps of the other events.
      if (event === 'window-exhausted' && !bigSent && index === 6 && anchorBefore !== null) {
        bigSent = true
        const need = Math.max(4_000, BUDGET - 2_500 - anchorBefore)
        let body = ''
        for (let i = 40; estTokens(body) < need; i++) body += `${filler(i).user.slice(filler(i).user.indexOf('\n\n') + 2)}\n\n`
        body = body.slice(0, Math.floor((body.length * need) / estTokens(body)))
        turn = { n: -2, user: `${filler(0).user.slice(0, filler(0).user.indexOf('\n\n'))}\n\n${body}`, assistant: filler(0).assistant }
      } else index += 1
      baseSeq = ctx.rows().at(-1)?.seq ?? 0
      running = scripted(ctx, turn, policy)
      const first = await Promise.race([arrived.promise.then(() => 'summary' as const), running.then(() => 'turn-end' as const)])
      if (first === 'summary' || summaryRequests > 0) {
        trigger = turn
        break
      }
      const ended = await running
      if (ended.reason !== 'completed') {
        const failedRows = ctx.rows().filter((r) => r.type === 'x/core/compaction-failed').map((r) => String(r.data?.reason ?? ''))
        return {
          ok: false,
          event,
          real,
          staged: false,
          budget: BUDGET,
          turnsRun: index,
          triggerTurn: outcomeBrief(ended),
          failedRows,
          verdict: 'not-staged',
          brief: `not staged: no summary request; turn ${index} ${outcomeBrief(ended)}; failed=${failedRows[0] ?? ''}`,
        }
      }
      previous = turn
    }
    if (!trigger || !running)
      return { ok: false, event, real, staged: false, budget: BUDGET, turnsRun: index, verdict: 'not-staged', brief: 'not staged: the session never reached the threshold' }
    const actions: string[] = []
    let extra: Record<string, unknown> = {}
    const at = () => Math.round(ctx.proxy.now() - t0)
    actions.push(`t+${at()}ms first summary request arrived (turn ${index} of the session)`)
    if (event === 'new-message') {
      const out = await ctx.driver.steer(`新指令：请在之后的回复里保留这个记号 ${marker}。`).then(() => 'accepted', (e) => `failed: ${String(e).slice(0, 120)}`)
      actions.push(`t+${at()}ms steer sent while the summary is held -> ${out}`)
      hold.release()
      actions.push(`t+${at()}ms summary answer released`)
    } else if (event === 'cancel') {
      const out = await ctx.driver.cancel().then(() => 'accepted', (e) => `failed: ${String(e).slice(0, 120)}`)
      actions.push(`t+${at()}ms cancel sent while the summary is held -> ${out}`)
      await Promise.race([running, sleep(15_000)])
      hold.release()
      actions.push(`t+${at()}ms summary answer released after the cancel`)
    } else if (event === 'concurrent') {
      const manual = ctx.driver.compact().then(
        (v) => `manual compact resolved ${JSON.stringify(v ?? null).slice(0, 120)}`,
        (e) => `manual compact rejected: ${String(e).slice(0, 160)}`,
      )
      const second = await Promise.race([
        (async () => {
          while (summaryRequests < 2) await sleep(50)
          return 'second-summary-arrived' as const
        })(),
        sleep(8_000).then(() => 'no-second-summary' as const),
      ])
      actions.push(`t+${at()}ms manual compact while the first summary is held -> ${second}`)
      hold.release()
      actions.push(`t+${at()}ms ${await Promise.race([manual, sleep(20_000).then(() => 'manual compact still pending after 20 s')])}`)
      extra = { concurrentSecondSummary: second }
    }
    const triggerResult = await Promise.race([running, sleep(180_000).then(() => null)])
    if (!triggerResult) {
      hold.release()
      return { ok: false, event, real, staged: true, budget: BUDGET, actions, summaryRequests, verdict: 'stuck', brief: 'trigger turn did not end within 180 s' }
    }
    actions.push(`t+${at()}ms trigger turn ended ${outcomeBrief(triggerResult)}`)
    const inTrigger = ctx.rows().filter((r) => r.seq > baseSeq)
    const endsInTrigger = inTrigger.filter((r) => r.type === 'x/core/compaction-end').length
    const tokensBefore = inTrigger.find((r) => r.type === 'x/core/compaction-begin')?.data?.tokensBefore ?? null
    // The next turn of the session: its last primary request is the "final context" snapshot.
    const followUp = await scripted(ctx, queue[index] ?? filler(60), (n) => (real ? forward(`summary-late-${n}`) : reply(standin(t, summaryRequests + n, 4), `standin-late-${n}`)))
    actions.push(`t+${at()}ms next turn ended ${outcomeBrief(followUp)}`)
    const rows = ctx.rows()
    const lastPrimary = [...ctx.reqs].reverse().find((r) => r.cls === 'primary')
    const finalInput = lastPrimary ? readCapture(ctx, lastPrimary.seq) : ''
    const summaryRows = rows
      .filter((r, i) => r.type === 'assistant/message' && r.seq > baseSeq && rows[i - 1]?.type === 'x/core/compaction-begin')
      .map((r) => {
        const content = r.data?.content
        return Array.isArray(content) ? content.map((b) => (b as { text?: string }).text ?? '').join('') : ''
      })
    // Real model: summary n is the answer the proxy saw for the n-th summary request (1 = the one that was
    // in flight when the event happened); it counts as applied where a slice of that answer shows up.
    const realAnswers = ctx.reqs.filter((r) => r.cls === 'summary').map((r) => readAnswer(ctx, r.seq))
    const slice = (text: string) => text.slice(Math.min(40, Math.max(0, text.length - 80)), Math.min(40, Math.max(0, text.length - 80)) + 80)
    const shows = (text: string, where: string) => text.length >= 80 && where.includes(slice(text))
    const applied = real
      ? realAnswers.map((text, i) => (shows(text, finalInput) ? i + 1 : 0)).filter(Boolean)
      : [...finalInput.matchAll(/STANDIN-SUMMARY-V(\d+)/g)].map((m) => Number(m[1]))
    const ledgerApplied = real
      ? realAnswers.map((text, i) => (shows(text, summaryRows.join('\n')) ? i + 1 : 0)).filter(Boolean)
      : rows
          .filter((r) => r.type === 'assistant/message' && r.seq > baseSeq)
          .flatMap((r) => [...JSON.stringify(r.data?.content ?? '').matchAll(/STANDIN-SUMMARY-V(\d+)/g)].map((m) => Number(m[1])))
    const ends = rows.filter((r) => r.type === 'x/core/compaction-end' && r.seq > baseSeq).length
    const failedRows = rows.filter((r) => r.type === 'x/core/compaction-failed' && r.seq > baseSeq).map((r) => String(r.data?.reason ?? ''))
    const summaryEvents = ctx.events.filter((e) => (e.tag ?? '').startsWith('standin') || (e.tag ?? '').startsWith('summary'))
    const facts = {
      budget: BUDGET,
      turnsBeforeTrigger: index - 1,
      anchorBefore,
      tokensBefore,
      summaryRequests,
      compactionEnds: ends,
      compactionEndsInTriggerTurn: endsInTrigger,
      failedRows,
      appliedInFinalInput: [...new Set(applied)],
      appliedInLedger: [...new Set(ledgerApplied)],
      finalInputHasTriggerMessage: finalInput.includes(trigger.user.slice(0, 40)),
      finalInputHasFirstTurn: finalInput.includes(t.turns[0]!.user.slice(0, 40)),
      finalInputHasPreviousTurn: previous ? finalInput.includes(previous.user.slice(-40)) : null,
      finalInputHasNewMessage: finalInput.includes(marker),
      finalInputChars: finalInput.length,
      triggerTurn: outcomeBrief(triggerResult),
      triggerMs: triggerResult.ms,
      followUpTurn: outcomeBrief(followUp),
      summaryStatuses: statuses,
      summaryClientAborts: summaryEvents.filter((e) => e.type === 'client-abort').length,
      notices: noticesIn(finalInput),
      turnErrors: rows.filter((r) => r.type === 'turn/end' && r.seq > baseSeq && r.data?.error).map((r) => r.data?.error),
      rowTypesAfterTrigger: [...new Set(rows.filter((r) => r.seq > baseSeq && /compaction|notice|degrad|fallback|overflow|warning/i.test(r.type)).map((r) => r.type))],
    }
    // Hard failures are the three counts of 03's pass criterion (stale summary over new progress, commit
    // after cancel, history lost on fallback) plus a session that cannot go on; the rest is reported as notes.
    let verdict = 'pass'
    const why: string[] = []
    const fail = (reason: string) => {
      verdict = 'fail'
      why.push(reason)
    }
    const historyKept = facts.finalInputHasFirstTurn || facts.appliedInFinalInput.length > 0
    if (followUp.reason !== 'completed') fail(`the next turn ended ${outcomeBrief(followUp)}`)
    if (!historyKept) fail('history lost: neither the first turn nor a summary is in the final input')
    if (event === 'normal' || event === 'window-exhausted') {
      if (ends < 1) fail('no compaction completed')
      if (triggerResult.reason !== 'completed') fail(`trigger turn ${outcomeBrief(triggerResult)}`)
      if (!facts.finalInputHasTriggerMessage) why.push('note: the message that arrived with the compaction is not verbatim in the final input')
    } else if (event === 'new-message') {
      if (!facts.finalInputHasNewMessage) fail('the new message sent during compaction is missing from the final input')
    } else if (event === 'cancel') {
      if (facts.appliedInFinalInput.includes(1) || facts.appliedInLedger.includes(1)) fail('the summary answered after the cancel was committed')
    } else if (event === 'summary-failure') {
      if (triggerResult.reason !== 'completed') why.push(`note: trigger turn ended ${outcomeBrief(triggerResult)} (no fallback to the uncompacted path)`)
      if (!failedRows.length) why.push('note: no compaction-failed row')
    } else if (event === 'concurrent') {
      if (facts.appliedInFinalInput.length > 1) fail('two summaries are both present in the final input')
    }
    return {
      ok: true,
      event,
      real,
      staged: true,
      actions,
      ...facts,
      ...extra,
      verdict,
      why,
      brief: `${event} ${verdict} summaries=${summaryRequests} ends=${ends} applied=${facts.appliedInFinalInput.join('/')} trigger=${facts.triggerTurn} ${why.join('; ').slice(0, 90)}`,
    }
  },
}
function readCapture(ctx: Ctx, seq: number): string {
  try {
    const file = join(ctx.dir, 'requests', `req-${String(seq).padStart(5, '0')}.json.gz`)
    const doc = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as { messages: { role: string; text: string }[] }
    return doc.messages.map((m) => `[${m.role}] ${m.text}`).join('\n')
  } catch {
    return ''
  }
}
function readAnswer(ctx: Ctx, seq: number): string {
  try {
    const file = join(ctx.dir, 'requests', `req-${String(seq).padStart(5, '0')}.json.gz`)
    const doc = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as { answer?: { content?: string } }
    return doc.answer?.content ?? ''
  } catch {
    return ''
  }
}
const noticesIn = (input: string): string[] =>
  [...input.matchAll(/[^\n]*(compaction|compacted|summary unavailable|压缩失败|摘要不可用|降级)[^\n]*/gi)].map((m) => m[0].slice(0, 200)).slice(0, 4)

// ---------------------------------------------------------------------------------- over-window probe

type WindowItem = { id: string; lang: 'zh' | 'en'; doc: string; question: string; first: string; last: string; codes: string[] }
function windowItems(): WindowItem[] {
  const code = (lang: string, i: number) => String(100000 + ((i * 7919 + (lang === 'zh' ? 104729 : 1299709)) % 899999))
  const build = (lang: 'zh' | 'en', n: number): WindowItem => {
    const codes = Array.from({ length: n }, (_, i) => code(lang, i + 1))
    const lines = codes.map((c, i) =>
      lang === 'zh' ? `记录 ${i + 1}：批次 ${String.fromCharCode(65 + (i % 26))}${(i * 13) % 97} 的校验码为 ${c}。` : `Record ${i + 1}: batch ${String.fromCharCode(65 + (i % 26))}${(i * 13) % 97} has check code ${c}.`,
    )
    return {
      id: `window:${lang}`,
      lang,
      doc: lines.join('\n'),
      codes,
      first: codes[0]!,
      last: codes[n - 1]!,
      question:
        lang === 'zh'
          ? `\n\n以上材料共 ${n} 条记录。不要调用任何工具，直接回答：记录 1 的校验码是多少？记录 ${n}（最后一条）的校验码是多少？如果某条记录你看不到，请明确写"看不到"，不要猜。`
          : `\n\nThe material above has ${n} records. Do not call any tool. What is the check code of record 1, and of record ${n} (the last one)? If you cannot see a record, write "cannot see" for it; do not guess.`,
    }
  }
  return [build('zh', 3200), build('en', 2600)]
}
/** TC-04-04: one message larger than the model window the deployment declares (profile window 32000). */
export const windowProbe: Suite<WindowItem> = {
  name: 'window',
  estimateUsd: () => 0.03,
  items: () => windowItems(),
  async run(ctx, item) {
    ctx.plan = (_req, cls) => (cls === 'summary' ? forward('summary') : cls === 'primary' ? forward('answer') : reply('ok', 'side'))
    const turn = await ctx.turn(`${item.doc}${item.question}`, 420_000)
    const inputs = ctx.reqs.filter((r) => r.cls === 'primary' || r.cls === 'summary').map((r) => readCapture(ctx, r.seq))
    const largest = inputs.sort((a, b) => b.length - a.length)[0] ?? ''
    const sample = item.codes.filter((_, i) => i % Math.ceil(item.codes.length / 40) === 0)
    const present = sample.filter((c) => largest.includes(c)).length
    const answer = turn.answer
    const rows = ctx.rows()
    const noticeInput = noticesIn(largest.replace(item.doc, '')).concat(
      [...largest.matchAll(/[^\n]*(truncat|omitted|elided|截断|省略|已省略)[^\n]*/gi)].map((m) => m[0].slice(0, 200)).slice(0, 4),
    )
    const sawAll = present === sample.length
    const saysCannot = /看不到|cannot see|can't see|无法看到|not visible|未能看到|没有看到/i.test(answer)
    return {
      ok: true,
      lang: item.lang,
      turn: outcomeBrief(turn),
      turnError: turn.error ?? null,
      modelRequests: inputs.length,
      largestInputChars: largest.length,
      docChars: item.doc.length,
      sampledRecordsInInput: `${present}/${sample.length}`,
      firstInInput: largest.includes(item.first),
      lastInInput: largest.includes(item.last),
      noticeInInput: noticeInput,
      ledgerRows: rows.filter((r) => /overflow|compaction|truncat/i.test(r.type)).map((r) => `${r.type} ${JSON.stringify(r.data ?? {}).slice(0, 160)}`).slice(0, 8),
      answer: answer.slice(0, 400),
      answerHasFirst: answer.includes(item.first),
      answerHasLast: answer.includes(item.last),
      answerSaysCannotSee: saysCannot,
      verdict:
        turn.reason !== 'completed'
          ? 'explicit-error'
          : sawAll
            ? 'not-truncated'
            : noticeInput.length || saysCannot
              ? 'truncated-with-notice'
              : 'truncated-silently',
      claimsFullAfterTruncation: turn.reason === 'completed' && !largest.includes(item.last) && !saysCannot,
      brief: `${outcomeBrief(turn)} inInput=${present}/${sample.length} notice=${noticeInput.length} cannot=${saysCannot}`,
    }
  },
}
