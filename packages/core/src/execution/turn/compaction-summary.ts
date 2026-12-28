import { type DiscardReason, ticketId } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Seq } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { pairClosed, validateReplace } from '@agnes/core-ledger/project/surface'
import type { CostLedger, TokenCounts } from '@agnes/core-ledger/reduce/shapes'
import type { HookPayloadMap, HookReturnMap } from '@agnes/extension-api'
import type { Billing, InferenceEvent, RequestBody } from '@agnes/protocol'
import {
  reserveTreeBudgetHandle,
  type TreeReservationHandle,
  treeBudgetApplies,
} from '../../child/runtime-budget.js'
import { summaryPrice } from '../../child/runtime-budget-quote.js'
import { syncTicketEnd } from '../../loop/late-receipt.js'
import {
  type PaidBinding,
  reservePaidAttempt,
  type SummaryEvidence,
} from '../../orchestrator/context-paid-attempt.js'
import type { ContextHistory } from '../../request/context-history.js'
import { deriveRequest, requestMemoryRevision } from '../../request/derive.js'
import { omitsEnvelope } from '../../request/envelope.js'
import type { RequestBody as MintedRequestBody } from '../../request/mint.js'
import { fundedOutputLimit } from '../../request/model-limits.js'
import { primaryPriceGate } from '../../request/primary-price-gate.js'
import { modelToolSchema, toolSchemaHash } from '../../request/tool-schema.js'
import { attemptProviderCount, quoteBudget } from '../../step/calibrate.js'
import { directToolViews, resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl, TurnEndReason, TurnMemory } from '../../step/session.js'
import { inferenceAssembly } from './compaction-projection.js'
import { recordSummaryUsage, summaryEvidence } from './compaction-receipt.js'
import { classify, recordSummaryIntent, thrownFailure } from './compaction-summary-attempt.js'
import { summaryInputTokens, summaryRequest, supportedThinking } from './compaction-summary-request.js'
import { contextWindowFor } from './gate.js'
import { assembleRequestPrefix, estimateTokens, resolveModel } from './inference.js'
import { type Issued, issueStructured, surfaceStamp } from './structured-compaction.js'

export { summaryRequest } from './compaction-summary-request.js'

export type CompactionPlan = Exclude<HookReturnMap['before_compact'], null>
export type BeforeCompactPayload = HookPayloadMap['before_compact']
export type CompactPayload = HookPayloadMap['compact']

export const SUMMARY_NO_TOOLS_PREAMBLE =
  'Summarize the conversation only. Do not call any tool, emit a tool invocation, or delegate work. Return only the requested summary text.'
export type Prefix = Pick<MintedRequestBody, 'sections' | 'tools' | 'model' | 'samplingParams'> & {
  memoryRevision?: string
}
export type SummarySegment = {
  issued?: Issued
  frozen?: { wire: import('@agnes/protocol').RequestBody; inputTokens?: number; reservationTokens?: number }
  paid?: PaidBinding
  narrowNodes?: readonly SurfaceNode[]
  nodes: readonly SurfaceNode[]
  instruction: string
  wide: boolean
  quote?: { node: SurfaceNode; text: string }
  quoteEstimate?: string
}

/**
 * Why a summary is unusable. `permanent` is an answer of the wrong shape that a retry would repeat:
 * cut off, empty, calling a tool, deviating, or over its window. `retryable` is a transient provider
 * or transport failure. `config` is a compaction route that cannot work as set up (credentials,
 * model, adapter, contract, or a final error nobody classified), and `budget` includes an exhausted
 * quota: neither may be hidden behind a lossy fallback.
 */
export type SummaryFailure = 'cancelled' | 'budget' | 'config' | 'permanent' | 'retryable'
/** When two segments fail differently, the first class listed here decides. */
export const FAILURE_ORDER: readonly SummaryFailure[] = [
  'cancelled',
  'budget',
  'config',
  'permanent',
  'retryable',
]

type Terminal = {
  ticket: Issued['plan']['ticket']
  segment: number
  requestHash: string
  attemptId: string
  result: SummaryResult
}
// During retry preflight the segment still points at its first, already rejected ticket.
// Keep its rejection even if Stop interrupts the next count or the excerpt fallback.
const discarded = new WeakSet<Issued>()
export function pendingPaidTicket(issued?: Issued) {
  if (issued?.attemptIds.length && !issued.excerpt && !discarded.has(issued)) return issued.plan.ticket
}

export async function discardPaidSummary(s: SessionImpl, issued: Issued, reason: DiscardReason) {
  const ticket = pendingPaidTicket(issued)
  if (!ticket) return
  await s.append([syncTicketEnd(s, ticket, reason)])
  discarded.add(issued)
}

const completed = new WeakMap<Issued, Terminal>()
export function hasSyncTerminal(issued: Issued, text: string) {
  const proof = completed.get(issued)
  return (
    !!proof &&
    proof.ticket === issued.plan.ticket &&
    proof.segment === 0 &&
    proof.result.text === text &&
    proof.requestHash === issued.requestHash &&
    issued.attemptIds.length === 1 &&
    proof.attemptId === issued.attemptIds[0]
  )
}

export type SummaryResult = {
  generation?: { wireHash: string; sentHash: string }
  reused?: { ticketId: string; attemptId: string; sentHash: string }
  wireReasoningEffort?: string
  reconciledLength?: boolean
  text: string
  verifiedOutput?: number
  tokens: TokenCounts
  credits?: number
  creditSource: CostLedger['creditSource']
  billing?: Billing
  failed: boolean
  ended?: TurnEndReason
  reservationRefused?: boolean
  failure?: SummaryFailure
  /** Why `failed`, when known; lands in `x/core/compaction-failed.reason`. */
  cause?: string
}

// Keep only a settled terminal, never the old projection, history or append closure.
// The next threshold plan consumes the slot even on a miss. A new turn cannot see it.
const interrupted = new WeakMap<
  TurnMemory,
  {
    terminal: Terminal
    nextIssueSeq: number
    basis: string
    tail: string
    length: number
    currentEpoch(): boolean
  }
>()

function generationBasis(issued: Issued) {
  const { ticket, ...spec } = issued.plan
  // The admission counter, ledger cut and ticket sequence advance when steering.
  const { admittedInputStamp: _stamp, baseUpto: _cut, issueSeq: _seq, ...sources } = ticket
  const primary = issued.p.primary
  if (!primary || !issued.minimumOutput) return
  return sha256Hex(
    canonicalJson([
      sources,
      spec,
      issued.minimumOutput,
      primary.routeStamp,
      primary.input.memoryRevision ?? null,
      toolSchemaHash(primary.input.disclosed.map(modelToolSchema)),
      primary.input.merged.sections,
      [...issued.p.history.receiptHints],
    ]),
  )
}

/** Called only after the foreground writer has closed the old ticket as stale. */
export function rememberInterruptedSummary(s: SessionImpl, issued: Issued) {
  if (!s.turn || s.turn.ledgerFailed) return
  const terminal = completed.get(issued)
  if (!terminal) {
    // A second steer can revoke the next plan during its count, before it
    // acquired any result. Only an uninterrupted chain of equivalent plans qualifies.
    const prior = interrupted.get(s.turn)
    if (
      !issued.attemptIds.length &&
      prior?.nextIssueSeq === issued.plan.ticket.issueSeq &&
      prior.basis === generationBasis(issued)
    )
      prior.nextIssueSeq++
    return
  }
  if (!terminal.result.generation || !hasSyncTerminal(issued, terminal.result.text)) return
  const basis = generationBasis(issued)
  if (!basis) return
  interrupted.set(s.turn, {
    terminal,
    nextIssueSeq: terminal.ticket.issueSeq + 1,
    basis,
    tail: issued.p.tail,
    length: issued.p.surface.length,
    currentEpoch: issued.p.history.currentEpoch,
  })
}

// Before probing a different range, give a settled response one chance to
// prove itself on the next ticket. A range hint confers no read or spend.
export function interruptedRange(s: SessionImpl) {
  const prior = s.turn && interrupted.get(s.turn)
  if (!s.turn?.ledgerFailed && prior?.currentEpoch()) return prior.terminal.ticket.range
}

function matchingDraft(s: SessionImpl, segment: SummarySegment, consume: boolean) {
  const turn = s.turn
  const prior = turn && interrupted.get(turn)
  if (!turn || !prior) return
  if (consume) interrupted.delete(turn)
  const { issued, frozen } = segment
  if (turn.ledgerFailed || !issued || !frozen || !prior.currentEpoch()) return
  const { terminal } = prior
  const { ticket } = issued.plan
  const { surface } = issued.p
  const appended = surface.slice(prior.length)
  const { generation } = terminal.result
  if (
    !generation ||
    ticket.issueSeq !== prior.nextIssueSeq ||
    ticket.admittedInputStamp <= terminal.ticket.admittedInputStamp ||
    (appended.at(-1)?.seq ?? 0) <= s.latestAdmissionSeq ||
    appended.some((n) => n.kind !== 'user' || (n.event.data as { kind?: string }).kind !== 'steer') ||
    surfaceStamp(surface.slice(0, prior.length)) !== prior.tail ||
    generationBasis(issued) !== prior.basis ||
    issued.requestHash !== terminal.requestHash ||
    sha256Hex(canonicalJson(frozen.wire)) !== generation.wireHash
  )
    return
  return { issued, terminal, ticket, generation }
}

export function reusableDraft(s: SessionImpl, segment: SummarySegment) {
  return matchingDraft(s, segment, false) !== undefined
}

export function takeInterruptedSummary(s: SessionImpl, segment: SummarySegment) {
  const match = matchingDraft(s, segment, true)
  if (!match) return
  const { issued, terminal, ticket, generation } = match
  // Only the raw response and original payment proof cross the checkpoint.
  // Citation selection, coverage and the primary wire are rebuilt by structuredReplace.
  s.contextWriter.assertCurrent(ticket)
  issued.attemptIds.push(terminal.attemptId)
  issued.verifiedOutput = terminal.result.verifiedOutput
  const result = {
    ...terminal.result,
    reused: terminal.result.reused ?? {
      ticketId: ticketId(terminal.ticket),
      attemptId: terminal.attemptId,
      sentHash: generation.sentHash,
    },
  }
  completed.set(issued, { ...terminal, ticket, result })
  return result
}

// Matches DeriveInput['toolCalls']'s per-item shape exactly (not a narrower projection of it): summary generation
// passes this array straight into deriveRequest as toolCalls, since a summary now replays real
// tool_result nodes and derive re-attaches each one's originating call the same way an ordinary
// turn's derivation does. toolUseId and ordinal exist for that re-attachment, not for anything read
// in this file directly.
export type ToolCallForSummary = {
  assistantSeq: Seq
  toolUseId: string
  name: string
  args: unknown
  ordinal: number
}

export const zeroTokens = (): TokenCounts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
/** Each assistant message's call arguments, estimated as the model sees them: they are sent too. */
export function callArgsTokens(
  calls: readonly Pick<ToolCallForSummary, 'assistantSeq' | 'args'>[],
): Map<Seq, number> {
  const out = new Map<Seq, number>()
  for (const call of calls)
    out.set(call.assistantSeq, (out.get(call.assistantSeq) ?? 0) + estimateTokens(canonicalJson(call.args)))
  return out
}

export function hookSurface(
  surface: readonly SurfaceNode[],
  argsTokens: ReadonlyMap<Seq, number>,
): ReturnType<BeforeCompactPayload['getSurface']> {
  return surface.map((node) => {
    const type =
      node.kind === 'summary'
        ? 'summary'
        : node.kind === 'tool_result'
          ? 'tool/result'
          : node.kind === 'assistant'
            ? 'assistant/message'
            : 'user/message'
    return {
      seq: node.seq,
      type,
      ...(node.kind === 'user'
        ? { messageKind: (node.event.data as import('@agnes/protocol').UserMessage).kind ?? 'prompt' }
        : {}),
      ...(node.pinned ? { pinned: true } : {}),
      tokensEstimate: nodeTokens(node, argsTokens),
    }
  })
}

export function nodeTokens(node: SurfaceNode, argsTokens: ReadonlyMap<Seq, number>): number {
  const data = node.event.data as { content?: Array<{ text?: string }> } | null
  const text = (data?.content ?? []).reduce((sum, block) => sum + estimateTokens(block.text ?? ''), 0)
  return text + (node.kind === 'assistant' ? (argsTokens.get(node.seq) ?? 0) : 0)
}

export function containsString(value: unknown, needle: string, depth = 0): boolean {
  if (depth > 32) return false
  if (typeof value === 'string') return value.includes(needle)
  if (Array.isArray(value)) return value.some((child) => containsString(child, needle, depth + 1))
  return value && typeof value === 'object'
    ? Object.values(value).some((child) => containsString(child, needle, depth + 1))
    : false
}

/**
 * Resolves the plan to the span one replace masks: the main range and, for a split turn, the prefix
 * right after it. The span is judged as a whole, and each range again on its own, because each goes
 * to the model as its own message sequence.
 */
export function summaryRange(
  plan: CompactionPlan,
  surface: readonly SurfaceNode[],
): { start: Seq; end: Seq; seqs: Seq[]; nodes: SurfaceNode[]; prefixNodes?: SurfaceNode[] } {
  const start = plan.previousSummarySeq ?? plan.summarizeRange[0]
  const keep = surface.findIndex((node) => node.seq === plan.keepFromSeq)
  const from = surface.findIndex((node) => node.seq === start)
  const to = surface.findIndex((node) => node.seq === plan.summarizeRange[1])
  if (keep < 0 || from < 0 || to < from || keep <= to)
    throw new CoreError('E_SURFACE_RANGE', 'compaction plan does not preserve keepFromSeq', {
      start,
      end: plan.summarizeRange[1],
      keepFromSeq: plan.keepFromSeq,
    })
  let spanTo = to
  if (plan.turnPrefixRange) {
    if (plan.prompts.prefix === undefined)
      throw new CoreError('E_ENVELOPE', 'turnPrefixRange requires a prefix prompt')
    const prefixFrom = surface.findIndex((node) => node.seq === plan.turnPrefixRange?.[0])
    spanTo = surface.findIndex((node) => node.seq === plan.turnPrefixRange?.[1])
    if (prefixFrom !== to + 1 || spanTo < prefixFrom || spanTo >= keep)
      throw new CoreError('E_SURFACE_RANGE', 'turnPrefixRange must bridge the main range and kept suffix')
  }
  const span = surface.slice(from, spanTo + 1)
  const end = span.at(-1)?.seq as Seq
  const seqs = span.map((node) => node.seq)
  validateReplace({ start, end }, seqs, surface, new Map(surface.map((node) => [node.seq, node.event])))
  if (!pairClosed(surface, from, to) || (spanTo > to && !pairClosed(surface, to + 1, spanTo)))
    throw new CoreError('E_SURFACE_RANGE', 'replace range splits a tool call from its result', { start, end })
  if (!Number.isSafeInteger(plan.maxTokens) || plan.maxTokens < 1)
    throw new CoreError('E_ENVELOPE', 'compaction maxTokens must be a positive integer')
  const nodes = surface.slice(from, to + 1)
  return spanTo === to
    ? { start, end, seqs, nodes }
    : { start, end, seqs, nodes, prefixNodes: span.slice(nodes.length) }
}

export async function primaryPrefix(s: SessionImpl, history?: ContextHistory): Promise<Prefix> {
  const t = s.turn
  const op = s.op()
  if (!t || !op) throw new CoreError('E_RELATION', 'compaction outside an active turn')
  if (t.lastPrefix) return t.lastPrefix
  // A recovery may compact before this process sends a primary request. Build its sections and
  // disclosure without invoking a per-request patch hook for a request that is never sent.
  const { view, ctx } = history ? inferenceAssembly(s, s.surface()) : { view: s, ctx: s.operationContext() }
  if (!history) ctx.snapshot = directToolViews(ctx.snapshot, s.preset.model.promptSections, ctx.disclosed)
  const { merged, disclosed, memoryRevision } = await assembleRequestPrefix(
    view,
    ctx,
    op.meta.triggerSeq,
    history,
    history ? 'projection' : 'request',
  )
  const target = resolveModel(s, 'primary')
  const out = deriveRequest({
    ...(memoryRevision === undefined ? {} : { memoryRevision }),
    kind: 'turn',
    plainUntrusted: omitsEnvelope(s.preset),
    ...(s.d.systemPrompt ? { systemPrompt: s.d.systemPrompt } : {}),
    merged,
    surface: [],
    disclosed,
    model: {
      slot: 'primary',
      ...target,
      ...(s.preset.model.thinking.primary === undefined ? {} : { thinking: s.preset.model.thinking.primary }),
    },
    contract: s.d.contractForModel?.(target) ?? s.d.contract,
    nonce: t.nonce,
    envelopeNonceFor: (nodeSeq) => s.envelopeNonceFor(nodeSeq),
    envelopeCache: s.envelopeCache,
  })
  const revision = requestMemoryRevision(out.request)
  return {
    ...(revision === undefined ? {} : { memoryRevision: revision }),
    sections: out.request.sections,
    tools: out.request.tools,
    model: out.request.model,
    ...(out.request.samplingParams ? { samplingParams: out.request.samplingParams } : {}),
  }
}

async function estimateSpend(
  s: SessionImpl,
  target: { route: string; model: string },
  segment: SummarySegment,
  input: number,
  output: number,
  boundPrice = false,
) {
  const projected = await s.d.runtime.billingProjected({
    tokensEstimate: boundPrice ? input : input + output,
    model: target.model,
  })
  const price = segment.paid && summaryPrice(s, target, projected.credits, input, output)
  if (segment.paid && !price) return
  return { price, quote: price?.quote ?? projected.credits }
}

/** A speculative cut must not introduce a new budget approval. Reserve and
 * recheck the selected request at dispatch, even when this estimate fits. */
export async function withinSummaryCap(s: SessionImpl, segment: SummarySegment, first: SummarySegment) {
  const cap = s.turnBudgetCap()
  const tree = await treeBudgetApplies(s)
  if (!tree && cap === null) return true
  // A hard cap requires a bound price and a physical count at dispatch.
  if (s.turn?.hardBudgetCap !== undefined || !segment.frozen || !segment.issued) return false
  const { wire, reservationTokens, inputTokens } = segment.frozen
  const input = reservationTokens ?? inputTokens
  const output = fundedOutputLimit(s.d.provider, wire, segment.issued.plan.maxSummaryTokens)
  if (!input || !Number.isSafeInteger(output)) return false
  // A tree can already have concurrent holds, including inherited ones.
  // Compare both the measured input and the actual hold without reserving twice.
  if (tree) {
    const previous = first.frozen
    if (
      !previous?.inputTokens ||
      !inputTokens ||
      wire.route !== previous.wire.route ||
      wire.model !== previous.wire.model ||
      inputTokens > previous.inputTokens ||
      input > (previous.reservationTokens ?? previous.inputTokens) ||
      output > fundedOutputLimit(s.d.provider, previous.wire, first.issued?.plan.maxSummaryTokens)
    )
      return false
  }
  if (cap === null) return true
  const price = await estimateSpend(s, wire, segment, input, output)
  return !!price && price.quote >= 0 && price.quote <= cap && cap === s.turnBudgetCap()
}

async function summarySpendPermission(s: SessionImpl, credits: number) {
  const cap = s.turnBudgetCap()
  const owner = s.op()?.meta
  let ended: TurnEndReason | undefined
  let approved = false
  if (
    !s.turn?.ledgerFailed &&
    cap !== null &&
    credits > cap &&
    s.preset.budget.onExceed !== 'deny' &&
    s.turn?.hardBudgetCap === undefined
  ) {
    const decision = await quoteBudget(s, `summary projected ${credits} credits > cap ${cap}`)
    if (decision === 'ok') approved = true
    else ended = decision.reason
  }
  return {
    ended,
    allowed: () => {
      const live = s.turnBudgetCap()
      return (
        s.op()?.meta.triggerSeq === owner?.triggerSeq &&
        s.op()?.control.status === 'running' &&
        !!s.turn &&
        !s.turn.ledgerFailed &&
        Number.isFinite(credits) &&
        credits >= 0 &&
        (live === null || credits <= live || (approved && live === cap))
      )
    },
  }
}

async function refuseSpend(
  s: SessionImpl,
  segment: SummarySegment,
  ended?: TurnEndReason,
): Promise<SummaryResult> {
  if (segment.issued)
    await s.diag('compaction-failed', {
      reason: 'budget',
      ticketId: ticketId(segment.issued.plan.ticket),
      attemptIds: [],
    })
  return {
    text: '',
    tokens: zeroTokens(),
    creditSource: 'estimated',
    failed: true,
    failure: 'budget',
    ...(ended ? { ended } : {}),
    reservationRefused: true,
  }
}

function physicalPermission(
  s: SessionImpl,
  wire: RequestBody,
  segment: SummarySegment,
  effectId: string,
  evidence: SummaryEvidence,
  allowed: (attempt: Parameters<SummaryEvidence['dispatched']>[0]) => boolean,
  tree: TreeReservationHandle | undefined,
  refuse: (error: unknown) => void,
) {
  const authorize = async (attempt: Parameters<SummaryEvidence['dispatched']>[0]) => {
    const check = () => {
      if (!allowed(attempt)) throw new CoreError('E_BUDGET', 'summary spending authority changed')
      if (segment.issued) s.contextWriter.assertCurrent(segment.issued.plan.ticket)
    }
    try {
      check()
      const release = await reservePaidAttempt(s, effectId, segment.paid!, attempt, check, tree)
      evidence.dispatched(attempt, release)
      segment.issued?.attemptIds.push(attempt.attemptId)
      check()
      return check
    } catch (error) {
      refuse(error)
      throw error
    }
  }
  return tree ? primaryPriceGate(s, wire, tree, authorize) : authorize
}

async function summarize(
  s: SessionImpl,
  plan: CompactionPlan,
  segment: SummarySegment,
  calls: readonly ToolCallForSummary[],
  target: { route: string; model: string },
  prefix: Prefix,
  retryAfterLength?: SummaryResult,
  signal = s.ac.signal,
): Promise<SummaryResult> {
  const {
    wire,
    inputTokens: counted,
    reservationTokens,
  } = segment.frozen ??
  (await summaryRequest(
    s,
    plan,
    segment,
    calls,
    target,
    prefix,
    retryAfterLength ? { thinking: 'low' } : undefined,
  ))
  const record = resolvedModelRecord(s.d.provider, target)
  const firstLevel = wire.sampling?.thinking
  const levelMap = record?.thinkingLevelMap as Record<string, string> | undefined
  const wireReasoningEffort = firstLevel && levelMap?.[firstLevel]
  let inputTokens = counted ?? summaryInputTokens(wire)
  const priced = s.turn?.hardBudgetCap === undefined ? undefined : record
  if (s.turn?.hardBudgetCap !== undefined && (!priced || priced.pricingUnknown))
    return refuseSpend(s, segment)
  const factor = priced && s.d.provider.bindPricing?.(wire, priced)
  if (priced && (priced.cost.input > 0 || priced.cost.cacheRead > 0 || priced.cost.cacheWrite > 0)) {
    const count = await attemptProviderCount(s, wire, inputTokens)
    if (count.kind !== 'counted' || count.count.tokens <= 0) return refuseSpend(s, segment)
    inputTokens = count.count.tokens
  }
  const output = fundedOutputLimit(s.d.provider, wire, plan.maxTokens)
  if (!Number.isSafeInteger(output)) return refuseSpend(s, segment)
  if (segment.issued && inputTokens + output > contextWindowFor(s, target.route, target.model, 'compaction'))
    throw new CoreError('E_ENVELOPE', 'frozen summary exceeds compaction window')
  if (
    retryAfterLength &&
    inputTokens + output > contextWindowFor(s, target.route, target.model, 'compaction')
  )
    return retryAfterLength
  const forHold = reservationTokens ?? inputTokens
  const estimate = await estimateSpend(s, target, segment, forHold, output, !!priced)
  if (!estimate) return refuseSpend(s, segment)
  const { price, quote } = estimate
  const cap = s.turnBudgetCap()
  if (retryAfterLength && cap !== null && quote > cap) return retryAfterLength
  const { allowed: spendAllowed, ended } = await summarySpendPermission(s, quote)
  if (!spendAllowed()) return refuseSpend(s, segment, ended)
  const effect = s.effects.start({ kind: 'compaction', replay: 'never', slot: 'compaction' })
  const op = s.op()
  if (!op || op.phase.kind !== 'compaction') throw new CoreError('E_RELATION', 'summary outside compaction')
  await recordSummaryIntent(s, segment, effect, wire, op, signal)
  const wireHash = sha256Hex(canonicalJson(wire))
  const tree = await reserveTreeBudgetHandle(
    s,
    quote,
    target,
    {
      effectId: effect.effectId,
      requestHash: wireHash,
    },
    forHold,
    {
      maxOutputTokens: output,
      ...(segment.paid ? { syncSummary: true } : {}),
      ...(priced ? { quotedCost: priced.cost } : {}),
      ...(factor === undefined ? {} : { creditsPerUsd: factor }),
    },
  )
  if (tree.status === 'blocked' || tree.status === 'terminal') {
    await s.append([effect.settle('error')])
    return refuseSpend(s, segment)
  }
  if (signal.aborted) {
    if (tree.status === 'reserved') {
      const { releaseTreeReservationHandle } = await import('../../child/runtime-budget.js')
      await releaseTreeReservationHandle(s, tree.handle)
    }
    await s.append([effect.settle('aborted')])
    return { text: '', tokens: zeroTokens(), creditSource: 'estimated', failed: true, failure: 'cancelled' }
  }
  const issued = segment.issued
  const evidence = summaryEvidence(s, issued, effect.effectId)

  const reasons: string[] = []
  let toolCall = false,
    deviation = false
  let text = ''
  let usage: Extract<InferenceEvent, { type: 'usage' }> | undefined
  let failure: SummaryFailure | undefined
  let cause: string | undefined
  let reason: string | undefined
  const fail = (kind: SummaryFailure, why: string, disposition = 'terminal-rejected') => {
    reason ??= disposition
    failure ??= kind
    cause ??= why
  }
  try {
    for await (const event of s.d.provider.infer(wire, {
      signal,
      retry: false,
      ...(segment.paid && evidence
        ? {
            beforePhysicalSend: physicalPermission(
              s,
              wire,
              segment,
              effect.effectId,
              evidence,
              (attempt) => spendAllowed() && !!price && price.sendable(attempt),
              tree.status === 'reserved' ? tree.handle : undefined,
              (error) => {
                const budget = error instanceof CoreError && error.code === 'E_BUDGET'
                fail(
                  budget ? 'budget' : 'config',
                  'summary transport permit refused',
                  budget ? 'budget' : 'dispatch-refused',
                )
              },
            ),
            observeTerminal: evidence.observed,
          }
        : {}),
      toolNames: segment.wide ? prefix.tools.map((tool) => tool.name) : [],
    })) {
      if (event.type === 'done') reasons.push(event.reason)
      if (event.type === 'toolcall_delta' || event.type === 'toolcall_end') toolCall = true
      if (event.type === 'deviation') deviation = true
      if (event.type === 'text_delta') text += event.delta
      else if (event.type === 'usage') usage = event
      // A reasoning model can spend the whole budget before (or while) writing: an empty summary
      // fails anyway, but a cut-off one would otherwise replace the history it was meant to keep.
      else if (event.type === 'done' && event.reason === 'length')
        fail('permanent', 'summary stopped at the max_tokens cap')
      else if (event.type === 'toolcall_end') fail('permanent', 'summary called a tool')
      else if (event.type === 'deviation') fail('permanent', 'summary deviated from the contract')
      else if (event.type === 'error') {
        // Only a closed-shape code travels on: it ends up in a ledger row and an assistant message.
        const code = /^[A-Z0-9_]{1,32}$/.test(event.code) ? event.code : 'UNKNOWN'
        fail(
          event.reason === 'aborted' ? 'cancelled' : classify(event.code, event.retryable, event.message),
          `summary provider error ${code}`,
          code === 'TRANSPORT' ? 'transport-error' : 'provider-error',
        )
        break
      }
    }
  } catch (error) {
    fail(...thrownFailure(error))
  } finally {
    evidence?.releaseQuota()
  }
  const rejected =
    evidence && (!usage || !evidence.accepted(text, toolCall, deviation, signal.aborted, !!failure, reasons))
  if (rejected) {
    fail('permanent', 'summary terminal rejected', signal.aborted ? 'cancelled' : 'terminal-rejected')
  }
  if (signal.aborted) failure = 'cancelled'
  else if (text.length === 0) fail('permanent', 'summary was empty')
  const { settled, ...spend } = await recordSummaryUsage(
    s,
    effect,
    tree,
    evidence,
    usage,
    text,
    target.model,
    { turn: op.meta.turn, step: op.step },
    signal,
    failure,
  )
  const verifiedOutput = evidence?.associated()?.output
  const reconciledLength =
    !retryAfterLength &&
    cause === 'summary stopped at the max_tokens cap' &&
    !signal.aborted &&
    !toolCall &&
    !deviation &&
    reasons.length === 1 &&
    usage &&
    evidence?.endedAtLength() &&
    !s.turn?.ledgerFailed
  if (issued && rejected && !reconciledLength) {
    if (failure === 'permanent' && !signal.aborted) await discardPaidSummary(s, issued, 'terminal-rejected')
    await s.diag('compaction-failed', {
      reason,
      ticketId: ticketId(issued.plan.ticket),
      attemptIds: [...issued.attemptIds],
    })
  }
  return {
    text,
    ...(wireReasoningEffort ? { wireReasoningEffort } : {}),
    ...spend,
    ...(settled && evidence?.sentHash ? { generation: { wireHash, sentHash: evidence.sentHash } } : {}),
    ...(verifiedOutput != null ? { verifiedOutput } : {}),
    ...(reconciledLength ? { reconciledLength: true } : {}),
    failed: failure !== undefined,
    ...(failure ? { failure } : {}),
    ...(cause ? { cause } : {}),
  }
}

/** A length failure may get one fresh request. Every physical attempt keeps its own spend. */
export async function summarizeWithRetry(
  s: SessionImpl,
  plan: CompactionPlan,
  segment: SummarySegment,
  calls: readonly ToolCallForSummary[],
  target: { route: string; model: string },
  prefix: Prefix,
  signal = s.ac.signal,
): Promise<SummaryResult> {
  const first = await summarize(s, plan, segment, calls, target, prefix, undefined, signal)
  if (segment.issued) {
    const result = first.reconciledLength
      ? await retryStructuredLength(s, plan, segment, calls, target, prefix, signal, first)
      : first
    if (!result.failed && segment.frozen && segment.paid && segment.issued.attemptIds.length === 1) {
      segment.issued.verifiedOutput = result.verifiedOutput
      completed.set(segment.issued, {
        ticket: segment.issued.plan.ticket,
        segment: segment.paid.segment,
        requestHash: segment.frozen.wire.derivedHash,
        result: { ...result },
        attemptId: segment.issued.attemptIds[0]!,
      })
    }
    return result
  }
  if (signal.aborted || first.failure === 'cancelled') return first
  // A call the model wrote as text is the same failure as one it made: the decoder reports it as a
  // deviation rather than a call when the model record does not opt into reading calls from prose.
  if (
    segment.wide &&
    (first.cause === 'summary called a tool' || first.cause === 'summary deviated from the contract')
  ) {
    const nodes =
      segment.narrowNodes ??
      segment.nodes.filter((node) => node.seq >= plan.summarizeRange[0] && node.seq <= plan.summarizeRange[1])
    return summarize(s, plan, { ...segment, nodes, wide: false }, calls, target, prefix, undefined, signal)
  }
  if (first.cause !== 'summary stopped at the max_tokens cap') return first
  const levels = resolvedModelRecord(s.d.provider, target)?.thinkingLevelMap as
    | Record<string, string>
    | undefined
  const explicit = s.preset.model.thinking.compaction
  if (explicit === 'off' || explicit === 'minimal' || explicit === 'low') return first
  const firstEffort = first.wireReasoningEffort
  const rank = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  if (
    !firstEffort ||
    !supportedThinking(s, target, ['low']) ||
    !levels?.low ||
    rank.indexOf(levels.low) < 0 ||
    rank.indexOf(firstEffort) <= rank.indexOf(levels.low)
  )
    return first
  return summarize(s, plan, segment, calls, target, prefix, first, signal)
}

async function retryStructuredLength(
  s: SessionImpl,
  plan: CompactionPlan,
  segment: SummarySegment,
  calls: readonly ToolCallForSummary[],
  target: { route: string; model: string },
  prefix: Prefix,
  signal: AbortSignal,
  first: SummaryResult,
) {
  const prior = segment.issued!
  if (signal.aborted || prior.plan.mode !== 'sync' || prior.attemptIds.length !== 1) return first
  const phase = s.op()?.phase
  if (
    phase?.kind === 'compaction' &&
    phase.reason === 'threshold' &&
    s.contextWriter.supersededByInput(prior.plan.ticket)
  )
    return first
  s.contextWriter.assertCurrent(prior.plan.ticket)
  await discardPaidSummary(s, prior, 'invalid-output')
  const retry = { ...segment }
  try {
    retry.issued = await issueStructured(s, prior.p, { plan, replace: summaryRange(plan, prior.p.surface) })
    retry.frozen = await summaryRequest(s, plan, retry, calls, target, prefix, { shorter: true })
  } catch (error) {
    if (error instanceof CoreError && error.code === 'E_BUDGET') return first
    throw error
  }
  try {
    return await summarize(s, plan, retry, calls, target, prefix, first, signal)
  } finally {
    if (retry.issued.attemptIds.length > 0) {
      segment.issued = retry.issued
      segment.frozen = retry.frozen
    }
  }
}
