import { type OpStateObj, type ToolCallState, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput } from '@agnes/core-common/types'
import { type EffectHandle, effectOutcome } from '@agnes/core-effects/effects/effect'
import type { ExecuteAttempt } from '@agnes/core-effects/effects/execute-permits'
import { type BindResultRetention, withResultHookRetention } from '@agnes/core-effects/effects/tool-dispatch'
import { finalRetention, toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import type { LoopEventPayloadMap, ToolResult } from '@agnes/extension-api'
import type { Actor, ResolvedToolCallPolicy } from '@agnes/protocol'
import { deferredEffectId } from '../../step/deferred.js'
import type { SessionImpl } from '../../step/session.js'
import type { approveReceiptArtifacts } from './context-artifact-approval.js'
import { contextReceipt } from './context-receipt.js'
import {
  captureRegistrations,
  prepareResultImages,
  recoverResultImages,
  selectResultImages,
} from './tool-artifacts.js'
import { reviewToolOutput } from './tool-result-approval.js'
import {
  boundedDiagnostic,
  historicalCost,
  receiptAttempt,
  receiptWireCost,
  resultMetadata,
  toolResultRecords,
} from './tool-result-records.js'
import type { PlannedCall } from './tools.js'

/**
 * The status patch for one call, applied to whatever the lock holder finds rather than to a base
 * read before the queue. Two members of a concurrent batch both read the phase, so a patch built on
 * a base read outside the lock silently drops the sibling's write; and once a sibling has ended the
 * turn there is no phase left to patch, which a base read outside the lock dereferences as null.
 */
type ToolCallPatch = {
  status?: ToolCallState['status']
  effectId?: string
  dispatchAttempt?: ExecuteAttempt
  dispatchPhase?: 'not_sent' | 'may_have_sent' | 'responded'
  terminate?: boolean
}

function normalizedCallState(call: ToolCallState, patch: ToolCallPatch): ToolCallState {
  const next = { ...call, ...patch } as Record<string, unknown>
  const status = next.status as ToolCallState['status']
  if (status === 'planned' || status === 'awaiting_approval' || status === 'approved') {
    delete next.effectId
    delete next.dispatchAttempt
    delete next.dispatchPhase
  } else if (status === 'effect_pending') {
    if (typeof next.effectId !== 'string')
      throw new CoreError('E_RELATION', 'effect_pending call lacks effect')
    delete next.dispatchAttempt
    delete next.dispatchPhase
  } else if (status === 'dispatch_pending') {
    if (typeof next.effectId !== 'string' || (next.dispatchAttempt !== 1 && next.dispatchAttempt !== 2))
      throw new CoreError('E_RELATION', 'dispatch_pending call lacks effect or attempt')
    if (next.dispatchPhase !== 'not_sent') delete next.dispatchPhase
  } else if (status === 'dispatched') {
    if (
      typeof next.effectId !== 'string' ||
      (next.dispatchAttempt !== 1 && next.dispatchAttempt !== 2) ||
      next.dispatchPhase !== 'may_have_sent'
    )
      throw new CoreError('E_RELATION', 'dispatched call has an invalid transport binding')
  } else if (status === 'responded') {
    if (
      typeof next.effectId !== 'string' ||
      (next.dispatchAttempt !== 1 && next.dispatchAttempt !== 2) ||
      next.dispatchPhase !== 'responded'
    )
      throw new CoreError('E_RELATION', 'responded call has an invalid transport binding')
  } else if (status === 'completed' && next.dispatchAttempt !== undefined) {
    if (
      typeof next.effectId !== 'string' ||
      (next.dispatchAttempt !== 1 && next.dispatchAttempt !== 2) ||
      !['not_sent', 'may_have_sent', 'responded'].includes(String(next.dispatchPhase))
    )
      throw new CoreError('E_RELATION', 'completed dispatch call has an invalid transport binding')
  }
  return next as ToolCallState
}

export function updateCall(
  op: OpStateObj | null,
  toolUseId: string,
  patch: ToolCallPatch,
): OpStateObj | null {
  if (op?.phase.kind !== 'tools') return op
  return withPhase(op, {
    ...op.phase,
    batch: {
      ...op.phase.batch,
      calls: op.phase.batch.calls.map((c) => (c.toolUseId === toolUseId ? normalizedCallState(c, patch) : c)),
    },
  })
}
/**
 * Model-facing text for a mutation call a cancel stopped and that then came to rest. It says
 * "cancelled", not "unknown", but keeps the warning: what it did before it stopped is not known.
 * It does not say who cancelled: a shutdown writes the same row as a user's Stop.
 */
export function userStoppedMessage(name: string): string {
  return (
    `${name} was cancelled while running and has stopped, so it may have taken partial effect. ` +
    'Inspect the current state before retrying; do not rerun it unchanged.'
  )
}

/**
 * Who asked for the stop, if the ledger says anyone did. Read afresh: the request is recorded after
 * the call began, so an op read earlier cannot hold it.
 */
export function stopRequestedBy(s: SessionImpl): Actor | undefined {
  const control = s.op()?.control
  return control?.status === 'cancel_requested' ? control.by : undefined
}

export type ToolSettlement = {
  navigationRows?: () => EventInput[]
  call: PlannedCall
  effect: Pick<EffectHandle, 'effectId' | 'settle'>
  recordedResult: ToolResult
  settledDispatchPhase: 'may_have_sent' | 'responded'
  deferred: string | undefined
  cancelled: boolean
  stopped?: () => boolean
  reminders?: { rows: () => EventInput[]; signal: AbortSignal }
}

// The author-facing replacement may clear isError. Retain the original observation for the
// entire settlement, including sessions using the legacy result budget.
const executionErrors = new WeakMap<object, Set<string>>()
function executionFailed(s: SessionImpl, id: string) {
  return receiptAttempt(s, id)?.originalIsError === true || executionErrors.get(s.turn ?? s)?.has(id) === true
}

/** The scope follows this call through both extension hook chains and closes before settlement. */
export function withToolResultHooks<T>(
  s: SessionImpl,
  p: LoopEventPayloadMap['after_tool_result'],
  run: (bind: BindResultRetention) => Promise<T>,
) {
  if (p.result.isError) {
    const owner = s.turn ?? s
    const errors = executionErrors.get(owner) ?? new Set<string>()
    errors.add(p.toolUseId)
    executionErrors.set(owner, errors)
  }
  return withResultHookRetention(receiptAttempt(s, p.toolUseId), run)
}

export function settlementRows(
  s: SessionImpl,
  settlement: ToolSettlement,
  details: {
    policy: ResolvedToolCallPolicy
    identifiedLoopCall: boolean
    attachmentRead: boolean
    decisionId: string
    hasDeferredMarker: boolean
  },
): EventInput[] {
  const { policy, identifiedLoopCall, attachmentRead, decisionId, hasDeferredMarker } = details
  const { call, effect, settledDispatchPhase, deferred, cancelled } = settlement
  const retention = receiptAttempt(s, call.toolUseId)
  if (retention?.observedAt && !cancelled && !deferred) {
    const result = settlement.recordedResult
    retention.wireCost = receiptWireCost(
      s,
      call.toolUseId,
      call.name,
      policy.isOpenWorld !== false || attachmentRead,
    )
    retention.live = result
    result.content = finalRetention(result.content, retention)
  }
  const recordedResult = settlement.recordedResult
  if (executionFailed(s, call.toolUseId)) recordedResult.isError = true
  const delivery = cancelled
    ? {
        ...recordedResult,
        content: [
          {
            type: 'text' as const,
            text:
              policy.isDestructive || !policy.isReadOnly || policy.replay === 'never'
                ? userStoppedMessage(call.name)
                : 'aborted: ' + call.name,
          },
          ...recordedResult.content,
        ],
      }
    : recordedResult
  const cost =
    !deferred && (cancelled || !retention?.observedAt)
      ? boundedDiagnostic(s, call.toolUseId, delivery, policy.isOpenWorld !== false || attachmentRead)
      : {}
  if (retention && cancelled) Object.assign(recordedResult, delivery, { isError: true })
  return deferred
    ? [
        s.ev(
          'x/core/deferred-job',
          {
            jobId: deferred,
            toolUseId: call.toolUseId,
            ...(retention ? { resultPolicy: retention.policy, sourceKey: retention.sourceKey } : {}),
          },
          { ignorable: true, sourceEventSeqs: [call.argsSeq] },
        ),
        s.ev('effect/intent', {
          effectId: deferredEffectId(deferred, call.toolUseId),
          parentEffectId: effect.effectId,
          kind: 'job',
          tool: { toolUseId: call.toolUseId, name: call.name },
          replay: 'safe',
          argsSeq: call.argsSeq,
        }),
      ]
    : [
        ...toolResultRecords(
          s,
          {
            toolUseId: call.toolUseId,
            ...(retention?.declared ? { resultPolicy: retention.policy } : {}),
            ...(retention?.cut ? { partial: true } : {}),
            content: toLedgerContent(delivery.content),
            ...cost,
            ...resultMetadata(recordedResult),
            dispatchPhase: settledDispatchPhase,
            isError: cancelled || recordedResult.isError === true,
            ...(cancelled
              ? { code: 'CANCELLED', partial: true, cancelledBy: stopRequestedBy(s) ?? s.d.actor }
              : {}),
            ...(hasDeferredMarker ? { code: 'JOB_FAILED' } : {}),
            enforcement: s.d.runtime.enforcement(),
            authz: { decisionId },
          },
          {
            // An open-world tool brings back text the harness did not write, so the row that carries
            // it is untrusted and the request builder wraps it.
            trust: policy.isOpenWorld === false && !attachmentRead ? 'trusted' : 'untrusted',
            origin: `tool:${call.name}`,
            sourceEventSeqs: [call.argsSeq],
          },
        ),
        ...(identifiedLoopCall
          ? [
              s.ev(
                'x/core/tool-response',
                { version: 1, toolUseId: call.toolUseId, result: recordedResult },
                { ignorable: true, sourceEventSeqs: [call.argsSeq] },
              ),
            ]
          : []),
      ]
}

export async function commitToolSettlement(
  s: SessionImpl,
  settlement: ToolSettlement,
  attempt: ExecuteAttempt,
  failed: boolean,
  resultRows: EventInput[],
  verifierSignal: EventInput,
  deps?: readonly import('@agnes/core-common/context-pipeline').AuthDep[],
) {
  const { call, recordedResult } = settlement
  const state = receiptAttempt(s, call.toolUseId)
  const originalFailed = failed || executionFailed(s, call.toolUseId)
  const cancelledAtCommit = new Error('tool result delivery cancelled before commit')
  const check = () => {
    // A revoked driver writes its late receipt through the scoped log. That writer
    // strips provisional artifacts and aliases without touching the live turn.
    if (s.loopScope.alive && !settlement.cancelled && settlement.stopped?.()) throw cancelledAtCommit
  }
  const write = async (rows = resultRows, approval?: Awaited<ReturnType<typeof approveReceiptArtifacts>>) => {
    check()
    const receipt = rows.find((e) => e.type === 'tool/result')
    let images: Awaited<ReturnType<typeof prepareResultImages>>
    if (
      receipt &&
      !originalFailed &&
      !settlement.cancelled &&
      !recordedResult.isError &&
      (verifierSignal.data as { verdict: string }).verdict === 'pass'
    ) {
      try {
        images = await prepareResultImages(s, call, recordedResult)
      } catch {
        selectResultImages(s, call.toolUseId, recordedResult, false)
        delete recordedResult.details
        delete recordedResult.structured
        const data = receipt.data as {
          structured?: unknown
          artifactRefs?: unknown
          artifactRefsTruncated?: true
        }
        const refs = recordedResult.content.flatMap((b) => (b.type === 'text' ? [] : [b.ref]))
        const { structured, artifactRefs, artifactRefsTruncated, ...rest } = data
        receipt.data = s.ev(receipt.type, {
          ...rest,
          content: toLedgerContent(recordedResult.content),
          ...(refs.length ? { artifactRefs: refs.slice(0, 64) } : {}),
          ...(refs.length > 64 ? { artifactRefsTruncated: true } : {}),
        }).data
        const response = rows.find((r) => r.type === 'x/core/tool-response')
        if (response)
          response.data = s.ev(response.type, {
            version: 1,
            toolUseId: call.toolUseId,
            result: recordedResult,
          }).data
      }
      rows = [...rows, ...captureRegistrations(s, call, recordedResult), ...(images ? [images.row] : [])]
    }
    if (state && receipt) {
      const deliveredBytes = historicalCost(
        s,
        receipt.origin ?? 'tool:' + call.name,
        receipt.trust === 'untrusted',
        {
          ...(receipt.data as Parameters<typeof historicalCost>[3]),
          artifactRefs: recordedResult.content.flatMap((b) => (b.type === 'text' ? [] : [b.ref])),
        },
      )
      state.allocated = deliveredBytes
      receipt.data = { ...(receipt.data as object), deliveredBytes }
    }
    try {
      const committed = await writeSettlement(
        s,
        settlement,
        attempt,
        originalFailed,
        rows,
        verifierSignal,
        deps,
        approval,
        check,
      )
      if (images) await recoverResultImages(s, images)
      return committed
    } catch (error) {
      // Uncertain storage outcomes retain their private hold for replay under the writer lease.
      if (images && (error === cancelledAtCommit || !s.loopScope.alive)) await recoverResultImages(s, images)
      throw error
    }
  }
  try {
    return await reviewToolOutput(s, settlement, originalFailed, resultRows, verifierSignal, deps, write)
  } catch (error) {
    if (error !== cancelledAtCommit) throw error
    // The tool already responded. Preserve that business outcome and settle the cancelled delivery
    // without publishing bytes or aliases from its abandoned draft.
    selectResultImages(s, call.toolUseId, recordedResult, false)
    recordedResult.content = []
    delete recordedResult.details
    delete recordedResult.structured
    recordedResult.isError = true
    const stopped = { ...settlement, cancelled: true, deferred: undefined }
    const rows = settlementRows(s, stopped, {
      policy: call.resolvedPolicy,
      identifiedLoopCall: resultRows.some((r) => r.type === 'x/core/tool-response'),
      attachmentRead: resultRows.some((r) => r.type === 'tool/result' && r.trust === 'untrusted'),
      decisionId:
        (resultRows.find((r) => r.type === 'tool/result')?.data as { authz?: { decisionId?: string } })?.authz
          ?.decisionId ?? 'n/a',
      hasDeferredMarker: false,
    })
    const committed = await writeSettlement(
      s,
      stopped,
      attempt,
      originalFailed,
      rows,
      verifierSignal,
      deps,
      undefined,
      undefined,
      false,
    )
    settlement.cancelled = true
    settlement.deferred = undefined
    return committed
  }
}

async function writeSettlement(
  s: SessionImpl,
  {
    call,
    effect,
    recordedResult,
    settledDispatchPhase,
    deferred,
    cancelled,
    reminders,
    navigationRows,
  }: ToolSettlement,
  attempt: ExecuteAttempt,
  failed: boolean,
  resultRows: EventInput[],
  verifierSignal: EventInput,
  deps?: readonly import('@agnes/core-common/context-pipeline').AuthDep[],
  approval?: Awaited<ReturnType<typeof approveReceiptArtifacts>>,
  check?: () => void,
  effectAborted = cancelled,
) {
  const approved =
    !cancelled &&
    !failed &&
    !recordedResult.isError &&
    (verifierSignal.data as { verdict?: string }).verdict === 'pass'
  if (
    navigationRows &&
    !deferred &&
    !cancelled &&
    !failed &&
    !recordedResult.isError &&
    settledDispatchPhase === 'responded'
  )
    resultRows.push(...navigationRows())
  if (deferred) {
    const marker = resultRows.find((e) => e.type === 'x/core/deferred-job')
    if (marker)
      marker.data = { ...(marker.data as object), observed: approved, parentEffectId: effect.effectId }
  }
  const context = await contextReceipt(
    s,
    resultRows,
    effect.effectId,
    deps,
    approved ? 'observation' : 'synthetic',
    approval,
  )
  const options = {
    ...context,
    commitCheck: () => {
      context.commitCheck?.()
      check?.()
    },
  }
  const reminded = reminders ? { ...options, reminderSignal: reminders.signal } : options
  const addReminders = () => {
    if (reminders && !cancelled && !reminders.signal.aborted) resultRows.unshift(...reminders.rows())
  }
  if (settledDispatchPhase === 'may_have_sent') {
    // A workspace/Host call that threw after dispatch keeps the transport fact while preserving
    // the long-standing ordinary tool error contract. It cannot enter `responded`, whose schema
    // requires an actual response attestation, so result and settlement close atomically here.
    return s.transition(
      () => {
        addReminders()
        return [
          ...resultRows,
          effect.settle(effectOutcome({ failed, aborted: effectAborted })),
          verifierSignal,
        ]
      },
      (cur) =>
        updateCall(cur, call.toolUseId, {
          status: 'completed',
          effectId: effect.effectId,
          dispatchAttempt: attempt,
          dispatchPhase: settledDispatchPhase,
          ...(recordedResult.terminate ? { terminate: true } : {}),
        }),
      reminded,
    )
  } else if (deferred) {
    // A deferred response has no terminal tool/result row yet. Keep its marker, child intent and
    // parent settlement atomic so recovery never sees `responded` without either a result or a
    // durable job to poll.
    return s.transition(
      [...resultRows, effect.settle(effectOutcome({ failed, aborted: effectAborted })), verifierSignal],
      (cur) =>
        updateCall(cur, call.toolUseId, {
          status: 'completed',
          effectId: effect.effectId,
          dispatchAttempt: attempt,
          dispatchPhase: 'responded',
          ...(recordedResult.terminate ? { terminate: true } : {}),
        }),
      options,
    )
  } else {
    // The result, its settlement and the completed call are one commit: nothing but building the
    // settlement row runs between them, so a crash leaves the call either dispatched with no
    // result (the window every call already has while it runs) or completed. `responded` is still
    // a state recovery understands, but this path no longer stores it on its own.
    const done = (status: 'responded' | 'completed') => (cur: OpStateObj | null) => {
      if (status === 'responded') addReminders()
      return updateCall(cur, call.toolUseId, {
        status,
        effectId: effect.effectId,
        dispatchAttempt: attempt,
        dispatchPhase: 'responded',
        ...(recordedResult.terminate ? { terminate: true } : {}),
      })
    }
    return s.transitionChain(
      [
        { events: resultRows, next: done('responded') },
        {
          events: [effect.settle(effectOutcome({ failed, aborted: effectAborted })), verifierSignal],
          next: done('completed'),
        },
      ],
      reminded,
    )
  }
}
