import { type OpStateObj, type OpStatePhase, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { CompactionOutput } from '@agnes/extension-api'
import { onCompactionCommitted, replaceMode } from '../../refinement/triggers.js'
import { elideSpan } from '../../step/compaction-elide.js'
import type { CompactionRunner } from '../../step/compaction-runner.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { prepareSessionRules } from '../../step/session-rules.js'
import { replacementSavings } from './compaction-size.js'
import type { SummaryResult } from './compaction-summary.js'
import {
  type CompactionPlan,
  type CompactPayload,
  FAILURE_ORDER,
  nodeTokens,
  type SummaryFailure,
  summaryRange,
  type ToolCallForSummary,
} from './compaction-summary.js'
import { nearlyFull } from './gate.js'
import { estimateTokens, turnLanguage } from './inference.js'

function failedPhase(phase: Extract<OpStatePhase, { kind: 'compaction' }>, language?: string): OpStatePhase {
  if (phase.reason === 'overflow')
    return {
      kind: 'failure_drain',
      error: {
        code: 'OVERFLOW',
        message:
          language === 'Chinese'
            ? '这条消息与必要的上下文超出了模型窗口。请把材料拆分成几条消息，把任务要求和第一部分一起发送。'
            : 'The message and required context exceed the model window. Split the material into smaller parts and include the task instructions with the first part.',
      },
      provenance: { kind: 'inference' },
    }
  return phase.resumeAfter as OpStatePhase
}

export function currentCompaction(
  s: SessionImpl,
  op: OpStateObj,
  phase: OpStatePhase,
  revision = s.contextAbortRevision,
  requireCurrent = false,
) {
  return (current: OpStateObj | null) => {
    if (
      !current ||
      current.meta.triggerSeq !== op.meta.triggerSeq ||
      current.meta.turn !== op.meta.turn ||
      current.phase.kind !== 'compaction' ||
      current.control.status !== 'running' ||
      s.ac.signal.aborted ||
      revision !== s.contextAbortRevision
    ) {
      if (requireCurrent) throw new CoreError('E_CAS', 'compaction operation changed')
      return current
    }
    return withPhase(current, phase)
  }
}

export async function leaveWithoutEffect(
  s: SessionImpl,
  op: OpStateObj,
  failure: string | Error,
): Promise<StepOutcome> {
  if (op?.phase.kind !== 'compaction') return { phase: 'checkpoint' }
  const message = typeof failure === 'string' ? failure : failure.message
  const language =
    s.turn && op.phase.reason === 'overflow' ? await turnLanguage(s, s.turn, op.meta.triggerSeq) : undefined
  const next = failedPhase(op.phase, language)
  await s.transition(
    [s.ev('x/core/compaction-failed', { reason: message }, { ignorable: true })],
    currentCompaction(s, op, next),
  )
  return next.kind === 'failure_drain' ? { phase: 'failure_drain' } : { phase: 'checkpoint' }
}

type CompactionPhase = Extract<OpStatePhase, { kind: 'compaction' }>

/** One planned compaction, as far as writing its replace needs to know. */
export type Attempt = {
  signal: AbortSignal
  phase: CompactionPhase
  plan: CompactionPlan
  replace: ReturnType<typeof summaryRange>
  calls: readonly ToolCallForSummary[]
  argsTokens: ReadonlyMap<Seq, number>
  tokensBefore: number
}

/** The orchestration effect brackets replacement; each model attempt settles its own cost. */
type SummaryCall = {
  effect: ReturnType<SessionImpl['effects']['start']>
}

// Consecutive transient threshold failures before the elided compaction replaces another retry.
const MAX_TRANSIENT_FAILURES = 2

const spanTokens = (a: Attempt): number =>
  [...a.replace.nodes, ...(a.replace.prefixNodes ?? [])].reduce(
    (sum, node) => sum + nodeTokens(node, a.argsTokens),
    0,
  )

/**
 * Whether a failed summary is replaced by the elided compaction. A cancelled, budget-refused or
 * misconfigured one never is. A permanent failure always is. A transient one is during overflow, where waiting is not
 * an option; for a manual request the person asking decides; for a threshold compaction it is
 * retried at the next step unless it already failed that way, or the window is nearly full.
 */
function elides(
  s: SessionImpl,
  phase: CompactionPhase,
  failure: SummaryFailure,
  contextWindow: number,
  reserveTokens: number,
): boolean {
  if (failure !== 'permanent' && failure !== 'retryable') return false
  if (failure === 'permanent' || phase.reason === 'overflow') return true
  if (phase.reason === 'requested') return false
  const runner = s.compaction as CompactionRunner
  return runner.transientFailures + 1 >= MAX_TRANSIENT_FAILURES || nearlyFull(s, contextWindow, reserveTokens)
}

/**
 * Where a completed compaction resumes. A checkpoint resumes as already checked against the
 * threshold: until the next request reports its real size, the context count still reflects what
 * was just masked, and checking it again would compact or quote a second time on a stale number.
 */
function resumed(phase: CompactionPhase): OpStatePhase {
  const next = phase.resumeAfter as OpStatePhase
  return next.kind === 'checkpoint' ? { ...next, thresholdCheckedSeq: next.triggerSeq } : next
}

function beginEvent(
  s: SessionImpl,
  a: Attempt,
  extra: Record<string, unknown>,
  tail: Record<string, unknown> = {},
) {
  return s.ev(
    'x/core/compaction-begin',
    {
      ...extra,
      range: [a.replace.start, a.replace.end],
      tokensBefore: a.tokensBefore,
      details: a.plan.details,
      ...(a.plan.customInstructions ? { customInstructions: a.plan.customInstructions } : {}),
      ...tail,
    },
    { ignorable: true },
  )
}

function replaceEvent(s: SessionImpl, a: Attempt, text: string, origin: 'model' | 'system') {
  return s.ev(
    'assistant/message',
    { content: [{ type: 'text', text }], stopReason: 'end_turn' },
    {
      origin,
      surfaceOp: { op: 'replace', start: a.replace.start, end: a.replace.end },
      sourceEventSeqs: a.replace.seqs,
    },
  )
}

function observer(s: SessionImpl, range: readonly [number, number], events: EventInput[]) {
  return async (replaceSeq: Seq) => {
    const runner = s.compaction as CompactionRunner
    runner.transientFailures = 0
    runner.unavailableFailures = 0
    runner.suspendedThrough = 0
    const compactPayload: CompactPayload = {
      replaceSeq: replaceSeq,
      range: [...range],
      tokensBefore: (
        events.find((e) => e.type === 'x/core/compaction-begin')!.data as { tokensBefore: number }
      ).tokensBefore,
      tokensAfter: (events.find((e) => e.type === 'x/core/compaction-end')!.data as { tokensAfter: number })
        .tokensAfter,
    }
    try {
      if (s.hooks.compact) await s.hooks.compact(compactPayload)
      else await (s.compaction as CompactionRunner).options.onCompact(compactPayload)
    } catch (error) {
      s.d.logger.warn('compact observer failed', {
        message: error instanceof Error ? error.message : String(error),
      })
    }
    onCompactionCommitted(s, { replaceSeq: compactPayload.replaceSeq, mode: replaceMode(events) })
  }
}

/** Writes one replace with its bracket in a single transaction, then tells the compact observer. */
async function commitReplace(
  s: SessionImpl,
  a: Attempt,
  events: EventInput[],
  replaceIndex: number,
  call?: SummaryCall,
): Promise<StepOutcome> {
  const current = s.op() as OpStateObj
  const published = observer(s, [a.replace.start, a.replace.end], events)
  const opSeq = s.opSeq()
  let seqs: Seq[]
  try {
    const { event: evidence } = await prepareSessionRules(s, [
      ...a.replace.nodes,
      ...(a.replace.prefixNodes ?? []),
    ])
    a.signal.throwIfAborted()
    const surface = s.surface()
    const batch = [...events, evidence]
    let savings: number
    try {
      savings = await replacementSavings(s, surface, a.replace, batch, replaceIndex, a.calls)
    } catch (error) {
      if (!a.signal.aborted && call)
        await settleFailed(s, a.phase, call, 'error', 'Could not measure the current request context')
      throw error
    }
    a.signal.throwIfAborted()
    if (savings <= 0) {
      const reason = 'replacement and durable context notes are not smaller than the replaced context'
      if (call && replaceMode(events) === 'summary') return elide(s, a, 'summary not smaller', reason, call)
      return call ? settleFailed(s, a.phase, call, 'error', reason) : leaveWithoutEffect(s, current, reason)
    }
    const end = events.at(-1)!.data as { tokensAfter: number }
    end.tokensAfter = Math.max(0, a.tokensBefore - savings)
    seqs = await s.transition(batch, withPhase(current, resumed(a.phase)), {
      commitCheck: () => {
        a.signal.throwIfAborted()
        if (s.opSeq() !== opSeq)
          throw new CoreError('E_CAS', 'compaction operation changed before replacement')
      },
    })
  } catch (error) {
    if (!a.signal.aborted) throw error
    if (s.opSeq() !== opSeq) {
      if (call && s.state.pendingEffects.has(call.effect.effectId)) {
        const id = call.effect.effectId
        await s.transition(
          () =>
            s.state.pendingEffects.has(id)
              ? [
                  call.effect.settle('aborted'),
                  s.ev(
                    'x/core/compaction-failed',
                    { effectId: id, reason: 'compaction cancelled' },
                    { ignorable: true },
                  ),
                ]
              : [],
          (cur) => cur,
        )
      }
      return { phase: 'checkpoint' }
    }
    return call
      ? settleFailed(s, a.phase, call, 'aborted', 'compaction cancelled')
      : leaveWithoutEffect(s, current, 'compaction cancelled')
  }
  await published(seqs[replaceIndex]!)
  return { phase: 'checkpoint' }
}

async function settleFailed(
  s: SessionImpl,
  phase: CompactionPhase,
  call: SummaryCall,
  outcome: 'aborted' | 'error',
  message: string,
  // When set, the turn stops on this error instead of resuming.
  stop?: { code: string; message: string },
): Promise<StepOutcome> {
  const current = s.op()
  const fallback = failedPhase(phase)
  await s.transition(
    [
      call.effect.settle(outcome),
      s.ev(
        'x/core/compaction-failed',
        { effectId: call.effect.effectId, reason: message },
        { ignorable: true },
      ),
    ],
    (live) => {
      if (
        !current ||
        live?.phase.kind !== 'compaction' ||
        !live.phase.effectIds?.includes(call.effect.effectId)
      )
        return live
      return currentCompaction(
        s,
        current,
        stop ? { kind: 'failure_drain', error: stop, provenance: { kind: 'inference' } } : fallback,
      )(live)
    },
  )
  return stop || fallback.kind === 'failure_drain' ? { phase: 'failure_drain' } : { phase: 'checkpoint' }
}

/**
 * Replaces the span with an elided record and settles the orchestration effect atomically.
 * Each attempted model request has already recorded its own spend and settlement. When even the elided record
 * is not smaller than the span, the failure it stood in for is recorded as before.
 */
export async function elide(
  s: SessionImpl,
  a: Attempt,
  cause: string,
  failed: string,
  call?: SummaryCall,
): Promise<StepOutcome> {
  const shadowed = spanTokens(a)
  const nodes = [...a.replace.nodes, ...(a.replace.prefixNodes ?? [])]
  const text = elideSpan(nodes, a.calls, cause, Math.min(a.plan.maxTokens, Math.floor(shadowed / 2)))
  const size = estimateTokens(text)
  if (!text || size >= shadowed) {
    const message = text
      ? `${failed}; elided fallback not smaller (${size} >= ${shadowed} estimated tokens)`
      : `${failed}; elided fallback exceeds its budget`
    if (!call) return leaveWithoutEffect(s, s.op() as OpStateObj, message)
    return settleFailed(s, a.phase, call, 'error', message)
  }
  const id = call ? { effectId: call.effect.effectId } : {}
  const events: EventInput[] = [
    ...(call ? [call.effect.settle('error')] : []),
    beginEvent(s, a, id, { mode: 'elided', cause }),
    replaceEvent(s, a, text, 'system'),
    s.ev('x/core/compaction-end', { ...id, tokensAfter: 0 }, { ignorable: true }),
  ]
  return commitReplace(s, a, events, events.length - 2, call)
}

/** Convert an independent replacement into the existing validated transaction vocabulary. */
export function rangePlan(range: readonly [number, number], surface: readonly SurfaceNode[]): CompactionPlan {
  const end = surface.findIndex((node) => node.seq === range[1])
  const kept = surface[end + 1]
  if (end < 0 || !kept) throw new CoreError('E_SURFACE_RANGE', 'compaction must retain a conversation suffix')
  return {
    summarizeRange: [range[0], range[1]],
    keepFromSeq: kept.seq,
    prompts: { system: '', history: '' },
    maxTokens: 1,
    details: { readFiles: [], modifiedFiles: [] },
  }
}

export async function commitEngineReplacement(
  s: SessionImpl,
  output: Extract<CompactionOutput, { kind: 'replacement' }>,
  surface: readonly SurfaceNode[],
  base: Pick<Attempt, 'signal' | 'phase' | 'calls' | 'argsTokens' | 'tokensBefore'>,
): Promise<StepOutcome> {
  if (typeof output.text !== 'string' || !output.text.trim() || !['summary', 'elision'].includes(output.mode))
    throw new CoreError('E_ENVELOPE', 'engine replacement must contain text and a valid mode')
  const replacementPlan = rangePlan(output.range, surface)
  const replacement = summaryRange(replacementPlan, surface)
  const attempt: Attempt = { ...base, plan: replacementPlan, replace: replacement }
  const text = output.text
  if (estimateTokens(text) >= spanTokens(attempt))
    throw new CoreError('E_ENVELOPE', 'engine replacement is not smaller than the replaced context')
  const events = [
    beginEvent(s, attempt, {}, { mode: output.mode === 'elision' ? 'elided' : 'summary' }),
    replaceEvent(s, attempt, text, output.mode === 'elision' ? 'system' : 'model'),
    s.ev('x/core/compaction-end', { tokensAfter: 0 }, { ignorable: true }),
  ]
  return commitReplace(s, attempt, events, 1)
}

export async function finishCompaction(
  s: SessionImpl,
  attempt: Attempt,
  effect: SummaryCall['effect'],
  attempts: PromiseSettledResult<SummaryResult>[],
  signal: AbortSignal,
  turn: number,
  contextWindow: number,
  reserveTokens: number,
): Promise<StepOutcome> {
  const { phase } = attempt
  const rejected = attempts.find((attempt) => attempt.status === 'rejected')
  if (rejected?.status === 'rejected') {
    await s.append([effect.settle(signal.aborted ? 'aborted' : 'error')])
    throw rejected.reason
  }
  const results = attempts.flatMap((attempt) => (attempt.status === 'fulfilled' ? [attempt.value] : []))
  const call = { effect }
  if (!signal.aborted && results.some((result) => result.reservationRefused)) {
    await s.append([effect.settle('error')])
    const ended = results.find((r) => r.ended)?.ended
    if (!ended && s.op()) await s.endTurn('budget')
    return { phase: 'terminal', reason: ended ?? 'budget' }
  }

  const failure = signal.aborted
    ? 'cancelled'
    : FAILURE_ORDER.find((kind) => results.some((result) => result.failure === kind))
  if (failure) {
    const cause = (results.find((result) => result.failure === failure) ?? results[0])?.cause
    const message = signal.aborted
      ? 'compaction cancelled'
      : `summary request failed${cause ? `: ${cause}` : ''}`
    if (elides(s, phase, failure, contextWindow, reserveTokens))
      return elide(s, attempt, cause ?? failure, message, call)
    if (failure === 'retryable' && phase.reason === 'threshold')
      (s.compaction as CompactionRunner).transientFailures++
    const unavailable = (failure === 'config' || failure === 'budget') && phase.reason === 'threshold'
    // A route that cannot work will not start working by the next turn: retry it ever more rarely.
    // Once the window is nearly full it is retried every turn, and a request about to be sent stops
    // with the reason instead of growing into an overflow.
    if (unavailable) (s.compaction as CompactionRunner).suspend(turn)
    const next = phase.resumeAfter as OpStatePhase
    const stop =
      unavailable &&
      next.kind === 'checkpoint' &&
      next.continuation === 'need_assistant' &&
      nearlyFull(s, contextWindow, reserveTokens)
        ? {
            code: 'COMPACTION_UNAVAILABLE',
            message: `${message}; the context window is nearly full, so the turn stopped. Fix the compaction model or its credentials, or raise or reset the context budget.`,
          }
        : undefined
    return settleFailed(s, phase, call, signal.aborted ? 'aborted' : 'error', message, stop)
  }

  const [mainResult, prefixResult] = results
  if (!mainResult) return leaveWithoutEffect(s, s.op() as OpStateObj, 'summary request produced no result')
  const summary = prefixResult ? `${mainResult.text}\n\n[turn prefix]\n${prefixResult.text}` : mainResult.text

  // A verbose/pathological model response could produce a "summary" larger than the content it is
  // replacing, defeating compaction and risking unbounded context growth. The model call already
  // spent real credits even though its output is unusable, so the spend is recorded either way.
  const shadowedTokens = spanTokens(attempt)
  const summaryTokens = estimateTokens(summary)
  if (summaryTokens >= shadowedTokens)
    return elide(
      s,
      attempt,
      'summary not smaller',
      `summary is not smaller than the replaced content (${summaryTokens} estimated tokens >= ${shadowedTokens} estimated tokens)`,
      call,
    )

  const events: EventInput[] = [
    beginEvent(s, attempt, {
      effectId: effect.effectId,
    }),
    replaceEvent(s, attempt, summary, 'model'),
    effect.settle('ok'),
    s.ev('x/core/compaction-end', { effectId: effect.effectId, tokensAfter: 0 }, { ignorable: true }),
  ]
  return commitReplace(s, attempt, events, 1, call)
}
