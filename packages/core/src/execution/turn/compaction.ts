import { canonicalJson } from '@agnes/core-common/request/hash'
import { type OpStateObj, type OpStatePhase, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { CompactionModelPort, CompactionOutput } from '@agnes/extension-api'
import { childReceiptNarrative } from '../../child/receipts.js'
import { HookBlockedError } from '../../hooks/block.js'
import { installedCompaction } from '../../loop/background-compaction.js'
import { isRebuiltContextNote, sanitize, wrapUntrusted } from '../../request/derive.js'
import { pendingReplacement } from '../../request/projected-primary.js'
import { CompactionRunner } from '../../step/compaction-runner.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import {
  type Attempt,
  commitEngineReplacement,
  currentCompaction,
  elide,
  finishCompaction,
  leaveWithoutEffect,
  rangePlan,
  resumeAfterInput,
} from './compaction-commit.js'
import { type CutOffer, compactionCuts, cutRefusal, priorSummaryAttempts } from './compaction-cuts.js'
import { engineInput, plannerPayload } from './compaction-input.js'
import { renderStructured } from './compaction-producer.js'
import { prepareProjectionContext } from './compaction-projection.js'
import {
  checkThreshold,
  finishWithoutPlan,
  noFittingCut,
  retainOriginal,
  retainRejectedOriginal,
} from './compaction-threshold.js'
import {
  acceptedThreshold,
  compactionSettingsFor,
  contextBudgetError,
  contextTokens,
  contextWindowFor,
  fixedPrefixTokens,
} from './gate.js'
import { ensureRuntimePreload, estimateTokens, resolveModel, surfaceToolCalls } from './inference.js'
import { closedTable } from './record-excerpt.js'
import {
  budgetPlanning,
  citationCapacity,
  type Issued,
  issueStructured,
  type Planning,
  startPlanning,
} from './structured-compaction.js'

export { CompactionRunner } from '../../step/compaction-runner.js'
export type { BeforeCompactPayload, CompactionPlan, CompactPayload } from './compaction-summary.js'

import {
  type BeforeCompactPayload,
  type CompactionPlan,
  callArgsTokens,
  containsString,
  interruptedRange,
  nodeTokens,
  type Prefix,
  primaryPrefix,
  reusableDraft,
  SUMMARY_NO_TOOLS_PREAMBLE,
  type SummarySegment,
  summarizeWithRetry,
  summaryRange,
  type ToolCallForSummary,
  takeInterruptedSummary,
  withinSummaryCap,
} from './compaction-summary.js'
import { summaryInputTokens, summaryRequest } from './compaction-summary-request.js'

/** Model access for independent engines shares safe derivation, tree budget and durable spend. */
function engineModel(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
  calls: readonly ToolCallForSummary[],
  prefix: Prefix,
  signal: AbortSignal,
  planning?: Planning,
  remember?: (issued: Issued) => void,
): CompactionModelPort {
  return {
    async summarize(request, requestSignal) {
      const callSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal
      callSignal.throwIfAborted()
      const plan = {
        ...rangePlan(request.range, surface),
        prompts: { system: request.system, history: request.instruction },
        maxTokens: request.maxTokens,
      }
      const replace = summaryRange(plan, surface)
      const target = resolveModel(s, 'compaction')
      const record = s.d.provider
        .models()
        .find((record) => record.route === target.route && record.id === target.model)
      if (record?.maxTokens && record.maxTokens > 0)
        plan.maxTokens = Math.min(plan.maxTokens, record.maxTokens)
      const selectedCalls = calls.filter((call) => replace.seqs.includes(call.assistantSeq))
      const segment: SummarySegment = { nodes: replace.nodes, instruction: request.instruction, wide: false }
      if (planning) {
        const issued = await issueStructured(s, planning, { replace, plan })
        segment.issued = issued
        segment.paid = { logicalId: issued.plan.ticket.logicalId, segment: 0 }
      }
      const prepared = await summaryRequest(s, plan, segment, selectedCalls, target, prefix)
      const { wire } = prepared
      if (planning) segment.frozen = prepared
      if (
        !planning &&
        summaryInputTokens(wire) + plan.maxTokens >
          contextWindowFor(s, target.route, target.model, 'compaction')
      )
        throw new CoreError('E_ENVELOPE', 'engine summary request exceeds the compaction model window')
      const effect = s.effects.start({ kind: 'compaction', replay: 'never', slot: 'compaction' })
      const current = s.op() as OpStateObj
      if (current.phase.kind !== 'compaction')
        throw new CoreError('E_RELATION', 'engine model call outside compaction')
      await s.transition(
        [effect.intent],
        withPhase(current, {
          ...current.phase,
          effectIds: [...(current.phase.effectIds ?? []), effect.effectId],
        }),
      )
      let settled = false
      try {
        const result = await summarizeWithRetry(s, plan, segment, selectedCalls, target, prefix, callSignal)
        if (segment.issued) remember?.(segment.issued)
        const recorded = !s.turn?.ledgerFailed
        await s.d.log.append([effect.settle(callSignal.aborted ? 'aborted' : result.failed ? 'error' : 'ok')])
        settled = true
        callSignal.throwIfAborted()
        if (!recorded) throw new CoreError('E_ENVELOPE', 'engine summary usage could not be recorded')
        if (result.reservationRefused) {
          if (!result.ended && s.op()) await s.endTurn('budget')
          throw new CoreError('E_BUDGET', 'engine summary budget refused', {
            ended: result.ended ?? 'budget',
          })
        }
        if (result.failed) throw new CoreError('E_ENVELOPE', result.cause ?? 'engine summary request failed')
        return result.text
      } finally {
        if (!settled) await s.d.log.append([effect.settle(callSignal.aborted ? 'aborted' : 'error')])
      }
    },
  }
}

/** Executes one compaction attempt and writes at most one replace. */
export async function runCompaction(s: SessionImpl, signal = s.ac.signal): Promise<StepOutcome> {
  signal = AbortSignal.any([signal, s.ac.signal])
  const op = s.op()
  if (op?.phase.kind !== 'compaction') return { phase: 'checkpoint' }
  if (!s.compaction.runnable || !(s.compaction instanceof CompactionRunner)) {
    if (acceptedThreshold(s, op.phase)) {
      await s.endTurn('budget', {
        error: { code: 'CONTEXT_WINDOW', message: 'Compaction could not retain the required context.' },
      })
      return { phase: 'terminal', reason: 'budget' }
    }
    return leaveWithoutEffect(s, op, 'compaction runner unavailable')
  }

  const phase = op.phase
  if (s.compaction.transientTurn !== op.meta.turn) {
    s.compaction.transientTurn = op.meta.turn
    s.compaction.transientFailures = 0
  }
  const pin = s.d.log.contextIdentity?.metadata.contextPipeline.summary
  const structured = pin !== undefined && pin !== 'legacy'
  let planning: Planning | undefined
  const tokensBefore = contextTokens(s)
  const primary = resolveModel(s, 'primary')
  const contextWindow = contextWindowFor(s, primary.route, primary.model)
  // The fixed prefix is needed before planning: the tail a plan keeps has to leave room for it.
  await s.ensureEnvelopeEpochs()
  let currentPrefix: Prefix
  try {
    // Even an empty plan must check the fixed prompt cost before quoting a budget exception.
    // When a primary request already ran, this just returns its saved prefix.
    if (structured) {
      await ensureRuntimePreload(s, op.meta.triggerSeq)
      await prepareProjectionContext(s)
      planning = await startPlanning(s, s.lastSeq, signal)
    }
    currentPrefix = await primaryPrefix(s, planning?.history)
  } catch (error) {
    if (structured && error instanceof CoreError && error.code === 'E_BUDGET')
      return leaveWithoutEffect(s, op, error.message)
    if (!(error instanceof HookBlockedError)) throw error
    await s.endTurn('blocked', { error: { code: 'HOOK_BLOCKED', message: error.reason } })
    return { phase: 'terminal', reason: 'blocked' }
  }
  const surface = planning?.surface ?? s.surface()
  const fixedInstructions = {
    system: currentPrefix.sections.map((section) => section.text).join('\n\n'),
    tools: currentPrefix.tools,
  }
  const contextError = contextBudgetError(s, 'primary', fixedInstructions)
  if (contextError) {
    await s.endTurn('budget', { error: contextError })
    return { phase: 'terminal', reason: 'budget' }
  }
  const { reserveTokens, keepRecentTokens } = compactionSettingsFor(
    s,
    contextWindow,
    fixedPrefixTokens(fixedInstructions),
  )
  const previous = surface.find((node) => node.kind === 'summary')?.seq
  const custom =
    phase.plan && typeof phase.plan === 'object' && !Array.isArray(phase.plan)
      ? (phase.plan as { customInstructions?: unknown }).customInstructions
      : undefined
  const calls = [...(await surfaceToolCalls(s, surface, planning?.stamps.baseUpto))]
  const argsTokens = callArgsTokens(calls)
  if (planning)
    budgetPlanning(
      planning,
      Math.min(
        contextWindow,
        s.d.provider.models().find((m) => m.route === primary.route && m.id === primary.model)
          ?.contextWindow ?? contextWindow,
      ) - reserveTokens,
      currentPrefix,
      Math.max(1, Math.floor(reserveTokens * 0.8)),
      reserveTokens,
      calls,
    )
  let optional = false
  if (planning && phase.reason === 'threshold') {
    const result = await checkThreshold(s, op, phase, planning)
    if (result === 'optional') optional = true
    else if (result) return result
  }
  const payload = plannerPayload(
    surface,
    argsTokens,
    {
      contextTokens: tokensBefore,
      contextWindow,
      reserveTokens,
      reason: phase.reason,
      ...(previous === undefined ? {} : { previousSummarySeq: previous }),
      ...(typeof custom === 'string' ? { customInstructions: custom } : {}),
    },
    planning,
  )
  let plan: CompactionPlan | null
  let offer: CutOffer | undefined
  try {
    const { summaryLanguageFor: _language, ...hookPayload } = payload
    const selected = s.hooks.beforeCompact
      ? await s.hooks.beforeCompact(hookPayload)
      : ({ kind: 'unhandled' } as const)
    const input = await engineInput(
      s,
      surface,
      argsTokens,
      payload,
      fixedInstructions.system,
      {
        contextTokens: tokensBefore,
        contextWindow,
        reserveTokens,
        keepRecentTokens,
      },
      planning,
    )
    let engineTicket: Issued | undefined
    const output: CompactionOutput | null =
      selected.kind === 'handled'
        ? selected.plan && { kind: 'plan', plan: selected.plan }
        : await s.compaction.compact(input, {
            signal,
            model: engineModel(s, surface, calls, currentPrefix, signal, planning, (issued) => {
              engineTicket = issued
            }),
          })
    signal.throwIfAborted()
    const choice = await selectOutput(s, output, surface, {
      signal,
      phase,
      calls,
      argsTokens,
      tokensBefore,
      planning,
      issued: engineTicket,
    })
    if (choice && 'phase' in choice) return choice
    plan = choice
    if (selected.kind === 'unhandled' && output?.kind === 'plan') offer = output as CutOffer
  } catch (error) {
    if (error instanceof CoreError && (error.code === 'E_LANE_BUSY' || error.code === 'E_CLOSED')) throw error
    if (!s.op() && error instanceof CoreError && error.code === 'E_BUDGET')
      return {
        phase: 'terminal',
        reason:
          (error.detail as { ended?: import('../../step/session.js').TurnEndReason } | undefined)?.ended ??
          'budget',
      }
    return leaveWithoutEffect(s, op, error instanceof Error ? error : String(error))
  }
  if (!plan && planning && optional) return retainOriginal(s, op, phase, planning)
  if (!plan) return finishWithoutPlan(s, op, phase, planning, contextWindow, reserveTokens)

  return executePlan(
    s,
    op,
    phase,
    plan,
    surface,
    calls,
    argsTokens,
    tokensBefore,
    planning,
    currentPrefix,
    contextWindow,
    reserveTokens,
    signal,
    offer,
  )
}

async function selectOutput(
  s: SessionImpl,
  output: CompactionOutput | null,
  surface: readonly SurfaceNode[],
  base: Parameters<typeof commitEngineReplacement>[3],
): Promise<CompactionPlan | StepOutcome | null> {
  if (!output) return null
  if (output.kind === 'plan') return (await closedTable(s, output, base)) ?? output.plan
  if (output.kind !== 'replacement') throw new CoreError('E_ENVELOPE', 'invalid compaction engine output')
  const ticket = base.issued?.plan.ticket
  if (ticket && (ticket.range.startSeq !== output.range[0] || ticket.range.endSeq !== output.range[1]))
    throw new CoreError('E_RELATION', 'engine replacement changed its frozen range')
  try {
    return await commitEngineReplacement(s, output, surface, base)
  } catch (error) {
    const fallback = (output as { fallbackPlan?: CompactionPlan }).fallbackPlan
    if (
      base.planning &&
      !ticket &&
      output.mode === 'elision' &&
      fallback &&
      error instanceof CoreError &&
      (error.code === 'E_ENVELOPE' || error.code === 'E_BUDGET')
    )
      return fallback
    throw error
  }
}

async function executePlan(
  s: SessionImpl,
  op: OpStateObj,
  phase: Attempt['phase'],
  plan: CompactionPlan,
  surface: readonly SurfaceNode[],
  calls: ToolCallForSummary[],
  argsTokens: Map<number, number>,
  tokensBefore: number,
  planning: Planning | undefined,
  currentPrefix: Prefix,
  contextWindow: number,
  reserveTokens: number,
  signal: AbortSignal,
  offer: CutOffer | undefined,
): Promise<StepOutcome> {
  let replace: ReturnType<typeof summaryRange>
  try {
    replace = summaryRange(plan, surface)
  } catch (error) {
    return leaveWithoutEffect(s, op, error instanceof Error ? error.message : String(error))
  }
  const selectedPlan = plan
  const segmentCalls = calls.filter(
    (call) =>
      (call.assistantSeq >= selectedPlan.summarizeRange[0] &&
        call.assistantSeq <= selectedPlan.summarizeRange[1]) ||
      (selectedPlan.turnPrefixRange !== undefined &&
        call.assistantSeq >= selectedPlan.turnPrefixRange[0] &&
        call.assistantSeq <= selectedPlan.turnPrefixRange[1]),
  )
  // The planner sees the live surface before it chooses its cut. Narrow its path classification to
  // calls in the ranges it actually chose, so retained-suffix paths cannot leak into summary metadata.
  plan = {
    ...selectedPlan,
    details: {
      readFiles: selectedPlan.details.readFiles.filter((path) =>
        segmentCalls.some((call) => containsString(call.args, path)),
      ),
      modifiedFiles: selectedPlan.details.modifiedFiles.filter((path) =>
        segmentCalls.some((call) => containsString(call.args, path)),
      ),
    },
  }
  if (
    plan.previousSummarySeq !== undefined &&
    !surface.some((node) => node.kind === 'summary' && node.seq === selectedPlan.previousSummarySeq)
  )
    return leaveWithoutEffect(s, op, 'previousSummarySeq is not the current summary')

  const target = resolveModel(s, 'compaction')
  const window = contextWindowFor(s, target.route, target.model, 'compaction')
  const outputCap = s.d.provider
    .models()
    .find((record) => record.route === target.route && record.id === target.model)?.maxTokens
  if (outputCap && outputCap > 0) plan = { ...plan, maxTokens: Math.min(plan.maxTokens, outputCap) }
  const segments: SummarySegment[] = []
  let prefix = currentPrefix
  const attempt: Attempt = { signal, phase, plan, replace, calls, argsTokens, tokensBefore, planning }

  if (planning) {
    try {
      const result = await selectStructuredPlan(s, planning, attempt, offer)
      if ('phase' in result) return result
      Object.assign(attempt, result.attempt)
      plan = attempt.plan
      segments.push(result.segment)
    } catch (error) {
      if (error instanceof CoreError && (error.code === 'E_BUDGET' || error.code === 'E_ENVELOPE')) {
        if (
          error.detail?.keepRefusal !== undefined ||
          error.detail?.recovery === 'summary-language' ||
          (error.code === 'E_BUDGET' &&
            (error.detail?.recovery === 'primary-window' ||
              error.detail?.recovery === 'visible-minimum' ||
              error.detail?.recovery === 'persistence'))
        )
          return noFittingCut(s, op, planning, error)
        if ((error.detail as { recovery?: string } | undefined)?.recovery === 'window')
          return elide(s, attempt, 'compaction window', error.message)
        await s.diag('compaction-failed', {
          reason: error.code === 'E_BUDGET' ? 'budget' : 'unsafe',
          attemptIds: [],
        })
        return leaveWithoutEffect(s, op, error)
      }
      throw error
    }
  } else {
    const from = surface.findIndex((node) => node.seq === replace.start)
    const primaryTarget = resolveModel(s, 'primary')
    const turn = s.turn
    if (!turn) throw new CoreError('E_RELATION', 'compaction outside an active turn')
    prefix =
      from === 0 && primaryTarget.route === target.route && primaryTarget.model === target.model
        ? currentPrefix
        : (turn.lastPrefix ?? {
            sections: [],
            tools: [],
            model: { slot: 'primary', ...primaryTarget },
            ...(s.preset.model.thinking.primary === undefined
              ? {}
              : { samplingParams: { thinking: s.preset.model.thinking.primary } }),
          })
    const to = surface.findIndex((node) => node.seq === replace.nodes.at(-1)?.seq)
    const spanTo = surface.findIndex((node) => node.seq === replace.end)
    const trigger = plan.turnPrefixRange
      ? surface.find((node) => node.seq === plan.turnPrefixRange?.[0])
      : undefined
    const triggerText =
      (trigger?.event.data as { content?: Array<{ text?: string }> } | undefined)?.content
        ?.map((part) => part.text ?? '')
        .join('\n') ?? ''
    const quoteText = [...triggerText].slice(0, 200).join('')
    const triggerQuote = trigger
      ? trigger.event.trust === 'untrusted'
        ? wrapUntrusted(trigger, s.envelopeNonceFor(trigger.seq) ?? turn.nonce, quoteText, -1)
        : sanitize(quoteText)
      : ''
    const candidates = [
      { nodes: replace.nodes, wideNodes: surface.slice(0, to + 1), instruction: plan.prompts.history },
      ...(replace.prefixNodes
        ? [
            {
              nodes: replace.prefixNodes,
              wideNodes: surface.slice(0, spanTo + 1),
              instruction: `${plan.prompts.prefix as string}\nOnly summarize the trailing in-progress turn opened by this request:`,
              ...(trigger
                ? { quote: { node: trigger, text: quoteText }, quoteEstimate: ` 「${triggerQuote}」` }
                : {}),
            },
          ]
        : []),
    ]
    const receipts = await childReceiptNarrative(s)
    const system = [plan.prompts.system, receipts].filter(Boolean).join('\n\n')
    const fitsWindow = (segment: SummarySegment): boolean => {
      const prefixTokens = segment.wide
        ? prefix.sections.reduce((sum, section) => sum + estimateTokens(section.text), 0) +
          estimateTokens(canonicalJson(prefix.tools))
        : estimateTokens(system)
      const instruction = segment.wide
        ? `${SUMMARY_NO_TOOLS_PREAMBLE}\n\n${system}\n\n${segment.instruction}`
        : segment.instruction
      return (
        plan.maxTokens +
          prefixTokens +
          estimateTokens(instruction + (segment.quoteEstimate ?? '')) +
          segment.nodes.reduce((sum, node) => sum + nodeTokens(node, argsTokens), 0) <=
        window
      )
    }
    for (const candidate of candidates) {
      const wide: SummarySegment = {
        nodes: candidate.wideNodes,
        narrowNodes: candidate.nodes,
        instruction: candidate.instruction,
        wide: true,
        ...('quote' in candidate ? { quote: candidate.quote, quoteEstimate: candidate.quoteEstimate } : {}),
      }
      const useWide =
        from === 0 &&
        prefix.model.model === target.model &&
        prefix.model.route === target.route &&
        fitsWindow(wide)
      const selected: SummarySegment = useWide
        ? wide
        : {
            nodes: candidate.nodes,
            instruction: candidate.instruction,
            wide: false,
            ...('quote' in candidate
              ? { quote: candidate.quote, quoteEstimate: candidate.quoteEstimate }
              : {}),
          }
      if (!fitsWindow(selected))
        return elide(
          s,
          { signal, phase, plan, replace, calls, argsTokens, tokensBefore, planning },
          'preflight-overflow',
          'summary request would not fit the compaction window',
        )
      segments.push(selected)
    }
  }
  if (signal.aborted || s.op()?.control.status !== 'running') return { phase: 'checkpoint' }
  const effect = s.effects.start({ kind: 'compaction', replay: 'never', slot: 'compaction' })
  await s.transition(
    [effect.intent],
    currentCompaction(
      s,
      op,
      {
        ...phase,
        plan: structuredClone(plan) as never,
        effectIds: [effect.effectId],
      },
      planning?.stamps.abortRevision,
      true,
    ),
  )

  const selected = plan
  const attempts = await Promise.allSettled(
    segments.map(async (segment) => {
      if (phase.reason === 'threshold') {
        const draft = takeInterruptedSummary(s, segment)
        if (draft) return draft
      }
      return summarizeWithRetry(s, selected, segment, calls, target, prefix, signal)
    }),
  )
  if (segments[0]?.issued) attempt.issued = segments[0].issued
  return finishCompaction(s, attempt, effect, attempts, signal, op.meta.turn, contextWindow, reserveTokens)
}

// Probes may issue several tickets. Keep the fallback choices with the
// renderer so the range search never reuses an earlier ticket or projection.
function structuredCandidates(s: SessionImpl, p: Planning, initial: Attempt, preferCitations: boolean) {
  const automatic = initial.phase.reason === 'threshold'
  const prior = automatic ? priorSummaryAttempts(p) : undefined
  const canRetain =
    automatic &&
    acceptedThreshold(s, initial.phase) &&
    !installedCompaction(s)?.producer?.strictThreshold &&
    !pendingReplacement(p.history)
  let fallback: Attempt | undefined
  let repeated: Attempt | undefined
  let declined: string | undefined
  let unchangedSummary: CoreError | undefined
  const prepare = async (attempt: Attempt, final = false) => {
    const opSeq = s.opSeq()
    const issued = await issueStructured(s, p, attempt)
    // Reopening a single old summary for a changing length instruction buys
    // no new evidence. Try including completed work or keep that summary.
    if (
      canRetain &&
      issued.originalFits &&
      issued.originals.size === 1 &&
      [...attempt.replace.nodes, ...(attempt.replace.prefixNodes ?? [])].every(
        (node) => node.kind === 'summary' || isRebuiltContextNote(node),
      )
    ) {
      unchangedSummary = new CoreError('E_BUDGET', 'no new history to summarize', {
        recovery: 'primary-window',
        cut: 'longer',
      })
      throw unchangedSummary
    }
    const proposal = { ...attempt, issued }
    try {
      const segment = await renderStructured(s, issued, attempt)
      const duplicate = !!issued.requestHash && prior?.rejected.has(issued.requestHash)
      const capacity = (automatic || preferCitations) && !final && !duplicate ? citationCapacity(issued) : 1
      if (!final && (duplicate || capacity < 1)) {
        // Look for a smaller eligible cut before spending. If none fits, reissue
        // the viable range with fresh authority, preferring a different request.
        if (duplicate) {
          // Never suppress the only viable attempt if the original may overflow.
          // noFittingCut measures again before retaining it and releasing the reserve.
          if (!issued.originalFits || !canRetain) repeated ??= attempt
          else if (!prior?.paidInTurn) {
            // Both the offer and an alternative have failed on these exact inputs.
            // Keep the original if safe instead of buying successively smaller cuts.
            if (declined && declined !== issued.requestHash) {
              const kept = await retainRejectedOriginal(s, p, issued.minimumOutput?.routeFingerprint)
              if (kept) return kept
            }
            declined = issued.requestHash
          }
        } else fallback ??= attempt
        throw cutRefusal(issued, duplicate ? { rejected: !!declined } : { capacity })
      }
      return { attempt: proposal, segment, capacity }
    } catch (error) {
      // A revoked provider count can surface as an unavailable budget reading.
      if (
        s.opSeq() === opSeq &&
        error instanceof CoreError &&
        (error.code === 'E_CAS' || error.code === 'E_BUDGET')
      ) {
        const step = await resumeAfterInput(s, proposal)
        if (step) return step
      }
      throw error
    }
  }
  const finish = (failure: CoreError) => {
    const viable = fallback ?? repeated
    if (viable) return prepare(viable, true)
    // If shortening an oversized draft would merely rewrite the last
    // summary, remeasure the original before resorting to a lossy excerpt.
    if (unchangedSummary && failure.detail?.recovery === 'window') throw unchangedSummary
    throw failure
  }
  return { automatic, prior, prepare, finish, hasFallback: () => !!fallback }
}

async function selectStructuredPlan(s: SessionImpl, p: Planning, initial: Attempt, offer?: CutOffer) {
  const { from, end, through, subrange, completedEnds, nextCut, smallerCut, expand, preferCitations } =
    compactionCuts(s, p, initial, offer)
  const { automatic, prior, prepare, finish, hasFallback } = structuredCandidates(
    s,
    p,
    initial,
    preferCitations,
  )
  const expected = (err: unknown): err is CoreError =>
    err instanceof CoreError && (err.code === 'E_BUDGET' || err.code === 'E_ENVELOPE')
  // Compare projections before dispatch, never after a paid draft that a
  // steer can reuse. A losing probe needs a fresh ticket for the first range.
  const compare = async (
    attempt: Attempt,
    nextCut: (issued: Issued, capacity: number) => Attempt | undefined,
    canRefine = false,
  ) => {
    const first = await prepare(attempt)
    if ('phase' in first || !prior || prior.paidInTurn) return first
    const { issued } = first.attempt
    const next = nextCut(issued, first.capacity)
    if (!next) return first
    try {
      const trial = await prepare(next).catch((error: unknown) => {
        const smaller = canRefine && smallerCut(first.attempt, next, error)
        if (!smaller) throw error
        return prepare(smaller)
      })
      if ('phase' in trial) return trial
      const savings = issued.projectedSavings ?? 0
      const gain = trial.attempt.issued.projectedSavings ?? 0
      const input = first.segment.frozen?.inputTokens
      const nextInput = trial.segment.frozen?.inputTokens
      const goal = p.budget!.reserve + issued.plan.maxSummaryTokens
      // A large saving can still leave little room when the current request
      // already exceeds threshold. Check headroom after allowing for that excess.
      const cheaper = (trial.attempt.issued.proseRoom ?? 0) >= goal && input && nextInput && nextInput < input
      // When the minimum already frees a reserve, require at least as much
      // measured room per summary input token before paying for a larger cut.
      const efficient =
        gain > savings &&
        (savings < p.budget!.reserve || (input && nextInput && gain / nextInput >= savings / input))
      // Moving past the original start must buy substantial room without
      // reducing the measured saving per token of summary input.
      const worthwhile =
        next.replace.start !== attempt.replace.start
          ? gain > savings &&
            (trial.attempt.issued.proseRoom ?? 0) >= p.budget!.reserve / 2 &&
            input &&
            nextInput &&
            gain / nextInput >= savings / input
          : cheaper || efficient
      // Refinement must not trade away room per token of paid input.
      const economical =
        trial.attempt.replace.end === next.replace.end ||
        (input && nextInput && gain / nextInput >= savings / input)
      if (worthwhile && economical && (await withinSummaryCap(s, trial.segment, first.segment))) return trial
    } catch (error) {
      if (!expected(error)) throw error
    }
    return prepare(attempt)
  }
  const withinOffer = (attempt: Attempt, at: number) =>
    compare(attempt, (issued, capacity) => expand(at, issued, capacity))
  const held = prior?.paidInTurn && interruptedRange(s)
  if (held && (held.startSeq !== initial.replace.start || held.endSeq !== initial.replace.end)) {
    // A steer can invalidate a draft after it was paid for a shorter cut.
    // Rebuild that cut only inside the new offer, before issuing any other ticket.
    const start = p.surface.findIndex((n) => n.seq === held.startSeq)
    const last = p.surface.findIndex((n) => n.seq === held.endSeq)
    const replay = start >= from && last >= start && last <= end && subrange(start, last)
    if (replay) {
      try {
        const restored = await prepare(replay, true)
        if ('phase' in restored || reusableDraft(s, restored.segment)) return restored
      } catch (error) {
        if (!expected(error)) throw error
      }
    }
  }
  let upper = end - 1
  let failure: CoreError
  try {
    return await withinOffer(initial, end)
  } catch (error) {
    if (!expected(error)) throw error
    failure = error
    const keep = (error.detail as { keepFromSeq?: number } | undefined)?.keepFromSeq
    if (keep !== undefined) upper = p.surface.findIndex((n) => n.seq === keep) - 1
  }
  // Shortening leaves more of the old tail in the primary window. If even
  // the measured minimum cannot fit, try the nearest later completed turn.
  if (failure.detail?.recovery === 'primary-window' && through > end) {
    const closed = completedEnds()
    for (let i = end + 1, probes = 1; i <= through && i < p.active && probes < 32; i++) {
      const node = p.surface[i]!
      if (node.pinned) break
      if (!closed.has(node.seq) || p.surface[i + 1]?.kind !== 'user') continue
      const next = subrange(from, i)
      if (!next) continue
      probes++
      try {
        return await (probes + 2 <= 32 ? withinOffer(next, i) : prepare(next))
      } catch (error) {
        if (!expected(error)) throw error
        if (error.detail?.recovery !== 'primary-window') break
      }
    }
  }
  // Ranges are ordered from shortest to longest, whichever end stays fixed.
  const search = async (cuts: [number, number][]) => {
    if (!cuts.length) return
    const limit = 31
    const intervals: [number, number][] = [[0, cuts.length - 1]]
    for (let probes = 1; intervals.length && probes <= limit; probes++) {
      const [lo, hi] = intervals.shift()!
      const mid = Math.floor((lo + hi) / 2)
      const attempt = subrange(...cuts[mid]!)
      let direction: string | undefined
      if (attempt) {
        try {
          if (probes + 2 > limit) return await prepare(attempt)
          return await compare(
            attempt,
            (issued, capacity) => nextCut(issued, capacity, cuts, mid, hi),
            probes + 3 <= limit,
          )
        } catch (error) {
          if (!expected(error)) throw error
          direction = (error.detail as { cut?: string } | undefined)?.cut
        }
      }
      if (lo < mid && direction !== 'longer') intervals.push([lo, mid - 1])
      if (mid < hi && direction !== 'shorter') intervals.push([mid + 1, hi])
    }
  }
  const shorten = async (start: number, limit: number) => {
    const collect = (closed?: ReturnType<typeof completedEnds>) => {
      const cuts: [number, number][] = []
      for (let i = start; i <= limit; i++) {
        if (closed && !closed.has(p.surface[i]!.seq)) continue
        if (p.surface[i + 1]?.kind === 'user' || p.surface[i + 1]?.kind === 'assistant') cuts.push([start, i])
      }
      return cuts
    }
    if (preferCitations) {
      const whole = await search(collect(completedEnds()))
      if (whole || hasFallback()) return whole
    }
    return search(collect())
  }
  if (
    failure.detail?.recovery === 'persistence' ||
    failure.detail?.recovery === 'window' ||
    failure.detail?.requestBytes === 'oversize'
  ) {
    // Expanding an old summary can exhaust the summary window, transport or evidence
    // budget. Keep it visible and try the new history on its own before shortening.
    const lastSummary = p.surface.findLastIndex((node, i) => i >= from && i <= end && node.kind === 'summary')
    if (lastSummary >= from && lastSummary < end) {
      const start = lastSummary + 1
      const suffix = subrange(start, end)
      if (suffix) {
        try {
          return await prepare(suffix)
        } catch (error) {
          if (!expected(error)) throw error
        }
      }
      const segment = await shorten(start, end - 1)
      if (segment) return segment
    }
  }
  const segment = await shorten(from, upper)
  if (segment) return segment
  // A single dense owner message can exceed the companion limit even at
  // the first cut. Keep that exchange intact. Only try complete later turns
  // within the original proposal, never widen a manual or pinned boundary.
  if (
    (failure.detail?.recovery === 'persistence' || failure.detail?.keepRefusal !== undefined) &&
    automatic
  ) {
    const closed = completedEnds()
    const suffixes: [number, number][] = []
    let last: number | undefined
    for (let i = end; i > from; i--) {
      const node = p.surface[i]!
      if (node.pinned || node.kind === 'summary' || node.seq === failure.detail?.keepRefusal) break
      if (last === undefined && closed.has(node.seq)) last = i
      if (last !== undefined && node.kind === 'user' && closed.has(p.surface[i - 1]!.seq))
        suffixes.push([i, last])
    }
    const later = await search(suffixes)
    if (later) return later
  }
  return finish(failure)
}
