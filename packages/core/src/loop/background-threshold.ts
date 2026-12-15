import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type CheckpointPhase, type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { ContentBlock } from '@agnes/protocol'
import { checkpointPrimaryWire } from '../execution/turn/compaction-producer.js'
import { prepareProjectionContext } from '../execution/turn/compaction-projection.js'
import {
  admittedStep,
  beforePrimaryStep,
  type budgetPreflight,
  compactionSettingsFor,
  compactionTriggerTokens,
  contextTokens,
  contextWindowFor,
  currentCountAnchor,
  lastCacheHint,
} from '../execution/turn/gate.js'
import { ensureRuntimePreload, resolveModel, turnLanguage } from '../execution/turn/inference.js'
import { toolExchangeReserve, toolPlanningInput } from '../execution/turn/tool-result-records.js'
import { HookBlockedError } from '../hooks/block.js'
import { bindWire } from '../request/context-send.js'
import { answeredRetainedPrimary } from '../request/projected-primary.js'
import { attemptProviderCount, matchesCalibration } from '../step/calibrate.js'
import { contextConfigHash } from '../step/context-writer.js'
import { finishAborted } from '../step/control.js'
import type { SessionImpl, StepOutcome } from '../step/session.js'
import { turnMaxSteps } from '../step/step-cap.js'
import {
  backgroundCompaction,
  compactionGate,
  installedCompaction,
  type Pressure,
} from './background-compaction.js'
import { measurePrimaryWire } from './background-primary-wire.js'
import { claimedCompaction, TICKET_AUDIT } from './late-receipt.js'
import { recoveryUnit } from './overflow-recovery.js'

/**
 * `resumeAfter` is stored as JSON, and `undefined` is not a JSON value: clearing the one-shot flag
 * means deleting the key, not assigning `undefined` to it, or the envelope refuses the row.
 */
export const cleared = ({
  skipInboxOnce: _once,
  skipAdmissionSeq: _stamp,
  ...rest
}: CheckpointPhase): CheckpointPhase => rest

export function compactionBudget(s: SessionImpl) {
  return !(s.turn?.hardBudgetCap !== undefined && s.turnBudgetCap() === 0)
}

export async function stopCompactionBudget(s: SessionImpl): Promise<StepOutcome> {
  installedCompaction(s)?.revoke('budget', 'failed')
  await s.endTurn('budget', {
    error: { code: 'BUDGET_EXCEEDED', message: 'The turn budget cannot fund compaction.' },
  })
  return { phase: 'terminal', reason: 'budget' }
}

/** A paid threshold job can be revoked by steering. Only a *delivered* new steer
 * following that discard starts a new threshold input. Never reset the overflow resend. */
async function thresholdUnit(s: SessionImpl, trigger: number, ph: CheckpointPhase) {
  const unit = await recoveryUnit(s, trigger)
  if (!ph.skipInboxOnce || !ph.skipAdmissionSeq) return unit
  const steer = s
    .surface()
    .findLast((n) => n.kind === 'user' && (n.event.data as { kind?: string }).kind === 'steer')
  if (!steer || steer.seq <= unit) return unit
  const [end, claim] = await s.scan({
    lane: s.lane,
    fromSeq: unit,
    toSeq: steer.seq,
    type: [TICKET_AUDIT, 'x/core/compaction-takeover'],
    order: 'desc',
    limit: 2,
  })
  const discarded = end?.data as { sync?: boolean; reason?: string } | undefined
  const prior = claim?.data as { opTrigger?: number; reason?: string } | undefined
  if (
    end?.type === TICKET_AUDIT &&
    end.origin === 'system' &&
    end.trust === 'trusted' &&
    discarded?.sync &&
    discarded.reason === 'stale' &&
    claim?.type === 'x/core/compaction-takeover' &&
    claim.origin === 'system' &&
    claim.trust === 'trusted' &&
    prior?.opTrigger === trigger &&
    prior.reason === 'threshold' &&
    claim.seq < ph.skipAdmissionSeq
  )
    return steer.seq
  return unit
}

export async function thresholdCheckpoint(
  s: SessionImpl,
  op: OpStateObj,
  ph: CheckpointPhase,
  stamp: number,
  admitOriginal: () => ReturnType<typeof budgetPreflight>,
): Promise<StepOutcome | undefined> {
  const { route, model } = resolveModel(s, 'primary')
  const policy =
    s.d.log.contextIdentity?.metadata.contextPipeline.summary === 'structured-async'
      ? backgroundCompaction(s)
      : installedCompaction(s)
  const configured = contextWindowFor(s, route, model)
  const physical = policy?.producer?.strictThreshold
    ? s.d.provider.models().find((r) => r.route === route && r.id === model)?.contextWindow
    : undefined
  const contextWindow = Math.min(configured, physical ?? Infinity)
  const settings = compactionSettingsFor(s, contextWindow)
  const reserveTokens =
    policy?.producer?.strictThreshold && s.preset.compaction.reserveTokens < contextWindow
      ? s.preset.compaction.reserveTokens
      : settings.reserveTokens
  const cache = lastCacheHint(s)
  let primaryFits = true
  let pendingHookTokens = 0
  let prepared = false
  let pressure: Pressure = {
    input: compactionTriggerTokens(s),
    window: contextWindow,
    reserve: reserveTokens,
  }
  const cancelled = () =>
    s.closingOrClosed ||
    s.ac.signal.aborted ||
    s.op()?.control.status === 'cancel_requested' ||
    !!policy?.cancelled(op.meta.triggerSeq)
  if (cancelled()) return s.closingOrClosed ? { phase: 'terminal', reason: 'aborted' } : finishAborted(s)
  const strict = policy?.producer?.strictThreshold || policy?.takeoverUnresolved(ph.triggerSeq)
  const anchor = currentCountAnchor(s)
  const pin = s.d.log.contextIdentity?.metadata.contextPipeline.summary
  if (
    pin &&
    pin !== 'legacy' &&
    ph.continuation === 'need_assistant' &&
    !s.turn?.ledgerFailed &&
    (s.hooks.hasContextHooks?.() || s.d.memory || s.currentRuntimePromptPreloader())
  ) {
    // Compaction can make an oversized primary affordable. Its own spend gate covers that case.
    if (pressure.input <= contextWindow - reserveTokens || !s.compaction.runnable || !compactionBudget(s)) {
      const admission = await admitOriginal()
      if (admission !== 'ok') return { phase: 'terminal', reason: admission.reason }
    } else {
      const maxSteps = turnMaxSteps(s)
      if (maxSteps !== null && admittedStep(s) > maxSteps) {
        await s.endTurn('max_steps')
        return { phase: 'terminal', reason: 'max_steps' }
      }
    }
    if (stamp !== s.admittedInputStamp || cancelled()) return reclaimCheckpoint(s)
    const hook = await beforePrimaryStep(s, op.step + 1, true)
    if (hook !== 'ok') return hook
    if (stamp !== s.admittedInputStamp || cancelled()) return reclaimCheckpoint(s)
    try {
      await ensureRuntimePreload(s, op.meta.triggerSeq)
      pendingHookTokens = await prepareProjectionContext(s)
      pressure.input = compactionTriggerTokens(s) + pendingHookTokens
      prepared = true
    } catch (error) {
      if (cancelled()) return s.closingOrClosed ? { phase: 'terminal', reason: 'aborted' } : finishAborted(s)
      if (error instanceof HookBlockedError) {
        await s.endTurn('blocked', { error: { code: 'HOOK_BLOCKED', message: error.reason } })
        return { phase: 'terminal', reason: 'blocked' }
      }
      if (!(error instanceof CoreError && error.code === 'E_BUDGET')) throw error
    }
    if (stamp !== s.admittedInputStamp || cancelled()) return reclaimCheckpoint(s)
  } else if (policy?.producer && s.turn?.preload === undefined && s.currentRuntimePromptPreloader()) {
    await ensureRuntimePreload(s, op.meta.triggerSeq)
    if (stamp !== s.admittedInputStamp || cancelled()) return reclaimCheckpoint(s)
  }
  if (policy?.producer?.strictThreshold) {
    const end = policy.measureThreshold(ph.triggerSeq)
    try {
      const tail = s.surface()
      const config = contextConfigHash(s)
      const projection = await policy.producer.primaryProjection?.(s)
      if (!projection) throw new CoreError('E_BUDGET', 'strict compaction requires the complete primary wire')
      if (stamp !== s.admittedInputStamp || s.surface() !== tail || config !== contextConfigHash(s))
        return reclaimCheckpoint(s)
      const measured = await measurePrimaryWire(s, projection, contextWindow, reserveTokens, physical)
      pressure = measured
      primaryFits = measured.fits
    } catch (error) {
      if (stamp !== s.admittedInputStamp) return reclaimCheckpoint(s)
      if (cancelled()) return s.closingOrClosed ? { phase: 'terminal', reason: 'aborted' } : finishAborted(s)
      throw error
    } finally {
      end()
    }
  }
  const structured = !!pin && pin !== 'legacy'
  const explicitOutput =
    structured && ph.continuation === 'need_assistant' && s.preset.model.maxTokens !== undefined
      ? s.preset.model.maxTokens
      : 0
  if (!strict && explicitOutput > 0) pressure.reserve = Math.max(pressure.reserve, explicitOutput)
  const newToolBytes =
    structured && ph.continuation === 'need_assistant'
      ? s.surface().reduce((sum, n) => {
          if (
            n.kind !== 'tool_result' ||
            (n.seq <= (s.state.lastLedgerTokens?.seq ?? 0) &&
              (op.latestAssistantSeq == null || n.seq <= op.latestAssistantSeq))
          )
            return sum
          const content = (n.event.data as { content?: ContentBlock[] }).content ?? []
          return sum + Buffer.byteLength(JSON.stringify(content))
        }, 0)
      : 0
  const hasNewToolResults =
    newToolBytes > 0 && pressure.input + newToolBytes >= contextWindow - pressure.reserve
  if (!strict && (anchor || prepared || hasNewToolResults) && structured) {
    try {
      const projection = await checkpointPrimaryWire(s)
      const exchange =
        ph.continuation === 'need_assistant' ? toolExchangeReserve(s, projection.wire, projection.output) : 0
      if (exchange > 0) pressure.reserve = Math.max(pressure.reserve, exchange)
      if (anchor && matchesCalibration(s, projection.wire, anchor)) {
        pressure.input = anchor.tokens
      } else {
        pressure.input = contextTokens(s) + pendingHookTokens
        bindWire(projection.wire, projection.history, projection.check)
        const count = await attemptProviderCount(s, projection.wire, pressure.input, s.ac.signal, false)
        projection.check()
        if (count.kind === 'counted') {
          pressure.input = toolPlanningInput(
            s,
            projection.wire,
            count.count,
            contextWindow,
            projection.output,
            exchange,
            reserveTokens,
            projection.history,
          )
        }
      }
    } catch (error) {
      if (!(error instanceof CoreError && error.code === 'E_BUDGET')) throw error
      pressure.input = contextTokens(s) + pendingHookTokens
    }
    if (stamp !== s.admittedInputStamp) return reclaimCheckpoint(s)
  }
  const mustFitOutput = explicitOutput > 0 && pressure.input + explicitOutput > contextWindow
  const held =
    !strict &&
    s.compaction.suspended?.(op.meta.turn) === true &&
    contextWindow - pressure.input >= Math.max(reserveTokens / 2, explicitOutput)
  const threshold = strict
    ? undefined
    : !held &&
      s.compaction.shouldCompact({
        contextTokens: pressure.input,
        contextWindow,
        reserveTokens: pressure.reserve,
        ...(cache && !mustFitOutput ? { cache } : {}),
      })
  const revision = s.contextAbortRevision
  const moved = new Error('compaction checkpoint changed')
  const check = () => {
    if (
      cancelled() ||
      s.admittedInputStamp !== stamp ||
      s.contextAbortRevision !== revision ||
      s.op()?.meta.triggerSeq !== op.meta.triggerSeq ||
      s.op()?.phase.kind !== 'checkpoint'
    )
      throw moved
  }
  for (;;) {
    const decision = compactionGate(
      {
        ...pressure,
        ...(threshold === undefined ? {} : { threshold }),
        cancelled: cancelled() || s.contextAbortRevision !== revision,
        budget: !policy?.producer || compactionBudget(s),
        safeRange: !policy?.takeoverUnresolved(ph.triggerSeq),
      },
      policy?.observe() ?? { state: 'empty' },
    )
    if (decision.choice === 'stop' && decision.reason === 'cancelled')
      return s.closingOrClosed ? { phase: 'terminal', reason: 'aborted' } : finishAborted(s)
    if (s.admittedInputStamp !== stamp || s.op()?.phase.kind !== 'checkpoint') return reclaimCheckpoint(s)
    if (decision.choice === 'continue-original') {
      if (!primaryFits) {
        await s.endTurn('budget', {
          error: {
            code: 'CONTEXT_WINDOW',
            message: 'The primary input and output limit exceed the physical model window.',
          },
        })
        return { phase: 'terminal', reason: 'budget' }
      }
      const notice = policy?.takeDegradation(op.meta.triggerSeq)
      if (notice) {
        const reason =
          (await turnLanguage(s, s.turn!, op.meta.triggerSeq)) === 'Chinese'
            ? '后台摘要不可用，本轮已保留原文。'
            : 'Background summary unavailable. The original conversation has been retained.'
        try {
          await s.d.log.append(
            [
              s.ev(
                'x/core/compaction-failed',
                { reason, retainedNotice: reason, trigger: notice.trigger, ticketId: notice.ticket },
                { ignorable: true },
              ),
              s.ev('user/message', { kind: 'runtime_context', content: [{ type: 'text', text: reason }] }),
            ],
            { commitCheck: check },
          )
        } catch (error) {
          if (error !== moved) throw error
        }
        // This notice is part of the next wire. Measure the changed surface before continuing.
        return { phase: 'checkpoint' }
      }
      policy?.start(pressure, ph.continuation === 'need_assistant')
      return
    }
    if (decision.choice === 'await-running') {
      await policy!.wait()
      continue
    }
    if (decision.choice === 'apply-ready') {
      if ((await policy!.apply()).kind === 'applied') return { phase: 'checkpoint' }
      continue
    }
    if (decision.choice === 'stop' && decision.reason === 'budget') return stopCompactionBudget(s)
    // A retained request may spend the planning reserve on a complete answer. Let StopGate
    // check that answer. A continuation enters a new checkpoint with the full admission checks.
    if (
      decision.choice === 'stop' &&
      decision.reason === 'no-safe-range' &&
      ph.continuation === 'may_finish' &&
      !policy?.producer?.strictThreshold &&
      pressure.input <= contextWindow &&
      answeredRetainedPrimary(s)
    )
      return
    const unit = policy?.producer ? await thresholdUnit(s, op.meta.triggerSeq, ph) : op.meta.triggerSeq
    const claimed =
      decision.choice === 'takeover' &&
      policy?.producer &&
      (await claimedCompaction(s, op.meta.triggerSeq, unit))
    if (s.admittedInputStamp !== stamp) return reclaimCheckpoint(s)
    if (
      decision.choice === 'stop' ||
      claimed ||
      (policy?.producer && !policy.takeover(ph.triggerSeq, unit))
    ) {
      await s.endTurn('budget', {
        error: { code: 'CONTEXT_WINDOW', message: 'Compaction could not retain the required context.' },
      })
      return { phase: 'terminal', reason: 'budget' }
    }
    try {
      await s.transition(
        policy?.producer
          ? [
              s.ev(
                'x/core/compaction-takeover',
                { trigger: ph.triggerSeq, opTrigger: op.meta.triggerSeq, reason: 'threshold' },
                { ignorable: true },
              ),
            ]
          : [],
        withPhase(op, {
          kind: 'compaction',
          reason: 'threshold',
          plan: { thresholdSnapshot: thresholdSnapshot(s) },
          resumeAfter: { ...cleared(ph), thresholdCheckedSeq: ph.triggerSeq },
        }),
        { commitCheck: check },
      )
    } catch (error) {
      if (error !== moved) throw error
      return reclaimCheckpoint(s)
    }
    return { phase: 'compaction' }
  }
}

export async function reclaimCheckpoint(s: SessionImpl): Promise<StepOutcome> {
  const current = s.op()
  if (current?.phase.kind === 'checkpoint' && current.phase.skipInboxOnce)
    await s.transition([], withPhase(current, cleared(current.phase)))
  return { phase: 'checkpoint' }
}

function thresholdSnapshot(s: SessionImpl) {
  return sha256Hex(
    canonicalJson([
      contextConfigHash(s),
      s.surface().map((n) => [n.seq, n.pinned]),
      s.op()?.meta.triggerSeq,
      (s.latest('inbox') as { items?: { itemId: string }[] } | undefined)?.items?.map((i) => i.itemId) ?? [],
    ]),
  )
}

/** The durable threshold transition carries its positive decision on resumeAfter. */
export function acceptedThreshold(s: SessionImpl, phase: OpStateObj['phase']) {
  if (phase.kind !== 'compaction' || phase.reason !== 'threshold') return false
  const resume = phase.resumeAfter as Partial<CheckpointPhase> | null
  return (
    (phase.plan as { thresholdSnapshot?: string } | undefined)?.thresholdSnapshot === thresholdSnapshot(s) &&
    resume?.kind === 'checkpoint' &&
    typeof resume.triggerSeq === 'number' &&
    resume.thresholdCheckedSeq === resume.triggerSeq
  )
}
