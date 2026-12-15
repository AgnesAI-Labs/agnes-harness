import { canonicalJson } from '@agnes/core-common/request/hash'
import { type OpStateObj, type OpStatePhase, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { CompactionModelPort, CompactionOutput } from '@agnes/extension-api'
import { HookBlockedError } from '../../hooks/block.js'
import { sanitize, wrapUntrusted } from '../../request/derive.js'
import { quoteBudget } from '../../step/calibrate.js'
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
} from './compaction-commit.js'
import { engineInput, plannerPayload } from './compaction-input.js'
import {
  acceptedThreshold,
  compactionSettingsFor,
  compactionTriggerTokens,
  contextBudgetError,
  contextTokens,
  contextWindowFor,
  fixedPrefixTokens,
  lastCacheHint,
} from './gate.js'
import { estimateTokens, resolveModel, surfaceToolCalls } from './inference.js'

export { CompactionRunner } from '../../step/compaction-runner.js'
export type { BeforeCompactPayload, CompactionPlan, CompactPayload } from './compaction-summary.js'

import {
  type CompactionPlan,
  callArgsTokens,
  containsString,
  nodeTokens,
  type Prefix,
  primaryPrefix,
  SUMMARY_NO_TOOLS_PREAMBLE,
  type SummarySegment,
  summarizeWithRetry,
  summaryRange,
  type ToolCallForSummary,
} from './compaction-summary.js'
import { summaryInputTokens, summaryRequest } from './compaction-summary-request.js'

/** Model access for independent engines shares safe derivation, tree budget and durable spend. */
function engineModel(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
  calls: readonly ToolCallForSummary[],
  prefix: Prefix,
  signal: AbortSignal,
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
      const prepared = await summaryRequest(s, plan, segment, selectedCalls, target, prefix)
      const { wire } = prepared
      if (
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
  const tokensBefore = contextTokens(s)
  const primary = resolveModel(s, 'primary')
  const contextWindow = contextWindowFor(s, primary.route, primary.model)
  // The fixed prefix is needed before planning: the tail a plan keeps has to leave room for it.
  await s.ensureEnvelopeEpochs()
  let currentPrefix: Prefix
  try {
    // Even an empty plan must check the fixed prompt cost before quoting a budget exception.
    // When a primary request already ran, this just returns its saved prefix.
    currentPrefix = await primaryPrefix(s)
  } catch (error) {
    if (!(error instanceof HookBlockedError)) throw error
    await s.endTurn('blocked', { error: { code: 'HOOK_BLOCKED', message: error.reason } })
    return { phase: 'terminal', reason: 'blocked' }
  }
  const surface = s.surface()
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
  const calls = [...(await surfaceToolCalls(s, surface))]
  const argsTokens = callArgsTokens(calls)
  const payload = plannerPayload(surface, argsTokens, {
    contextTokens: tokensBefore,
    contextWindow,
    reserveTokens,
    reason: phase.reason,
    ...(previous === undefined ? {} : { previousSummarySeq: previous }),
    ...(typeof custom === 'string' ? { customInstructions: custom } : {}),
  })
  let plan: CompactionPlan | null
  try {
    const hookPayload = payload
    const selected = s.hooks.beforeCompact
      ? await s.hooks.beforeCompact(hookPayload)
      : ({ kind: 'unhandled' } as const)
    const input = await engineInput(s, surface, argsTokens, payload, fixedInstructions.system, {
      contextTokens: tokensBefore,
      contextWindow,
      reserveTokens,
      keepRecentTokens,
    })
    const output: CompactionOutput | null =
      selected.kind === 'handled'
        ? selected.plan && { kind: 'plan', plan: selected.plan }
        : await s.compaction.compact(input, {
            signal,
            model: engineModel(s, surface, calls, currentPrefix, signal),
          })
    signal.throwIfAborted()
    const choice = await selectOutput(s, output, surface, {
      signal,
      phase,
      calls,
      argsTokens,
      tokensBefore,
    })
    if (choice && 'phase' in choice) return choice
    plan = choice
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
  if (!plan) return finishWithoutPlan(s, op, phase, contextWindow, reserveTokens)

  return executePlan(
    s,
    op,
    phase,
    plan,
    surface,
    calls,
    argsTokens,
    tokensBefore,
    currentPrefix,
    contextWindow,
    reserveTokens,
    signal,
  )
}

async function selectOutput(
  s: SessionImpl,
  output: CompactionOutput | null,
  surface: readonly SurfaceNode[],
  base: Parameters<typeof commitEngineReplacement>[3],
): Promise<CompactionPlan | StepOutcome | null> {
  if (!output) return null
  if (output.kind === 'plan') return output.plan
  if (output.kind !== 'replacement') throw new CoreError('E_ENVELOPE', 'invalid compaction engine output')
  return commitEngineReplacement(s, output, surface, base)
}

async function finishWithoutPlan(
  s: SessionImpl,
  op: OpStateObj,
  phase: Attempt['phase'],
  contextWindow: number,
  reserveTokens: number,
): Promise<StepOutcome> {
  const cache = lastCacheHint(s)
  const triggerTokens = compactionTriggerTokens(s)
  const stillOver =
    acceptedThreshold(s, phase) ||
    phase.reason === 'overflow' ||
    s.compaction.shouldCompact({
      contextTokens: triggerTokens,
      contextWindow,
      reserveTokens,
      ...(cache ? { cache } : {}),
    })
  if (stillOver) {
    const quoted = await quoteBudget(
      s,
      `${
        phase.reason === 'overflow'
          ? 'Provider rejected the request as too large'
          : `context ${triggerTokens} tokens reached the ${contextWindow - reserveTokens}-token compaction threshold (${contextWindow}-token session budget, ${reserveTokens} reserved)`
      }; no earlier messages can be safely compacted. Increase the context budget or reset it to automatic.`,
    )
    if (quoted !== 'ok') return { phase: 'terminal', reason: quoted.reason }
  }
  if (phase.reason === 'overflow') return leaveWithoutEffect(s, op, 'overflow cannot be compacted')
  await s.transition([], currentCompaction(s, op, phase.resumeAfter as OpStatePhase))
  return { phase: 'checkpoint' }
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
  currentPrefix: Prefix,
  contextWindow: number,
  reserveTokens: number,
  signal: AbortSignal,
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
  {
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
    const system = plan.prompts.system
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
          { signal, phase, plan, replace, calls, argsTokens, tokensBefore },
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
      s.contextAbortRevision,
      true,
    ),
  )

  const selected = plan
  const attempts = await Promise.allSettled(
    segments.map((segment) => summarizeWithRetry(s, selected, segment, calls, target, prefix, signal)),
  )
  const attempt: Attempt = { signal, phase, plan, replace, calls, argsTokens, tokensBefore }
  return finishCompaction(s, attempt, effect, attempts, signal, op.meta.turn, contextWindow, reserveTokens)
}
