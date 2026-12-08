import {
  type Candidate,
  type FrozenPlan,
  formatShortRef,
  type SourceBlock,
  ticketId,
} from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import { bindSummaryRefSelections, createContextAppendAuthority, readContextPrefix } from '@agnes/core-ledger'
import { computeSurface, type SurfaceNode } from '@agnes/core-ledger/project/surface'
import { DEFAULT_JSON_DATA_MAX_BYTES } from '@agnes/protocol'
import type { ContextRefBatchData } from '@agnes/protocol/gen/context-pipeline'
import { sessionIdentity } from '../../loop/scope.js'
import { type ContextHistory, freezeContextHistory } from '../../request/context-history.js'
import { sanitize } from '../../request/envelope.js'
import { expectProjectedPrimary } from '../../request/projected-primary.js'
import { originalBlockBytes } from '../../request/structured-history.js'
import { contextConfigHash } from '../../step/context-writer.js'
import type { SessionImpl } from '../../step/session.js'
import { type Attempt, foregroundBracket } from './compaction-commit.js'
import { measureProjection, type PrimarySnapshot } from './compaction-projection.js'
import { type CompactionPlan, hasSyncTerminal, type Prefix } from './compaction-summary.js'
import { confirmedSideCall } from './compaction-terminal.js'
import { surfaceToolCalls } from './inference.js'
import {
  receiptApprovals,
  sourceParts,
  sourceSpans,
  summaryFacts,
  summaryLanguage,
} from './summary-fidelity.js'

const hash = (obj: unknown) => sha256Hex(canonicalJson(obj))
const surfaceStamp = (surface: readonly SurfaceNode[]) => hash(surface.map((n) => [n.seq, n.event.id]))
export async function startPlanning(s: SessionImpl, baseUpto = s.lastSeq, signal = s.ac.signal) {
  const pins = s.d.log.contextIdentity?.metadata.contextPipeline
  if (!pins || pins.summary === 'legacy') return
  const trigger = s.op()?.meta.triggerSeq
  signal.throwIfAborted()
  const stamps = {
    baseUpto,
    writerEpoch: s.contextWriter.writerEpoch,
    abortRevision: s.contextAbortRevision,
    admittedInputStamp: s.admittedInputStamp,
    baseGeneration: s.d.surface.replaceGeneration,
    configHash: contextConfigHash(s),
  }
  const live = s.surface()
  const surfaceAtHead = baseUpto === s.lastSeq
  const history = await freezeContextHistory(s, baseUpto)
  if (!history) throw new CoreError('E_ENVELOPE', 'structured compaction requires history authority')
  const physical = await readContextPrefix(s.d.log.storage, s.key, baseUpto, signal)
  const events = [...history.rows.values()].map((r) => r.event)
  const surface = surfaceAtHead ? live : computeSurface(events, { lane: s.lane })
  const start = events.findLast(
    (e) =>
      e.type === 'turn/start' &&
      e.lane === s.lane &&
      e.origin === 'system' &&
      e.trust === 'trusted' &&
      (e.data as { turn: number }).turn === s.op()?.meta.turn &&
      history.rows.get(e.seq)?.origin.incarnation === history.incarnation,
  )
  const opening =
    start &&
    Math.min(
      start.seq,
      trigger ?? start.seq,
      history.rows.get(start.seq - 1)?.event.type === 'user/message' ? start.seq - 1 : start.seq,
    )
  const active =
    opening === undefined
      ? trigger !== undefined && trigger > baseUpto
        ? surface.length
        : -1
      : surface.findIndex((n) => n.seq >= opening && n.kind !== 'summary')
  const retentions = surfaceAtHead
    ? s.d.log.contextToolRetentions(s.lane)
    : physical.contextToolRetentions(s.lane)
  const retained = new Map(retentions.filter((r) => r.origin.seq <= baseUpto).map((r) => [r.origin.seq, r]))
  return {
    stamps,
    physical,
    retained,
    signal,
    active,
    primary: undefined as PrimarySnapshot | undefined,
    history,
    surface,
    trigger,
    tail: surfaceStamp(surface),
    room: 0,
    callHashes: new Map<number, string[]>(),
    budget: undefined as
      | { prefix: Prefix; calls: Attempt['calls']; visible: number; reserve: number }
      | undefined,
  }
}
export type Planning = NonNullable<Awaited<ReturnType<typeof startPlanning>>>

export function budgetPlanning(
  p: Planning,
  room: number,
  prefix: Prefix,
  visible: number,
  reserve: number,
  calls: Attempt['calls'],
) {
  p.room = room
  p.budget = { prefix, calls, visible, reserve }
  for (const call of calls) {
    const hashes = p.callHashes.get(call.assistantSeq) ?? []
    hashes.push(hash(call))
    p.callHashes.set(call.assistantSeq, hashes)
  }
}

function sources(p: Planning, seqs: readonly number[]) {
  const blocks: SourceBlock[] = []
  const seen = new Set<string>()
  const roots: string[] = []
  const expanded = new Set<number>()
  const originals = new Map<number, SurfaceNode[]>()
  const authorized = new Map(p.history.deps.map((dep) => [canonicalJson(dep.origin), dep.requiredSeq]))
  let root: number
  let size = 0
  let protectedBytes = 0
  const overflow = (reason: string): never => {
    throw new CoreError('E_BUDGET', reason, { keepFromSeq: root })
  }
  const add = (b: Omit<SourceBlock, 'id'>) => {
    const key = canonicalJson([b.origin, b.block, b.bytes])
    if (seen.has(key)) return
    seen.add(key)
    const block = { ...b, id: blocks.length + 1 }
    size += Buffer.byteLength(canonicalJson(block)) + 1
    if (size > DEFAULT_JSON_DATA_MAX_BYTES) overflow('source evidence exceeds persistence budget')
    blocks.push(block)
  }
  const visit = (seq: number) => {
    if (expanded.has(seq)) return
    expanded.add(seq)
    const row = p.history.rows.get(seq)
    const physical = p.physical.physicalEvent(seq)
    if (!row || !physical || canonicalJson(row.origin) !== canonicalJson(physical.origin))
      throw new CoreError('E_ENVELOPE', 'missing physical context source')
    const { event, origin } = row
    const deps = p.physical.eventDependencies(origin)
    if (!deps || deps.some((dep) => (authorized.get(canonicalJson(dep.origin)) ?? -1) < dep.requiredSeq))
      throw new CoreError('E_ENVELOPE', 'expanded original exceeds the authorized history')
    roots.push(hash([origin, physical.digest, p.callHashes.get(seq) ?? []]))
    if (typeof event.surfaceOp === 'object') {
      const earlier = p.history.summaries.get(seq)?.summary
      if (row.structured && !earlier) throw new CoreError('E_ENVELOPE', 'missing structured companion')
      if (earlier) roots.push(hash(earlier))
      const previous = computeSurface(
        Array.from(p.history.rows.values(), (r) => r.event),
        { lane: p.history.lane, upto: seq - 1 },
      )
      const op = event.surfaceOp
      const start = previous.findIndex((n) => n.seq === op.start)
      const end = previous.findIndex((n) => n.seq === op.end)
      const children = previous.slice(start, end + 1)
      if (
        start < 0 ||
        end < start ||
        canonicalJson(children.map((n) => n.seq)) !== canonicalJson(event.sourceEventSeqs ?? [])
      )
        throw new CoreError('E_ENVELOPE', 'unmappable replacement')
      for (const n of children) visit(n.seq)
      originals.set(
        seq,
        children.flatMap((n) => originals.get(n.seq) ?? [n]),
      )
      return
    }
    const content = (event.data as { content?: { type: string; text: string }[] }).content ?? []
    for (const [block, value] of content.entries()) {
      if (value.type !== 'text' || !value.text) continue
      const role =
        event.type === 'user/message' ? 'user' : event.type === 'tool/result' ? 'tool' : 'assistant'
      let offset = 0
      const bytes = originalBlockBytes(value)
      for (const { text, purpose } of sourceParts(event, block, value.text)) {
        // Every owner quote appears on the wire in full, regardless of the model proposal.
        if (purpose === 'owner-task') {
          protectedBytes += Buffer.byteLength(sanitize(text))
          if (protectedBytes > (p.budget?.visible ?? Infinity))
            overflow('protected quotes exceed the visible budget')
        }
        for (const span of sourceSpans(text, bytes.subarray(offset), purpose)) {
          add({
            origin,
            role,
            trust: event.trust,
            purpose,
            objectDigest: physical.digest,
            block,
            ...span,
            bytes: [offset + span.bytes[0], offset + span.bytes[1]],
            deps: p.history.deps,
          })
        }
        offset += Buffer.byteLength(text)
      }
    }
  }
  for (const seq of seqs) {
    root = seq
    visit(seq)
  }
  return { blocks, sourceHash: hash(roots), expanded, originals }
}

export function rangeLanguage(p: Planning, seqs: readonly number[], instructions?: string) {
  return summaryLanguage(p.history, sources(p, seqs).blocks, instructions)
}

export function planStructured(
  s: SessionImpl,
  p: Planning,
  a: Pick<Attempt, 'replace' | 'plan'>,
  boundary = p.stamps.baseUpto,
  direct = false,
) {
  if (
    p.active < 0 ||
    p.surface.findIndex((n) => n.seq === a.replace.end) >= p.active ||
    a.replace.seqs.some((seq) => seq > boundary)
  )
    throw new CoreError('E_ENVELOPE', 'selected range would mask the active turn or exceed the completed cut')
  const { blocks, sourceHash, expanded, originals } = sources(p, a.replace.seqs)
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
  if (!blocks.length || !p.budget) throw new CoreError('E_BUDGET', 'no mappable sources or primary budget')
  const visible = p.budget.visible
  const language = summaryLanguage(p.history, blocks, a.plan.customInstructions)
  const spec: Omit<FrozenPlan, 'ticket' | 'mode'> = {
    language,
    maxSummaryTokens: direct ? visible : Math.min(visible, a.plan.maxTokens),
    required: blocks.filter((b) => b.purpose === 'owner-task').map((b) => b.id),
  }
  const { approvals, protectedSpans } = receiptApprovals(p, blocks, expanded)
  const archived = sourceRefs(s, p.history, blocks)
  p.history.check()
  return {
    p,
    expanded,
    originals,
    blocks,
    selected,
    visible,
    basis,
    spec,
    approvals,
    protectedSpans,
    archived,
  }
}

export async function prepareIssued(
  s: SessionImpl,
  draft: ReturnType<typeof planStructured>,
  plan: FrozenPlan,
) {
  const { p, blocks, selected, visible, approvals, archived } = draft
  if (
    Object.entries(draft.basis).some(
      ([k, v]) => canonicalJson(plan.ticket[k as keyof typeof plan.ticket]) !== canonicalJson(v),
    ) ||
    plan.language !== draft.spec.language ||
    plan.maxSummaryTokens !== draft.spec.maxSummaryTokens ||
    canonicalJson(plan.required) !== canonicalJson(draft.spec.required)
  )
    throw new CoreError('E_CAS', 'ticket does not match frozen sources')
  const issued: Issued = {
    p,
    originals: draft.originals,
    expanded: draft.expanded,
    blocks,
    plan,
    attemptIds: [],
    visible,
    selected,
    approvals,
    protectedSpans: draft.protectedSpans,
    archived,
    citable: new Set(blocks.filter((b) => selected.has(b.origin.seq)).map((b) => b.id)),
  }
  // Include a real first local citation (or its scoped ref), localized coverage and the envelope.
  await measureMinimum(s, issued, issued.citable.values().next().value ?? blocks[0]!.id)
  return issued
}

export async function measureMinimum(s: SessionImpl, issued: Issued, id: number) {
  const { plan, visible } = issued
  const language = plan.language
  const minText = (language === 'zh' ? '述' : 'A') + '[' + id + ']'
  const minimum = summaryFacts(
    { ...issued, modelRoom: plan.maxSummaryTokens, citable: new Set([id]) },
    minText,
  )
  const { modelBlock } = minimum
  const { refs } = summaryRefs(s, issued, [id])
  const refTable = [...refs].map(([source, ref], i) => ({ source, ref, provisionalId: i + 1 }))
  const summary = { ...minimum, modelBlock, refTable }
  if (new TextEncoder().encode(canonicalJson(summary)).length + 4096 > DEFAULT_JSON_DATA_MAX_BYTES)
    throw new CoreError('E_BUDGET', 'summary evidence exceeds persistence budget')
  const { visibleTokens } = await measureProjection(s, issued, summary)
  issued.modelRoom = Math.min(
    plan.maxSummaryTokens,
    visible - visibleTokens + Buffer.byteLength(modelBlock.text),
  )

  if (issued.modelRoom < Buffer.byteLength(minText))
    throw new CoreError('E_BUDGET', 'insufficient room for a legal cited summary')
  issued.minimumId = id
}

const directIssues = new WeakSet<Issued>()

export async function issueStructured(
  s: SessionImpl,
  p: Planning,
  a: Pick<Attempt, 'replace' | 'plan'>,
  direct = false,
) {
  const draft = planStructured(s, p, a, p.stamps.baseUpto, direct)
  const logicalId = hash([draft.basis.incarnation, s.lane, p.trigger])
  const issued = await prepareIssued(
    s,
    draft,
    s.contextWriter.issue({ ...draft.spec, mode: 'sync' }, draft.basis, logicalId),
  )
  if (direct) directIssues.add(issued)
  return issued
}
export type Issued = {
  expanded: ReadonlySet<number>
  originals: ReadonlyMap<number, SurfaceNode[]>
  p: Planning
  blocks: SourceBlock[]
  plan: ReturnType<SessionImpl['contextWriter']['issue']>
  attemptIds: string[]
  visible: number
  archived: ReadonlyMap<number, string>
  approvals: ReturnType<typeof receiptApprovals>['approvals']
  protectedSpans: ReturnType<typeof receiptApprovals>['protectedSpans']
  citable: Set<number>
  minimumId?: number
  modelRoom?: number
  excerpt?: boolean
  requestHash?: string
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

/** Publish the original physical selection once and inherit its reference on later generations. */
function summaryRefs(s: SessionImpl, issued: Issued, markers: number[]) {
  const refs = new Map(issued.archived)
  const high = s.d.log.contextRefHighWater(s.lane)
  const entries: ContextRefBatchData['entries'] = []
  if (s.d.log.contextIdentity?.metadata.contextPipeline.refs === 'scoped-v1') {
    for (const source of markers) {
      if (refs.has(source)) continue
      const b = issued.blocks[source - 1]!
      if (
        b.role === 'tool' &&
        !issued.approvals
          .get(b.origin.seq)
          ?.evidence.some(
            (e) =>
              !e.artifact &&
              e.block === b.block &&
              e.spanSha === b.spanSha &&
              canonicalJson(e.byteBounds) === canonicalJson(b.bytes),
          )
      )
        throw new CoreError('E_ENVELOPE', 'unapproved tool ref selection')
      refs.set(
        source,
        formatShortRef(high + 1 + Math.floor(entries.length / 256), 1 + (entries.length % 256)),
      )
      entries.push({ source, block: b.block, byteBounds: [...b.bytes], spanSha: b.spanSha })
    }
  }
  return { refs, high, entries }
}

async function buildStructuredCandidate(
  s: SessionImpl,
  issued: Issued,
  proposal: { text: string; attemptIds: readonly string[] },
) {
  const { p, plan } = issued
  const { text, attemptIds } = proposal
  s.contextWriter.assertCurrent(plan.ticket)
  const summary = summaryFacts(issued, text)
  const { refs, high, entries } = summaryRefs(s, issued, summary.modelBlock.markers)
  const mappings = [...refs.keys()].map((source, i) => ({ source, provisionalId: i + 1, ref: null }))
  const proposed = { ...summary, refTable: mappings }
  const final = { ...summary, refTable: mappings.map((m) => ({ ...m, ref: refs.get(m.source)! })) }
  const measured = await measureProjection(s, issued, final)
  const candidate: Candidate = {
    ticket: plan.ticket,
    proposed,
    attemptIds: [...attemptIds],
    checkedTailStamp: p.tail,
    projectedWireHash: measured.hash,
    measuredTokens: measured.tokens,
  }
  if (
    Buffer.byteLength(
      canonicalJson({ ticketId: ticketId(plan.ticket), replaceEventId: 'X'.repeat(26), summary: final }),
    ) > DEFAULT_JSON_DATA_MAX_BYTES
  )
    throw new CoreError('E_BUDGET', 'summary exceeds persistence budget')
  return { candidate, issued, final, measured, high, entries }
}
export type ProducedSummary = Awaited<ReturnType<typeof buildStructuredCandidate>>

/** Installs the adoption closure on the foreground writer. Only tryCommit may run its append. */
function bindStructuredAdoption(
  s: SessionImpl,
  product: ProducedSummary,
  events: EventInput[],
  index: number,
  next: Parameters<SessionImpl['transition']>[1],
  onApplied: (seq: Seq) => Promise<void>,
) {
  const { candidate, issued, final, measured, high, entries } = product
  const { p, plan } = issued
  const ticket = plan.ticket
  const replacement = events[index]!
  replacement.id ??= s.d.ids.ulid()
  const summaryRow = s.ev('x/core/context-summary', {
    ticketId: ticketId(ticket),
    replaceEventId: replacement.id,
    summary: final,
  })
  summaryRow.id ??= s.d.ids.ulid()
  const end = events.find((e) => e.type === 'x/core/compaction-end')
  const begin = events.find((e) => e.type === 'x/core/compaction-begin')
  const updateMeasures = (before: number, after: number) => {
    if (end) end.data = { ...(end.data as object), tokensAfter: after }
    if (begin) begin.data = { ...(begin.data as object), tokensBefore: before }
  }
  updateMeasures(measured.before, measured.tokens)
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
  bindSummaryRefSelections(batch)
  let expectedOp = s.opSeq()
  let liveSurface = p.surface
  let liveHistory = p.history
  let primaryStamp = measured.stamp
  let checkProjection = measured.check
  const check = () => {
    p.history.check()
    liveHistory.check()
    checkProjection()
    if (
      (entries.length > 0 && s.d.log.contextRefHighWater(s.lane) !== high) ||
      s.op()?.meta.triggerSeq !== p.trigger ||
      s.opSeq() !== expectedOp ||
      s.op()?.control.status === 'cancel_requested' ||
      s.turn?.ledgerFailed ||
      (s.turn?.hardBudgetCap !== undefined && s.turnBudgetCap() === 0) ||
      contextConfigHash(s) !== ticket.configHash ||
      s.surface() !== liveSurface
    )
      throw new CoreError('E_CAS', 'compaction basis changed')
  }
  s.contextWriter.bind(ticket, async (value) => {
    if (hash(value) !== expected) return 'unsafe'
    const phase = s.op()?.phase.kind
    if (phase !== 'compaction' && !(phase === 'checkpoint' && plan.mode === 'async')) return 'stale'
    liveSurface = s.surface()
    expectedOp = s.opSeq()
    if (plan.mode === 'sync' && surfaceStamp(liveSurface) !== p.tail) return 'stale'
    try {
      await p.history.recheck()
    } catch {
      return 'auth-changed'
    }
    check()
    try {
      const history = await freezeContextHistory(s)
      if (!history || history.authEpoch !== ticket.authEpoch) return 'auth-changed'
      liveHistory = history
      const live: Planning = {
        ...p,
        history,
        surface: liveSurface,
        primary: undefined,
        budget: { ...p.budget!, calls: [...(await surfaceToolCalls(s, liveSurface))] },
      }
      const reading = await measureProjection(s, { ...issued, p: live }, final)
      if (
        plan.mode === 'sync' &&
        (reading.hash !== value.projectedWireHash || reading.tokens !== value.measuredTokens)
      )
        return 'stale'
      primaryStamp = reading.stamp
      checkProjection = reading.check
      updateMeasures(reading.before, reading.tokens)
      check()
    } catch (error) {
      if (error instanceof CoreError && error.code === 'E_BUDGET') return 'budget'
      throw error
    }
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
      published: async (seq) => {
        expectProjectedPrimary(s, primaryStamp)
        await onApplied(seq)
      },
    }
  })
}

export async function backgroundCandidate(
  s: SessionImpl,
  issued: Issued,
  plan: CompactionPlan,
  texts: readonly string[],
  ids: readonly string[],
  admitted: ReadonlySet<string>,
) {
  const text = await confirmedSideCall(s, issued.plan, texts, ids, admitted)
  const product = await buildStructuredCandidate(s, issued, { text, attemptIds: ids })
  const bracket = foregroundBracket(s, product, plan)
  bindStructuredAdoption(s, product, bracket.events, 1, bracket.next, bracket.published)
  return product.candidate
}

export async function structuredReplace(
  s: SessionImpl,
  issued: Issued,
  events: EventInput[],
  index: number,
  next: Parameters<SessionImpl['transition']>[1],
  onApplied: (seq: Seq) => Promise<void>,
) {
  const text = (events[index]!.data as { content: { text: string }[] }).content[0]!.text
  // Direct engine replacements carry zero physical attempts. Only the executor can attest a paid result.
  const authorized = directIssues.has(issued) ? issued.attemptIds.length === 0 : hasSyncTerminal(issued, text)
  if (issued.plan.mode !== 'sync' || !authorized)
    return { kind: 'discarded', reason: 'invalid-output' } as const
  try {
    const product = await buildStructuredCandidate(s, issued, { text, attemptIds: issued.attemptIds })
    bindStructuredAdoption(s, product, events, index, next, onApplied)
    return s.contextWriter.tryCommit(product.candidate)
  } catch (error) {
    if (error instanceof CoreError && (error.code === 'E_ENVELOPE' || error.code === 'E_BUDGET'))
      return { kind: 'discarded', reason: error.code === 'E_BUDGET' ? 'budget' : 'invalid-output' } as const
    throw error
  }
}
