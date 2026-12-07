import { type OpStateObj, type ToolCallState, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput } from '@agnes/core-common/types'
import { type EffectHandle, effectOutcome } from '@agnes/core-effects/effects/effect'
import type { ExecuteAttempt } from '@agnes/core-effects/effects/execute-permits'
import { finalRetention, toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import type { ToolResult } from '@agnes/extension-api'
import type { Actor, ArtifactRef, ContentBlock, ResolvedToolCallPolicy } from '@agnes/protocol'
import { deferredEffectId } from '../../step/deferred.js'
import type { SessionImpl } from '../../step/session.js'
import { reviewedArchive } from './context-artifact-approval.js'
import { contextReceipt } from './context-receipt.js'
import { receiptAttempt, toolResultRecords } from './tool-result-records.js'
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

type ToolSettlement = {
  call: PlannedCall
  effect: Pick<EffectHandle, 'effectId' | 'settle'>
  recordedResult: ToolResult
  settledDispatchPhase: 'may_have_sent' | 'responded'
  deferred: string | undefined
  cancelled: boolean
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
    settlement.recordedResult = {
      ...settlement.recordedResult,
      content: finalRetention(settlement.recordedResult.content, retention),
    }
  }
  const recordedResult = settlement.recordedResult
  return deferred
    ? [
        s.ev(
          'x/core/deferred-job',
          { jobId: deferred, toolUseId: call.toolUseId },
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
            content: toLedgerContent(
              cancelled
                ? [
                    {
                      type: 'text',
                      text:
                        policy.isDestructive || !policy.isReadOnly || policy.replay === 'never'
                          ? userStoppedMessage(call.name)
                          : `aborted: ${call.name}`,
                    },
                    ...recordedResult.content,
                  ]
                : recordedResult.content,
            ),
            ...(() => {
              const refs = recordedResult.content.flatMap((block) =>
                block.type === 'text' ? [] : [block.ref],
              )
              return refs.length
                ? {
                    artifactRefs: refs.slice(0, 64),
                    ...(refs.length > 64 ? { artifactRefsTruncated: true as const } : {}),
                  }
                : {}
            })(),
            ...(recordedResult.structured !== undefined ? { structured: recordedResult.structured } : {}),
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
  const { effect, cancelled, recordedResult } = settlement
  const write = (rows = resultRows) =>
    writeSettlement(s, settlement, attempt, failed, rows, verifierSignal, deps)
  const publication = s.d.contextArtifactApproval?.withSettlement
  const identity = s.d.log.contextIdentity
  const row = resultRows.find((event) => event.type === 'tool/result')
  if (
    !publication ||
    !row ||
    !identity ||
    s.state.session?.contextPipeline?.results !== 'typed' ||
    cancelled ||
    failed ||
    recordedResult.isError ||
    (verifierSignal.data as { verdict?: string }).verdict !== 'pass'
  )
    return write()
  row.id ??= s.d.ids.ulid()
  const scope = { session: s.key, incarnation: identity.incarnation, lane: s.lane, effectId: effect.effectId }
  const attemptState = receiptAttempt(s, settlement.call.toolUseId)
  const original = row.data as { content: ContentBlock[]; artifactRefs?: ArtifactRef[] }
  const keepInline = attemptState && (attemptState.declared || attemptState.cut)
  if (keepInline && !attemptState.cut) return write()
  if (keepInline && ((original.artifactRefs?.length ?? 0) >= 64 || original.content.length >= 256))
    return write()
  // Only the final reviewed block enters publication. Keeping the inline view independent
  // of the store also lets a partial approval disclose just its own selected bytes.
  const candidate = keepInline
    ? original.content.find((b) => b.type === 'text' && Buffer.byteLength(b.text) > 8192)
    : undefined
  if (keepInline && !candidate) return write()
  const stageRow = candidate ? { ...row, data: { content: [candidate] } } : row
  let started = false
  try {
    return await publication(scope, stageRow, async () => {
      started = true
      if (candidate && attemptState) {
        const approved = stageRow.data as typeof original
        const link = approved.content[0]
        if (
          candidate.type === 'text' &&
          link?.type === 'resource_link' &&
          approved.artifactRefs?.length &&
          (await reviewedArchive(s, effect.effectId, stageRow, candidate.text))
        ) {
          attemptState.archiveDigest = approved.artifactRefs[0]!.sha256
          row.data = {
            ...original,
            content: [...original.content, link],
            artifactRefs: [...(original.artifactRefs ?? []), ...approved.artifactRefs],
          }
        } else {
          delete attemptState.archiveDigest
          row.data = original
          attemptState.archiveFailed = true
        }
      }
      const receipt = row.data as typeof original
      return write(
        resultRows.map((event) => {
          if (event.type !== 'x/core/tool-response') return { ...event }
          const content = receipt.content.map((final, i) => {
            if (final.type === 'text') return { type: 'text' as const, text: final.text }
            const initial = recordedResult.content[i]
            if (initial && initial.type !== 'text') return initial
            const ref =
              final.type === 'resource_link' &&
              receipt.artifactRefs?.find(
                (r) => final.uri === 'artifact://' + r.sha256 && final.mimeType === r.mime,
              )
            if (!ref) throw new CoreError('E_RELATION', 'staged tool response differs from its receipt')
            return { type: 'ref' as const, ref }
          })
          const { data: _original, ...header } = event
          return s.ev(
            event.type,
            { version: 1, toolUseId: settlement.call.toolUseId, result: { ...recordedResult, content } },
            header,
          )
        }),
      )
    })
  } catch (error) {
    // A storage failure before the writer ran cannot have committed a settlement.
    if (started) throw error
    if (attemptState) attemptState.archiveFailed = true
    row.data = original
    return write()
  }
}

async function writeSettlement(
  s: SessionImpl,
  { call, effect, recordedResult, settledDispatchPhase, deferred, cancelled }: ToolSettlement,
  attempt: ExecuteAttempt,
  failed: boolean,
  resultRows: EventInput[],
  verifierSignal: EventInput,
  deps?: readonly import('@agnes/core-common/context-pipeline').AuthDep[],
) {
  const approved =
    !cancelled &&
    !failed &&
    !recordedResult.isError &&
    (verifierSignal.data as { verdict?: string }).verdict === 'pass'
  const options = await contextReceipt(s, resultRows, effect.effectId, deps, approved)
  if (settledDispatchPhase === 'may_have_sent') {
    // A workspace/Host call that threw after dispatch keeps the transport fact while preserving
    // the long-standing ordinary tool error contract. It cannot enter `responded`, whose schema
    // requires an actual response attestation, so result and settlement close atomically here.
    return s.transition(
      [...resultRows, effect.settle(effectOutcome({ failed, aborted: cancelled })), verifierSignal],
      (cur) =>
        updateCall(cur, call.toolUseId, {
          status: 'completed',
          effectId: effect.effectId,
          dispatchAttempt: attempt,
          dispatchPhase: settledDispatchPhase,
          ...(recordedResult.terminate ? { terminate: true } : {}),
        }),
      options,
    )
  } else if (deferred) {
    // A deferred response has no terminal tool/result row yet. Keep its marker, child intent and
    // parent settlement atomic so recovery never sees `responded` without either a result or a
    // durable job to poll.
    return s.transition(
      [...resultRows, effect.settle(effectOutcome({ failed, aborted: cancelled })), verifierSignal],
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
    const done = (status: 'responded' | 'completed') => (cur: OpStateObj | null) =>
      updateCall(cur, call.toolUseId, {
        status,
        effectId: effect.effectId,
        dispatchAttempt: attempt,
        dispatchPhase: 'responded',
        ...(recordedResult.terminate ? { terminate: true } : {}),
      })
    return s.transitionChain(
      [
        { events: resultRows, next: done('responded') },
        {
          events: [effect.settle(effectOutcome({ failed, aborted: cancelled })), verifierSignal],
          next: done('completed'),
        },
      ],
      options,
    )
  }
}
