import { ticketId } from '@agnes/core-common/context-pipeline'
import { type OpStateObj, type OpStatePhase, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { CompactionOutput } from '@agnes/extension-api'
import type { UserMessage } from '@agnes/protocol'
import { syncTicketEnd } from '../../loop/late-receipt.js'
import { onCompactionCommitted, replaceMode } from '../../refinement/triggers.js'
import { renderDurableSections } from '../../request/durable-context.js'
import { requirePrimaryRecount } from '../../request/projected-primary.js'
import { approvalGrantView } from '../../step/approval-grant-view.js'
import { elideSpan, structuredExcerpt } from '../../step/compaction-elide.js'
import type { CompactionRunner } from '../../step/compaction-runner.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { prepareSessionRules } from '../../step/session-rules.js'
import { intraTurnCitationId } from './compaction-cuts.js'
import { primaryProjection } from './compaction-projection.js'
import { fitsAfterFailure, rememberRetainedFailure } from './compaction-retry.js'
import { replacementSavings } from './compaction-size.js'
import type { SummaryResult } from './compaction-summary.js'
import {
  type CompactionPlan,
  type CompactPayload,
  discardPaidSummary,
  FAILURE_ORDER,
  nodeTokens,
  pendingPaidTicket,
  rememberInterruptedSummary,
  type SummaryFailure,
  summaryRange,
  type ToolCallForSummary,
} from './compaction-summary.js'
import { fileReadExcerpt } from './file-read-excerpt.js'
import { nearlyFull } from './gate.js'
import { estimateTokens, turnLanguage } from './inference.js'
import {
  type Issued,
  issueStructured,
  type Planning,
  type ProducedSummary,
  structuredReplace,
} from './structured-compaction.js'
import { fallbackCitationId } from './summary-quote-refs.js'

function failedPhase(
  s: SessionImpl,
  phase: Extract<OpStatePhase, { kind: 'compaction' }>,
  message: string,
  primaryWindow = false,
  language?: string,
): OpStatePhase {
  if (phase.reason === 'overflow' || (phase.reason === 'threshold' && primaryWindow))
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
  const pins = s.d.log.contextIdentity?.metadata.contextPipeline
  if (phase.reason === 'threshold' && pins && pins.summary !== 'legacy')
    return {
      kind: 'failure_drain',
      error: { code: 'COMPACTION_UNAVAILABLE', message },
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
  const primaryWindow =
    failure instanceof CoreError &&
    failure.code === 'E_BUDGET' &&
    failure.detail?.recovery === 'primary-window'
  const language =
    s.turn && (primaryWindow || op.phase.reason === 'overflow')
      ? await turnLanguage(s, s.turn, op.meta.triggerSeq)
      : undefined
  const next = failedPhase(s, op.phase, message, primaryWindow, language)
  await s.transition(
    [s.ev('x/core/compaction-failed', { reason: message }, { ignorable: true })],
    currentCompaction(s, op, next),
  )
  return next.kind === 'failure_drain' ? { phase: 'failure_drain' } : { phase: 'checkpoint' }
}

type CompactionPhase = Extract<OpStatePhase, { kind: 'compaction' }>

/** One planned compaction, as far as writing its replace needs to know. */
export type Attempt = {
  planning?: Planning | undefined
  issued?: Issued | undefined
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
  cancelled?: EventInput | undefined
}

function cancelledReceipt(s: SessionImpl, { issued }: Attempt) {
  const ticket = pendingPaidTicket(issued)
  if (ticket) return syncTicketEnd(s, ticket, 'cancelled')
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

/** Close the superseded ticket at the checkpoint. A preflight has no effect to
 * settle. After dispatch the model's spend has already settled separately. */
export async function resumeAfterInput(
  s: SessionImpl,
  a: Attempt,
  call?: SummaryCall,
): Promise<StepOutcome | undefined> {
  const { issued, phase } = a
  const checkpoint = phase.resumeAfter as OpStatePhase
  if (
    !issued ||
    (call ? !issued.attemptIds.length : issued.attemptIds.length > 0) ||
    a.signal.aborted ||
    phase.reason !== 'threshold' ||
    checkpoint.kind !== 'checkpoint' ||
    !s.contextWriter.supersededByInput(issued.plan.ticket)
  )
    return
  const op = s.op()
  if (
    op?.phase.kind !== 'compaction' ||
    op.meta.triggerSeq !== issued.p.trigger ||
    op.phase.reason !== phase.reason ||
    (call ? !op.phase.effectIds?.includes(call.effect.effectId) : op.phase.effectIds?.length)
  )
    return
  const ticket = issued.plan.ticket
  const opSeq = s.opSeq()
  const check = await issued.p.history.recheck()
  const { thresholdCheckedSeq: _checked, ...next } = checkpoint
  await s.transition(
    [...(call ? [call.effect.settle('aborted')] : []), syncTicketEnd(s, ticket, 'stale')],
    currentCompaction(s, op, next, ticket.abortRevision, true),
    {
      commitCheck() {
        check()
        a.signal.throwIfAborted()
        if (opSeq !== s.opSeq() || !s.contextWriter.supersededByInput(ticket))
          throw new CoreError('E_CAS', 'compaction basis changed')
      },
    },
  )
  rememberInterruptedSummary(s, issued)
  return { phase: 'checkpoint' }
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
    if (a.planning) {
      const next = withPhase(current, resumed(a.phase))
      const issued = a.issued ?? (await issueStructured(s, a.planning, a))
      // A steer can revoke the ticket during candidate measurement or the writer's
      // final live projection. Only an input-only revocation can return to the inbox.
      const result = await structuredReplace(s, issued, events, replaceIndex, next, published).catch(
        (error: unknown) => {
          if (
            error instanceof CoreError &&
            error.code === 'E_CAS' &&
            s.contextWriter.supersededByInput(issued.plan.ticket)
          )
            return { kind: 'discarded', reason: 'stale' } as const
          throw error
        },
      )
      if (result.kind === 'discarded') {
        if (call && result.reason === 'stale') {
          const step = await resumeAfterInput(s, a, call)
          if (step) return step
        }
        if (issued.excerpt && result.reason === 'budget')
          throw new CoreError('E_BUDGET', 'deterministic excerpt exceeds budget')
        if (issued.excerpt && result.reason === 'invalid-output')
          throw new CoreError('E_ENVELOPE', 'deterministic excerpt fails the text contract')
        const settle = events.find((e) => e.type === 'effect/settled')
        await discardPaidSummary(s, issued, result.reason)
        if (!issued.excerpt && 'recoverable' in result && result.recoverable && settle) {
          if (call && a.phase.reason === 'threshold' && s.surface() === a.planning.surface)
            return recoverThreshold(
              s,
              a,
              call,
              result.reason,
              'structured summary discarded: ' + result.reason,
            )
          return recoverExcerpt(s, a, result.reason, settle, call)
        }
        if (settle)
          await s.append([
            { ...settle, data: { ...(settle.data as { effectId: string }), outcome: 'error' } },
          ])
        const live = s.op()
        if (!live || live.phase.kind !== 'compaction' || live.control.status === 'cancel_requested')
          return { phase: 'checkpoint' }
        await s.diag('compaction-failed', {
          reason: result.reason,
          ticketId: ticketId(issued.plan.ticket),
          logicalId: issued.plan.ticket.logicalId,
          attemptIds: [...issued.attemptIds],
        })
        return leaveWithoutEffect(s, live, 'structured summary discarded: ' + result.reason)
      }
      return { phase: 'checkpoint' }
    }
    const {
      event: evidence,
      before,
      after,
    } = await prepareSessionRules(s, [...a.replace.nodes, ...(a.replace.prefixNodes ?? [])])
    a.signal.throwIfAborted()
    const surface = s.surface()
    const grants = await approvalGrantView(s)
    const language = s.turn ? await turnLanguage(s, s.turn, current.meta.triggerSeq) : undefined
    const batch = [...events, evidence]
    let savings: number
    try {
      savings = await replacementSavings(
        s,
        surface,
        a.replace,
        batch,
        replaceIndex,
        a.calls,
        renderDurableSections(grants, before, surface, language),
        (nodes) => renderDurableSections(grants, after, nodes, language),
      )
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
    const cancelled = cancelledReceipt(s, a)
    if (s.opSeq() !== opSeq) {
      if (call && s.state.pendingEffects.has(call.effect.effectId)) {
        const id = call.effect.effectId
        await s.transition(
          () =>
            s.state.pendingEffects.has(id)
              ? [
                  call.effect.settle('aborted'),
                  ...(cancelled ? [cancelled] : []),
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
      ? settleFailed(s, a.phase, { ...call, cancelled }, 'aborted', 'compaction cancelled')
      : leaveWithoutEffect(s, current, 'compaction cancelled')
  }
  await published(seqs[replaceIndex]!)
  return { phase: 'checkpoint' }
}

// A malformed response and a failed transport have the same fallback. Keep the
// whole history whenever the next primary request can still be funded.
async function recoverThreshold(
  s: SessionImpl,
  attempt: Attempt,
  call: SummaryCall,
  cause: string,
  message: string,
  retryTurn?: number,
): Promise<StepOutcome> {
  const { phase, signal } = attempt
  const p = attempt.planning!
  const notice =
    attempt.issued?.plan.language === 'zh'
      ? '摘要不可用，本轮已保留原文。'
      : 'Summary unavailable. The original conversation has been retained.'
  const note = s.ev('user/message', {
    kind: 'runtime_context',
    content: [{ type: 'text', text: notice }],
  })
  const pending: SurfaceNode = {
    kind: 'user',
    pinned: false,
    seq: 0,
    event: { ...note, seq: 0, ts: '', id: '' },
  }
  let original: Awaited<ReturnType<typeof primaryProjection>> | undefined
  const fits = async (surface: readonly SurfaceNode[]) => {
    const reading = await primaryProjection(s, { ...p, primary: undefined }, surface).catch(
      (error: unknown) => {
        // Only a measured size refusal permits trying the smaller wire.
        if (
          error instanceof CoreError &&
          error.code === 'E_BUDGET' &&
          error.detail?.requestBytes === 'oversize'
        )
          return
        throw error
      },
    )
    if (!reading || !fitsAfterFailure(s, p, phase, reading)) return false
    original = reading
    return true
  }
  let retained: { notice: string; note?: EventInput } | undefined
  try {
    // The UI notice is independent of the wire. Keep the original even if the note won't fit.
    if (await fits([...p.surface, pending])) retained = { notice, note }
    else if (await fits(p.surface)) retained = { notice }
  } catch (error) {
    return settleFailed(
      s,
      phase,
      call,
      signal.aborted ? 'aborted' : 'error',
      error instanceof Error ? error.message : 'original request could not be verified',
    )
  }
  if (retained) {
    requirePrimaryRecount(s, true)
    const next = await settleFailed(s, phase, call, 'error', message, undefined, retained)
    const route = attempt.issued?.minimumOutput?.routeFingerprint
    if (
      original &&
      route &&
      attempt.issued?.attemptIds.length &&
      !signal.aborted &&
      s.op()?.phase.kind === 'checkpoint' &&
      s.op()?.meta.triggerSeq === p.trigger
    )
      rememberRetainedFailure(s, p, original, route, retryTurn)
    return next
  }
  return recoverExcerpt(s, attempt, cause, call.effect.settle('error'), call)
}

// Reissue the same frozen range for a Core-authored replacement. All receipt, quote,
// source, authorization and primary-wire checks also apply to the deterministic text.
async function recoverExcerpt(
  s: SessionImpl,
  a: Attempt,
  cause: string,
  settlement?: EventInput,
  call?: SummaryCall,
) {
  const failed = settlement && {
    ...settlement,
    data: { ...(settlement.data as { effectId: string }), outcome: 'error' },
  }
  try {
    const prior = a.issued
    const source = prior?.attemptIds.length ? 'recovery' : 'fixed'
    const issued = await issueStructured(s, a.planning!, a, source)
    const sameSources =
      prior?.attemptIds.length &&
      issued.plan.ticket.sourceHash === prior.plan.ticket.sourceHash &&
      issued.plan.ticket.authEpoch === prior.plan.ticket.authEpoch
    let id = fallbackCitationId(issued, sameSources ? prior : undefined)
    // A prior summary has no direct leaf on the surface. Reuse only a
    // user quote from the same frozen input, already issued in this view
    // and offered to the failed draft. Quoted material retains its trust.
    if (id === undefined && sameSources && issued.originals.size) {
      const quoted = new Set<string>()
      for (const seq of issued.originals.keys()) {
        const summary = issued.p.history.summaries.get(seq)?.summary
        if (!summary) continue
        const shown = new Set(summary.coreQuotes.map((q) => q.source))
        for (const { source, ref } of summary.refTable) if (ref && shown.has(source)) quoted.add(ref)
      }
      id = issued.blocks.find((b) => {
        const ref = issued.archived.get(b.id)
        const event = issued.p.history.rows.get(b.origin.seq)?.event
        if (
          event?.type !== 'user/message' ||
          event.origin !== 'principal' ||
          event.actor.role !== 'owner' ||
          event.trust !== 'trusted'
        )
          return false
        const data = event.data as UserMessage
        return (
          !data.system &&
          data.kind !== 'runtime_context' &&
          ref &&
          quoted.has(ref) &&
          prior.citable.has(b.id) &&
          prior.archived.get(b.id) === ref
        )
      })?.id
      if (id !== undefined) issued.citable.add(id)
    }
    if (id === undefined) id = intraTurnCitationId(issued, a.replace, sameSources ? prior : undefined)
    if (id === undefined) throw new CoreError('E_ENVELOPE', 'No safe cited excerpt')
    // A rejected manual draft contributes no text or markers. Its admitted
    // source list limits which originals can get optional lookup handles.
    if (
      sameSources &&
      call &&
      cause === 'invalid-output' &&
      a.phase.reason === 'requested' &&
      !a.phase.plan &&
      !a.plan.customInstructions
    )
      issued.recoverySources = prior.citable
    issued.excerpt =
      call && a.phase.reason === 'threshold' && a.issued?.attemptIds.length ? 'threshold-recovery' : 'direct'
    const text =
      issued.plan.language === 'zh'
        ? `摘要不可用，早期记录已截断。省略的细节尚未核实。[${id}]`
        : `Summary unavailable. Earlier history is incomplete. Omitted details are unverified. [... truncated] [${id}]`
    const events = [
      ...(failed ? [failed] : []),
      beginEvent(s, a, {}, { mode: 'elided', cause }),
      replaceEvent(s, a, text, 'system'),
      s.ev('x/core/compaction-end', { tokensAfter: 0 }, { ignorable: true }),
    ]
    return await commitReplace(s, { ...a, issued }, events, events.length - 2, call)
  } catch (error) {
    if (!(error instanceof CoreError) || !['E_BUDGET', 'E_ENVELOPE', 'E_CAS'].includes(error.code))
      throw error
    if (failed && s.state.pendingEffects.has(failed.data.effectId)) await s.append([failed])
    const live = s.op()
    if (
      !live ||
      live.phase.kind !== 'compaction' ||
      live.control.status !== 'running' ||
      live.meta.triggerSeq !== a.planning!.trigger
    )
      return { phase: 'checkpoint' } as const
    return leaveWithoutEffect(s, live, error)
  }
}

async function settleFailed(
  s: SessionImpl,
  phase: CompactionPhase,
  call: SummaryCall,
  outcome: 'aborted' | 'error',
  message: string,
  // When set, the turn stops on this error instead of resuming.
  stop?: { code: string; message: string },
  retained?: { notice: string; note?: EventInput },
): Promise<StepOutcome> {
  const current = s.op()
  const fallback = retained ? resumed(phase) : failedPhase(s, phase, message)
  await s.transition(
    [
      call.effect.settle(outcome),
      ...(call.cancelled ? [call.cancelled] : []),
      s.ev(
        'x/core/compaction-failed',
        {
          effectId: call.effect.effectId,
          reason: message,
          ...(retained && { retainedNotice: retained.notice }),
        },
        { ignorable: true },
      ),
      ...(retained?.note ? [retained.note] : []),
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
  if (a.planning) {
    if (cause === 'summary stopped at the max_tokens cap' || cause === 'compaction window')
      return recoverExcerpt(s, a, cause, call?.effect.settle('error'), call)
    const message = failed + '; original protected history retained'
    return call
      ? settleFailed(s, a.phase, call, 'error', message)
      : leaveWithoutEffect(s, s.op() as OpStateObj, message)
  }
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
  base: Pick<Attempt, 'signal' | 'phase' | 'calls' | 'argsTokens' | 'tokensBefore' | 'planning' | 'issued'>,
): Promise<StepOutcome> {
  if (typeof output.text !== 'string' || !output.text.trim() || !['summary', 'elision'].includes(output.mode))
    throw new CoreError('E_ENVELOPE', 'engine replacement must contain text and a valid mode')
  const replacementPlan = rangePlan(output.range, surface)
  const replacement = summaryRange(replacementPlan, surface)
  const attempt: Attempt = { ...base, plan: replacementPlan, replace: replacement }
  if (base.planning && !attempt.issued)
    attempt.issued = await issueStructured(s, base.planning, attempt, 'fixed')
  const text =
    attempt.issued && output.mode === 'elision'
      ? ((attempt.phase.reason === 'threshold' ? fileReadExcerpt(s, attempt.issued) : undefined) ??
        structuredExcerpt(attempt.issued))
      : output.text
  if (!base.planning && estimateTokens(text) >= spanTokens(attempt))
    throw new CoreError('E_ENVELOPE', 'engine replacement is not smaller than the replaced context')
  const events = [
    beginEvent(s, attempt, {}, { mode: output.mode === 'elision' ? 'elided' : 'summary' }),
    replaceEvent(
      s,
      attempt,
      text,
      output.mode === 'elision' || attempt.issued?.recordQuotes ? 'system' : 'model',
    ),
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
    const cancelled = signal.aborted && cancelledReceipt(s, attempt)
    await s.append([effect.settle(signal.aborted ? 'aborted' : 'error'), ...(cancelled ? [cancelled] : [])])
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
  if (
    attempt.issued &&
    attempt.issued.plan.ticket.admittedInputStamp !== s.admittedInputStamp &&
    (!failure || failure === 'retryable' || results.some((r) => r.reconciledLength))
  ) {
    const step = await resumeAfterInput(s, attempt, call)
    if (step) return step
  }
  if (failure) {
    const cause = (results.find((result) => result.failure === failure) ?? results[0])?.cause
    const message = signal.aborted
      ? 'compaction cancelled'
      : `summary request failed${cause ? `: ${cause}` : ''}`
    if (
      attempt.planning &&
      failure === 'retryable' &&
      phase.reason === 'threshold' &&
      s.surface() === attempt.planning.surface
    )
      return recoverThreshold(s, attempt, call, cause ?? failure, message, turn)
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
    const cancelled = failure === 'cancelled' ? cancelledReceipt(s, attempt) : undefined
    return settleFailed(s, phase, { effect, cancelled }, signal.aborted ? 'aborted' : 'error', message, stop)
  }

  const [mainResult, prefixResult] = results
  if (!mainResult) return leaveWithoutEffect(s, s.op() as OpStateObj, 'summary request produced no result')
  const summary = prefixResult ? `${mainResult.text}\n\n[turn prefix]\n${prefixResult.text}` : mainResult.text

  // A verbose/pathological model response could produce a "summary" larger than the content it is
  // replacing, defeating compaction and risking unbounded context growth. The model call already
  // spent real credits even though its output is unusable, so the spend is recorded either way.
  const shadowedTokens = spanTokens(attempt)
  const summaryTokens = estimateTokens(summary)
  if (!attempt.planning && summaryTokens >= shadowedTokens)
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
      ...(mainResult.reused ? { reused: mainResult.reused } : {}),
    }),
    replaceEvent(s, attempt, summary, 'model'),
    effect.settle('ok'),
    s.ev('x/core/compaction-end', { effectId: effect.effectId, tokensAfter: 0 }, { ignorable: true }),
  ]
  return commitReplace(s, attempt, events, 1, call)
}

/** Bind the same atomic bracket and observer for the foreground writer of a speculative candidate.
 * No event or program counter is written until the writer's foreground tryCommit. */
export function foregroundBracket(s: SessionImpl, product: ProducedSummary, plan: CompactionPlan) {
  const { issued, candidate } = product
  const { startSeq: start, endSeq: end } = candidate.ticket.range
  const range: [number, number] = [start, end]
  const events = [
    s.ev(
      'x/core/compaction-begin',
      { range, tokensBefore: product.measured.before, mode: 'summary', details: plan.details },
      { ignorable: true },
    ),
    s.ev(
      'assistant/message',
      { content: [{ type: 'text', text: product.final.modelBlock.text }], stopReason: 'end_turn' },
      {
        origin: 'model',
        surfaceOp: { op: 'replace', start, end },
        sourceEventSeqs: [...issued.selected],
      },
    ),
    s.ev('x/core/compaction-end', { tokensAfter: product.measured.tokens }, { ignorable: true }),
  ]
  const next = (current: OpStateObj | null) => {
    if (!current || current.control.status !== 'running' || current.meta.triggerSeq !== issued.p.trigger)
      throw new CoreError('E_CAS', 'foreground operation changed')
    if (current.phase.kind === 'compaction') return withPhase(current, resumed(current.phase))
    if (current.phase.kind === 'checkpoint')
      return withPhase(current, { ...current.phase, thresholdCheckedSeq: current.phase.triggerSeq })
    throw new CoreError('E_CAS', 'foreground not at adoption boundary')
  }
  return { events, next, published: observer(s, range, events) }
}
