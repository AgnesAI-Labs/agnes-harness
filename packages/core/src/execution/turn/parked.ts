import { newOpState, type OpStateObj, type ToolCallState } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import { userWordsNote } from '@agnes/core-effects/effects/approval-answer'
import { isNestedCall } from '@agnes/core-ledger'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { DecisionSnapshot } from '@agnes/extension-api'
import type { ToolCall, TurnStart } from '@agnes/protocol'
import {
  hasAuthenticToolPolicyHash,
  hasCompleteToolPolicyEnvelope,
  hasTrustedToolCallProvenance,
} from '../../registry/tool-policy.js'
import { failDecision } from '../../step/decision-evidence.js'
import { domainDecisionEvents, domainDecisionSource } from '../../step/domain-decision.js'
import type { SessionImpl } from '../../step/session.js'
import { nestedOutcomeNote, nestedParentName } from './nested-note.js'
import { assertRetiredApprovalContinuation } from './retired-approval-continuation.js'
import { TOOL_DECISION_OWNER, toolDecisionSource } from './tool-decision.js'

export async function approvalContinuation(
  s: SessionImpl,
): Promise<{ requestId: string; toolUseId: string } | undefined> {
  const op = s.op()
  if (!op) return undefined
  const start = (
    await s.d.log.scan({ fromSeq: op.meta.triggerSeq, toSeq: op.meta.triggerSeq, lane: s.lane })
  )[0]
  const data = start?.data as
    | { trigger?: string; continues?: { requestId?: string; toolUseId?: string } }
    | undefined
  const requestId = data?.continues?.requestId
  const toolUseId = data?.continues?.toolUseId
  return start?.type === 'turn/start' &&
    data?.trigger === 'approval-resume' &&
    typeof requestId === 'string' &&
    typeof toolUseId === 'string'
    ? { requestId, toolUseId }
    : undefined
}

/**
 * The rows a continuation the user rejected, or whose approval expired, opens with: the call's
 * `APPROVAL_REJECTED` result and, for a nested call, its `[nested result]` note. No running code waits
 * on a nested call's refusal any more; the note is how the model hears of it.
 */
async function refusedRows(
  s: SessionImpl,
  original: { name: string; depth?: number; parentEffectId?: string },
  toolUseId: string,
  callSeq: Seq,
  rejected: boolean,
  userWords?: unknown,
): Promise<EventInput[]> {
  const result = s.ev(
    'tool/result',
    {
      toolUseId,
      content: [
        {
          type: 'text',
          text: rejected
            ? `the user rejected this action; do not retry the same call without asking${userWordsNote(userWords)}`
            : 'approval unavailable: deadline',
        },
      ],
      isError: true,
      code: 'APPROVAL_REJECTED',
      enforcement: s.d.runtime.enforcement(),
      authz: { decisionId: 'n/a' },
    },
    { sourceEventSeqs: [callSeq] },
  )
  if (!isNestedCall(original)) return [result]
  const parent = await nestedParentName(s, original.parentEffectId)
  return [
    result,
    nestedOutcomeNote(s, { name: original.name, parent, outcome: rejected ? 'rejected' : 'deadline' }),
  ]
}

/** Opens the single-call continuation. Multi-call batch policy remains explicitly pending. */
export async function continueParked(s: SessionImpl): Promise<'opened' | 'waiting' | 'blocked' | false> {
  if (s.op()) return false
  for (const { value } of s.state.registers.decisionStates.values()) {
    if (
      !['core/unknown-outcome', 'core/budget'].includes(value.request.owner) ||
      value.request.lane !== s.lane ||
      value.request.sourcePackage !== '@agnes/core' ||
      value.consumption
    )
      continue
    if (value.request.requestedBy.id !== s.d.actor.id || value.request.requestedBy.org !== s.d.actor.org)
      continue
    const snapshot = await s.decisions.get(value.handle)
    if (!snapshot.result && !snapshot.invalidation) continue
    // The turn parked on "did it happen?" and the answer came afterwards: reopen that turn with the
    // answer, so the model carries on from it instead of waiting for the next user message.
    if (value.request.owner === 'core/unknown-outcome' && snapshot.result?.reason === 'answered')
      if (!snapshot.invalidation) return reopenAfterReconciliation(s, snapshot)
    if (snapshot.result?.reason === 'answered' && !snapshot.invalidation)
      await s.locked(async () => {
        await s.d.log.append([
          ...s.decisions.consumptionEvents(
            [snapshot.handle],
            domainDecisionSource(s, snapshot.request.spec.purpose, snapshot.request.operationId),
            null,
          ),
          s.ev(
            'x/core/decision-checkpoint',
            { handle: snapshot.handle, operationId: snapshot.request.operationId },
            { ignorable: true },
          ),
        ])
      })
  }
  for (const { value } of s.state.registers.decisionStates.values()) {
    if (
      value.request.owner !== TOOL_DECISION_OWNER ||
      value.request.sourcePackage !== '@agnes/core' ||
      value.request.lane !== s.lane ||
      value.consumption
    )
      continue
    const toolUseId = value.request.operationId
    const call = s.state.toolCalls.get(toolUseId)
    if (!call || call.lane !== s.lane) throw new CoreError('E_RELATION', 'DECISION_CALL_MISSING')
    if (
      (
        await scanAll((query) => s.d.log.scan(query), {
          type: 'tool/result',
          lane: s.lane,
          fromSeq: call.seq,
          toSeq: s.lastSeq,
        })
      ).some((row) => (row.data as { toolUseId?: string }).toolUseId === toolUseId)
    )
      continue
    if (value.request.requestedBy.id !== s.d.actor.id || value.request.requestedBy.org !== s.d.actor.org)
      return 'waiting'
    const snapshot = await s.decisions.get(value.handle)
    if (
      !snapshot.result &&
      !snapshot.invalidation &&
      ((s.latest('inbox') as { items?: unknown[] } | undefined)?.items?.length ?? 0) > 0
    )
      return false
    const parked = await readParkedCall(s, call, toolUseId)
    if (!parked) return 'blocked'
    await openContinuation(s, await prepareContinuation(s, parked, snapshot))
    await s.rehydrateTurn(s.op() as OpStateObj)
    return 'opened'
  }
  return false
}

type ParkedCallIndex = NonNullable<ReturnType<SessionImpl['state']['toolCalls']['get']>>

async function readParkedTurnStart(s: SessionImpl, call: ParkedCallIndex) {
  const turnStart = (
    await s.d.log.scan({
      fromSeq: 1,
      toSeq: call.seq,
      lane: s.lane,
      type: 'turn/start',
      order: 'desc',
      limit: 1,
    })
  )[0]
  if (!turnStart || (turnStart.data as { turn: number }).turn !== call.turn)
    throw new CoreError('E_RELATION', 'parked turn missing')
  return turnStart
}

async function readParkedCall(s: SessionImpl, call: ParkedCallIndex, toolUseId: string) {
  const turnStart = await readParkedTurnStart(s, call)
  const step = (
    await s.d.log.scan({
      fromSeq: turnStart.seq,
      toSeq: call.seq,
      lane: s.lane,
      type: 'step/start',
      order: 'desc',
      limit: 1,
    })
  )[0]
  if (!step || (step.data as { step: number }).step !== call.step)
    throw new CoreError('E_RELATION', 'parked step missing')
  const [row] = await s.d.log.scan({
    fromSeq: call.seq,
    toSeq: call.seq,
    lane: s.lane,
    type: 'tool/call',
  })
  if (!row || row.seq !== call.seq || (row.data as ToolCall).toolUseId !== toolUseId)
    throw new CoreError('E_RELATION', 'parked call mismatch')
  if (!hasTrustedToolCallProvenance(row)) return undefined
  const original = row.data as ToolCall
  // Older open calls do not have enough durable policy to resume safely. Reclassifying them with
  // today's extension code would silently change the approval/replay decision the original turn
  // made, so leave the continuation blocked for operator recovery.
  if (!hasCompleteToolPolicyEnvelope(original) || !hasAuthenticToolPolicyHash(original)) return undefined
  const persistedPolicy = {
    resolvedPolicy: original.resolvedPolicy,
    executionDomain: original.executionDomain,
    definitionFingerprint: original.definitionFingerprint,
    policyHash: original.policyHash,
  }
  const assistant = (
    await s.d.log.scan({
      // Low-level drivers may schedule the model and tools in separate execution steps.
      fromSeq: turnStart.seq,
      toSeq: call.seq,
      lane: s.lane,
      type: 'assistant/message',
      order: 'desc',
      limit: 1,
    })
  )[0]
  return { call, original, turnStart, assistant, persistedPolicy }
}

type ParkedCall = NonNullable<Awaited<ReturnType<typeof readParkedCall>>>

/** Validate the ordinary lineage and refuse any matching retired continuation before recovery. */
export async function assertParkedRecoveryCompatible(s: SessionImpl): Promise<void> {
  const open = s.state.openTurn.get(s.lane)
  if (open?.trigger !== 'approval-resume') return
  const op = s.op()
  const seq = open.startSeq
  if (!op || op.meta.lane !== s.lane || op.meta.triggerSeq !== seq || open.turn !== op.meta.turn)
    failDecision('PARKED_START_INVALID')
  const [start] = await s.d.log.scan({ type: 'turn/start', lane: s.lane, fromSeq: seq, toSeq: seq })
  const data = start?.data as TurnStart | undefined
  if (!start || data?.trigger !== 'approval-resume' || data.turn !== open.turn)
    failDecision('PARKED_START_INVALID')

  const sources = start.sourceEventSeqs ?? []
  const continuation = data.continues
  const requestId = continuation?.requestId
  const request = requestId ? s.state.registers.decisionStates.get(requestId)?.value.request : undefined
  // Historical starts can predate lineage entirely. Reconciliation, for example, names its call only.
  if (
    sources.length === 0 ||
    (sources.length === 1 && request?.owner !== TOOL_DECISION_OWNER) ||
    (sources.length >= 2 && request && request.owner !== TOOL_DECISION_OWNER)
  )
    return

  const [turnSeq, callSeq, answerSeq] = sources
  const toolUseId = continuation?.toolUseId
  const call = toolUseId ? s.state.toolCalls.get(toolUseId) : undefined
  if (
    !continuation ||
    !toolUseId ||
    !requestId ||
    !call ||
    call.lane !== s.lane ||
    call.turn !== continuation.turn ||
    call.step !== continuation.step ||
    turnSeq === undefined ||
    turnSeq >= call.seq ||
    callSeq !== call.seq ||
    callSeq >= seq
  )
    failDecision('PARKED_SOURCES_INVALID')
  const originalTurn = await readParkedTurnStart(s, call)
  if (originalTurn.seq !== turnSeq) failDecision('PARKED_SOURCES_INVALID')
  if (sources.length === 3 && answerSeq !== undefined)
    await assertRetiredApprovalContinuation(s, start, originalTurn, continuation, callSeq, answerSeq)
}

async function prepareContinuation(s: SessionImpl, parked: ParkedCall, snapshot: DecisionSnapshot) {
  const { call, original, turnStart, assistant, persistedPolicy } = parked
  const toolUseId = snapshot.request.operationId
  // Deferred and independent Loops can call tools before their first model reply.
  const assistantSeq = assistant?.seq ?? turnStart.seq
  const allowed =
    !snapshot.invalidation &&
    (!snapshot.result ||
      (snapshot.result.reason === 'answered' && snapshot.result.response.option.startsWith('allow')))
  const callState = {
    ordinal: original.ordinal,
    toolUseId,
    name: original.name,
    argsSeq: call.seq,
    replay: persistedPolicy.resolvedPolicy.replay,
    ...(original.depth !== undefined ? { depth: original.depth } : {}),
    ...(original.parentEffectId !== undefined ? { parentEffectId: original.parentEffectId } : {}),
    ...persistedPolicy,
  }
  const continuedCall: ToolCallState = allowed
    ? { ...callState, status: 'planned' }
    : { ...callState, status: 'completed' }
  const refusal = allowed
    ? []
    : await refusedRows(
        s,
        original,
        toolUseId,
        call.seq,
        snapshot.result?.reason === 'answered',
        snapshot.result?.reason === 'answered' ? snapshot.result.response.value : undefined,
      )
  return {
    call,
    turnStart,
    assistant,
    assistantSeq,
    continuedCall,
    snapshot,
    refusal,
    allowed,
    persistedPolicy,
  }
}

type Continuation = Awaited<ReturnType<typeof prepareContinuation>>

function openContinuation(s: SessionImpl, prepared: Continuation): Promise<Seq[]> {
  const {
    call,
    turnStart,
    assistant,
    assistantSeq,
    continuedCall,
    snapshot,
    refusal,
    allowed,
    persistedPolicy,
  } = prepared
  const { toolUseId, name } = continuedCall
  const requestId = snapshot.handle.id
  let turn: number
  return s.transition(
    () => {
      turn = s.lastTurnNumber() + 1
      const events = [
        s.ev(
          'turn/start',
          {
            turn,
            trigger: 'approval-resume',
            continues: { turn: call.turn, step: call.step, toolUseId, requestId },
          },
          { sourceEventSeqs: [turnStart.seq, call.seq] },
        ),
        s.ev('step/start', { turn, step: 1 }),
        ...refusal,
      ]
      // An allowance is consumed at the tool's effect intent. A refusal settles here.
      if (snapshot.result?.reason === 'answered' && !allowed)
        events.push(
          ...domainDecisionEvents(
            s,
            snapshot,
            toolDecisionSource(s, {
              name,
              toolUseId,
              definitionFingerprint: persistedPolicy.definitionFingerprint,
            }),
          ),
        )
      return events
    },
    (cur, seq) => {
      if (cur) throw new CoreError('E_LANE_BUSY', 'continuation lane occupied')
      const op = newOpState(
        {
          turn,
          lane: s.lane,
          acceptedAt: new Date(s.d.clock()).toISOString(),
          triggerSeq: seq,
          presetName: s.preset.name,
          profileHash: s.d.resolvedProfileHash,
          depthLimit: s.preset.depthLimit,
        },
        seq,
      )
      return {
        ...op,
        step: 1,
        latestAssistantSeq: assistant?.seq ?? null,
        phase: {
          kind: 'tools',
          batch: {
            assistantSeq,
            calls: [continuedCall],
          },
        },
      }
    },
    { batchParents: [[1, 0]] },
  )
}

/**
 * Opens the continuation of a turn that parked on an unknown-outcome question once it is answered.
 * The start, the consumption and the note naming the answer commit together, so a restart either
 * sees the question still answered-and-open (and reopens here) or the continuation already running.
 * The never-replay call itself is not run again: its unknown result stays, and the note tells the
 * model which way the person settled it.
 */
async function reopenAfterReconciliation(s: SessionImpl, snapshot: DecisionSnapshot): Promise<'opened'> {
  const toolUseId = snapshot.request.operationId
  const call = s.state.toolCalls.get(toolUseId)
  if (!call || call.lane !== s.lane) throw new CoreError('E_RELATION', 'DECISION_CALL_MISSING')
  const name = (snapshot.request.spec.subject as { name?: unknown }).name
  const tool = typeof name === 'string' ? name : 'the call'
  const happened =
    snapshot.result?.reason === 'answered' && snapshot.result.response.option.startsWith('allow')
  const turn = s.lastTurnNumber() + 1
  await s.transition(
    () => [
      s.ev(
        'turn/start',
        {
          turn,
          trigger: 'approval-resume',
          continues: { turn: call.turn, step: call.step, toolUseId, requestId: snapshot.handle.id },
        },
        { sourceEventSeqs: [call.seq] },
      ),
      ...domainDecisionEvents(s, snapshot, domainDecisionSource(s, 'unknown-outcome', toolUseId)),
      s.ev('user/message', {
        content: [
          {
            type: 'text',
            text: happened
              ? `The outcome of ${tool} was unknown. The user confirmed that ${tool} happened; do not run it again.`
              : `The outcome of ${tool} was unknown. The user confirmed that ${tool} did not happen; check the current state before trying again.`,
          },
        ],
        kind: 'runtime_context',
      }),
    ],
    (cur, seq) => {
      if (cur) throw new CoreError('E_LANE_BUSY', 'continuation lane occupied')
      return newOpState(
        {
          turn,
          lane: s.lane,
          acceptedAt: new Date(s.d.clock()).toISOString(),
          triggerSeq: seq,
          presetName: s.preset.name,
          profileHash: s.d.resolvedProfileHash,
          depthLimit: s.preset.depthLimit,
        },
        seq,
      )
    },
  )
  await s.rehydrateTurn(s.op() as OpStateObj)
  return 'opened'
}
