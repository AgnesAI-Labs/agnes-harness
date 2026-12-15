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
import { disclosureIdentity } from '../../registry/tool-membership.js'
import { type ContextHistory, freezeContextHistory } from '../../request/context-history.js'
import { historyReader } from '../../request/history-tools.js'
import { frequencyEvidence, longMaterial, numberedFrequencies } from '../../request/list-frequencies.js'
import { verifiedTable } from '../../request/record-table.js'
import { snapshotPageBytes } from '../../request/structured-history.js'
import { contextConfigHash } from '../../step/context-writer.js'
import type { SessionImpl } from '../../step/session.js'
import { toolFilterRule } from '../../step/tool-filter.js'
import { liveProjection, type PhysicalAdmission } from './compaction-admission.js'
import { type Attempt, foregroundBracket } from './compaction-commit.js'
import { isIntraTurnRange } from './compaction-cuts.js'
import { dialogueBlocks, type indexOriginals, sources } from './compaction-originals.js'
import { countContent, measureProjection, type PrimarySnapshot } from './compaction-projection.js'
import { type CompactionPlan, hasSyncTerminal, type Prefix } from './compaction-summary.js'
import { confirmedSideCall } from './compaction-terminal.js'
import { contextTokens } from './gate.js'
import { receiptApprovals, summaryFacts } from './summary-fidelity.js'
import { summaryLanguage } from './summary-language.js'
import { indexPassages } from './summary-quote-refs.js'

const hash = (obj: unknown) => sha256Hex(canonicalJson(obj))
export const surfaceStamp = (surface: readonly SurfaceNode[]) => hash(surface.map((n) => [n.seq, n.event.id]))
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
    closedInsufficient: false,
    primary: undefined as PrimarySnapshot | undefined,
    history,
    surface,
    trigger,
    tail: surfaceStamp(surface),
    room: 0,
    originalsIndex: undefined as ReturnType<typeof indexOriginals> | undefined,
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

function rangeSummaryLanguage(
  p: Planning,
  blocks: SourceBlock[],
  seqs: readonly number[],
  instructions?: string,
) {
  const from = p.surface.findIndex((n) => n.seq === seqs[0])
  const end = p.surface.findIndex((n) => n.seq === seqs.at(-1))
  const opening = p.surface[p.active]
  const hasOwnerUser = blocks.some((b) => {
    if (b.role !== 'user') return false
    const data = p.history.rows.get(b.origin.seq)?.event.data as
      | { kind?: string; system?: boolean }
      | undefined
    return !data?.system && data?.kind !== 'runtime_context'
  })
  const languageBlocks =
    opening && !hasOwnerUser && isIntraTurnRange(p, from, end)
      ? [...sources(p, [opening.seq]).blocks, ...blocks]
      : blocks
  return summaryLanguage(p, languageBlocks, seqs.at(-1)!, instructions)
}

export function rangeLanguage(p: Planning, seqs: readonly number[], instructions?: string) {
  return rangeSummaryLanguage(p, sources(p, seqs).blocks, seqs, instructions)
}

const projectionReserveBytes = 4096
const evidenceCapacity = (evidence: unknown) =>
  (DEFAULT_JSON_DATA_MAX_BYTES - projectionReserveBytes) / Buffer.byteLength(canonicalJson(evidence))
const fitsEvidence = (evidence: unknown) => evidenceCapacity(evidence) >= 1

// The measured size only suggests a boundary. The regenerated summary
// and its complete citation table must pass admission on a fresh ticket.
export function evidenceBoundary(blocks: readonly SourceBlock[], capacity: number) {
  return blocks[Math.floor(blocks.length * capacity)]?.origin.seq
}

function checkEvidenceSize(evidence: unknown, sources?: readonly SourceBlock[]) {
  const capacity = evidenceCapacity(evidence)
  if (capacity < 1)
    throw new CoreError('E_BUDGET', 'summary evidence exceeds persistence budget', {
      recovery: 'persistence',
      cut: 'shorter',
      ...(sources && { evidenceStop: evidenceBoundary(sources, capacity) }),
    })
}

// The minimum already carries protected quotes. Each additional cited passage can
// also require a source record and a table entry. Estimate the provisional table
// after rendering has excluded runtime notes. This is a preference, not admission.
export function citationCapacity(issued: Issued) {
  if (issued.citable.size < 2) return Infinity
  const markers = [...issued.citable]
  const minimum = summaryFacts(issued, (issued.plan.language === 'zh' ? '述' : 'A') + '[' + markers[0] + ']')
  const used = new Set(minimum.sourceBlocks.map((b) => b.id))
  const evidence = {
    ...minimum,
    sourceBlocks: issued.blocks.filter((b) => used.has(b.id) || issued.citable.has(b.id)),
    modelBlock: { ...minimum.modelBlock, markers },
    refTable: markers.map((source, i) => ({ source, provisionalId: i + 1, ref: null })),
  }
  return evidenceCapacity(evidence)
}

// Externally supplied text already has fixed citation numbers. A Core
// excerpt chooses its own after regenerating the same approved source map.
type SummarySource = 'model' | 'fixed' | 'recovery'

export function planStructured(
  s: SessionImpl,
  p: Planning,
  a: Pick<Attempt, 'replace' | 'plan'>,
  boundary = p.stamps.baseUpto,
  source: SummarySource = 'model',
) {
  const from = p.surface.findIndex((n) => n.seq === a.replace.start)
  const end = p.surface.findIndex((n) => n.seq === a.replace.end)
  if (
    p.active < 0 ||
    from < 0 ||
    end < from ||
    (end >= p.active && !isIntraTurnRange(p, from, end)) ||
    a.replace.seqs.some((seq) => seq > boundary)
  )
    throw new CoreError('E_ENVELOPE', 'selected range would mask the active turn or exceed the completed cut')
  const { blocks: spans, sourceHash, expanded, originals } = sources(p, a.replace.seqs)
  // Published references and direct engine outputs keep their original
  // selections. Group fresh prose before issuing the model's citation map.
  const blocks =
    source !== 'fixed' && !originals.size && !fitsEvidence(spans) ? dialogueBlocks(p.history, spans) : spans
  const basis = {
    ...p.stamps,
    session: s.key,
    incarnation: p.history.incarnation,
    lane: s.lane,
    range: { startSeq: a.replace.start, endSeq: a.replace.end },
    sourceHash:
      blocks.length === spans.length ? sourceHash : hash([sourceHash, blocks.map((b) => b.spanSha)]),
    authEpoch: p.history.authEpoch,
  }
  const selected = new Set(a.replace.seqs)
  if (!blocks.length || !p.budget) throw new CoreError('E_BUDGET', 'no mappable sources or primary budget')
  // Expanded source blocks alone can rule out merging earlier summaries.
  // Preserve those summaries and choose a smaller range before deciding the
  // language of a draft that could never be stored.
  if (originals.size) checkEvidenceSize(blocks)
  const visible = p.budget.visible
  const language = rangeSummaryLanguage(p, blocks, a.replace.seqs, a.plan.customInstructions)
  const spec: Omit<FrozenPlan, 'ticket' | 'mode'> = {
    language,
    maxSummaryTokens: source === 'model' ? Math.min(visible, a.plan.maxTokens) : visible,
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
    citable: new Set(
      blocks.filter((b) => selected.has(b.origin.seq) && citationAllowed(draft, b)).map((b) => b.id),
    ),
  }
  // Include a real first local citation (or its scoped ref), localized coverage and the envelope.
  const first = issued.citable.values().next().value ?? blocks.find((b) => citationAllowed(draft, b))?.id
  if (!first) throw new CoreError('E_ENVELOPE', 'no approved citable source')
  await measureMinimum(s, issued, first)
  issuedPlans.add(issued)
  return issued
}

export async function measureMinimum(
  s: SessionImpl,
  issued: Issued,
  id: number,
): Promise<Awaited<ReturnType<typeof measureProjection>>> {
  const { plan } = issued
  const language = plan.language
  const minText = (language === 'zh' ? '述' : 'A') + '[' + id + ']'
  const minimum = summaryFacts({ ...issued, citable: new Set([id]) }, minText)
  const { modelBlock } = minimum
  const { refs } = summaryRefs(s, issued, [id])
  const refTable = [...refs].map(([source, ref], i) => ({ source, ref, provisionalId: i + 1 }))
  const summary = { ...minimum, modelBlock, refTable }
  checkEvidenceSize(summary, summary.sourceBlocks)
  let reading: Awaited<ReturnType<typeof measureProjection>>
  try {
    reading = await measureProjection(s, issued, summary, true)
  } catch (error) {
    if (
      issued.snapshotSources ||
      !(error instanceof CoreError) ||
      error.code !== 'E_BUDGET' ||
      (error.detail?.recovery !== 'primary-window' &&
        error.detail?.cut !== 'shorter' &&
        error.detail?.requestBytes !== 'oversize')
    )
      throw error
    const snapshots = readPreviewSnapshots(s, issued, minimum.effects)
    if (!snapshots.size) throw error
    issued.snapshotSources = snapshots
    return measureMinimum(s, issued, id)
  }
  const output = await countContent(s, issued.p, 'compaction', [{ type: 'text', text: minText }])
  if (output.tokens > plan.maxSummaryTokens)
    throw new CoreError('E_BUDGET', 'insufficient room for a legal cited summary')
  issued.minimumOutput = output
  issued.minimumId = id
  issued.originalFits =
    Math.max(reading.before, contextTokens(s)) + reading.output <= issued.p.room + issued.p.budget!.reserve
  // The remaining context must also accommodate the protected quotes, receipts and kept tail.
  issued.proseRoom = Math.max(1, Math.min(reading.before, reading.room) - reading.tokens)
  issued.projectedSavings = reading.before - reading.tokens
  return reading
}

const issuedPlans = new WeakSet<Issued>()
export function assertIssued(issued: Issued) {
  if (!issuedPlans.has(issued) || issued.plan.mode !== 'async')
    throw new CoreError('E_ENVELOPE', 'physical admission requires an issued background plan')
}
const directIssues = new WeakSet<Issued>()

export async function issueStructured(
  s: SessionImpl,
  p: Planning,
  a: Pick<Attempt, 'replace' | 'plan'>,
  source: SummarySource = 'model',
) {
  const draft = planStructured(s, p, a, p.stamps.baseUpto, source)
  const logicalId = hash([draft.basis.incarnation, s.lane, p.trigger])
  const issued = await prepareIssued(
    s,
    draft,
    s.contextWriter.issue({ ...draft.spec, mode: 'sync' }, draft.basis, logicalId),
  )
  if (source !== 'model') directIssues.add(issued)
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
  snapshotSources?: ReadonlySet<number>
  recordQuotes?: import('@agnes/core-common/context-pipeline').StructuredSummaryV1['coreQuotes'][number][]
  filePreviews?: ReadonlyMap<number, readonly (readonly [number, number])[]>
  approvals: ReturnType<typeof receiptApprovals>['approvals']
  protectedSpans: ReturnType<typeof receiptApprovals>['protectedSpans']
  citable: Set<number>
  verifiedOutput?: number | undefined
  minimumId?: number
  originalFits?: boolean
  proseRoom?: number
  projectedSavings?: number
  verbatimDocument?: number
  documentOutline?: { source: number; spans: [number, number][] }
  minimumOutput?: Awaited<ReturnType<typeof countContent>>
  excerpt?: 'threshold-recovery' | 'direct'
  recoverySources?: ReadonlySet<number>
  requestHash?: string
  segmentWire?: import('@agnes/protocol').RequestBody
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

function canReadSnapshots(s: SessionImpl) {
  const name = 'session_ref_read'
  const reader = s.turn?.snapshot.byName.get(name)
  const key = disclosureIdentity(reader)
  return (
    !!s.d.bindHistoryTool &&
    !!key &&
    historyReader(reader) &&
    !toolFilterRule(s.toolFilter, name) &&
    key === disclosureIdentity(s.currentTools().resolve(name))
  )
}

// Only an existing ledger selection covering these exact preview bytes can
// substitute for their inline copy. A mutable file or an artifact URI cannot.
function readPreviewSnapshots(
  s: SessionImpl,
  issued: Issued,
  effects: ReturnType<typeof summaryFacts>['effects'],
) {
  const ids = new Set<number>()
  const { history, retained } = issued.p
  if (!history.recall || !canReadSnapshots(s)) return ids
  const successful = new Set(
    effects.filter((e) => e.executionOutcome === 'ok').map((e) => issued.blocks[e.source - 1]?.origin.seq),
  )
  for (const [id, ref] of issued.archived) {
    const block = issued.blocks[id - 1]!
    if (block.role !== 'tool' || issued.protectedSpans.has(id)) continue
    const seq = block.origin.seq
    const receipt = retained.get(seq)
    if (!receipt || !issued.approvals.has(seq) || !successful.has(seq)) continue
    const { stamp } = receipt
    if (
      receipt.viewComplete ||
      !receipt.captureComplete ||
      !receipt.spanComplete ||
      receipt.decision !== 'require-source' ||
      receipt.archiveState !== 'verified' ||
      // Host also derives an expiry from the observation policy at read time.
      stamp.policy.maxAgeMs !== undefined ||
      stamp.policy.rereadCost !== 'cheap' ||
      stamp.refresh?.toolId !== 'read' ||
      stamp.refresh.resourceKey !== stamp.sourceKey ||
      !stamp.sourceVersion
    )
      continue
    const entry = s.d.log.contextRef(s.lane, ref)
    if (
      entry?.objectKind !== 'ledger-block' ||
      entry.viewIncarnation !== history.incarnation ||
      entry.viewLane !== s.lane ||
      entry.expiresAt !== null ||
      !snapshotPageBytes(history, block)
    )
      continue
    history.checkReplayRead(entry.deps)
    ids.add(id)
  }
  return ids
}

// Maintenance notes can accompany a tool result without being physically
// approved evidence. Offer only selections the foreground writer could bind.
export function citationAllowed(issued: Pick<Issued, 'p' | 'archived' | 'approvals'>, b: SourceBlock) {
  return (
    b.role !== 'tool' ||
    issued.p.physical.identity.metadata.contextPipeline.refs !== 'scoped-v1' ||
    issued.archived.has(b.id) ||
    !!issued.approvals
      .get(b.origin.seq)
      ?.evidence.some(
        (e) =>
          !e.artifact &&
          e.block === b.block &&
          e.spanSha === b.spanSha &&
          canonicalJson(e.byteBounds) === canonicalJson(b.bytes),
      )
  )
}

/** Publish the original physical selection once and inherit its reference on later generations. */
function summaryRefs(s: SessionImpl, issued: Issued, markers: number[]) {
  const refs = new Map(
    [...issued.archived].filter(([id]) => markers.includes(id) || issued.snapshotSources?.has(id)),
  )
  const high = s.d.log.contextRefHighWater(s.lane)
  const entries: ContextRefBatchData['entries'] = []
  if (s.d.log.contextIdentity?.metadata.contextPipeline.refs === 'scoped-v1') {
    for (const source of markers) {
      if (refs.has(source)) continue
      const b = issued.blocks[source - 1]!
      if (!citationAllowed(issued, b)) throw new CoreError('E_ENVELOPE', 'unapproved tool ref selection')
      refs.set(
        source,
        formatShortRef(high + 1 + Math.floor(entries.length / 256), 1 + (entries.length % 256)),
      )
      entries.push({ source, block: b.block, byteBounds: [...b.bytes], spanSha: b.spanSha })
    }
  }
  return { refs, high, entries }
}

// A later draft can skip an earlier table. Carry only existing references
// whose exact physical selections remain visible to this summary request.
function previousLists(issued: Issued, refs: ReadonlyMap<number, string>) {
  const prior = new Set<string>()
  for (const seq of issued.originals.keys()) {
    const previous = issued.p.history.summaries.get(seq)?.summary
    if (!previous || !['2', '3', '4'].includes(previous.rendererVersion)) continue
    for (const { ref } of previous.refTable) if (ref) prior.add(ref)
  }
  const carried = new Map<number, string>()
  for (const [source, ref] of issued.archived) {
    if (refs.has(source) || !prior.has(ref) || !issued.citable.has(source)) continue
    if (longMaterial(issued.blocks[source - 1]!)) carried.set(source, ref)
  }
  return carried
}

function projectionRecord(step: number, p: Planning, reading: Awaited<ReturnType<typeof measureProjection>>) {
  return {
    step,
    trigger: p.trigger!,
    wireStamp: reading.stamp,
    surfaceStamp: reading.surfaceStamp,
    routeFingerprint: reading.routeFingerprint,
    modelSnapshot: reading.modelSnapshot,
    output: reading.output,
    reserve: p.budget!.reserve,
    input: reading.tokens,
  }
}

async function buildStructuredCandidate(
  s: SessionImpl,
  issued: Issued,
  proposal: { text: string; attemptIds: readonly string[] },
) {
  const { p, plan } = issued
  const { text, attemptIds } = proposal
  s.contextWriter.assertCurrent(plan.ticket)
  const summary = summaryFacts(issued, text, attemptIds.length > 0)
  const output = await countContent(s, p, 'compaction', [{ type: 'text', text }])
  if (
    output.modelSnapshot !== issued.minimumOutput?.modelSnapshot ||
    output.routeFingerprint !== issued.minimumOutput.routeFingerprint
  )
    throw new CoreError('E_BUDGET', 'compaction route changed since admission')
  if ((issued.verifiedOutput ?? output.tokens) > plan.maxSummaryTokens)
    throw new CoreError('E_BUDGET', 'proposed text exceeds its authorized output budget', {
      recovery: 'output',
    })
  const { refs, high, entries } = summaryRefs(s, issued, summary.modelBlock.markers)
  const plain = {
    ...summary,
    refTable: [...refs].map(([source, ref], i) => ({ source, provisionalId: i + 1, ref })),
  }
  let final = plain
  if (issued.recordQuotes) {
    if (attemptIds.length || !verifiedTable(p.history, p.stamps.baseUpto, plain))
      throw new CoreError('E_ENVELOPE', 'table changed')
    final = { ...plain, rendererVersion: '4' }
  }
  if (attemptIds.length && !plain.effects.length && plain.coverage.gaps.includes('abridged-document')) {
    const carried = previousLists(issued, refs)
    const refTable = [...plain.refTable]
    const included = new Set(plain.sourceBlocks.map((b) => b.id))
    for (const [source, ref] of carried) {
      refTable.push({ source, provisionalId: refTable.length + 1, ref })
      included.add(source)
    }
    const scoped = { ...plain, refTable, sourceBlocks: issued.blocks.filter((b) => included.has(b.id)) }
    const evidence = frequencyEvidence(p.history, p.stamps.baseUpto, scoped)
    if (evidence) {
      const coreQuotes = [...scoped.coreQuotes]
      if (evidence.brief) {
        coreQuotes.push(evidence.brief)
        coreQuotes.sort((a, b) => a.source - b.source || a.bytes[0] - b.bytes[0])
      }
      // Keep the original candidate if carrying a source forward would crowd
      // out the ledger companion or its measured projection.
      const optional = { ...scoped, coreQuotes, rendererVersion: '2' }
      if (fitsEvidence(optional)) final = optional
    } else if (fitsEvidence(scoped)) {
      if (numberedFrequencies(p.history, p.stamps.baseUpto, scoped))
        final = { ...scoped, rendererVersion: '3' }
      else if (verifiedTable(p.history, p.stamps.baseUpto, scoped))
        final = { ...scoped, rendererVersion: '4' }
    }
  }
  // An optional table must fit even the visible allowance. Only a size refusal may
  // retry without it. The underlying terminal, reference selections and charge stay fixed.
  let measured: Awaited<ReturnType<typeof measureProjection>>
  try {
    measured = await measureProjection(s, issued, final, final !== plain)
    // A row table can be larger than the narrative. Do not trade away most
    // of the reclaimable space for it or trigger another immediate compaction.
    if (
      final.rendererVersion === '4' &&
      measured.before - measured.tokens < (issued.projectedSavings ?? 0) / 2
    ) {
      if (issued.recordQuotes) throw new CoreError('E_BUDGET', 'table saves too little room')
      final = plain
      measured = await measureProjection(s, issued, final)
    }
  } catch (error) {
    if (
      issued.recordQuotes ||
      final === plain ||
      !(error instanceof CoreError && error.code === 'E_BUDGET') ||
      (error.detail?.cut !== 'shorter' &&
        error.detail?.recovery !== 'primary-window' &&
        error.detail?.recovery !== 'projection')
    )
      throw error
    final = plain
    measured = await measureProjection(s, issued, final)
  }
  // Include the projection while a size refusal can still recover the original
  // conversation. The writer measures the live projection again before append.
  const phase = s.op()
  const companion = {
    ticketId: ticketId(plan.ticket),
    replaceEventId: 'X'.repeat(26),
    summary: final,
    ...(phase && { primaryProjection: projectionRecord(phase.step, p, measured) }),
  }
  const room = DEFAULT_JSON_DATA_MAX_BYTES - Buffer.byteLength(canonicalJson(companion))
  if (room < 0) throw new CoreError('E_BUDGET', 'summary exceeds persistence budget', { recovery: 'output' })
  // Optional locators consume only the unused record space. They must never
  // displace the measured summary, its quotes or its citations.
  // A pending background draft may need new batch numbers for all its
  // citations and an updated projection when the foreground adopts it.
  const spare = plan.mode === 'async' ? room - projectionReserveBytes : room
  const indexable = !issued.excerpt || (issued.recoverySources && !final.effects.length && entries.length > 0)
  if (spare > 0 && final.refTable.length && indexable && p.history.recall && canReadSnapshots(s))
    indexPassages(issued, final, high, entries, spare)
  const candidate: Candidate = {
    ticket: plan.ticket,
    proposed: { ...final, refTable: final.refTable.map((m) => ({ ...m, ref: null })) },
    attemptIds: [...attemptIds],
    checkedTailStamp: p.tail,
    projectedWireHash: measured.hash,
    measuredTokens: measured.tokens,
  }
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
  const { candidate, issued, measured, entries } = product
  const { p, plan } = issued
  const ticket = plan.ticket
  const replacement = events[index]!
  replacement.id ??= s.d.ids.ulid()
  const expected = hash(candidate)
  s.contextWriter.bind(ticket, async (value) => {
    if (hash(value) !== expected) return 'unsafe'
    const phase = s.op()?.phase.kind
    if (phase !== 'compaction' && !(phase === 'checkpoint' && plan.mode === 'async')) return 'stale'
    const liveSurface = s.surface()
    const expectedOp = s.opSeq()
    if (plan.mode === 'sync' && surfaceStamp(liveSurface) !== p.tail) return 'stale'
    try {
      await p.history.recheck()
    } catch {
      return 'auth-changed'
    }
    // A foreground receipt can take the next batch while a background draft
    // waits. Its provisional IDs have never been published. Bind the same
    // selections at the live head before measuring the actual primary wire.
    let { final, high } = product
    if (plan.mode === 'async' && entries.length && s.d.log.contextRefHighWater(s.lane) > high) {
      const bound = summaryRefs(
        s,
        issued,
        final.refTable.map((m) => m.source),
      )
      high = bound.high
      final = { ...final, refTable: final.refTable.map((m) => ({ ...m, ref: bound.refs.get(m.source)! })) }
    }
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
    let liveHistory = p.history
    let checkProjection = measured.check
    const check = () => {
      p.history.check()
      liveHistory.check()
      checkProjection()
      if (
        (entries.length > 0 && s.d.log.contextRefHighWater(s.lane) !== high) ||
        (issued.snapshotSources && !canReadSnapshots(s)) ||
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
    check()
    let evidence: EventInput
    try {
      const current = await liveProjection(s, issued)
      liveHistory = current.issued.p.history
      const reading = await measureProjection(s, current.issued, final)
      if (
        plan.mode === 'sync' &&
        (reading.hash !== value.projectedWireHash || reading.tokens !== value.measuredTokens)
      )
        return 'stale'
      summaryRow.data = {
        ...(summaryRow.data as object),
        primaryProjection: projectionRecord(s.op()!.step, current.issued.p, reading),
      }
      if (Buffer.byteLength(canonicalJson(summaryRow.data)) > DEFAULT_JSON_DATA_MAX_BYTES) return 'budget'
      checkProjection = () => {
        current.check()
        reading.check()
      }
      updateMeasures(reading.before, reading.tokens)
      evidence = reading.evidence
      check()
    } catch (error) {
      if (error instanceof CoreError && error.code === 'E_BUDGET') return 'budget'
      throw error
    }
    return {
      append: async (validate) => {
        const seqs = await s.transition([...batch, evidence], next, {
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
}

export async function backgroundCandidate(
  s: SessionImpl,
  issued: Issued,
  plan: CompactionPlan,
  texts: readonly string[],
  ids: readonly string[],
  admission: PhysicalAdmission,
) {
  const { text, verifiedOutput } = await confirmedSideCall(s, issued.plan, texts, ids, admission)
  issued.verifiedOutput = verifiedOutput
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
    // The raw terminal was authenticated and charged above. Publish precisely the
    // text measured for the candidate, as the background bracket does.
    if (product.final.modelBlock.text !== text) {
      const event = events[index]!
      event.data = {
        ...(event.data as object),
        content: [{ type: 'text', text: product.final.modelBlock.text }],
      }
    }
    bindStructuredAdoption(s, product, events, index, next, onApplied)
    return s.contextWriter.tryCommit(product.candidate)
  } catch (error) {
    if (error instanceof CoreError && (error.code === 'E_ENVELOPE' || error.code === 'E_BUDGET'))
      return {
        kind: 'discarded',
        reason: error.code === 'E_BUDGET' ? 'budget' : 'invalid-output',
        recoverable: !!(error.detail as { recovery?: string } | undefined)?.recovery,
      } as const
    throw error
  }
}
