import { type OpStateObj, type ToolCallState, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput } from '@agnes/core-common/types'
import { type EffectHandle, effectOutcome } from '@agnes/core-effects/effects/effect'
import type { ExecuteAttempt } from '@agnes/core-effects/effects/execute-permits'
import { withResultHookRetention } from '@agnes/core-effects/effects/tool-dispatch'
import { finalRetention, retentionCost, toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import type { LoopEventPayloadMap, ToolResult } from '@agnes/extension-api'
import type { Actor, ArtifactRef, ContentBlock, ResolvedToolCallPolicy } from '@agnes/protocol'
import { deferredEffectId } from '../../step/deferred.js'
import type { SessionImpl } from '../../step/session.js'
import { type approveReceiptArtifacts, reviewedArchive } from './context-artifact-approval.js'
import { contextReceipt } from './context-receipt.js'
import { receiptAttempt, receiptWireCost, toolResultRecords } from './tool-result-records.js'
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
  run: () => Promise<T>,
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
  const state = receiptAttempt(s, settlement.call.toolUseId)
  const originalFailed = failed || executionFailed(s, settlement.call.toolUseId)
  const write = async (rows = resultRows, approval?: Awaited<ReturnType<typeof approveReceiptArtifacts>>) => {
    const value = await writeSettlement(
      s,
      settlement,
      attempt,
      originalFailed,
      rows,
      verifierSignal,
      deps,
      approval,
    )
    if (state) state.committed = true
    return value
  }
  const port = s.d.contextArtifactApproval?.withSettlement
  const identity = s.d.log.contextIdentity
  const row = resultRows.find((e) => e.type === 'tool/result')
  if (
    !port ||
    !identity ||
    !row ||
    !state ||
    !deps?.length ||
    cancelled ||
    originalFailed ||
    recordedResult.isError ||
    (verifierSignal.data as { verdict?: string }).verdict !== 'pass'
  )
    return write()
  row.id ??= s.d.ids.ulid()
  const scope = { session: s.key, incarnation: identity.incarnation, lane: s.lane, effectId: effect.effectId }
  const original = row.data as { content: ContentBlock[]; artifactRefs?: ArtifactRef[]; structured?: unknown }
  const before = structuredClone(recordedResult)
  const proof = state.proof ?? []
  const candidates: number[] = []
  for (const [i, b] of original.content.entries())
    if (
      b.type === 'text' &&
      b.text &&
      (Buffer.byteLength(b.text) > 8192 ||
        (state.cut && (proof.some((p) => p.block === i) || !candidates.length)))
    )
      candidates.push(i)
  if (!candidates.length) return write()
  const stageRow = { ...row, data: { content: candidates.map((i) => original.content[i]!) } }
  const visible = new Map<number, Pick<Awaited<ReturnType<typeof reviewedArchive>>, 'text' | 'bounds'>>()
  let started = false
  try {
    return await port(
      scope,
      stageRow,
      async () => {
        started = true
        const staged = stageRow.data as { content: ContentBlock[]; artifactRefs?: ArtifactRef[] }
        const final = structuredClone(before)
        const checks: (() => void)[] = []
        const evidence: Awaited<ReturnType<typeof approveReceiptArtifacts>>['evidence'] = []
        const refs = [...(original.artifactRefs ?? [])]
        const allocation = state.allocated ?? 0
        const publications: Awaited<ReturnType<typeof reviewedArchive>>[] = []
        const proven = proof.map((p) => ({ ...p }))
        let narrowed = false
        delete state.archiveDigest
        for (const [j, i] of candidates.entries()) {
          const b = original.content[i] as { type: 'text'; text: string }
          const link = staged.content[j]
          const ref =
            link?.type === 'resource_link' &&
            staged.artifactRefs?.find(
              (r) => link.uri === 'artifact://' + r.sha256 && link.mimeType === r.mime,
            )
          let selected = visible.get(i)
          if (ref && link) {
            const approved = await reviewedArchive(
              s,
              effect.effectId,
              { ...row, data: { content: [link], artifactRefs: [ref] } },
              b.text,
              deps,
            )
            checks.push(approved.check)
            publications.push(approved)
            visible.set(i, approved)
            selected = approved
          } else {
            state.archiveFailed = true
            // A hold may expire in the drain-head check after the first callback selected a range.
            selected ??=
              link?.type === 'text' && link.text === b.text
                ? { text: b.text, bounds: [0, Buffer.byteLength(b.text)] }
                : { text: '', bounds: [0, 0] }
          }
          final.content[i] = { type: 'text', text: selected.text }
          if (selected.text !== b.text) {
            narrowed = true
            const [lo, hi] = selected.bounds
            const start = Buffer.from(b.text).subarray(0, lo).toString('utf8').length
            for (const p of proven)
              if (p.block === i) {
                if (p.bytes[0] < lo || p.bytes[1] > hi) p.block = -1
                else {
                  p.start -= start
                  p.end -= start
                  p.bytes = [p.bytes[0] - lo, p.bytes[1] - lo]
                }
              }
          }
        }
        // Approval awaits may interleave sibling calls. Reserve links only after all reads finish.
        const room = Math.min(state.singleLimit ?? Infinity, allocation + state.limit())
        for (const selected of publications) {
          const ref = selected.ref
          const withLink = [...final.content, { type: 'ref' as const, ref }]
          if (refs.length < 64 && withLink.length <= 256 && retentionCost(withLink, state) <= room) {
            final.content = withLink
            refs.push(ref)
            state.archiveDigest ??= ref.sha256
            evidence.push(...selected.evidence)
          }
        }
        if (narrowed) {
          state.cut = true
          state.sourceViewComplete = false
          delete final.details
          delete final.structured
        }
        state.proof = proven.filter((p) => p.block >= 0)
        const delivered = retentionCost(final.content, state)
        state.charge(delivered - allocation)
        state.allocated = delivered
        recordedResult.content = final.content
        if (narrowed) {
          delete recordedResult.details
          delete recordedResult.structured
        }
        const { structured, ...rest } = original
        row.data = s.ev(row.type, {
          ...rest,
          ...(!narrowed && structured !== undefined ? { structured } : {}),
          content: toLedgerContent(final.content),
          ...(refs.length ? { artifactRefs: refs } : {}),
          ...(narrowed ? { partial: true } : {}),
        }).data
        const rows = resultRows.map((e) => {
          if (e.type === 'x/core/tool-response')
            return {
              ...e,
              data: s.ev(e.type, { version: 1, toolUseId: settlement.call.toolUseId, result: recordedResult })
                .data,
            }
          if (narrowed && e.type === 'user/message') {
            const d = e.data as { content: ContentBlock[] }
            return { ...e, data: { ...d, content: d.content.slice(0, 1) } }
          }
          return { ...e }
        })
        return write(rows, {
          evidence,
          check: () => {
            for (const check of checks) check()
          },
        })
      },
      candidates.map((_, i) => i),
    )
  } catch (error) {
    if (started) throw error
    state.archiveFailed = true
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
  approval?: Awaited<ReturnType<typeof approveReceiptArtifacts>>,
) {
  const approved =
    !cancelled &&
    !failed &&
    !recordedResult.isError &&
    (verifierSignal.data as { verdict?: string }).verdict === 'pass'
  if (deferred) {
    const marker = resultRows.find((e) => e.type === 'x/core/deferred-job')
    if (marker && receiptAttempt(s, call.toolUseId))
      marker.data = { ...(marker.data as object), observed: approved, parentEffectId: effect.effectId }
  }
  const options = await contextReceipt(
    s,
    resultRows,
    effect.effectId,
    deps,
    approved ? 'observation' : 'synthetic',
    approval,
  )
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
