import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import type { EventInput, Seq } from '@agnes/core-common/types'
import { toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { ArtifactJob } from '@agnes/core-ledger/reduce/shapes'
import type { ToolResult } from '@agnes/extension-api'
import type { ExecutionDomain, JsonValue, ResolvedToolCallPolicy } from '@agnes/protocol'
import {
  hasAuthenticToolPolicyHash,
  hasCompleteToolPolicyEnvelope,
  hasTrustedToolCallProvenance,
} from '../../registry/tool-policy.js'
import { deferredEffectId } from '../../step/deferred.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { stepVerifyInput } from '../../step/verify-input.js'
import { deferredNestedNote } from './nested-note.js'
import { afterToolResult, toolReminderRows } from './tool-gate-contract.js'
import { resultMetadata } from './tool-result-records.js'

/** Both loop APIs bind the terminal result to the recorded tool call before any plugin sees it. */
export async function judgeDeferred(
  s: SessionImpl,
  pending: { toolUseId: string; jobId: string; callSeq?: Seq },
  job: ArtifactJob,
  signal: AbortSignal,
) {
  const provenance = await deferredResultProvenance(s, pending)
  const ok = job.status === 'done' && job.ref !== undefined
  const original: ToolResult = ok
    ? { content: [{ type: 'ref', ref: job.ref! }], isError: false }
    : {
        content: [
          {
            type: 'text',
            text:
              job.error ?? (job.status === 'done' ? 'artifact job completed without a result' : job.status),
          },
        ],
        isError: true,
      }
  const call = provenance.call
  const judged = call ? await afterToolResult(s, call, original, signal) : { result: original, reminders: [] }
  signal.throwIfAborted()
  return {
    provenance,
    // Jobs own their terminal outcome. A presentation hook may replace content and structured data.
    result: {
      content: judged.result.content,
      isError: !ok,
      ...(ok && judged.result.terminate ? { terminate: true } : {}),
      ...(judged.result.structured === undefined ? {} : { structured: judged.result.structured }),
    } satisfies ToolResult,
    reminders: call ? toolReminderRows(s, call, judged.reminders) : [],
  }
}

export function terminalResultFields(result: ToolResult) {
  return {
    content: toLedgerContent(result.content),
    isError: result.isError === true,
    ...resultMetadata(result),
    ...(result.isError ? { code: 'JOB_FAILED' } : {}),
  }
}

/** Polls external artifact jobs without closing their owning step until every result is known. */
export async function runDeferred(s: SessionImpl): Promise<StepOutcome> {
  const op = s.op() as OpStateObj
  if (op.phase.kind !== 'deferred') return { phase: 'checkpoint' }
  const events: EventInput[] = []
  const remaining: typeof op.phase.jobs = []
  let resumeAfter = op.phase.resumeAfter as Extract<OpStateObj['phase'], { kind: 'checkpoint' }>
  for (const pending of op.phase.jobs) {
    const job = await s.d.runtime.artifactsPoll(pending.jobId)
    if (job.status === 'queued' || job.status === 'running') {
      remaining.push(pending)
      continue
    }
    const jobEffect = s.state.pendingEffects.get(deferredEffectId(pending.jobId, pending.toolUseId))
    if (jobEffect?.kind === 'job')
      events.push(
        s.ev('effect/settled', {
          effectId: jobEffect.effectId,
          outcome: job.status === 'done' && job.ref ? 'ok' : 'error',
        }),
      )
    events.push(s.ev('artifact/job', job, { register: 'artifact/job' }))
    const { provenance, result, reminders } = await judgeDeferred(s, pending, job, s.ac.signal)
    if (result.terminate) resumeAfter = { ...resumeAfter, continuation: 'may_finish' }
    const source = {
      trust: provenance.trust,
      ...(provenance.callSeq === undefined ? {} : { sourceEventSeqs: [provenance.callSeq] }),
    }
    const data = {
      toolUseId: pending.toolUseId,
      ...terminalResultFields(result),
      enforcement: s.d.runtime.enforcement(),
      authz: { decisionId: 'n/a' },
    }
    events.push(...reminders)
    events.push(s.ev('tool/result', data, source))
    const note = await deferredNestedNote(s, pending.toolUseId, data, provenance.trust)
    if (note) events.push(note)
  }
  s.ac.signal.throwIfAborted()
  if (remaining.length > 0) {
    if (events.length > 0)
      await s.transition(events, withPhase(op, { ...op.phase, jobs: remaining, resumeAfter }), {
        commitCheck: () => s.ac.signal.throwIfAborted(),
      })
    return { phase: 'deferred' }
  }
  const openStep = s.state.openStep.get(s.lane)
  if (openStep) {
    const verdict = await s.d.runtime.verify('step', await stepVerifyInput(s, openStep.startSeq), s.ac.signal)
    events.push(
      s.ev('verifier/signal', {
        scope: 'step',
        tier: s.preset.verifier.defaultTier,
        verdict: verdict.verdict,
        reasons: verdict.reasons,
      }),
      s.ev('step/end', { turn: openStep.turn, step: openStep.step }),
    )
  }
  s.ac.signal.throwIfAborted()
  await s.transition(events, withPhase(op, resumeAfter), {
    commitCheck: () => s.ac.signal.throwIfAborted(),
  })
  return { phase: 'checkpoint' }
}

/**
 * Deferred completion happens after the original ToolDef may have changed or disappeared. Trust
 * therefore comes only from the exact durable tool/call row. Old or repaired ledgers remain
 * readable, but an absent field, broken hash, or missing row can never upgrade external output.
 */
export async function deferredResultProvenance(
  s: SessionImpl,
  pending: {
    jobId: string
    toolUseId: string
    callSeq?: Seq
  },
): Promise<{
  trust: 'trusted' | 'untrusted'
  callSeq?: Seq
  call?: { argsSeq: Seq; name: string; toolUseId: string; args: JsonValue }
}> {
  // Independent loops may join after the original step; the durable marker still owns provenance.
  const fromSeq = Math.min(s.state.openStep.get(s.lane)?.startSeq ?? 1, pending.callSeq ?? Infinity)
  const toSeq = s.lastSeq
  let markerCallSeq: Seq | undefined
  const pages = scanPages((q) => s.d.log.scan(q), {
    fromSeq,
    toSeq,
    type: 'x/core/deferred-job',
    lane: s.lane,
  })
  for await (const markers of pages) {
    for (const marker of markers) {
      const data = marker.data as { jobId?: unknown; toolUseId?: unknown } | null
      if (data?.jobId !== pending.jobId || data.toolUseId !== pending.toolUseId) continue
      const sourceSeq = marker.sourceEventSeqs?.[0]
      if (
        markerCallSeq !== undefined ||
        marker.origin !== 'system' ||
        marker.trust !== 'trusted' ||
        marker.sourceEventSeqs?.length !== 1 ||
        sourceSeq === undefined ||
        sourceSeq < fromSeq ||
        sourceSeq > toSeq
      )
        return { trust: 'untrusted' }
      markerCallSeq = sourceSeq
    }
  }
  if (markerCallSeq === undefined || (pending.callSeq !== undefined && pending.callSeq !== markerCallSeq))
    return { trust: 'untrusted' }
  const callSeq = markerCallSeq
  const [call] = await s.d.log.scan({ fromSeq: callSeq, toSeq: callSeq, limit: 1 })
  if (!hasTrustedToolCallProvenance(call) || call?.lane !== s.lane) return { trust: 'untrusted', callSeq }
  const policy = call.data as {
    name: string
    args: JsonValue
    toolUseId?: unknown
    resolvedPolicy?: ResolvedToolCallPolicy
    policyHash?: string
    definitionFingerprint?: string
    executionDomain?: ExecutionDomain
  }
  if (
    policy.toolUseId !== pending.toolUseId ||
    !hasCompleteToolPolicyEnvelope(policy) ||
    !hasAuthenticToolPolicyHash(policy)
  )
    return { trust: 'untrusted', callSeq }
  return {
    call: { argsSeq: callSeq, name: policy.name, args: policy.args, toolUseId: pending.toolUseId },
    trust: policy.resolvedPolicy.isOpenWorld ? 'untrusted' : 'trusted',
    callSeq,
  }
}
