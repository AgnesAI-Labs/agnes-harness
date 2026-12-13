import type { Candidate, FrozenBasis, FrozenPlan } from '@agnes/core-common/context-pipeline'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import type { SideCallExecutionSource } from '../../orchestrator/side-call-executor.js'
import { type ContextHistory, freezeContextHistory } from '../../request/context-history.js'
import { CompactionRunner } from '../../step/compaction-runner.js'
import { contextConfigHash } from '../../step/context-writer.js'
import type { SessionImpl } from '../../step/session.js'
import { admitPhysical, type PhysicalAdmission } from './compaction-admission.js'
import type { Attempt } from './compaction-commit.js'
import { engineInput, plannerPayload } from './compaction-input.js'
import { checkProjectionHooks, renderPrimaryProjection } from './compaction-projection.js'
import {
  type CompactionPlan,
  callArgsTokens,
  primaryPrefix,
  type SummarySegment,
  summaryRange,
} from './compaction-summary.js'
import { summaryRequest } from './compaction-summary-request.js'
import { compactionSettingsFor, contextTokens, contextWindowFor, fixedPrefixTokens } from './gate.js'
import { resolveModel, surfaceToolCalls } from './inference.js'
import {
  backgroundCandidate,
  budgetPlanning,
  type Issued,
  planStructured,
  prepareIssued,
  startPlanning,
} from './structured-compaction.js'

export type PreparedBackgroundSummary = {
  basis: FrozenBasis
  plan: Omit<FrozenPlan, 'ticket' | 'mode'>
  beforeAdopt(): Promise<boolean>
  render(ticket: FrozenPlan): Promise<{
    history: ContextHistory
    segments: readonly [RequestBody]
    /** Recheck the physical wire after side-call quoting and reminting, before transport admission. */
    admitPhysical(wire: RequestBody): Promise<PhysicalAdmission>
    candidate(
      texts: readonly string[],
      ids: readonly string[],
      admission: PhysicalAdmission,
    ): Promise<Candidate>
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
  const prefix = await primaryPrefix(s, p.history)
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
  const args = callArgsTokens(calls)
  const budget = { contextTokens: contextTokens(s), contextWindow: window, reserveTokens, keepRecentTokens }
  const payload = plannerPayload(p.surface, args, { ...budget, reason: 'threshold' }, p)
  if (!requested) {
    if (!(s.compaction instanceof CompactionRunner))
      throw new CoreError('E_ENVELOPE', 'missing structured planner')
    const system = prefix.sections.map((sec) => sec.text).join('\n\n')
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
  let replace = summaryRange(plan, p.surface)
  const completed = p.surface.filter((n, i) => n.seq <= completedThrough && i < p.active)
  const last = completed.at(-1)
  if (last && replace.end > last.seq && last.seq >= replace.start) {
    const next = p.surface[completed.length]
    if (!next) throw new CoreError('E_SURFACE_RANGE', 'no retained suffix')
    delete plan.turnPrefixRange
    plan.summarizeRange = [plan.summarizeRange[0], last.seq]
    plan.keepFromSeq = next.seq
    replace = summaryRange(plan, p.surface)
  }
  const draft = planStructured(s, p, { replace, plan }, completedThrough)
  signal.throwIfAborted()
  return {
    basis: draft.basis,
    plan: draft.spec,
    async beforeAdopt() {
      p.history.check()
      const { summaryLanguageFor: _language, ...hookPayload } = payload
      return !s.hooks.beforeCompact || (await s.hooks.beforeCompact(hookPayload)).kind === 'unhandled'
    },
    async render(ticket: FrozenPlan) {
      const issued = await prepareIssued(s, draft, ticket)
      const segment = await renderStructured(s, issued, { replace, plan })
      const wire = segment.frozen!.wire
      return {
        history: p.history,
        segments: [wire],
        async admitPhysical(finalWire) {
          if (finalWire.sampling?.maxTokens !== wire.sampling?.maxTokens)
            throw new CoreError('E_BUDGET', 'physical output reserve changed')
          return admitPhysical(s, issued, finalWire)
        },
        async candidate(texts, ids, admission) {
          return backgroundCandidate(s, issued, plan, texts, ids, admission)
        },
      }
    },
  }
}

export async function checkpointPrimaryWire(s: SessionImpl) {
  const pins = s.d.log.contextIdentity?.metadata.contextPipeline
  if (!pins || pins.summary === 'legacy')
    throw new CoreError('E_BUDGET', 'checkpoint requires structured history')
  // The primary projection needs a verified history, but no summary source plan or physical index.
  s.ac.signal.throwIfAborted()
  const surface = s.surface()
  const config = contextConfigHash(s)
  const filter = s.toolFilter
  const snapshot = s.turn?.snapshot
  const stamp = s.admittedInputStamp
  const revision = s.contextAbortRevision
  const checkpoint = () => {
    s.ac.signal.throwIfAborted()
    if (
      revision !== s.contextAbortRevision ||
      stamp !== s.admittedInputStamp ||
      surface !== s.surface() ||
      filter !== s.toolFilter ||
      snapshot !== s.turn?.snapshot ||
      config !== contextConfigHash(s)
    )
      throw new CoreError('E_BUDGET', 'primary projection changed during preparation')
  }
  const history = await freezeContextHistory(s)
  if (!history) throw new CoreError('E_ENVELOPE', 'structured compaction requires history authority')
  await s.ensureEnvelopeEpochs()
  const calls = [...(await surfaceToolCalls(s, surface, history.cut))]
  const prefix = await primaryPrefix(s, history)
  const budget = { prefix, calls, visible: 0, reserve: 0 }
  const p = { history, surface, primary: undefined, room: Infinity, budget, checkpoint }
  const { wire, check, output } = await renderPrimaryProjection(s, p, surface)
  check()
  return { wire, history, check, output }
}

export function compatibleBackgroundSummary(s: SessionImpl) {
  if (
    !(s.compaction instanceof CompactionRunner) ||
    !s.compaction.options.engine ||
    !s.d.provider.physicalSendGate ||
    !s.d.provider.count ||
    s.hooks.hasCompactionInterceptor?.() ||
    (s.hooks.beforeCompact && !s.hooks.hasCompactionInterceptor)
  )
    return false
  try {
    checkProjectionHooks(s)
    return resolveModel(s, 'compaction').route !== resolveModel(s, 'primary').route
  } catch {
    return false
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
