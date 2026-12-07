import {
  type Candidate,
  type CompactionTicket,
  formatShortRef,
  type SourceBlock,
  type StructuredSummaryV1,
  ticketId,
} from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ContextRefBatchData } from '@agnes/protocol/gen/context-pipeline'
import { sessionIdentity } from '../../loop/scope.js'
import { type ContextHistory, freezeContextHistory } from '../../request/context-history.js'
import { toMessage } from '../../request/render-history.js'
import { structuredBlocks } from '../../request/structured-history.js'
import { contextConfigHash } from '../../step/context-writer.js'
import type { SessionImpl } from '../../step/session.js'
import { estimateTokens } from '../model-tokens.js'
import type { Attempt } from './compaction-commit.js'

const hash = (obj: unknown) => sha256Hex(canonicalJson(obj))
const surfaceStamp = (surface: readonly SurfaceNode[]) => hash(surface.map((n) => [n.seq, n.event.id]))
export async function startPlanning(s: SessionImpl) {
  const pins = s.d.log.contextIdentity?.metadata.contextPipeline
  if (!pins || pins.summary === 'legacy') return
  const trigger = s.op()?.meta.triggerSeq
  const baseUpto = s.lastSeq
  const stamps = {
    baseUpto,
    writerEpoch: s.contextWriter.writerEpoch,
    abortRevision: s.contextAbortRevision,
    admittedInputStamp: s.admittedInputStamp,
    baseGeneration: s.d.surface.replaceGeneration,
    configHash: contextConfigHash(s),
  }
  const surface = s.surface()
  const history = await freezeContextHistory(s, baseUpto)
  if (!history) throw new CoreError('E_ENVELOPE', 'structured compaction requires history authority')
  return {
    stamps,
    history,
    surface,
    trigger,
    tail: surfaceStamp(surface),
    room: 0,
    callHashes: new Map<number, string[]>(),
    sizes: new Map<number, number>(),
  }
}
export type Planning = NonNullable<Awaited<ReturnType<typeof startPlanning>>>

export function budgetPlanning(
  s: SessionImpl,
  p: Planning,
  room: number,
  args: ReadonlyMap<Seq, number>,
  calls: Attempt['calls'],
) {
  p.room = room
  for (const call of calls) {
    const hashes = p.callHashes.get(call.assistantSeq) ?? []
    hashes.push(hash(call))
    p.callHashes.set(call.assistantSeq, hashes)
  }
  for (const n of p.surface) {
    const message = toMessage(
      n,
      s.envelopeNonceFor(n.seq) ?? s.turn!.nonce,
      s.envelopeCache,
      false,
      p.history,
    )
    p.sizes.set(n.seq, estimateTokens(canonicalJson(message.content)) + (args.get(n.seq) ?? 0))
  }
}

async function sources(s: SessionImpl, p: Planning, seqs: readonly number[]) {
  const blocks: SourceBlock[] = []
  const roots: string[] = []
  for (const seq of seqs) {
    const row = p.history.rows.get(seq)
    if (!row) throw new CoreError('E_RELATION', 'missing physical context source')
    const digest = await s.d.log.storage.integrityDigestAt?.(s.key, seq)
    if (!digest || !/^[0-9a-f]{64}$/.test(digest))
      throw new CoreError('E_RELATION', 'unverified source digest')
    roots.push(hash([row.origin, digest, p.callHashes.get(seq) ?? []]))
    const earlier = p.history.summaries.get(seq)?.summary
    if (earlier) roots.push(hash(earlier))
    if (earlier) {
      // Flatten original evidence before masking a previous structured summary. Re-read its
      // immutable bytes and verify the exact span; the old model prose cannot replace an owner quote.
      for (const old of earlier.sourceBlocks) {
        const original = p.history.rows.get(old.origin.seq)
        const span = old.bytes
        if (!original || canonicalJson(original.origin) !== canonicalJson(old.origin) || span.length !== 2)
          throw new CoreError('E_RELATION', 'prior summary evidence is unavailable')
        const block = (original.event.data as { content?: { type: string; text?: string }[] }).content?.[
          old.block
        ]
        if (block?.type !== 'text' || typeof block.text !== 'string')
          throw new CoreError('E_RELATION', 'prior summary text is unavailable')
        const bytes = new TextEncoder().encode(block.text)
        if (
          span[1]! > bytes.length ||
          sha256Hex(bytes.subarray(span[0], span[1])) !== old.spanSha ||
          (await s.d.log.storage.integrityDigestAt?.(s.key, old.origin.seq)) !== old.objectDigest
        )
          throw new CoreError('E_RELATION', 'prior summary source changed')
        if (
          !blocks.some(
            (b) => b.origin.seq === old.origin.seq && b.block === old.block && b.spanSha === old.spanSha,
          )
        )
          blocks.push({ ...old, id: blocks.length + 1, bytes: [span[0]!, span[1]!], deps: p.history.deps })
      }
    }
    const { event, origin } = row
    const content = (event.data as { content?: { type: string; text?: string }[] }).content ?? []
    for (const [block, value] of content.entries()) {
      if (value.type !== 'text' || !value.text) continue
      const role =
        event.type === 'user/message' ? 'user' : event.type === 'tool/result' ? 'tool' : 'assistant'
      blocks.push({
        id: blocks.length + 1,
        origin,
        role,
        trust: event.trust,
        purpose:
          event.origin === 'principal' && event.trust === 'trusted'
            ? 'owner-task'
            : role === 'assistant'
              ? 'derived'
              : 'material',
        objectDigest: digest,
        block,
        bytes: [0, new TextEncoder().encode(value.text).length],
        spanSha: sha256Hex(value.text),
        deps: p.history.deps,
      })
    }
  }
  return { blocks, sourceHash: hash(roots) }
}

export async function issueStructured(s: SessionImpl, p: Planning, a: Pick<Attempt, 'replace' | 'plan'>) {
  const { blocks, sourceHash } = await sources(s, p, a.replace.seqs)
  const basis = {
    ...p.stamps,
    session: s.key,
    incarnation: p.history.incarnation,
    lane: s.lane,
    range: { startSeq: a.replace.start, endSeq: a.replace.end },
    sourceHash,
    authEpoch: p.history.authEpoch,
  }
  const selected = new Set(a.replace.seqs)
  let span = 0,
    tail = 0
  for (const [seq, cost] of p.sizes) {
    if (selected.has(seq)) span += cost
    else tail += cost
  }
  const visible = Math.min(span - 1, p.room - tail)
  const language = /[\u3400-\u9fff]/.test(a.plan.prompts.history) ? 'zh' : 'en'
  const logicalId = hash([basis.incarnation, s.lane, p.trigger])
  p.history.check()
  const plan = s.contextWriter.issue(
    {
      mode: 'sync',
      language,
      maxSummaryTokens: a.plan.prompts.history ? Math.min(visible, a.plan.maxTokens) : visible,
      required: blocks.filter((b) => b.purpose === 'owner-task').map((b) => b.id),
    },
    basis,
    logicalId,
  )
  const issued = { p, blocks, plan, attemptIds: [] as string[], span, visible, selected }
  const minimum = facts(issued, '…', true)
  const content = structuredBlocks(p.history, p.stamps.baseUpto, { ...minimum, refTable: [] }, s.turn!.nonce)
  if (estimateTokens(canonicalJson(content)) > visible || plan.maxSummaryTokens < 1)
    throw new CoreError('E_BUDGET', 'retained history and protected summary exceed the primary window')
  return issued
}
export type Issued = {
  p: Planning
  blocks: SourceBlock[]
  plan: ReturnType<SessionImpl['contextWriter']['issue']>
  attemptIds: string[]
  span: number
  visible: number
  selected: Set<number>
}

function sourceRefs(s: SessionImpl, history: ContextHistory, blocks: SourceBlock[]) {
  const references = new Map<number, string>()
  const key = (
    origin: SourceBlock['origin'],
    bytes: readonly number[],
    digest: string,
    block: number,
    sha: string,
  ) => canonicalJson([origin, bytes, digest, block, sha])
  const bySelection = new Map(
    blocks.map((b) => [key(b.origin, b.bytes, b.objectDigest, b.block, b.spanSha), b.id]),
  )
  for (const { event } of history.rows.values()) {
    if (event.type !== 'x/core/context-ref-batch') continue
    const data = event.data as ContextRefBatchData
    for (const [i] of data.entries.entries()) {
      const ref = formatShortRef(data.batch, i + 1)
      const entry = s.d.log.contextRef(s.lane, ref)
      const source =
        entry &&
        bySelection.get(key(entry.origin, entry.byteBounds, entry.objectDigest, entry.block, entry.spanSha))
      if (source !== undefined) references.set(source, ref)
    }
  }
  return references
}

/** A new ref is explicitly a selection of the derived companion. Reuse a receipt's
 * original selection where possible; the ledger derives both kinds of physical origin. */
function summaryRefs(s: SessionImpl, issued: Issued, text: string, markers: number[]) {
  const refs = sourceRefs(s, issued.p.history, issued.blocks)
  const high = s.d.log.contextRefHighWater(s.lane)
  const entries: ContextRefBatchData['entries'] = []
  if (s.d.log.contextIdentity?.metadata.contextPipeline.refs === 'scoped-v1') {
    for (const source of markers) {
      if (refs.has(source)) continue
      const at = text.indexOf('[' + source + ']')
      const from = text.lastIndexOf('\n', at) + 1
      const next = text.indexOf('\n', at)
      const passage = text.slice(from, next < 0 ? undefined : next)
      const start = new TextEncoder().encode(text.slice(0, from)).length
      const size = new TextEncoder().encode(passage).length
      refs.set(
        source,
        formatShortRef(high + 1 + Math.floor(entries.length / 256), 1 + (entries.length % 256)),
      )
      entries.push({ source, block: 0, byteBounds: [start, start + size], spanSha: sha256Hex(passage) })
    }
  }
  return { refs, high, entries }
}

/** Only link a correction when the owner's new statement explicitly names the key,
 * its unique preceding value, and its replacement. Ambiguous corrections keep both quotes. */
function ownerQuotes(issued: Issued, gaps: Set<string>): StructuredSummaryV1['coreQuotes'] {
  const quotes: StructuredSummaryV1['coreQuotes'][number][] = []
  const assignments = new Map<string, number[]>()
  for (const block of issued.blocks.filter((b) => b.purpose === 'owner-task')) {
    const data = issued.p.history.rows.get(block.origin.seq)?.event.data as { content?: { text?: string }[] }
    const statement = data.content?.[block.block]?.text?.trim() ?? ''
    const correction =
      /^(?:correction|更正)\s*[：:]\s*([^：:=\n]+?)\s*[：:=]\s*(.+?)\s*(?:->|→|改为)\s*(.+)$/iu.exec(
        statement,
      )
    const previous =
      correction && assignments.get(canonicalJson([correction[1]!.trim(), correction[2]!.trim()]))
    const supersedes = previous?.length === 1 ? previous[0] : undefined
    if (/^(?:correction\b|更正)/iu.test(statement) && supersedes === undefined)
      gaps.add('unresolved-owner-correction')
    quotes.push({
      source: block.id,
      bytes: block.bytes,
      reason: supersedes === undefined ? 'owner-task' : 'owner-constraint',
      ...(supersedes === undefined ? {} : { supersedes }),
    })
    const assignment = correction
      ? [correction[1]!, correction[3]!]
      : /^([^：:=\n]+?)\s*[：:=]\s*(.+)$/u.exec(statement)?.slice(1)
    if (assignment) {
      const key = canonicalJson(assignment.map((x) => x.trim()))
      assignments.set(key, [...(assignments.get(key) ?? []), block.id])
    }
  }
  return quotes
}

function facts(issued: Issued, text: string, minimum = false) {
  const { p, blocks, plan } = issued
  const markers = [...new Set(Array.from(text.matchAll(/\[(\d+)\]/g), (m) => Number(m[1])))]
  if (
    !minimum &&
    (new TextEncoder().encode(text).length > 4096 ||
      markers.length > 32 ||
      estimateTokens(text) > plan.maxSummaryTokens ||
      /\[r1\.[a-z0-9]+\.\d+\]/.test(text) ||
      (plan.language === 'zh' && !/[\u3400-\u9fff]/.test(text)))
  )
    throw new CoreError('E_ENVELOPE', 'summary text violates its language, reference or length budget')
  if (!text.trim() || markers.some((id) => !blocks.some((b) => b.id === id)))
    throw new CoreError('E_ENVELOPE', 'invalid structured summary text or source marker')
  const gaps = new Set<string>()
  if (text.split(/\n+/).some((line) => line.trim() && !/\[\d+\]/.test(line))) gaps.add('unmarked-model-text')
  for (const seq of issued.selected) {
    if (p.history.summaries.get(seq)?.summary.coverage.status === 'partial') gaps.add('partial-prior-summary')
    const data = p.history.rows.get(seq)?.event.data as {
      content?: { type: string }[]
      toolCalls?: unknown[]
    }
    if (data.content?.some((b) => b.type !== 'text') || data.toolCalls?.length) gaps.add('non-text-history')
  }
  const coreQuotes = ownerQuotes(issued, gaps)
  const effects: StructuredSummaryV1['effects'][number][] = []
  const settled = new Map<string, { seq: number; outcome: string }>()
  for (const { event } of p.history.rows.values())
    if (event.type === 'effect/settled') {
      const data = event.data as { effectId: string; outcome: string }
      settled.set(data.effectId, { seq: event.seq, outcome: data.outcome })
    }
  for (const { event } of p.history.rows.values()) {
    if (event.type !== 'effect/intent') continue
    const d = event.data as { effectId: string; tool?: { toolUseId: string } }
    if (!d.tool) continue
    const source = blocks.find(
      (b) =>
        (p.history.rows.get(b.origin.seq)?.event.data as { toolUseId?: string })?.toolUseId ===
        d.tool!.toolUseId,
    )
    if (!source) continue
    const e = settled.get(d.effectId)
    const outcome = e?.outcome
    effects.push({
      effectId: d.effectId,
      intentSeq: event.seq,
      settlementSeq: e?.seq ?? null,
      businessProofSeq: null,
      source: source.id,
      executionOutcome: !e
        ? 'pending'
        : outcome === 'ok' || outcome === 'aborted' || outcome === 'error'
          ? outcome
          : 'unknown',
    })
  }
  const omittedSources = blocks
    .filter((b) => !markers.includes(b.id) && !plan.required.includes(b.id))
    .map((b) => b.id)
  return {
    schema: 'agh.summary/1' as const,
    language: plan.language,
    rendererVersion: '1',
    sourceBlocks: blocks,
    coreQuotes,
    effects,
    modelBlock: { text, markers, deps: p.history.deps },
    coverage: {
      status: omittedSources.length || gaps.size ? ('partial' as const) : ('complete-for-range' as const),
      omittedSources,
      gaps: [...gaps],
    },
  }
}

export async function structuredReplace(
  s: SessionImpl,
  issued: Issued,
  events: EventInput[],
  index: number,
  previousTokens: number,
  next: Parameters<SessionImpl['transition']>[1],
  onApplied: (seq: Seq) => Promise<void>,
) {
  const { p, plan } = issued
  const ticket: CompactionTicket = plan.ticket
  const replacement = events[index]!
  replacement.id ??= s.d.ids.ulid()
  const text = (replacement.data as { content: { text: string }[] }).content[0]!.text
  let summary: ReturnType<typeof facts>
  try {
    summary = facts(issued, text)
  } catch (error) {
    if (error instanceof CoreError && error.code === 'E_ENVELOPE')
      return { kind: 'discarded', reason: 'invalid-output' } as const
    throw error
  }
  const { refs: refBySource, high, entries } = summaryRefs(s, issued, text, summary.modelBlock.markers)
  const mappings = [...refBySource.keys()].map((source, i) => ({ source, provisionalId: i + 1, ref: null }))
  const proposed = { ...summary, refTable: mappings }
  const final = { ...summary, refTable: mappings.map((m) => ({ ...m, ref: refBySource.get(m.source)! })) }
  const companion = { ticketId: ticketId(ticket), replaceEventId: replacement.id, summary: final }
  const summaryRow = s.ev('x/core/context-summary', companion)
  summaryRow.id ??= s.d.ids.ulid()
  const content = structuredBlocks(p.history, p.stamps.baseUpto, final, s.turn!.nonce)
  const candidate: Candidate = {
    ticket,
    proposed,
    attemptIds: [...issued.attemptIds],
    checkedTailStamp: p.tail,
    projectedWireHash: hash(content),
    measuredTokens: estimateTokens(canonicalJson(content)),
  }
  const expected = hash(candidate)
  const batch = [
    ...events.slice(0, index + 1),
    summaryRow,
    ...(entries.length
      ? [
          s.ev('x/core/context-ref-batch', {
            sourceOffset: -1,
            sourceEventId: summaryRow.id,
            batch: high + 1,
            entries,
          }),
        ]
      : []),
    ...events.slice(index + 1),
  ]
  const original = s.op()
  const expectedOp = s.opSeq()
  const check = () => {
    p.history.check()
    if (
      (entries.length > 0 && s.d.log.contextRefHighWater(s.lane) !== high) ||
      s.op()?.meta.triggerSeq !== p.trigger ||
      s.opSeq() !== expectedOp ||
      s.op()?.control.status === 'cancel_requested' ||
      s.turn?.ledgerFailed ||
      (s.turn?.hardBudgetCap !== undefined && s.turnBudgetCap() === 0) ||
      contextConfigHash(s) !== ticket.configHash ||
      s.surface() !== p.surface
    )
      throw new CoreError('E_CAS', 'compaction basis changed')
  }
  s.contextWriter.bind(ticket, async (value) => {
    if (hash(value) !== expected) return 'unsafe'
    if (
      value.measuredTokens > issued.visible ||
      value.measuredTokens >= issued.span ||
      value.measuredTokens >= previousTokens
    )
      return 'budget'
    if (!original || original.phase.kind !== 'compaction') return 'stale'
    try {
      await p.history.recheck()
    } catch {
      return 'auth-changed'
    }
    check()
    return {
      append: async (validate) => {
        const seqs = await s.transition(batch, next, {
          contextAuthority: createContextAppendAuthority((sessionIdentity(s) as SessionImpl).d.log),
          beforeFullVerify: 'refuse',
          commitCheck: () => {
            validate()
            check()
          },
        })
        return seqs[index]!
      },
      published: onApplied,
    }
  })
  return s.contextWriter.tryCommit(candidate)
}
