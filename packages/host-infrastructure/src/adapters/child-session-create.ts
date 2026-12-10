import type { StatementSync } from 'node:sqlite'
import type {
  CancelledChildFact,
  ChildTaskRecord,
  CreateDelegatedChildInput,
  DeferredChildFact,
} from '@agnes/core'

export const CHILD_CONTROL_FORMAT = 4

export function parseTask(row: Record<string, unknown>, unboundedFloorMicro?: bigint): ChildTaskRecord {
  const deferredFact = row.deferred_fact
    ? (JSON.parse(String(row.deferred_fact)) as DeferredChildFact)
    : undefined
  const cancelledFact = row.cancelled_fact
    ? (JSON.parse(String(row.cancelled_fact)) as CancelledChildFact)
    : undefined
  return {
    childKey: String(row.child_key),
    creationId: String(row.creation_id),
    attemptId: String(row.attempt_id),
    creationPhase: row.creation_phase as ChildTaskRecord['creationPhase'],
    creationRevision: Number(row.creation_revision),
    attemptStartedAt: Number(row.attempt_started_at),
    ...(deferredFact ? { deferredFact } : {}),
    ...(cancelledFact ? { cancelledFact } : {}),
    parentKey: String(row.parent_key),
    rootTaskId: String(row.root_task_id),
    runtimeOwnerSessionKey: String(row.runtime_owner),
    kind: row.kind as ChildTaskRecord['kind'],
    generationDepth: Number(row.generation_depth),
    generationLimit: Number(row.generation_limit),
    boundarySeq: Number(row.boundary_seq ?? 0),
    ...(row.parent_seq == null ? {} : { admissionSeq: Number(row.parent_seq) }),
    inputHash: String(row.input_hash),
    ...(row.attendance == null
      ? {}
      : { attendance: row.attendance as NonNullable<ChildTaskRecord['attendance']> }),
    inputText: String(row.input_text ?? ''),
    cwd: String(row.cwd),
    actorId: String(row.actor_id),
    budgetScopeId: String(row.budget_scope_id),
    ancestorScopeIds: JSON.parse(String(row.ancestor_scope_ids)) as string[],
    ...(unboundedFloorMicro !== undefined ? { unboundedFloorMicro } : {}),
    workspaceId: row.workspace_id === null ? null : String(row.workspace_id),
    isolation: row.isolation as ChildTaskRecord['isolation'],
    state: row.state as ChildTaskRecord['state'],
    stateRevision: Number(row.state_revision),
    controlFormat: Number(row.control_format),
  }
}

export function insertChildSession(
  q: { insertChildSession: StatementSync; insertTask: StatementSync; insertScope: StatementSync },
  input: CreateDelegatedChildInput,
  parentTask: ChildTaskRecord | null,
  rootScopeId: string,
  ancestorScopeIds: string[],
  clock: () => number,
  formatVersion: 1 | 2,
): void {
  q.insertChildSession.run(
    input.childKey,
    formatVersion,
    input.fresh ? null : input.parentKey,
    input.fresh ? null : input.boundarySeq,
    new Date().toISOString(),
  )
  let budgetScopeId = parentTask?.budgetScopeId ?? rootScopeId
  if (input.childCapMicro !== null) {
    budgetScopeId = `child:${input.childKey}`
    q.insertScope.run(
      budgetScopeId,
      input.rootTaskId,
      input.childKey,
      parentTask?.budgetScopeId ?? rootScopeId,
      input.childCapMicro.toString(),
      '0',
      '0',
    )
    ancestorScopeIds.push(budgetScopeId)
  }
  q.insertTask.run(
    input.childKey,
    input.creationId,
    input.parentKey,
    input.rootTaskId,
    parentTask?.runtimeOwnerSessionKey ?? input.runtimeOwnerSessionKey,
    input.kind,
    input.generationDepth,
    input.generationLimit,
    input.inputHash,
    input.inputText,
    input.cwd,
    input.actorId,
    budgetScopeId,
    JSON.stringify(ancestorScopeIds),
    input.workspaceId,
    input.isolation,
    'creating',
    1,
    CHILD_CONTROL_FORMAT,
    input.attemptId ?? `legacy:${input.writerRunId}`,
    'creating',
    1,
    input.attemptStartedAt ?? clock(),
    null,
    null,
  )
}
