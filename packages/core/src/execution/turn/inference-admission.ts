import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput } from '@agnes/core-common/types'
import { estimateRequestTokens } from '@agnes/extension-api/host'
import type { RequestBody as WireBody } from '@agnes/protocol'
import { releaseTreeReservation, treePermitOf } from '../../child/runtime-budget.js'
import { assemblyObservation } from '../../request/assembly-snapshot.js'
import {
  type DeriveOutput,
  headerEquals,
  type RequestHeaderData,
  requestPendingMcpCatalog,
} from '../../request/derive.js'
import { type ExperienceStamp, markExperienceCommitted } from '../../request/experience.js'
import { experienceCommitCheck } from '../../request/experience-dispatch.js'
import { committedRequestRows } from '../../request/prefix-commit.js'
import { type CalibrationOutcome, type ProviderCountAttempt, quoteBudget } from '../../step/calibrate.js'
import type { SessionImpl, StepOutcome, TurnMemory } from '../../step/session.js'
import { checkTurnAdmission } from '../../step/time-limit.js'
import { startInferenceEffect } from '../model-execution.js'
import { turnMcpBaselineEvent } from './mcp-catalog.js'
import { requestEvidenceRevision } from './tool-gate-contract.js'

export async function releaseTreeReservationOnError<T>(
  s: SessionImpl,
  owner: object,
  operation: () => T | Promise<T>,
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    await releaseTreeReservation(s, owner)
    throw error
  }
}

/** A prepared wire priced over the request cap ends the turn or asks for the overage. */
export async function preparedWireOverCap(
  s: SessionImpl,
  cap: number,
  estimate: number,
  model: string,
): Promise<StepOutcome | undefined> {
  const projected = await s.d.runtime.billingProjected({ tokensEstimate: estimate, model })
  if (projected.credits > cap) {
    if (s.turn?.hardBudgetCap !== undefined || s.preset.budget.onExceed === 'deny') {
      await s.endTurn('budget')
      return { phase: 'terminal', reason: 'budget' }
    }
    const quote = await quoteBudget(s, `prepared request estimated ${projected.credits} credits > cap ${cap}`)
    if (quote !== 'ok') return { phase: 'terminal', reason: quote.reason }
  }
  return undefined
}

/** Tokens a tree hold reserves for input. Null when paid input has no positive provider count. */
export function primaryHoldInput(
  paid: boolean,
  free: boolean,
  count: ProviderCountAttempt | undefined,
  inputTokens: number,
): number | null {
  return paid
    ? count?.kind === 'counted' && count.count.tokens > 0
      ? count.count.tokens
      : null
    : free
      ? 0
      : inputTokens
}

/** A recount over the cap ends the turn or asks for the overage; the tree hold is released either way. */
export async function settleCountDeny(
  s: SessionImpl,
  owner: object,
  cal: CalibrationOutcome,
): Promise<StepOutcome | undefined> {
  if (cal.deny) {
    const deny = cal.deny
    const counted = cal.event ? [cal.event] : []
    if (s.turn?.hardBudgetCap !== undefined || s.preset.budget.onExceed === 'deny') {
      await releaseTreeReservation(s, owner)
      await s.endTurn('budget', { error: deny, events: counted })
      return { phase: 'terminal', reason: 'budget' }
    }
    const quoted = await releaseTreeReservationOnError(s, owner, () =>
      quoteBudget(s, deny.message, { events: counted }),
    )
    if (quoted !== 'ok') {
      await releaseTreeReservation(s, owner)
      return { phase: 'terminal', reason: quoted.reason }
    }
  }
  return undefined
}

/** The provider's positive count of the admitted wire, else the request estimate. */
export function admittedInputTokens(wire: WireBody, count: ProviderCountAttempt | undefined): number {
  return count?.kind === 'counted' && count.count.tokens > 0
    ? count.count.tokens
    : estimateRequestTokens(wire)
}

/** Commit the step, the request header and the effect intent of one dispatch in one transition. */
export async function commitInferenceDispatch(
  s: SessionImpl,
  op: OpStateObj,
  t: TurnMemory,
  out: DeriveOutput,
  wire: WireBody,
  cal: CalibrationOutcome,
  stamp: ExperienceStamp | undefined,
  revision: ReturnType<typeof requestEvidenceRevision>,
  step: number,
  attempt: number,
  slot: 'primary',
) {
  const effect = startInferenceEffect(s, wire)
  // Loop sampling and request hooks may override the continuation's initial choice.
  const thinking = wire.sampling?.thinking
  const preset = s.preset.model.thinking[slot]
  const header: RequestHeaderData = out.header
  const writesHeader = !!assemblyObservation(out) || !t.lastHeader || !headerEquals(t.lastHeader, header)
  const headerEvent = writesHeader ? s.ev('request/header', header) : undefined
  const permit = treePermitOf(s, wire)
  const pre: EventInput[] = [
    ...(await turnMcpBaselineEvent(s, requestPendingMcpCatalog(out.request)).then((event) =>
      event ? [event] : [],
    )),
    s.ev('step/start', { turn: op.meta.turn, step }),
    ...(permit
      ? [
          s.ev(
            'x/core/inference-reservation',
            { effectId: effect.effectId, permitId: permit.permitId },
            { ignorable: true },
          ),
        ]
      : []),
    // Only when the deny path did not already write it: that path carries the count in its own
    // transaction, and a second copy here would record one recount as two.
    ...(cal.event && !cal.deny ? [cal.event] : []),
    ...out.notes,
    ...(thinking !== preset
      ? [s.ev('x/core/request-thinking', { slot, thinking, preset }, { ignorable: true })]
      : []),
    ...(headerEvent ? [headerEvent] : []),
    effect.intent,
  ]
  const stepIndex = pre.findIndex((row) => row.type === 'step/start')
  const headerIndex = headerEvent ? pre.indexOf(headerEvent) : -1
  const intentIndex = pre.indexOf(effect.intent)
  const freshness = experienceCommitCheck(s, stamp)
  const transitionSeqs = await s.transition(
    () => committedRequestRows(s, out, pre),
    (cur) => {
      return withPhase(
        checkTurnAdmission(s, op.meta.turn, cur),
        {
          kind: 'inference',
          gen: { status: 'effect_pending', attempt, effectId: effect.effectId, slot },
        },
        { step },
      )
    },
    {
      ...freshness,
      batchParents: headerEvent
        ? [
            [headerIndex, stepIndex],
            [intentIndex, stepIndex],
          ]
        : [[intentIndex, stepIndex]],
      commitCheck() {
        if (requestEvidenceRevision(s) !== revision)
          throw new CoreError('E_REQUEST_FROZEN', 'Model context changed')
        freshness.commitCheck()
        checkTurnAdmission(s, op.meta.turn)
      },
    },
  )
  markExperienceCommitted(s, stamp)
  // Update the in-memory dedup key only after the atomic transition committed the header. A retry
  // that derives the same request reuses that durable header; each actual dispatch still gets its
  // own provider receipt below.
  if (writesHeader) {
    t.lastHeader = header
    t.lastHeaderSeq = transitionSeqs[headerIndex] ?? null
    if (t.lastHeaderSeq !== null) s.recordEnvelopeHeader(t.lastHeaderSeq, header.envelopeNonce)
  }
  const effectIntentSeq = transitionSeqs[intentIndex]
  if (t.lastHeaderSeq === null || effectIntentSeq === undefined)
    throw new CoreError('E_RELATION', 'inference dispatch lacks durable header/effect sources')
  return { effect, header, effectIntentSeq, headerSeq: t.lastHeaderSeq }
}
