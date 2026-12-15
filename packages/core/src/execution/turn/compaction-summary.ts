import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Seq } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { pairClosed, validateReplace } from '@agnes/core-ledger/project/surface'
import type { CostLedger, TokenCounts } from '@agnes/core-ledger/reduce/shapes'
import type { HookPayloadMap, HookReturnMap } from '@agnes/extension-api'
import type { Billing, InferenceEvent } from '@agnes/protocol'
import { reserveTreeBudgetHandle } from '../../child/runtime-budget.js'
import { deriveRequest, requestMemoryRevision } from '../../request/derive.js'
import type { RequestBody as MintedRequestBody } from '../../request/mint.js'
import { fundedOutputLimit } from '../../request/model-limits.js'
import { attemptProviderCount, quoteBudget } from '../../step/calibrate.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl, TurnEndReason } from '../../step/session.js'
import { recordSummaryUsage } from './compaction-receipt.js'
import { classify, recordSummaryIntent, thrownFailure } from './compaction-summary-attempt.js'
import { summaryInputTokens, summaryRequest, supportedThinking } from './compaction-summary-request.js'
import { contextWindowFor } from './gate.js'
import { assembleRequestPrefix, estimateTokens, resolveModel } from './inference.js'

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

export type SummaryResult = {
  wireReasoningEffort?: string
  text: string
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
      ...(node.masked?.hidCall ? { hidCall: true } : {}),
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

export async function primaryPrefix(s: SessionImpl): Promise<Prefix> {
  const t = s.turn
  const op = s.op()
  if (!t || !op) throw new CoreError('E_RELATION', 'compaction outside an active turn')
  if (t.lastPrefix) return t.lastPrefix
  // A recovery may compact before this process sends a primary request. Build its sections and
  // disclosure without invoking a per-request patch hook for a request that is never sent.
  const { merged, disclosed, memoryRevision } = await assembleRequestPrefix(
    s,
    s.operationContext(),
    op.meta.triggerSeq,
  )
  const target = resolveModel(s, 'primary')
  const out = deriveRequest({
    ...(memoryRevision === undefined ? {} : { memoryRevision }),
    kind: 'turn',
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
  input: number,
  output: number,
  boundPrice = false,
) {
  const projected = await s.d.runtime.billingProjected({
    tokensEstimate: boundPrice ? input : input + output,
    model: target.model,
  })
  return projected.credits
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

async function refuseSpend(ended?: TurnEndReason): Promise<SummaryResult> {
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
  const { wire } = await summaryRequest(
    s,
    plan,
    segment,
    calls,
    target,
    prefix,
    retryAfterLength ? { thinking: 'low' } : undefined,
  )
  const record = resolvedModelRecord(s.d.provider, target)
  const firstLevel = wire.sampling?.thinking
  const levelMap = record?.thinkingLevelMap as Record<string, string> | undefined
  const wireReasoningEffort = firstLevel && levelMap?.[firstLevel]
  let inputTokens = summaryInputTokens(wire)
  const priced = s.turn?.hardBudgetCap === undefined ? undefined : record
  if (s.turn?.hardBudgetCap !== undefined && (!priced || priced.pricingUnknown)) return refuseSpend()
  const factor = priced && s.d.provider.bindPricing?.(wire, priced)
  if (priced && (priced.cost.input > 0 || priced.cost.cacheRead > 0 || priced.cost.cacheWrite > 0)) {
    const count = await attemptProviderCount(s, wire, inputTokens)
    if (count.kind !== 'counted' || count.count.tokens <= 0) return refuseSpend()
    inputTokens = count.count.tokens
  }
  const output = fundedOutputLimit(s.d.provider, wire, plan.maxTokens)
  if (!Number.isSafeInteger(output)) return refuseSpend()
  if (
    retryAfterLength &&
    inputTokens + output > contextWindowFor(s, target.route, target.model, 'compaction')
  )
    return retryAfterLength
  const forHold = inputTokens
  const quote = await estimateSpend(s, target, forHold, output, !!priced)
  const cap = s.turnBudgetCap()
  if (retryAfterLength && cap !== null && quote > cap) return retryAfterLength
  const { allowed: spendAllowed, ended } = await summarySpendPermission(s, quote)
  if (!spendAllowed()) return refuseSpend(ended)
  const effect = s.effects.start({ kind: 'compaction', replay: 'never', slot: 'compaction' })
  const op = s.op()
  if (!op || op.phase.kind !== 'compaction') throw new CoreError('E_RELATION', 'summary outside compaction')
  await recordSummaryIntent(s, effect, op, signal)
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
      ...(priced ? { quotedCost: priced.cost } : {}),
      ...(factor === undefined ? {} : { creditsPerUsd: factor }),
    },
  )
  if (tree.status === 'blocked' || tree.status === 'terminal') {
    await s.append([effect.settle('error')])
    return refuseSpend()
  }
  if (signal.aborted) {
    if (tree.status === 'reserved') {
      const { releaseTreeReservationHandle } = await import('../../child/runtime-budget.js')
      await releaseTreeReservationHandle(s, tree.handle)
    }
    await s.append([effect.settle('aborted')])
    return { text: '', tokens: zeroTokens(), creditSource: 'estimated', failed: true, failure: 'cancelled' }
  }
  let text = ''
  let usage: Extract<InferenceEvent, { type: 'usage' }> | undefined
  let failure: SummaryFailure | undefined
  let cause: string | undefined
  const fail = (kind: SummaryFailure, why: string) => {
    failure ??= kind
    cause ??= why
  }
  try {
    for await (const event of s.d.provider.infer(wire, {
      signal,
      retry: false,
      toolNames: segment.wide ? prefix.tools.map((tool) => tool.name) : [],
    })) {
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
        )
        break
      }
    }
  } catch (error) {
    const [kind, why] = thrownFailure(error)
    fail(kind, why)
  }
  if (signal.aborted) failure = 'cancelled'
  else if (text.length === 0) fail('permanent', 'summary was empty')
  const spend = await recordSummaryUsage(
    s,
    effect,
    tree,
    usage,
    text,
    target.model,
    { turn: op.meta.turn, step: op.step },
    signal,
    failure,
  )
  return {
    text,
    ...(wireReasoningEffort ? { wireReasoningEffort } : {}),
    ...spend,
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
