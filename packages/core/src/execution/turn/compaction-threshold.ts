import { canonicalJson } from '@agnes/core-common/request/hash'
import type { OpStateObj, OpStatePhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { Inbox } from '@agnes/core-ledger/reduce/shapes'
import { installedCompaction } from '../../loop/background-compaction.js'
import { pendingReplacement, requirePrimaryRecount } from '../../request/projected-primary.js'
import { quoteBudget } from '../../step/calibrate.js'
import { contextConfigHash } from '../../step/context-writer.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { type Attempt, currentCompaction, leaveWithoutEffect } from './compaction-commit.js'
import { primaryProjection } from './compaction-projection.js'
import { deferRetry, fitsAfterFailure, rememberRetainedFailure } from './compaction-retry.js'
import { acceptedThreshold, compactionTriggerTokens, contextTokens, lastCacheHint } from './gate.js'
import { turnLanguage } from './inference.js'
import type { Planning } from './structured-compaction.js'
import { toolExchangeReserve, toolPlanningInput } from './tool-result-records.js'

export async function retainOriginal(
  s: SessionImpl,
  op: OpStateObj,
  phase: Attempt['phase'],
  planning: Planning,
  afterFailure = false,
): Promise<StepOutcome> {
  try {
    requirePrimaryRecount(s, afterFailure)
    await s.transition(
      [],
      currentCompaction(s, op, phase.resumeAfter as OpStatePhase, planning.stamps.abortRevision),
    )
    return { phase: 'checkpoint' }
  } catch (error) {
    return thresholdFailure(s, op, planning, error)
  }
}

/** No new failure occurred. Recheck the full input, tool exchange and actual output
 * before releasing just the planning reserve for the original request. */
export async function retainRejectedOriginal(s: SessionImpl, p: Planning, route: string | undefined) {
  const op = s.op()
  if (!route || op?.phase.kind !== 'compaction' || op.phase.effectIds?.length) return
  const seq = s.opSeq()
  const reading = await primaryProjection(s, p, p.surface)
  if (
    s.opSeq() !== seq ||
    !acceptedThreshold(s, op.phase) ||
    s.admittedInputStamp !== p.stamps.admittedInputStamp ||
    s.surface() !== p.surface ||
    !fitsAfterFailure(s, p, op.phase, reading)
  )
    return
  const step = await retainOriginal(s, op, op.phase, p, true)
  // The closing checkpoint shares the same failed proposals. Recheck its
  // output and tools before deferring, just as after an unusable draft.
  if (s.op()?.phase.kind === 'checkpoint' && s.op()?.meta.triggerSeq === p.trigger)
    rememberRetainedFailure(s, p, reading, route, undefined)
  return step
}

export async function checkThreshold(
  s: SessionImpl,
  op: OpStateObj,
  phase: Attempt['phase'],
  planning: Planning,
): Promise<StepOutcome | 'optional' | undefined> {
  try {
    const reading = await primaryProjection(s, planning, planning.surface)
    if (
      deferRetry(s, planning, phase, reading, op.meta.turn) &&
      acceptedThreshold(s, phase) &&
      !phase.effectIds?.length &&
      s.admittedInputStamp === planning.stamps.admittedInputStamp &&
      !installedCompaction(s)?.producer?.strictThreshold &&
      !pendingReplacement(planning.history)
    )
      return retainOriginal(s, op, phase, planning, true)
    const window = planning.room + planning.budget!.reserve
    if (
      reading.tokens > reading.room ||
      (s.preset.model.maxTokens !== undefined && reading.tokens + s.preset.model.maxTokens > window)
    )
      return
    // A future tool exchange is only a planning hint. An affordable original
    // can still answer without tools if no closed history is available.
    const next = phase.resumeAfter as OpStatePhase
    const reserve =
      next.kind === 'checkpoint' && next.continuation === 'need_assistant'
        ? toolExchangeReserve(s, reading.wire, reading.output)
        : 0
    const input = toolPlanningInput(
      s,
      reading.wire,
      reading,
      window,
      reading.output,
      reserve,
      planning.budget!.reserve,
      planning.history,
    )
    if (input > window - reserve) return 'optional'
  } catch (error) {
    if (
      error instanceof CoreError &&
      error.code === 'E_BUDGET' &&
      error.detail?.requestBytes === 'oversize' &&
      acceptedThreshold(s, phase)
    )
      return
    return thresholdFailure(s, op, planning, error)
  }
  return retainOriginal(s, op, phase, planning)
}

async function thresholdFailure(
  s: SessionImpl,
  op: OpStateObj,
  planning: Planning,
  error: unknown,
): Promise<StepOutcome> {
  if (planning.signal.aborted || s.op()?.control.status === 'cancel_requested') return { phase: 'checkpoint' }
  if (error instanceof CoreError && error.code === 'E_BUDGET') return leaveWithoutEffect(s, op, error.message)
  throw error
}

/** A threshold is a planning target. If no safe cut fits it, the original can
 * still fit with the actual primary output. Never retry a rejected overflow. */
export async function noFittingCut(
  s: SessionImpl,
  op: OpStateObj,
  p: Planning,
  failure: CoreError,
): Promise<StepOutcome> {
  const phase = op.phase
  if (
    phase.kind !== 'compaction' ||
    !acceptedThreshold(s, phase) ||
    phase.effectIds?.length ||
    installedCompaction(s)?.producer?.strictThreshold ||
    pendingReplacement(p.history) ||
    p.surface !== s.surface()
  )
    return leaveWithoutEffect(s, op, failure)
  const opSeq = s.opSeq()
  const queue = () => (s.latest('inbox') as Inbox | undefined)?.items ?? []
  const before = queue()
  // There is no paid ticket to adopt here. A pure steer append may return to
  // the checkpoint, which claims it before recounting the actual primary wire.
  const appendedSteer = () => {
    const added = s.admittedInputStamp - p.stamps.admittedInputStamp
    const now = queue()
    return (
      added > 0 &&
      !s.restoringAdmissions &&
      s.latestAdmissionSeq > p.stamps.baseUpto &&
      now.length === before.length + added &&
      canonicalJson(now.slice(0, before.length)) === canonicalJson(before) &&
      now.slice(before.length).every((item) => item.target === 'next-step') &&
      s.surface() === p.surface &&
      s.d.surface.replaceGeneration === p.stamps.baseGeneration &&
      contextConfigHash(s) === p.stamps.configHash
    )
  }
  try {
    const original = await primaryProjection(s, { ...p, primary: undefined }, p.surface)
    const window = p.room + p.budget!.reserve
    const input =
      original.source === 'local-tokenizer' ? Math.max(original.tokens, contextTokens(s)) : original.tokens
    if (input + original.output > window) {
      // The refusal stays visible. If that leaves no safe room, tell the
      // owner how to reduce the input instead of reporting an approval error.
      const reason =
        failure.detail?.keepRefusal === undefined && failure.detail?.recovery !== 'summary-language'
          ? failure
          : new CoreError('E_BUDGET', 'original input exceeds the primary window', {
              recovery: 'primary-window',
            })
      return leaveWithoutEffect(s, op, reason)
    }
    const retainedNotice =
      (await turnLanguage(s, s.turn!, op.meta.triggerSeq)) === 'Chinese'
        ? '无法安全压缩，本轮已保留原文。'
        : 'No safe compaction fit. The original conversation has been retained.'
    await s.transition(
      [s.ev('x/core/compaction-failed', { reason: failure.message, retainedNotice }, { ignorable: true })],
      currentCompaction(s, op, phase.resumeAfter as OpStatePhase, p.stamps.abortRevision, true),
      {
        commitCheck() {
          original.check()
          p.signal.throwIfAborted()
          const unchanged =
            acceptedThreshold(s, phase) && s.admittedInputStamp === p.stamps.admittedInputStamp
          if (opSeq !== s.opSeq() || (!unchanged && !appendedSteer()))
            throw new CoreError('E_CAS', 'compaction basis changed')
        },
      },
    )
    requirePrimaryRecount(s, true)
    return { phase: 'checkpoint' }
  } catch (error) {
    return thresholdFailure(s, op, p, error)
  }
}

export async function finishWithoutPlan(
  s: SessionImpl,
  op: OpStateObj,
  phase: Attempt['phase'],
  planning: Planning | undefined,
  contextWindow: number,
  reserveTokens: number,
): Promise<StepOutcome> {
  const structuredWindowExceeded = planning !== undefined && phase.reason !== 'requested'
  const cache = lastCacheHint(s)
  const triggerTokens = compactionTriggerTokens(s)
  const stillOver =
    acceptedThreshold(s, phase) ||
    phase.reason === 'overflow' ||
    structuredWindowExceeded ||
    s.compaction.shouldCompact({
      contextTokens: triggerTokens,
      contextWindow,
      reserveTokens,
      ...(cache ? { cache } : {}),
    })
  if (stillOver) {
    if (structuredWindowExceeded)
      return noFittingCut(
        s,
        op,
        planning,
        new CoreError('E_BUDGET', 'no safe structured replacement fits the primary window', {
          recovery: 'primary-window',
        }),
      )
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
  await s.transition(
    [],
    currentCompaction(s, op, phase.resumeAfter as OpStatePhase, planning?.stamps.abortRevision),
  )
  return { phase: 'checkpoint' }
}
