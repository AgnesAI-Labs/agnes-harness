import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type CheckpointPhase, type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { contextRecallEnabled } from '../../request/context-history.js'
import { finishAborted } from '../../step/control.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { compactionSettingsFor, compactionTriggerTokens, contextWindowFor, lastCacheHint } from './gate.js'
import { resolveModel } from './inference.js'

/**
 * `resumeAfter` is stored as JSON, and `undefined` is not a JSON value: clearing the one-shot flag
 * means deleting the key, not assigning `undefined` to it, or the envelope refuses the row.
 */
export const cleared = ({
  skipInboxOnce: _once,
  skipAdmissionSeq: _stamp,
  ...rest
}: CheckpointPhase): CheckpointPhase => rest

export async function reclaimCheckpoint(s: SessionImpl): Promise<StepOutcome> {
  const current = s.op()
  if (current?.phase.kind === 'checkpoint' && current.phase.skipInboxOnce)
    await s.transition([], withPhase(current, cleared(current.phase)))
  return { phase: 'checkpoint' }
}

function thresholdSnapshot(s: SessionImpl) {
  return sha256Hex(
    canonicalJson([
      sha256Hex(
        canonicalJson([
          s.preset,
          contextRecallEnabled(s),
          s.d.log.contextIdentity?.metadata.contextPipeline ?? null,
        ]),
      ),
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

/**
 * Enters compaction when the context has reached the threshold. Returns nothing when the request
 * may go out as it is.
 */
export async function thresholdCheckpoint(
  s: SessionImpl,
  op: OpStateObj,
  ph: CheckpointPhase,
  stamp: number,
): Promise<StepOutcome | undefined> {
  const { route, model } = resolveModel(s, 'primary')
  const contextWindow = contextWindowFor(s, route, model)
  const { reserveTokens } = compactionSettingsFor(s, contextWindow)
  const cache = lastCacheHint(s)
  const contextTokens = compactionTriggerTokens(s)
  const cancelled = () =>
    s.closingOrClosed || s.ac.signal.aborted || s.op()?.control.status === 'cancel_requested'
  if (cancelled()) return s.closingOrClosed ? { phase: 'terminal', reason: 'aborted' } : finishAborted(s)
  // A route that failed outright is spared another attempt until the window is nearly full.
  const held =
    s.compaction.suspended?.(op.meta.turn) === true && contextWindow - contextTokens >= reserveTokens / 2
  const over =
    !held &&
    s.compaction.shouldCompact({ contextTokens, contextWindow, reserveTokens, ...(cache ? { cache } : {}) })
  if (s.admittedInputStamp !== stamp || s.op()?.phase.kind !== 'checkpoint') return reclaimCheckpoint(s)
  if (!over) return
  const revision = s.contextAbortRevision
  const moved = new Error('compaction checkpoint changed')
  try {
    await s.transition(
      [],
      withPhase(op, {
        kind: 'compaction',
        reason: 'threshold',
        plan: { thresholdSnapshot: thresholdSnapshot(s) },
        resumeAfter: { ...cleared(ph), thresholdCheckedSeq: ph.triggerSeq },
      }),
      {
        commitCheck() {
          if (
            cancelled() ||
            s.admittedInputStamp !== stamp ||
            s.contextAbortRevision !== revision ||
            s.op()?.meta.triggerSeq !== op.meta.triggerSeq ||
            s.op()?.phase.kind !== 'checkpoint'
          )
            throw moved
        },
      },
    )
  } catch (error) {
    if (error !== moved) throw error
    return reclaimCheckpoint(s)
  }
  return { phase: 'compaction' }
}
