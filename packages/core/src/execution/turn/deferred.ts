import type { ResultPolicy } from '@agnes/core-common/context-pipeline'
import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import type { EventInput, Seq } from '@agnes/core-common/types'
import { boundTyped, toLedgerContent, unknownResultPolicy } from '@agnes/core-effects/effects/tool-result'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { ArtifactJob } from '@agnes/core-ledger/reduce/shapes'
import type { ToolResult } from '@agnes/extension-api'
import {
  type ExecutionDomain,
  type JsonValue,
  type ResolvedToolCallPolicy,
  validateAgainst,
} from '@agnes/protocol'
import { ResultPolicy as ResultPolicySchema } from '@agnes/protocol/gen/context-pipeline'
import {
  hasAuthenticToolPolicyHash,
  hasCompleteToolPolicyEnvelope,
  hasTrustedToolCallProvenance,
} from '../../registry/tool-policy.js'
import { freezeContextHistory } from '../../request/context-history.js'
import { deferredEffectId } from '../../step/deferred.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { stepVerifyInput } from '../../step/verify-input.js'
import { contextReceipt } from './context-receipt.js'
import { deferredNestedNote } from './nested-note.js'
import { afterToolResult, toolReminderRows } from './tool-gate-contract.js'
import { jobRetention, resultMetadata } from './tool-result-records.js'

/** Both loop APIs bind the terminal result to the recorded tool call before any plugin sees it. */
export async function judgeDeferred(
  s: SessionImpl,
  job: ArtifactJob,
  provenance: JobProvenance,
  signal: AbortSignal,
) {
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

/** Polls external artifact jobs without closing their owning step until every result is known. */
export async function runDeferred(s: SessionImpl): Promise<StepOutcome> {
  const op = s.op() as OpStateObj
  if (op.phase.kind !== 'deferred') return { phase: 'checkpoint' }
  const events: EventInput[] = []
  const remaining: typeof op.phase.jobs = []
  let resumeAfter = op.phase.resumeAfter as Extract<OpStateObj['phase'], { kind: 'checkpoint' }>
  for (const pending of op.phase.jobs) {
    const provenance = await deferredResultProvenance(s, pending)
    const job = await pollOwnedJob(s, pending.jobId, provenance)
    if (job.status === 'queued' || job.status === 'running') {
      remaining.push(pending)
      continue
    }
    const judged = await judgeDeferred(s, job, provenance, s.ac.signal)
    const finished = await deferredReceipt(s, pending, job, provenance, judged)
    if (finished.result.terminate) resumeAfter = { ...resumeAfter, continuation: 'may_finish' }
    const note = await deferredNestedNote(
      s,
      pending.toolUseId,
      { content: finished.result.content, isError: !!finished.result.isError },
      finished.trust,
    )
    if (note) finished.rows.push(note)
    if (finished.typed) {
      await s.transition(
        finished.rows,
        (cur) => {
          if (
            cur?.phase.kind !== 'deferred' ||
            !cur.phase.jobs.some((j) => j.jobId === pending.jobId && j.toolUseId === pending.toolUseId)
          )
            throw new Error('deferred job changed before settlement')
          return withPhase(cur, {
            ...cur.phase,
            jobs: cur.phase.jobs.filter(
              (j) => j.jobId !== pending.jobId || j.toolUseId !== pending.toolUseId,
            ),
            resumeAfter,
          })
        },
        {
          ...finished.options,
          commitCheck: () => {
            s.ac.signal.throwIfAborted()
            finished.options.commitCheck()
          },
        },
      )
      finished.committed()
    } else events.push(...finished.rows)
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

type PendingJob = { jobId: string; toolUseId: string; callSeq?: Seq }

export async function submittedForCall(s: SessionImpl, argsSeq: number, jobId: string, toSeq = s.lastSeq) {
  for await (const page of scanPages((q) => s.d.log.scan(q), {
    type: 'artifact/job',
    lane: s.lane,
    fromSeq: argsSeq + 1,
    toSeq,
  })) {
    if (
      page.some(
        (e) =>
          e.origin === 'system' &&
          e.trust === 'trusted' &&
          e.sourceEventSeqs?.length === 1 &&
          e.sourceEventSeqs[0] === argsSeq &&
          (e.data as ArtifactJob).jobId === jobId &&
          (e.data as ArtifactJob).status === 'queued',
      )
    )
      return true
  }
  return false
}

type JobProvenance = Awaited<ReturnType<typeof deferredResultProvenance>>

export function pollOwnedJob(s: SessionImpl, jobId: string, provenance: JobProvenance): Promise<ArtifactJob> {
  return provenance.observed
    ? s.d.runtime.artifactsPoll(jobId)
    : Promise.resolve({ jobId, status: 'failed', error: 'unverified deferred job submission' })
}

export async function deferredReceipt(
  s: SessionImpl,
  pending: PendingJob,
  job: ArtifactJob,
  provenance: JobProvenance,
  judged: Awaited<ReturnType<typeof judgeDeferred>>,
) {
  const effectId = deferredEffectId(pending.jobId, pending.toolUseId)
  const effect = s.state.pendingEffects.get(effectId)
  const typed = s.d.log.contextIdentity?.metadata.contextPipeline.results === 'typed'
  const history = typed ? await freezeContextHistory(s) : undefined
  const owned =
    provenance.observed === true &&
    job.jobId === pending.jobId &&
    effect?.kind === 'job' &&
    effect.argsSeq === provenance.callSeq &&
    effect.parentEffectId === provenance.parentEffectId &&
    effect.tool?.toolUseId === pending.toolUseId
  const ok = owned && job.status === 'done' && !!job.ref
  const result: ToolResult = owned
    ? { ...judged.result }
    : { content: [{ type: 'text', text: 'unverified deferred job submission' }], isError: true }
  const a = typed
    ? jobRetention(
        s,
        pending.toolUseId,
        provenance.policy ?? unknownResultPolicy,
        provenance.sourceKey ?? effectId,
        provenance.trust === 'untrusted',
      )
    : undefined
  if (a) result.content = await boundTyped(result.content, a)
  const rows = [
    ...(owned ? [...judged.reminders, s.ev('artifact/job', job, { register: 'artifact/job' })] : []),
    s.ev(
      'tool/result',
      {
        toolUseId: pending.toolUseId,
        content: toLedgerContent(result.content),
        isError: !ok,
        ...resultMetadata(result),
        ...(a?.allocated === undefined ? {} : { deliveredBytes: a.allocated }),
        ...(!ok ? { code: 'JOB_FAILED' } : {}),
        ...(a?.cut ? { partial: true } : {}),
        enforcement: s.d.runtime.enforcement(),
        authz: { decisionId: 'n/a' },
      },
      { trust: provenance.trust, ...(provenance.callSeq ? { sourceEventSeqs: [provenance.callSeq] } : {}) },
    ),
  ]
  if (effect?.kind === 'job') rows.push(s.ev('effect/settled', { effectId, outcome: ok ? 'ok' : 'error' }))
  const options = await contextReceipt(
    s,
    rows,
    effectId,
    history?.deps,
    typed && ok ? 'observation' : 'synthetic',
  )
  const check = options.commitCheck
  return {
    rows,
    result,
    trust: provenance.trust,
    typed,
    options: {
      ...options,
      commitCheck: () => {
        history?.check()
        check?.()
      },
    },
    committed: () => {
      if (a) a.committed = true
    },
  }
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
  policy?: ResultPolicy
  sourceKey?: string
  observed?: boolean
  parentEffectId?: string
}> {
  // Independent loops may join after the original step; the durable marker still owns provenance.
  const fromSeq = Math.min(s.state.openStep.get(s.lane)?.startSeq ?? 1, pending.callSeq ?? Infinity)
  const toSeq = s.lastSeq
  let markerCallSeq: Seq | undefined
  let markerSeq: Seq | undefined
  let binding: {
    resultPolicy?: ResultPolicy
    sourceKey?: string
    observed?: boolean
    parentEffectId?: string
  } = {}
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
      markerSeq = marker.seq
      markerCallSeq = sourceSeq
      binding = data as typeof binding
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
  const declared = binding.resultPolicy && validateAgainst(ResultPolicySchema, binding.resultPolicy).ok
  let observed = false
  let parentEffectId = binding.parentEffectId
  if (binding.observed !== false && markerSeq) {
    const [child, parent, verifier] = await s.d.log.scan({
      fromSeq: markerSeq + 1,
      toSeq: markerSeq + 3,
      lane: s.lane,
      limit: 3,
    })
    const intent = child?.data as
      | { effectId?: string; parentEffectId?: string; kind?: string; argsSeq?: number }
      | undefined
    const outcome = parent?.data as { effectId?: string; outcome?: string } | undefined
    const signal = verifier?.data as { scope?: string; toolUseId?: string; verdict?: string } | undefined
    // Early markers lack the copied parent ID. Recover it only through the original child,
    // the exact call-owned submission and the adjacent successful parent settlement.
    parentEffectId ??= intent?.parentEffectId
    const submitted = await submittedForCall(s, callSeq, pending.jobId, markerSeq - 1)
    observed =
      submitted &&
      child?.type === 'effect/intent' &&
      child.origin === 'system' &&
      child.trust === 'trusted' &&
      intent?.effectId === deferredEffectId(pending.jobId, pending.toolUseId) &&
      typeof parentEffectId === 'string' &&
      intent.parentEffectId === parentEffectId &&
      intent.kind === 'job' &&
      intent.argsSeq === callSeq &&
      parent?.type === 'effect/settled' &&
      parent.origin === 'system' &&
      parent.trust === 'trusted' &&
      outcome?.effectId === parentEffectId &&
      outcome.outcome === 'ok' &&
      verifier?.type === 'verifier/signal' &&
      verifier.origin === 'system' &&
      verifier.trust === 'trusted' &&
      signal?.scope === 'tool' &&
      signal.toolUseId === pending.toolUseId &&
      signal.verdict === 'pass'
  }
  return {
    call: { argsSeq: callSeq, name: policy.name, args: policy.args, toolUseId: pending.toolUseId },
    trust: policy.resolvedPolicy.isOpenWorld ? 'untrusted' : 'trusted',
    ...(declared && binding.resultPolicy ? { policy: binding.resultPolicy } : {}),
    ...(typeof binding.sourceKey === 'string' ? { sourceKey: binding.sourceKey } : {}),
    ...(parentEffectId ? { parentEffectId } : {}),
    observed,
    callSeq,
  }
}
