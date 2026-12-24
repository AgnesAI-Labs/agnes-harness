import { type JsonValue, validateAgainst } from '@agnes/protocol'
import { ComputerAction } from '@agnes/protocol/gen/agnes-v1'
import type { SessionImpl } from '../../step/session.js'
import type { ActionReady, ActionReviewCall } from './action-review.js'
import type { PlannedCall } from './tools.js'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

type Outcome = NonNullable<ComputerAction['outcome']>

function handoffOutcome(data: unknown): Outcome {
  if (!record(data)) return 'failed'
  return data.state === 'waiting_for_user' && typeof data.handoffId === 'string' && data.handoffId.length > 0
    ? 'waiting_for_user'
    : 'unknown'
}

// This publisher is held by Core only. Never copy requests, responses or a native
// credential into an event. Replaying events only updates the original tool row.
export function computerAction(s: SessionImpl, call: PlannedCall, id: ActionReviewCall, action: string) {
  if (!action || !validateAgainst(ComputerAction, { action }).ok || action === 'unknown') return
  let revision = 0
  let settled = false
  let appLabel: string | undefined
  async function phase(
    phase: 'waiting' | 'verifying' | 'executing' | 'settled',
    fields: Record<string, unknown> = {},
  ) {
    if (settled) return
    settled = phase === 'settled'
    const fact = {
      v: 1,
      toolUseId: call.toolUseId,
      callSeq: call.argsSeq,
      action,
      revision: ++revision,
      phase,
      ...(appLabel ? { appLabel } : {}),
      ...fields,
    }
    await s.append([s.ev('x/core/computer-action', fact, { ignorable: true })])
  }
  function reason(code: unknown) {
    const errorCode = code === 'CANCELLED' || code === 'DENIED' ? 'ACCESS_CANCELLED' : code
    return typeof errorCode === 'string' && validateAgainst(ComputerAction, { action, errorCode }).ok
      ? { errorCode }
      : {}
  }
  return {
    async report(state: 'target' | 'waiting' | 'verifying', label?: string, opening?: boolean) {
      if (label && label.length <= 80 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .&'’()+_-]*$/u.test(label))
        appLabel = label
      if (state === 'target') return
      await phase(state, {
        decisionId: id.approvalDecisionId,
        decisionRevision: id.approvalRevision,
        expiresAt: id.approvalExpiresAt,
        ...(opening ? { detail: { open: 'open' } } : {}),
      })
    },
    waiting: () => phase('waiting'),
    verifying: () => phase('verifying'),
    executing: () => phase('executing'),
    deny: (code?: string) => phase('settled', { outcome: 'not_sent', ...reason(code) }),
    unknown: () => phase('settled', { outcome: 'unknown' }),
    readFailed: (code: string) => phase('settled', { outcome: 'failed', ...reason(code) }),
    async finish(result: JsonValue, ready: ActionReady) {
      if (ready.kind === 'handoff') return phase('settled', { outcome: handoffOutcome(result) })
      if (ready.kind === 'read') return phase('settled', { outcome: 'confirmed' })
      if (action === 'getApp' && record(result) && result.running === true)
        return phase('settled', { outcome: 'confirmed' })
      // The method result attests dispatch, not acceptance by another party.
      const dispatched = record(result) ? result.dispatched : undefined
      return phase('settled', {
        outcome: dispatched === true ? 'sent' : dispatched === false ? 'not_sent' : 'unknown',
      })
    },
  }
}
