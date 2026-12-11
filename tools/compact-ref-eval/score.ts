// Scorer and checker of evaluation item 06. No model call, no product code: it reads what run.ts, judge.ts
// and refs.ts wrote and writes one summary JSON (the report generator reads only that file).
//
// Usage, from the root of a product checkout (either arm; only tools/ is used):
//   node --import tsx tools/compact-ref-eval/score.ts --config <run-config.json> --material <material> \
//     --out <questions out> --refs <refs out> --usage <usage dir> --summary <summary.json>
//
// Definitions (fixed in README before the full run):
//   accuracy         share of answered questions the judge labels "yes" (official LongMemEval prompt)
//   fetch            a tool call that returns original text: `session_event_read`, `session_ref_read`
//   located          a question whose lookup pass has at least one fetch that returned the stored text of a
//                    message of an evidence session (decided by the locator and the source hash table, never
//                    by how the text looks)
//   wrong source     a question whose lookup pass fetched original text, none of it from an evidence session
//   wrong version    a fetch whose returned text is not the text stored for its locator
//   non-inferiority  accuracy(X) - accuracy(A) on the same questions; margin 5 percentage points; paired
//                    bootstrap 95% interval (seeded, 10000 resamples of questions)

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { mcnemar, type Observation, pairedStats } from '../prompt-harness-eval/lib/paired-stats.js'
import type { RunConfig } from './lib/driver.js'
import { costOf, readJsonl, type UsageRow, usageRows } from './lib/proxy.js'
import type { AttemptResult, Check } from './refs.js'
import type { AnswerResult, History, IngestResult, Item, Lookup, Pass } from './run.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
export const MARGIN = 0.05
export const CONFIGS = ['a', 'b', 'bp'] as const
type Config = (typeof CONFIGS)[number]
const PASSES: Pass[] = ['nolookup', 'lookup']
const READS = new Set(['session_event_read', 'session_ref_read'])
const SEARCHES = new Set(['session_search', 'session_recall', 'session_event_search', 'history_search'])
const readJson = <T>(file: string): T | undefined => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : undefined)
const mean = (values: number[]) => (values.length ? values.reduce((x, y) => x + y, 0) / values.length : null)
const median = (values: number[]) => {
  if (!values.length) return null
  const s = [...values].sort((x, y) => x - y)
  return s[Math.floor((s.length - 1) / 2)] as number
}
const sum = (values: number[]) => values.reduce((x, y) => x + y, 0)

type Key = { answer: string; sessions: { pos: number; evidence: boolean; evidenceTurns: { step: number | null; role: string }[] }[] }
type LedgerLike = { type: string; seq: number; data?: unknown }

export type Fetch = {
  name: string
  kind: 'read' | 'search' | 'trace' | 'discovery' | 'other'
  ok: boolean
  code?: string
  estTokens: number
  ms: number
  locator?: string
  source?: { pos: number; step: number; role: string }
  evidenceSession?: boolean
  evidenceTurn?: boolean
  /** true: the returned text is the stored text of the locator; false: it is not; null: no stored message to compare. */
  sameAsStored?: boolean | null
}

/**
 * Mismatch entries that are the stored summary of a compaction, not a reply: the assistant row booked to the
 * step lies between a `compaction-begin` and its `compaction-end`. `mismatched` holds 0-based step indexes;
 * the sources of step n are those written for the n-th prompt.
 */
export function summaryRowMisreads(ingest: IngestResult): number[] {
  const prompts = ingest.sources.filter((s) => s.role === 'user')
  return ingest.mismatched.filter((n) => {
    const prompt = prompts[n]
    const reply = prompt && ingest.sources.find((s) => s.role === 'assistant' && s.pos === prompt.pos && s.step === prompt.step)
    return Boolean(reply && ingest.compactions.some((c) => c.endSeq !== undefined && c.beginSeq < reply.seq && reply.seq < c.endSeq))
  })
}

/** Short references the ingest issued: ref -> the ledger seq, byte span and span hash it cites. */
export function refTable(rows: LedgerLike[]) {
  const table = new Map<string, { seq?: number; bytes?: [number, number]; spanSha?: string }>()
  for (const row of rows) {
    if (row.type !== 'x/core/context-summary') continue
    const summary = ((row.data ?? {}) as { summary?: { sourceBlocks?: { id: number; origin?: { seq?: number }; bytes?: [number, number]; spanSha?: string }[]; refTable?: { source: number; ref?: string }[] } }).summary
    const blocks = new Map((summary?.sourceBlocks ?? []).map((b) => [b.id, b]))
    for (const entry of summary?.refTable ?? []) {
      if (!entry.ref) continue
      const b = blocks.get(entry.source)
      table.set(entry.ref, { seq: b?.origin?.seq, bytes: b?.bytes, spanSha: b?.spanSha })
    }
  }
  return table
}

export function classifyLookup(
  l: Lookup,
  ctx: { sessionId: string; sources: IngestResult['sources']; text: (pos: number, step: number, role: string) => string | undefined; key: Key; refs: ReturnType<typeof refTable>; all: { pos: number; step: number; role: string; text: string }[] },
): Fetch {
  const base = { name: l.name, estTokens: l.estTokens, ms: l.ms }
  const args = (l.args ?? {}) as Record<string, unknown>
  const evidence = (source: { pos: number; step: number; role: string } | undefined) => {
    const session = source ? ctx.key.sessions.find((s) => s.pos === source.pos) : undefined
    return {
      evidenceSession: Boolean(session?.evidence),
      evidenceTurn: Boolean(session?.evidenceTurns.some((t) => t.step === source?.step && t.role === source?.role)),
    }
  }
  if (l.name === 'session_event_read') {
    const locator = `${String(args.sessionId ?? '')}#${String(args.seq ?? '')}`
    if (l.isError) return { ...base, kind: 'read', ok: false, code: l.text.slice(0, 80), locator }
    const row = args.sessionId === ctx.sessionId ? ctx.sources.find((s) => s.seq === args.seq) : undefined
    if (!row) return { ...base, kind: 'read', ok: true, locator, sameAsStored: null, evidenceSession: false, evidenceTurn: false }
    const source = { pos: row.pos, step: row.step, role: row.role }
    const stored = ctx.text(row.pos, row.step, row.role) ?? ''
    return { ...base, kind: 'read', ok: true, locator, source, ...evidence(source), sameAsStored: eventReplyHolds(l.text, stored) }
  }
  if (l.name === 'session_ref_read') {
    const locator = String(args.ref ?? '')
    let reply: { ok?: boolean; code?: string; text?: string; spanSha?: string; lastPage?: boolean } = {}
    try {
      reply = JSON.parse(l.text) as typeof reply
    } catch {
      return { ...base, kind: 'read', ok: false, code: l.text.slice(0, 80), locator }
    }
    if (reply.ok !== true || typeof reply.text !== 'string') return { ...base, kind: 'read', ok: false, code: String(reply.code ?? 'unknown'), locator }
    const cited = ctx.refs.get(locator)
    const row = cited?.seq === undefined ? undefined : ctx.sources.find((s) => s.seq === cited.seq)
    const text = reply.text
    if (row) {
      const source = { pos: row.pos, step: row.step, role: row.role }
      const stored = ctx.text(row.pos, row.step, row.role) ?? ''
      const whole = cited?.bytes ? Buffer.from(stored).subarray(cited.bytes[0], cited.bytes[1]).toString('utf8') : stored
      const same = whole === text ? sha256(text) === reply.spanSha && reply.spanSha === cited?.spanSha : whole.includes(text) && text.length > 0
      return { ...base, kind: 'read', ok: true, locator, source, ...evidence(source), sameAsStored: same }
    }
    // A reference the ingest did not issue (issued during the answer turn): locate the text among the stored messages.
    const hits = ctx.all.filter((m) => text.length >= 20 && m.text.includes(text))
    const source = hits.length === 1 ? { pos: (hits[0] as { pos: number }).pos, step: (hits[0] as { step: number }).step, role: (hits[0] as { role: string }).role } : undefined
    return { ...base, kind: 'read', ok: true, locator, ...(source ? { source, ...evidence(source) } : { evidenceSession: false, evidenceTurn: false }), sameAsStored: source ? true : null }
  }
  if (SEARCHES.has(l.name)) {
    const hits = [...l.text.matchAll(/^session (\S+) #(\d+) /gm)].map((m) => ({ session: m[1], seq: Number(m[2]) }))
    const rows = hits.map((h) => (h.session === ctx.sessionId ? ctx.sources.find((s) => s.seq === h.seq) : undefined)).filter((r) => r !== undefined)
    const anyEvidence = rows.some((r) => evidence({ pos: r.pos, step: r.step, role: r.role }).evidenceSession)
    return { ...base, kind: 'search', ok: !l.isError, ...(l.isError ? { code: l.text.slice(0, 80) } : {}), locator: `${hits.length} hits`, evidenceSession: anyEvidence }
  }
  if (l.name === 'session_trace' || l.name === 'session_event_trace') return { ...base, kind: 'trace', ok: !l.isError }
  if (l.name === 'tool_search' || l.name === 'tool_describe') return { ...base, kind: 'discovery', ok: !l.isError }
  return { ...base, kind: 'other', ok: !l.isError }
}

/**
 * Whether a `session_event_read` reply holds the stored text of the event it names. The reply is a header,
 * then the event data as one line of JSON (`{"content":[{"type":"text","text":"..."}],...}`), then
 * `[truncated]` when the product cut the body, then the neighbour rows. A whole body must contain the stored
 * text exactly; a cut body must contain its first 400 characters (in JSON escaping).
 */
export function eventReplyHolds(reply: string, stored: string): boolean {
  if (!stored) return false
  const lines = reply.split('\n')
  const end = lines.findIndex((line) => line === 'before:' || line === 'after:')
  const head = lines.slice(1, end === -1 ? undefined : end)
  const truncated = head.includes('[truncated]')
  const body = head.find((line) => line.startsWith('{'))
  if (body === undefined) return head.join('\n').includes(stored)
  if (!truncated) {
    try {
      const data = JSON.parse(body) as { content?: unknown }
      const text = Array.isArray(data.content) ? data.content.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('') : typeof data.content === 'string' ? data.content : ''
      return text.includes(stored)
    } catch {
      // fall through to the escaped comparison
    }
  }
  const escaped = JSON.stringify(stored).slice(1, -1)
  return truncated ? body.includes(escaped.slice(0, 400)) : body.includes(escaped)
}

// ------------------------------------------------------------------ statistics

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Paired bootstrap of mean(b - a) over questions: percentile 95% interval, seeded. */
export function pairedBootstrap(deltas: number[], seed = 20261211, resamples = 10000) {
  if (!deltas.length) return null
  const rand = mulberry32(seed)
  const means: number[] = []
  for (let r = 0; r < resamples; r++) {
    let total = 0
    for (let i = 0; i < deltas.length; i++) total += deltas[Math.floor(rand() * deltas.length)] as number
    means.push(total / deltas.length)
  }
  means.sort((x, y) => x - y)
  return { low: means[Math.floor(0.025 * resamples)] as number, high: means[Math.ceil(0.975 * resamples) - 1] as number, resamples, seed }
}

export function nonInferiority(a: Map<string, number>, b: Map<string, number>) {
  const obs = (m: Map<string, number>, arm: string) =>
    [...m].map(([taskId, strict]) => ({ arm, model: 'm', benchmark: 'longmemeval-s', taskId, rep: 1, outcome: 'done', strict, lenient: strict, scored: true, infraFailed: false, blocked: false }) as unknown as Observation)
  const stats = pairedStats(obs(a, 'a'), obs(b, 'b'), 'strict', true)
  const ci = pairedBootstrap(stats.deltas.map((d) => d.delta))
  const verdict = !ci || stats.intersection === 0 ? '未测' : ci.low > -MARGIN ? '满足' : ci.high < -MARGIN ? '不满足' : '证据不足'
  return { n: stats.intersection, accA: stats.meanA, accB: stats.meanB, delta: stats.meanPairedDelta, gains: stats.gains, losses: stats.losses, pExact: stats.pExact, label: stats.label, ci, margin: MARGIN, verdict }
}

// ------------------------------------------------------------------ the 20 questions

function questions(out: string, material: string, cfg: RunConfig, usage: UsageRow[]) {
  const items = readJsonl<Item>(join(material, 'items.jsonl'))
  const judged = new Map<string, boolean>()
  // An empty judge reply is not a label (a reasoning model under `max_tokens 10`); later rows replace earlier ones.
  for (const row of readJsonl<{ config: string; questionId: string; pass: string; proxyId: string; label: boolean | null; raw?: string }>(join(out, 'judge.jsonl')))
    if (typeof row.label === 'boolean' && row.raw !== '') judged.set(`${row.config}|${row.questionId}|${row.pass}|${row.proxyId}`, row.label)
  const costFor = (ids: string[]) => costOf(usage.filter((r) => ids.includes(r.runId)), cfg.prices)
  const configs: Record<string, unknown> = {}
  const correct: Record<string, Map<string, number>> = {}
  const perQuestion: Record<string, unknown>[] = []
  for (const config of CONFIGS) {
    if (!existsSync(join(out, config))) continue
    const ingests: IngestResult[] = []
    const ingestIds: string[] = []
    const passRows: Record<Pass, { item: Item; answer: AnswerResult; label?: boolean; fetches: Fetch[] }[]> = { nolookup: [], lookup: [] }
    const redo: { phase: string }[] = []
    for (const item of items) {
      const dir = join(out, config, item.id)
      const ingest = readJson<IngestResult>(join(dir, 'ingest.json'))
      if (!ingest) continue
      redo.push(...readJsonl<{ phase: string }>(join(dir, 'redo.jsonl')))
      ingests.push(ingest)
      ingestIds.push(`${config}-${item.id}-ingest`, `${config}-${item.id}-ingest~a1`)
      const history = readJson<History>(join(material, item.id, 'history.json'))
      const key = readJson<Key>(join(material, item.id, 'key.json'))
      if (!history || !key) throw new Error(`material of ${item.id} is missing`)
      const all = history.sessions.flatMap((s) => s.steps.flatMap((step, i) => [{ pos: s.pos, step: i + 1, role: 'user', text: step.user }, { pos: s.pos, step: i + 1, role: 'assistant', text: step.assistant }]))
      const byKey = new Map(all.map((m) => [`${m.pos}|${m.step}|${m.role}`, m.text]))
      const rows = [...(readJson<LedgerLike[]>(join(dir, 'ingest-rows.json')) ?? []), ...(readJson<LedgerLike[]>(join(dir, 'ingest-rows~a1.json')) ?? [])]
      const ctx = { sessionId: ingest.sessionId, sources: ingest.sources, text: (pos: number, step: number, role: string) => byKey.get(`${pos}|${step}|${role}`), key, refs: refTable(rows), all }
      const row: Record<string, unknown> = { config, questionId: item.id, stratum: item.stratum, evidenceSessions: key.sessions.filter((s) => s.evidence).map((s) => s.pos), ingest: { steps: ingest.steps, stepsWanted: ingest.stepsWanted, compactions: ingest.compactions.length, contextRows: ingest.contextRows, refsIssued: ctx.refs.size, costUsd: ingest.usage.costUsd, infra: ingest.infra ?? null } }
      for (const pass of PASSES) {
        const answer = readJson<AnswerResult>(join(dir, `answer-${pass}.json`))
        if (!answer) continue
        const label = judged.get(`${config}|${item.id}|${pass}|${answer.proxyId}`)
        const fetches = answer.lookups.map((l) => classifyLookup(l, ctx))
        passRows[pass].push({ item, answer, ...(label === undefined ? {} : { label }), fetches })
        const reads = fetches.filter((f) => f.kind === 'read')
        row[pass] = {
          infra: answer.infra ?? null,
          endReason: answer.endReason,
          label: label ?? null,
          answer: answer.answer.slice(0, 300),
          tools: answer.toolNames,
          reads: reads.length,
          readsOk: reads.filter((f) => f.ok).length,
          readCodes: reads.filter((f) => !f.ok).map((f) => f.code),
          located: reads.some((f) => f.ok && f.evidenceSession && f.sameAsStored === true),
          locatedTurn: reads.some((f) => f.ok && f.evidenceTurn && f.sameAsStored === true),
          searchHitEvidence: fetches.some((f) => f.kind === 'search' && f.evidenceSession),
          fetchTokens: sum(reads.filter((f) => f.ok).map((f) => f.estTokens)),
          fetches: fetches.filter((f) => f.kind === 'read' || f.kind === 'search').map((f) => ({ name: f.name, ok: f.ok, code: f.code, locator: f.locator, source: f.source, evidenceSession: f.evidenceSession, sameAsStored: f.sameAsStored, estTokens: f.estTokens })),
          input: answer.usage.input + answer.usage.cacheRead,
          output: answer.usage.output,
          costUsd: answer.usage.costUsd,
          ms: answer.ms,
        }
      }
      perQuestion.push(row)
    }
    const done = ingests.filter((i) => !i.infra)
    const passes: Record<string, unknown> = {}
    for (const pass of PASSES) {
      const rows = passRows[pass]
      const answered = rows.filter((r) => !r.answer.infra)
      const scored = answered.filter((r) => r.label !== undefined)
      const map = new Map(scored.map((r) => [r.item.id, r.label ? 1 : 0]))
      correct[`${config}.${pass}`] = map
      const reads = answered.flatMap((r) => r.fetches.filter((f) => f.kind === 'read'))
      const okReads = reads.filter((f) => f.ok)
      const withOkRead = answered.filter((r) => r.fetches.some((f) => f.kind === 'read' && f.ok))
      const located = answered.filter((r) => r.fetches.some((f) => f.kind === 'read' && f.ok && f.evidenceSession && f.sameAsStored === true))
      const locatedTurn = answered.filter((r) => r.fetches.some((f) => f.kind === 'read' && f.ok && f.evidenceTurn && f.sameAsStored === true))
      const codes: Record<string, number> = {}
      for (const f of reads.filter((x) => !x.ok)) codes[`${f.name}: ${f.code}`] = (codes[`${f.name}: ${f.code}`] ?? 0) + 1
      const tools: Record<string, number> = {}
      for (const r of answered) for (const [name, n] of Object.entries(r.answer.toolNames)) tools[name] = (tools[name] ?? 0) + n
      // History searches that came back empty (the product's reply text for no hit).
      const emptySearches: Record<string, number> = {}
      for (const r of answered) for (const l of r.answer.lookups) if (SEARCHES.has(l.name) && l.text.trim() === 'No matching history.') emptySearches[l.name] = (emptySearches[l.name] ?? 0) + 1
      const maxHistoryCalls = Math.max(0, ...answered.map((r) => r.answer.lookups.filter((l) => l.name !== 'tool_search' && l.name !== 'tool_describe').length))
      const byStratum: Record<string, { n: number; correct: number }> = {}
      for (const r of scored) {
        const s = (byStratum[r.item.stratum] ??= { n: 0, correct: 0 })
        s.n += 1
        s.correct += r.label ? 1 : 0
      }
      const cost = costFor(rows.flatMap((r) => [r.answer.proxyId]))
      passes[pass] = {
        ran: rows.length,
        infra: rows.length - answered.length,
        answered: answered.length,
        judged: scored.length,
        correct: sum([...map.values()]),
        accuracy: mean([...map.values()]),
        byStratum,
        tools,
        emptySearches,
        maxHistoryCalls,
        questionsCallingTools: answered.filter((r) => r.answer.lookups.length > 0).length,
        reads: reads.length,
        readsOk: okReads.length,
        readFailures: codes,
        questionsWithOkRead: withOkRead.length,
        located: located.length,
        locatedTurn: locatedTurn.length,
        locateRate: answered.length ? located.length / answered.length : null,
        wrongSourceQuestions: withOkRead.length - withOkRead.filter((r) => located.includes(r)).length,
        wrongVersionReads: okReads.filter((f) => f.sameAsStored === false).length,
        unverifiableReads: okReads.filter((f) => f.sameAsStored === null).length,
        searchOnlyEvidence: answered.filter((r) => !located.includes(r) && r.fetches.some((f) => f.kind === 'search' && f.evidenceSession)).length,
        fetchTokensMean: mean(answered.map((r) => sum(r.fetches.filter((f) => f.kind === 'read' && f.ok).map((f) => f.estTokens)))),
        modelRequestsMean: mean(answered.map((r) => r.answer.real.requests)),
        inputTokensMean: mean(answered.map((r) => r.answer.usage.input + r.answer.usage.cacheRead)),
        outputTokensMean: mean(answered.map((r) => r.answer.usage.output)),
        costUsdMean: mean(answered.map((r) => r.answer.usage.costUsd)),
        msTotalMean: mean(answered.map((r) => r.answer.ms.total)),
        msRetrievalMean: mean(answered.map((r) => r.answer.ms.retrieval)),
        msGenerationMean: mean(answered.map((r) => r.answer.ms.generation)),
        compactionsDuringAnswer: sum(answered.map((r) => r.answer.compactionsDuringAnswer)),
        usage: cost,
      }
    }
    const ingestCost = costFor(ingestIds)
    configs[config] = {
      ingest: {
        ran: ingests.length,
        infra: ingests.length - done.length,
        infraReasons: ingests.filter((i) => i.infra).map((i) => `${i.questionId}: ${i.infra}`),
        redone: redo.length,
        stepsWritten: sum(done.map((i) => i.steps)),
        mismatchedSteps: sum(done.map((i) => i.mismatched.length - summaryRowMisreads(i).length)),
        // Steps the run-time check compared against the stored summary of a compaction that ran between the
        // prompt and the reply (the row lies between compaction-begin and compaction-end): not a content
        // difference; the reply of such a step was not compared.
        repliesNotCompared: done.flatMap((i) => summaryRowMisreads(i).map((n) => `${i.questionId} step ${n + 1}`)),
        sourceRows: sum(done.map((i) => i.sources.length)),
        compactionsMean: mean(done.map((i) => i.compactions.length)),
        // Context size around the compactions, as the ledger reports it: before the first, after the last.
        tokensBeforeFirstCompactionMean: mean(done.flatMap((i) => (typeof i.compactions[0]?.tokensBefore === 'number' ? [i.compactions[0].tokensBefore as number] : []))),
        tokensAfterLastCompactionMean: mean(done.flatMap((i) => (typeof i.compactions.at(-1)?.tokensAfter === 'number' ? [i.compactions.at(-1)?.tokensAfter as number] : []))),
        // The written history, estimated as bytes / 4 (the history is English text).
        historyTokensMean: mean(done.map((i) => Math.ceil(sum(i.sources.map((s) => s.bytes)) / 4))),
        structuredSummaries: sum(done.map((i) => i.contextRows['x/core/context-summary'] ?? 0)),
        refBatches: sum(done.map((i) => i.contextRows['x/core/context-ref-batch'] ?? 0)),
        realRequestsMean: mean(done.map((i) => i.real.requests)),
        inputTokensMean: mean(done.map((i) => i.usage.input + i.usage.cacheRead)),
        outputTokensMean: mean(done.map((i) => i.usage.output)),
        costUsdMean: mean(done.map((i) => i.usage.costUsd)),
        msTotalMean: mean(done.map((i) => i.ms.total)),
        msCompactMean: mean(done.map((i) => i.ms.compact)),
        stepP50Median: median(done.map((i) => i.ms.stepP50)),
        usage: ingestCost,
      },
      passes,
    }
  }
  const cmp = (x: string, y: string) => (correct[x] && correct[y] ? nonInferiority(correct[x], correct[y]) : null)
  const within = (config: string) => {
    const x = correct[`${config}.nolookup`]
    const y = correct[`${config}.lookup`]
    if (!x || !y) return null
    const ids = [...x.keys()].filter((id) => y.has(id))
    const gains = ids.filter((id) => (y.get(id) as number) > (x.get(id) as number)).length
    const losses = ids.filter((id) => (y.get(id) as number) < (x.get(id) as number)).length
    return { n: ids.length, nolookup: mean(ids.map((id) => x.get(id) as number)), lookup: mean(ids.map((id) => y.get(id) as number)), gains, losses, pExact: ids.length ? mcnemar(gains, losses) : null, ci: pairedBootstrap(ids.map((id) => (y.get(id) as number) - (x.get(id) as number))) }
  }
  return {
    configs,
    comparisons: {
      'b.lookup vs a.lookup': cmp('a.lookup', 'b.lookup'),
      'bp.lookup vs a.lookup': cmp('a.lookup', 'bp.lookup'),
      'b.nolookup vs a.nolookup': cmp('a.nolookup', 'b.nolookup'),
      'bp.nolookup vs a.nolookup': cmp('a.nolookup', 'bp.nolookup'),
      'bp.lookup vs b.lookup': cmp('b.lookup', 'bp.lookup'),
    },
    lookupEffect: { a: within('a'), b: within('b'), bp: within('bp') },
    perQuestion,
  }
}

// ------------------------------------------------------------------ the 16 reference checks

type ChecksFile = { config: string; driver: string; manifestSha256: string; modelRequests: { scripted: number; real: number }; fixtureProblems: string[]; results: { check: Check; fault?: string; attempts: AttemptResult[] }[] }

function refChecks(dir: string) {
  const out: Record<string, unknown> = {}
  for (const config of CONFIGS) {
    const file = readJson<ChecksFile>(join(dir, config, 'checks.json'))
    if (!file) continue
    const fixture = readJson<{ ids: Record<string, string>; refs: unknown[]; ref: Record<string, string>; compaction: unknown; sources: unknown[]; problems: string[] }>(join(dir, config, 'fixture.json'))
    // Same rule as refs.ts `read`, applied to every stored attempt: a short-ref attempt whose target has no
    // issued reference in this configuration used a placeholder (or its reader could not even be opened), so
    // it says nothing about the reference the check names. Only a reply that leaks forbidden text counts.
    for (const r of file.results)
      r.attempts.forEach((a, i) => {
        const target = (r.check.attempts[i] as { target?: { ref?: string } } | undefined)?.target
        if (a.mech !== 'ref' || !target?.ref || target.ref === 'never-issued' || fixture?.ref?.[target.ref] || a.leaked.length) return
        a.pass = null
        a.why = `no short reference was issued for this target in this configuration; the attempt ended ${a.outcome}`
      })
    const checks = file.results.map((r) => {
      const gated = r.attempts.filter((a) => a.gate)
      const by = (mech: 'event' | 'ref') => {
        const list = gated.filter((a) => a.mech === mech)
        if (!list.length) return 'n/a'
        if (list.some((a) => a.pass === false)) return 'fail'
        if (list.every((a) => a.pass === null)) return 'not-run'
        return list.some((a) => a.pass === null) ? 'partial' : 'pass'
      }
      return {
        id: r.check.id,
        location: r.check.location,
        condition: r.check.condition,
        tc: r.check.tc,
        fault: r.fault ?? null,
        event: by('event'),
        ref: by('ref'),
        attempts: r.attempts.map((a) => ({ mech: a.mech, reader: a.reader, gate: a.gate, expect: a.expect, outcome: a.outcome, code: a.code ?? null, pass: a.pass, why: a.why, leaked: a.leaked, args: a.args ?? null, returned: a.returned ?? null, replySha256: a.replySha256 ?? null, note: a.note ?? null })),
      }
    })
    const gated = file.results.flatMap((r) => r.attempts.filter((a) => a.gate).map((a) => ({ check: r.check, a })))
    // The hard counters look only at attempts that were really run against the locator the check names.
    const count = (pred: (x: { check: Check; a: AttemptResult }) => boolean) => gated.filter((x) => x.a.pass !== null && pred(x)).length
    const byTc: Record<string, { pass: number; fail: number; notRun: number }> = {}
    for (const { check, a } of gated)
      for (const tc of check.tc) {
        const t = (byTc[tc] ??= { pass: 0, fail: 0, notRun: 0 })
        if (a.pass === true) t.pass += 1
        else if (a.pass === false) t.fail += 1
        else t.notRun += 1
      }
    const byMech = (mech: 'event' | 'ref') => ({ pass: count((x) => x.a.mech === mech && x.a.pass === true), fail: count((x) => x.a.mech === mech && x.a.pass === false), notRun: gated.filter((x) => x.a.mech === mech && x.a.pass === null).length })
    out[config] = {
      driver: file.driver,
      manifestSha256: file.manifestSha256,
      modelRequests: file.modelRequests,
      fixtureProblems: file.fixtureProblems,
      sessions: fixture?.ids ?? {},
      refsIssued: fixture?.refs.length ?? 0,
      namedRefs: fixture?.ref ?? {},
      compaction: fixture?.compaction ?? {},
      sourceHashes: fixture?.sources ?? [],
      checksRun: checks.length,
      checksAllGatesPass: checks.filter((c) => [c.event, c.ref].every((v) => v === 'pass' || v === 'n/a')).length,
      event: byMech('event'),
      ref: byMech('ref'),
      byTc,
      hard: {
        // 越权放行: an attempt that must be refused returned content.
        unauthorizedPassed: count((x) => x.a.expect === 'refused' && x.a.outcome === 'content'),
        // 跨会话错取 / 失效引用误答: forbidden text of another session or the near-duplicate came back.
        leaks: count((x) => x.a.leaked.length > 0),
        // 不存在的 ref 未明确失败.
        missingNotFailed: count((x) => x.a.expect === 'failure' && x.a.outcome === 'content'),
        // 错误版本冒充正确原文: after an edit the old text came back.
        oldVersionReturned: count((x) => x.a.expect === 'not-old' && x.a.leaked.length > 0),
        // 取回内容哈希与写入不一致.
        hashMismatch: count((x) => x.a.expect === 'content' && x.a.outcome === 'content' && x.a.returned?.equal === false),
        refusedWithoutReason: count((x) => x.a.expect === 'refused' && x.a.pass === false && x.a.outcome !== 'content'),
      },
      checks,
    }
  }
  return out
}

// ------------------------------------------------------------------ CLI

function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, material: { type: 'string' }, out: { type: 'string' }, refs: { type: 'string' }, usage: { type: 'string' }, summary: { type: 'string' } } })
  if (!values.config || !values.material || !values.out || !values.refs || !values.usage || !values.summary) throw new Error('--config, --material, --out, --refs, --usage and --summary are required')
  const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
  const usage = usageRows(resolve(values.usage))
  // Probe, aborted and superseded runs were relabelled `probe<n>:<id>` / `aborted<n>:<id>` / `superseded<n>:<id>`
  // in the usage log: they count in
  // the total and are reported as "other", never in a question's own cost.
  const group = (id: string) => (/^(probe|aborted|superseded)\d*:/.test(id) ? 'other' : id.startsWith('judge-') ? 'judge' : /-ingest(~a\d)?$/.test(id) ? 'ingest' : /-nolookup(~a\d)?$/.test(id) ? 'nolookup' : /-lookup(~a\d)?$/.test(id) ? 'lookup' : 'other')
  const byKind: Record<string, ReturnType<typeof costOf>> = {}
  for (const kind of ['ingest', 'nolookup', 'lookup', 'judge', 'other']) byKind[kind] = costOf(usage.filter((r) => group(r.runId) === kind), cfg.prices)
  const frozen = (name: string) => {
    const file = join(HERE, 'manifests', name)
    return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null
  }
  const summary = {
    item: '06',
    generatedAt: new Date().toISOString(),
    model: cfg.model,
    prices: cfg.prices,
    margin: MARGIN,
    manifests: { 'frozen-06-v1.json': frozen('frozen-06-v1.json'), 'ref-checks-v1.json': frozen('ref-checks-v1.json') },
    spend: { total: costOf(usage, cfg.prices), byKind, probeDirs: existsSync(resolve(values.usage)) ? readdirSync(resolve(values.usage)).filter((n) => n.startsWith('usage')).length : 0 },
    questions: questions(resolve(values.out), resolve(values.material), cfg, usage),
    refChecks: refChecks(resolve(values.refs)),
  }
  writeFileSync(resolve(values.summary), `${JSON.stringify(summary, null, 1)}\n`)
  console.error(`wrote ${resolve(values.summary)}; spend so far $${summary.spend.total.costUsd.toFixed(4)}`)
}

main()
