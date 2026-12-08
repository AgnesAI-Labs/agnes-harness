import type { Candidate, FrozenBasis, FrozenPlan } from '@agnes/core-common/context-pipeline'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import type { SideCallExecutionSource } from '../../orchestrator/side-call-executor.js'
import type { ContextHistory } from '../../request/context-history.js'
import { CompactionRunner } from '../../step/compaction-runner.js'
import type { SessionImpl } from '../../step/session.js'
import type { Attempt } from './compaction-commit.js'
import { engineInput, plannerPayload } from './compaction-input.js'
import {
  admitSummaryWire,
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
  backgroundCandidate,
  budgetPlanning,
  type Issued,
  measureMinimum,
  planStructured,
  prepareIssued,
  startPlanning,
} from './structured-compaction.js'

export type PreparedBackgroundSummary = {
  basis: FrozenBasis
  plan: Omit<FrozenPlan, 'ticket' | 'mode'>
  render(ticket: FrozenPlan): Promise<{
    history: ContextHistory
    segments: readonly [RequestBody]
    /** Recheck the physical wire after side-call quoting and reminting, before transport admission. */
    admitPhysical(wire: RequestBody): Promise<number>
    candidate(texts: readonly string[], ids: readonly string[]): Promise<Candidate>
  }>
}

/** Render the already-issued ticket. Rendering does not acquire a second ticket or a foreground phase. */
export async function renderStructured(
  s: SessionImpl,
  issued: Issued,
  request: Pick<Attempt, 'replace' | 'plan'>,
): Promise<SummarySegment> {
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
  return segment
}

/** Freeze only authorized sources at the specified ledger cut. The caller retains issuance,
 * physical dispatch and foreground adoption. Both producers use the same renderer and budget gates. */
export async function freezeStructuredPlan(
  s: SessionImpl,
  cut: number,
  completedThrough: number,
  requested: CompactionPlan | undefined,
  signal: AbortSignal,
): Promise<PreparedBackgroundSummary> {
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
      const segment = await renderStructured(s, issued, { replace, plan })
      const wire = segment.frozen!.wire
      const admitted = new Set([wire.derivedHash])
      return {
        history: p.history,
        segments: [wire],
        async admitPhysical(finalWire) {
          if (finalWire.sampling?.maxTokens !== wire.sampling?.maxTokens)
            throw new CoreError('E_BUDGET', 'physical output reserve changed')
          // Recount both primary alternatives and render the visible minimum under this ticket.
          // The third count is on the exact side-call wire that will be dispatched.
          await measureMinimum(s, { ...issued, p: { ...p, primary: undefined } }, issued.minimumId!)
          const tokens = await admitSummaryWire(s, issued, finalWire)
          admitted.add(finalWire.derivedHash)
          return tokens
        },
        async candidate(texts, ids) {
          return backgroundCandidate(s, issued, plan, texts, ids, admitted)
        },
      }
    },
  }
}

type CompletedBoundary = Pick<SideCallExecutionSource, 'turn' | 'startSeq' | 'endSeq' | 'lastAssistantSeq'>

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
  return freezeStructuredPlan(s, cut, source.endSeq, undefined, signal)
}
