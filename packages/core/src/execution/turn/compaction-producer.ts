import {
  type Candidate,
  type FrozenBasis,
  type FrozenPlan,
  isAcceptableSummaryTerminal,
  type SummaryTerminal,
  ticketId,
} from '@agnes/core-common/context-pipeline'
import { CoreError } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { RequestBody } from '@agnes/protocol'
import { namespacedInvocationId } from '../../loop/scoped-side-call.js'
import { createSideCallEffectPort } from '../../orchestrator/side-call-effect-port.js'
import type { SideCallExecutionSource } from '../../orchestrator/side-call-executor.js'
import type { ContextHistory } from '../../request/context-history.js'
import { CompactionRunner } from '../../step/compaction-runner.js'
import type { SessionImpl } from '../../step/session.js'
import { type Attempt, bindForegroundSummary } from './compaction-commit.js'
import { engineInput, plannerPayload } from './compaction-input.js'
import {
  type CompactionPlan,
  callArgsTokens,
  primaryPrefix,
  type SummarySegment,
  summaryRange,
  summaryRequest,
} from './compaction-summary.js'
import { compactionSettingsFor, contextTokens, contextWindowFor, fixedPrefixTokens } from './gate.js'
import { resolveModel, surfaceToolCalls } from './inference.js'
import {
  budgetPlanning,
  buildStructuredCandidate,
  type Issued,
  type ProducedSummary,
  planStructured,
  prepareIssued,
  startPlanning,
} from './structured-compaction.js'

type RenderedWire = { history: ContextHistory; segments: readonly [RequestBody] }
type RenderedSummary = RenderedWire & {
  segment: SummarySegment
  candidate(terminal: SummaryTerminal): Promise<ProducedSummary>
}
type Prepared<R> = {
  basis: FrozenBasis
  plan: Omit<FrozenPlan, 'ticket' | 'mode'>
  render(ticket: FrozenPlan): Promise<R>
}
export type PreparedStructuredSummary = Prepared<
  RenderedSummary & {
    bindForeground(product: ProducedSummary): Candidate
  }
>
export type PreparedBackgroundSummary = Prepared<
  RenderedWire & {
    candidate(texts: readonly string[], ids: readonly string[]): Promise<Candidate>
  }
>

/** Render the already-issued ticket. Rendering does not acquire a second ticket or a foreground phase. */
export async function renderStructured(
  s: SessionImpl,
  issued: Issued,
  request: Pick<Attempt, 'replace' | 'plan'>,
): Promise<RenderedSummary> {
  const { p, plan } = issued
  const budget = p.budget!
  const segment: SummarySegment = {
    nodes: [...request.replace.nodes, ...(request.replace.prefixNodes ?? [])],
    instruction: request.plan.prompts.history,
    wide: false,
    issued,
    paid: { logicalId: plan.ticket.logicalId, segment: 0 },
  }
  segment.frozen = await summaryRequest(
    s,
    request.plan,
    segment,
    budget.calls,
    resolveModel(s, 'compaction'),
    budget.prefix,
  )
  return {
    segment,
    history: p.history,
    segments: [segment.frozen.wire] as const,
    candidate(terminal: SummaryTerminal) {
      if (!isAcceptableSummaryTerminal(terminal) || !terminal.attemptId)
        throw new CoreError('E_ENVELOPE', 'terminal-rejected', { reason: 'terminal-rejected' })
      return buildStructuredCandidate(s, issued, { text: terminal.text, attemptIds: [terminal.attemptId] })
    },
  }
}

/** Freeze only authorized sources at the specified ledger cut. The caller retains issuance,
 * physical dispatch and foreground adoption. Both producers use the same renderer and budget gates. */
export async function freezeStructuredPlan(
  s: SessionImpl,
  cut: number,
  completedThrough: number,
  requested: CompactionPlan | undefined,
  signal: AbortSignal,
): Promise<PreparedStructuredSummary> {
  const p = await startPlanning(s, cut, signal)
  if (!p) throw new CoreError('E_ENVELOPE', 'structured summaries disabled')
  const end = p.history.rows.get(completedThrough)?.event
  if (
    end?.type !== 'turn/end' ||
    end.origin !== 'system' ||
    end.trust !== 'trusted' ||
    (end.data as { reason?: string }).reason !== 'completed'
  )
    throw new CoreError('E_ENVELOPE', 'missing completed turn boundary')
  const prefix = await primaryPrefix(s, true)
  const primary = resolveModel(s, 'primary')
  const record = s.d.provider.models().find((m) => m.route === primary.route && m.id === primary.model)
  const window = Math.min(
    contextWindowFor(s, primary.route, primary.model),
    record?.contextWindow ?? Infinity,
  )
  const { reserveTokens, keepRecentTokens } = compactionSettingsFor(
    s,
    window,
    fixedPrefixTokens({
      system: prefix.sections.map((sec) => sec.text).join('\n\n'),
      tools: prefix.tools,
    }),
  )
  const calls = [...(await surfaceToolCalls(s, p.surface, cut))]
  budgetPlanning(
    p,
    window - reserveTokens,
    prefix,
    Math.max(1, Math.floor(reserveTokens * 0.8)),
    reserveTokens,
    calls,
  )
  if (!requested) {
    if (!(s.compaction instanceof CompactionRunner))
      throw new CoreError('E_ENVELOPE', 'missing structured planner')
    const args = callArgsTokens(calls)
    const system = prefix.sections.map((sec) => sec.text).join('\n\n')
    const budget = { contextTokens: contextTokens(s), contextWindow: window, reserveTokens, keepRecentTokens }
    const payload = plannerPayload(p.surface, args, { ...budget, reason: 'threshold' }, p)
    const input = await engineInput(s, p.surface, args, payload, system, budget, p)
    const result = await s.compaction.compact(input, {
      signal,
      model: {
        summarize: async () => {
          throw new CoreError('E_BUDGET', 'a speculative plan cannot dispatch')
        },
      },
    })
    requested =
      result?.kind === 'plan'
        ? result.plan
        : result?.kind === 'replacement' && result.mode === 'elision'
          ? (result as { fallbackPlan?: CompactionPlan }).fallbackPlan
          : undefined
    if (!requested) throw new CoreError('E_SURFACE_RANGE', 'no speculative summary plan')
  }
  const target = resolveModel(s, 'compaction')
  const cap = s.d.provider.models().find((m) => m.route === target.route && m.id === target.model)?.maxTokens
  const plan = { ...structuredClone(requested), maxTokens: Math.min(cap ?? Infinity, requested.maxTokens) }
  const replace = summaryRange(plan, p.surface)
  const draft = planStructured(s, p, { replace, plan }, completedThrough)
  signal.throwIfAborted()
  return {
    basis: draft.basis,
    plan: draft.spec,
    async render(ticket: FrozenPlan) {
      const issued = await prepareIssued(s, draft, ticket)
      return {
        ...(await renderStructured(s, issued, { replace, plan })),
        bindForeground: (product: ProducedSummary) => {
          if (product.issued !== issued) throw new CoreError('E_CAS', 'candidate belongs to another ticket')
          return bindForegroundSummary(s, product, plan)
        },
      }
    },
  }
}

type CompletedBoundary = Pick<SideCallExecutionSource, 'turn' | 'startSeq' | 'endSeq' | 'lastAssistantSeq'>

// #05 reconciles raw usage after disposition. Its executor persists the accepted physical
// terminal and actual text before returning, so obtain that terminal through the owning reader.
async function confirmedSideCall(
  s: SessionImpl,
  plan: FrozenPlan,
  texts: readonly string[],
  ids: readonly string[],
) {
  if (texts.length !== 1 || ids.length !== 1) throw new CoreError('E_ENVELOPE', 'terminal-rejected')
  const invocation = namespacedInvocationId('core:compaction', ticketId(plan.ticket) + ':0')
  const receipt = await createSideCallEffectPort(s).status(invocation)
  if (receipt.status !== 'finished' || receipt.result.status !== 'ok' || receipt.result.text !== texts[0])
    throw new CoreError('E_ENVELOPE', 'terminal-rejected')
  const rows = await scanAll((q) => s.scan(q), {
    type: 'x/core/compaction-attempt',
    lane: s.lane,
    fromSeq: plan.ticket.baseUpto + 1,
    toSeq: s.lastSeq,
  })
  const bound = rows.filter(
    (e) =>
      e.origin === 'system' &&
      e.trust === 'trusted' &&
      (e.data as { effectId: string }).effectId === 'side:' + invocation,
  )
  const d = bound[0]?.data as { attemptId: string; logicalId: string; segment: number } | undefined
  if (
    bound.length !== 1 ||
    d?.logicalId !== plan.ticket.logicalId ||
    d.segment !== 0 ||
    d.attemptId !== ids[0]
  )
    throw new CoreError('E_ENVELOPE', 'unbound physical attempt')
  return receipt.result.text
}

/** Structurally implements BackgroundProducer.freeze. Job eligibility, quota, issuance and
 * dispatch belong to #05. Only its foreground tryCommit can execute the installed adoption. */
export async function freezeBackgroundSummary(
  s: SessionImpl,
  source: CompletedBoundary,
  cut: number,
  signal: AbortSignal,
): Promise<PreparedBackgroundSummary | null> {
  const completed = s.state.completedTurns.get(source.endSeq)
  if (
    !completed ||
    completed.lane !== s.lane ||
    completed.turn !== source.turn ||
    completed.startSeq !== source.startSeq ||
    completed.lastAssistantSeq !== source.lastAssistantSeq ||
    source.endSeq > cut
  )
    return null
  const draft = await freezeStructuredPlan(s, cut, source.endSeq, undefined, signal)
  return {
    basis: draft.basis,
    plan: draft.plan,
    async render(ticket: FrozenPlan) {
      const rendered = await draft.render(ticket)
      return {
        history: rendered.history,
        segments: rendered.segments,
        async candidate(texts: readonly string[], ids: readonly string[]) {
          const text = await confirmedSideCall(s, ticket, texts, ids)
          return rendered.bindForeground(
            await buildStructuredCandidate(s, rendered.segment.issued!, { text, attemptIds: ids }),
          )
        },
      }
    },
  }
}
