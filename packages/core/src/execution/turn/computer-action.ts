import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type JsonValue, validateAgainst } from '@agnes/protocol'
import { ComputerAction } from '@agnes/protocol/gen/agnes-v1'
import { actionReviewFor } from '../../registry/tools.js'
import { computerFrames } from '../../request/transient-computer-frames.js'
import type { SessionImpl } from '../../step/session.js'
import type { ActionReady, ActionReviewCall } from './action-review.js'
import type { PlannedCall } from './tools.js'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

type Outcome = NonNullable<ComputerAction['outcome']>

// A model-facing copy can narrow the view, but only the live registration owns the port.
export function currentActionTool(s: SessionImpl, name: string) {
  const issued = s.turn?.snapshot.byName.get(name)
  if (issued?.executionDomain !== 'host-native-action') return
  const tool = s.currentTools().resolve(name)
  if (
    tool?.executionDomain !== 'host-native-action' ||
    !tool.disclosureIssue ||
    tool.disclosureIssue !== issued.disclosureIssue ||
    tool.definitionFingerprint !== issued.definitionFingerprint
  )
    return
  const port = actionReviewFor(tool)
  if (!port) return
  const { generation, instanceId, integrity } = port
  if (!generation || !instanceId || !integrity) return
  const binding = sha256Hex(
    canonicalJson([
      tool.disclosureIssue,
      tool.definitionFingerprint,
      generation,
      instanceId,
      integrity,
      s.permissionContext.epoch,
    ]),
  )
  return { tool, generation, binding }
}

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
  const registration = currentActionTool(s, call.name)
  const original = s.state.toolCalls.get(call.toolUseId)
  if (
    !registration ||
    registration.generation !== id.generation ||
    registration.tool.definitionFingerprint !== call.definitionFingerprint ||
    id.definitionFingerprint !== call.definitionFingerprint ||
    id.session !== s.key ||
    id.lane !== s.lane ||
    id.name !== call.name ||
    id.toolUseId !== call.toolUseId ||
    original?.seq !== call.argsSeq ||
    original.name !== call.name ||
    original.lane !== s.lane ||
    original.turn !== s.op()?.meta.turn
  )
    return
  const signal = s.ac.signal
  const current = () =>
    !signal.aborted &&
    s.op()?.meta.turn === original.turn &&
    currentActionTool(s, call.name)?.binding === registration.binding
  let revision = 0
  let settled = false
  let executing = false
  let appLabel: string | undefined
  async function phase(
    phase: 'waiting' | 'verifying' | 'executing' | 'settled',
    fields: Record<string, unknown> = {},
  ) {
    if (settled) return
    settled = phase === 'settled'
    if (phase === 'executing') executing = true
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
    await s.append([
      s.ev('x/core/computer-action', fact, { ignorable: true, sourceEventSeqs: [call.argsSeq] }),
    ])
  }
  function reason(code: unknown) {
    const errorCode = code === 'CANCELLED' || code === 'DENIED' ? 'ACCESS_CANCELLED' : code
    return typeof errorCode === 'string' && validateAgainst(ComputerAction, { action, errorCode }).ok
      ? { errorCode }
      : {}
  }
  return {
    async report(state: 'target' | 'waiting' | 'verifying', label?: string, opening?: boolean) {
      // A retained presentation callback must never publish Core's dispatch or final outcome.
      const op = s.op()
      if (
        (state !== 'target' && state !== 'waiting' && state !== 'verifying') ||
        executing ||
        settled ||
        op?.phase.kind !== 'tools' ||
        !op.phase.batch.calls.some((c) => c.toolUseId === call.toolUseId && c.status !== 'completed') ||
        !current() ||
        !id.approvalExpiresAt ||
        s.d.clock() >= id.approvalExpiresAt
      )
        return
      if (
        typeof label === 'string' &&
        label.length <= 80 &&
        /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .&'’()+_-]*$/u.test(label) &&
        !/\.\p{L}{2,}$/u.test(label) &&
        !['findApps', 'listApps', 'getCapabilities'].includes(action)
      )
        appLabel = label
      if (state === 'target') return
      await phase(state, {
        decisionId: id.approvalDecisionId,
        decisionRevision: id.approvalRevision,
        expiresAt: id.approvalExpiresAt,
        ...(opening === true && (action === 'getApp' || action === 'launchApp')
          ? { detail: { open: 'open' } }
          : {}),
      })
    },
    waiting: () => phase('waiting'),
    verifying: () => phase('verifying'),
    executing: () => phase('executing'),
    deny: (code?: string) => phase('settled', { outcome: 'not_sent', ...reason(code) }),
    sent: (code: string) => phase('settled', { outcome: 'sent', ...reason(code) }),
    unknown: (code?: string) => phase('settled', { outcome: 'unknown', ...reason(code) }),
    readFailed: (code: string) => phase('settled', { outcome: 'failed', ...reason(code) }),
    async finish(result: JsonValue, ready: ActionReady) {
      if (ready.kind === 'handoff') return phase('settled', { outcome: handoffOutcome(result) })
      if (ready.kind === 'read') {
        // Method-specific validation belongs to the tool. A scalar or a retired reader
        // cannot attest even a structured read, nor release its staged image.
        const live = current()
        if (live && (record(result) || Array.isArray(result)))
          return phase('settled', { outcome: 'confirmed' })
        computerFrames(s).drop(call.toolUseId)
        return phase('settled', { outcome: 'failed', errorCode: live ? 'INVALID_RESULT' : 'STALE_REVIEW' })
      }
      if (action === 'getApp' && record(result) && result.running === true)
        return phase('settled', { outcome: 'confirmed' })
      // The method result attests dispatch, not acceptance by another party.
      if (
        action === 'show' &&
        record(result) &&
        result.dispatched === false &&
        result.foregroundChanged === false &&
        typeof result.windowId === 'string' &&
        result.windowId.length > 0 &&
        current()
      )
        return phase('settled', { outcome: 'already_satisfied' })
      const dispatched = record(result) ? result.dispatched : undefined
      return phase('settled', {
        outcome: dispatched === true ? 'sent' : dispatched === false ? 'not_sent' : 'unknown',
      })
    },
  }
}
