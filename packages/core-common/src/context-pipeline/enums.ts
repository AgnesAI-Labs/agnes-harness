import {
  DiscardReasonValues,
  ExecutionOutcomeValues,
  GateChoiceValues,
  JobStateValues,
  KeepDecisionValues,
  MissReasonValues,
  RefErrorValues,
  StageValues,
} from '@agnes/protocol/gen/context-pipeline'

export {
  DiscardReasonValues,
  ExecutionOutcomeValues,
  GateChoiceValues,
  JobStateValues,
  KeepDecisionValues,
  MissReasonValues,
  RefErrorValues,
  StageValues,
}

function member<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
}

export type DiscardReason = (typeof DiscardReasonValues)[number]
export const isDiscardReason = (value: unknown): value is DiscardReason => member(DiscardReasonValues, value)

export type JobState = (typeof JobStateValues)[number]
export const isJobState = (value: unknown): value is JobState => member(JobStateValues, value)

export type GateChoice = (typeof GateChoiceValues)[number]
export const isGateChoice = (value: unknown): value is GateChoice => member(GateChoiceValues, value)

export type MissReason = (typeof MissReasonValues)[number]
export const isMissReason = (value: unknown): value is MissReason => member(MissReasonValues, value)

export type ExecutionOutcome = (typeof ExecutionOutcomeValues)[number]
export const isExecutionOutcome = (value: unknown): value is ExecutionOutcome =>
  member(ExecutionOutcomeValues, value)

export type RefError = (typeof RefErrorValues)[number]
export const isRefError = (value: unknown): value is RefError => member(RefErrorValues, value)

export type KeepDecision = (typeof KeepDecisionValues)[number]
export const isKeepDecision = (value: unknown): value is KeepDecision => member(KeepDecisionValues, value)

export type Stage = (typeof StageValues)[number]
export const isStage = (value: unknown): value is Stage => member(StageValues, value)
