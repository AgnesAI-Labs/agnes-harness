import { PREFIX_OPTION } from '@agnes/core-common/command-table/prefix'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { newOpState, type OpStateObj, type ToolCallState } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import { userWordsNote } from '@agnes/core-effects/effects/approval-answer'
import { isNestedCall } from '@agnes/core-ledger'
import { scanAll, scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { DecisionSnapshot } from '@agnes/extension-api'
import {
  type Actor,
  type DecisionCommandReceipt,
  inspectJsonData,
  type ToolCall,
  type TurnStart,
} from '@agnes/protocol'
import {
  hasAuthenticToolPolicyHash,
  hasCompleteToolPolicyEnvelope,
  hasTrustedToolCallProvenance,
  toolPolicyBindingProblem,
} from '../../registry/tool-policy.js'
import type { RegisteredTool } from '../../registry/tools.js'
import { approvalBindingHash, approvalScopesForCall } from '../../step/approval-grants.js'
import { coreToolPermission } from '../../step/decision-authority.js'
import {
  type AnsweredDecisionRef,
  failDecision,
  type ToolDecisionAnswer,
} from '../../step/decision-evidence.js'
import { inspectToolDecisionAnswer } from '../../step/decisions.js'
import { domainDecisionEvents, domainDecisionSource } from '../../step/domain-decision.js'
import type { SessionImpl } from '../../step/session.js'
import { nestedOutcomeNote, nestedParentName } from './nested-note.js'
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
    const parked = await readParkedCall(s, call, toolUseId, s.lastSeq)
    if (!parked) return 'blocked'
    await openContinuation(s, await prepareContinuation(s, parked, snapshot))
    await s.rehydrateTurn(s.op() as OpStateObj)
    return 'opened'
  }
  return false
}

type ParkedCallIndex = NonNullable<ReturnType<SessionImpl['state']['toolCalls']['get']>>

async function readParkedCall(s: SessionImpl, call: ParkedCallIndex, toolUseId: string, through: Seq) {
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
    toSeq: Math.min(call.seq, through),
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
  return { call, original, turnStart, step, assistant, persistedPolicy }
}

type ParkedCall = NonNullable<Awaited<ReturnType<typeof readParkedCall>>>

type ParkedAnswerClaim = {
  ref: AnsweredDecisionRef
  receipt: DecisionCommandReceipt
  actor: Actor
  signal: AbortSignal
}

function checkParkedSelection(s: SessionImpl, head: Seq, ref: AnsweredDecisionRef) {
  if (s.isRunning || s.op() || s.state.openTurn.has(s.lane))
    throw new CoreError('E_LANE_BUSY', 'continuation lane occupied')
  if (s.lastSeq !== head || !s.d.ui.complete || s.d.ui.upto !== head) failDecision('PARKED_EVIDENCE_CHANGED')
  // A patch at the live head uses the UI's own metadata without invoking fills or child readers.
  const selected = s.d.ui.journalPatch(head)?.opState?.parked?.decisionRef
  if (selected?.id !== ref.id || selected.sessionId !== ref.sessionId || selected.revision !== ref.revision)
    failDecision('PARKED_SELECTION_CHANGED')
}

/** Core-internal admission. The SessionImpl and actor come from the trusted caller. */
export async function openAnsweredParkedCall(
  s: SessionImpl,
  { ref, receipt, actor, signal }: ParkedAnswerClaim,
): Promise<Seq> {
  signal.throwIfAborted()
  const claim = structuredClone({ ref, receipt, actor })
  const abortRevision = s.contextAbortRevision
  const runSignal = s.ac.signal
  const checkActivity = () => {
    signal.throwIfAborted()
    runSignal.throwIfAborted()
    if (s.closingOrClosed) throw new CoreError('E_CLOSED', 'session closed')
    if (s.contextAbortRevision !== abortRevision) failDecision('STOPPED')
  }
  checkActivity()
  await s.d.log.fullVerified()
  checkActivity()
  const head = s.lastSeq
  checkParkedSelection(s, head, claim.ref)
  const selected = s.state.registers.decisionStates.get(claim.ref.id)?.value
  if (!selected) failDecision('NOT_FOUND')
  if (
    !coreToolPermission(selected.request.category === 'permission', selected.request, selected.request.spec)
  )
    failDecision('NOT_TOOL_PERMISSION')
  const toolUseId = selected.request.operationId
  const call = s.state.toolCalls.get(toolUseId)
  if (!call || call.lane !== s.lane) failDecision('CALL_MISSING')
  if (await s.controls.paused())
    throw new CoreError('E_LANE_BUSY', 'Session is paused', { reason: 'CONTROL_PAUSED' })
  const parked = await readParkedCall(s, call, toolUseId, head)
  if (!parked) failDecision('PARKED_POLICY_UNPROVEN')
  const registration = s.currentTools().resolve(parked.original.name)
  const source = toolDecisionSource(s, { ...parked.original, ...parked.persistedPolicy }, true)
  const readAnswer = () => {
    checkActivity()
    checkParkedSelection(s, head, claim.ref)
    if (s.ac.signal !== runSignal) failDecision('PARKED_EVIDENCE_CHANGED')
    const answer = inspectToolDecisionAnswer(s.decisions, claim.ref, claim.receipt, claim.actor, source)
    if (s.currentTools().resolve(parked.original.name) !== registration) failDecision('SOURCE_CHANGED')
    return answer
  }
  const answer = readAnswer()
  checkToolSubject(s, parked, answer, registration)
  await proveOriginalPark(s, parked, answer, head, signal)
  const prepared = await prepareContinuation(s, parked, answer)
  // The async ledger evidence (including pause state) was read against head. At the writer gate
  // and again at storage handoff, its cut must still be current and the live authority valid.
  const [start] = await openContinuation(s, prepared, readAnswer)
  return start as Seq
}

type ToolDecisionSubject = {
  call?: ToolCall & { argsSeq?: Seq }
  source?: { owner?: string; sourcePackage?: string; packageVersion?: string }
  turn?: number
  step?: number
  scope?: string
  bindingHash?: string
  policyVersion?: string
  approval?: { subjectRevision?: string }
} | null

function checkToolSubject(
  s: SessionImpl,
  parked: ParkedCall,
  answer: ToolDecisionAnswer,
  def: RegisteredTool | undefined,
) {
  const { call, original, persistedPolicy } = parked
  const subject = answer.request.spec.subject as ToolDecisionSubject
  const scope = subject?.scope
  const binding = subject?.call
  const args = inspectJsonData(original.args, 96000).ok
    ? original.args
    : { contentRef: { sessionId: s.key, seq: call.seq, hash: sha256Hex(canonicalJson(original.args)) } }
  if (
    !binding ||
    binding.argsSeq !== call.seq ||
    binding.name !== original.name ||
    binding.ordinal !== original.ordinal ||
    canonicalJson(binding.args) !== canonicalJson(args) ||
    subject.turn !== call.turn ||
    subject.step !== call.step ||
    toolPolicyBindingProblem(binding, persistedPolicy) ||
    subject.policyVersion !== persistedPolicy.resolvedPolicy.policyVersion ||
    !scope ||
    !approvalScopesForCall(original.name, persistedPolicy.resolvedPolicy.approvalScopes).includes(scope) ||
    subject.bindingHash !==
      approvalBindingHash({
        sessionKey: s.key,
        stepId: `${call.turn}/${call.step}`,
        toolUseId: original.toolUseId,
        args: original.args,
        policyHash: persistedPolicy.policyHash,
        scope,
        ...(subject.approval?.subjectRevision ? { subjectRevision: subject.approval.subjectRevision } : {}),
      })
  )
    failDecision('SUBJECT_CHANGED')
  if (
    !['allowed-once', 'allowed-session', 'allowed-permanent', PREFIX_OPTION, 'rejected'].includes(
      answer.result.response.option,
    )
  )
    failDecision('UNOFFERED_ANSWER')
  const source = subject.source
  if (
    !def ||
    def.executionDomain !== persistedPolicy.executionDomain ||
    source?.owner !== def.source.source ||
    source.sourcePackage !== (def.packageIdentity ?? def.source.source) ||
    source.packageVersion !== (def.packageVersion ?? 'unversioned')
  )
    failDecision('SOURCE_CHANGED')
  if (
    [...s.state.registers.decisionStates.values()].some(
      ({ value }) =>
        value.handle.id !== answer.handle.id &&
        value.request.lane === s.lane &&
        value.request.owner === TOOL_DECISION_OWNER &&
        value.request.sourcePackage === '@agnes/core' &&
        value.request.operationId === original.toolUseId &&
        (value.request.spec.subject as { scope?: string } | null)?.scope === scope,
    )
  )
    failDecision('PARKED_CALL_AMBIGUOUS')
}

async function proveOriginalPark(
  s: SessionImpl,
  { call, original, step, turnStart }: ParkedCall,
  answer: DecisionSnapshot,
  head: Seq,
  signal: AbortSignal,
) {
  const lane = s.lane
  const [end] = await s.d.log.scan({ type: 'turn/end', lane, fromSeq: call.seq + 1, toSeq: head, limit: 1 })
  const [stepEnd] = await s.d.log.scan({
    type: 'step/end',
    lane,
    fromSeq: call.seq + 1,
    toSeq: head,
    limit: 1,
  })
  const trusted = (row: { origin?: string; trust?: string } | undefined) =>
    row?.origin === 'system' && row.trust === 'trusted'
  if (
    !trusted(turnStart) ||
    !trusted(step) ||
    !step.sourceEventSeqs?.includes(turnStart.seq) ||
    !end ||
    !trusted(end) ||
    !end.sourceEventSeqs?.includes(turnStart.seq) ||
    (end.data as { reason?: string }).reason !== 'parked' ||
    !stepEnd ||
    !trusted(stepEnd) ||
    stepEnd.seq >= end.seq
  )
    failDecision('PARK_UNPROVEN')
  const at = { turn: call.turn, step: call.step }
  if (canonicalJson(stepEnd.data) !== canonicalJson(at)) failDecision('PARK_UNPROVEN')

  let requested: Seq | undefined
  let delivery: Seq | undefined
  const { id } = answer.handle
  const toolUseId = original.toolUseId
  for await (const rows of scanPages((q) => s.d.log.scan(q), {
    lane,
    toSeq: head,
    type: [
      'tool/call',
      'tool/result',
      'effect/intent',
      'turn/start',
      'decision/state',
      'x/core/decision-delivery',
    ],
  })) {
    signal.throwIfAborted()
    for (const row of rows) {
      const data = row.data as {
        toolUseId?: string
        tool?: { toolUseId?: string }
        handle?: DecisionSnapshot['handle']
        continues?: TurnStart['continues']
      } | null
      if (!data) continue
      if (row.type === 'tool/call' && data.toolUseId === toolUseId && row.seq !== call.seq)
        failDecision('PARKED_CALL_AMBIGUOUS')
      if (row.type === 'tool/result' && data.toolUseId === toolUseId) failDecision('PARKED_CALL_FINISHED')
      if (row.type === 'effect/intent' && data.tool?.toolUseId === toolUseId)
        failDecision('PARKED_CALL_DISPATCHED')
      if (
        row.type === 'turn/start' &&
        (data.continues?.toolUseId === toolUseId || data.continues?.requestId === id)
      )
        failDecision('PARKED_CALL_ALREADY_OPENED')
      if (
        data.handle?.id !== id ||
        data.handle.sessionId !== answer.handle.sessionId ||
        row.seq <= call.seq ||
        row.seq >= stepEnd.seq ||
        !trusted(row)
      )
        continue
      if (row.type === 'decision/state') {
        const value = row.data as DecisionSnapshot
        if (
          value.revision === 1 &&
          !value.result &&
          canonicalJson(value.request) === canonicalJson(answer.request)
        )
          requested = row.seq
      }
      if (row.type === 'x/core/decision-delivery') {
        if (delivery !== undefined) failDecision('PARKED_CALL_AMBIGUOUS')
        delivery = row.seq
      }
    }
  }
  if (requested === undefined || delivery === undefined || requested >= delivery)
    failDecision('PARK_UNPROVEN')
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

function openContinuation(s: SessionImpl, prepared: Continuation, check?: () => void): Promise<Seq[]> {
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
      check?.()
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
    { batchParents: [[1, 0]], ...(check ? { commitCheck: check } : {}) },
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
