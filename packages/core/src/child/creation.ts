import { requireChildControl } from '@agnes/core-child-control/child/store'
import type { ChildTaskRecord } from '@agnes/core-child-control/child/types'
import { CoreError } from '@agnes/core-common/types'
import { bestEffort } from '../best-effort.js'
import type { SessionImpl } from '../step/session.js'

export function generationDepthOf(session: SessionImpl): number {
  const start = session.state.session as { delegation?: { generationDepth?: number } } | null
  return start?.delegation?.generationDepth ?? 0
}

export function rootTaskIdOf(session: SessionImpl): string {
  const start = session.state.session as { delegation?: { rootTaskId?: string } } | null
  if (start?.delegation?.rootTaskId) return start.delegation.rootTaskId
  const turn = session.state.openTurn.get(session.lane)
  return `${session.key}:${session.lane}:${turn?.startSeq ?? 0}`
}

/** A fork's inherited history may contain its parent's dispatch. Only the child-local fact binds it. */
export async function childDispatch(parent: SessionImpl, record: ChildTaskRecord) {
  const [row] = await parent.d.log.storage.scan(record.childKey, {
    type: 'x/core/child-dispatch',
    fromSeq: record.boundarySeq + 1,
    limit: 1,
  })
  const data = row?.data as
    | { childKey?: string; dispatchSeq?: number; laneId?: string; toolUseId?: string }
    | undefined
  if (
    row?.trust !== 'trusted' ||
    row.origin !== 'system' ||
    data?.childKey !== record.childKey ||
    typeof data.dispatchSeq !== 'number' ||
    typeof data.laneId !== 'string' ||
    typeof data.toolUseId !== 'string'
  )
    return {}
  return { dispatchSeq: data.dispatchSeq, laneId: data.laneId, toolUseId: data.toolUseId }
}

/** Preserve the failed-attach hook without delivering completion into a parent's pending gate. */
export async function reportFailedCreation(
  parent: SessionImpl,
  childKey: string,
  credits: number,
): Promise<void> {
  const available = () => !parent.d.log.faulted && !parent.closingOrClosed
  if (!available()) return
  const record = await requireChildControl(parent.d.log.storage).lookupByKey(childKey)
  if (!available()) return
  await parent.hooks
    .subagentEnd?.({
      childKey,
      outcome: record?.state === 'cancelled' ? 'cancelled' : 'failed',
      credits: Math.max(0, credits),
    })
    .catch(bestEffort(parent.d.logger, 'failed-child-end-hook'))
}

export async function cancelOpenAttempt(
  store: ReturnType<typeof requireChildControl>,
  parent: SessionImpl,
  attempt: ChildTaskRecord,
): Promise<void> {
  let failure: unknown
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      await store.cancelCreatingChild({
        childKey: attempt.childKey,
        creationId: attempt.creationId,
        attemptId: attempt.attemptId,
        expectedRevision: attempt.creationRevision,
        reason: 'open_failed',
        cancelledAt: parent.d.clock(),
      })
      return
    } catch (error) {
      if (error instanceof CoreError && error.code === 'E_CAS') throw error
      failure = error
    }
  }
  throw new CoreError('E_STORAGE_FAULT', 'failed to persist child open cancellation', {
    childKey: attempt.childKey,
    attemptId: attempt.attemptId,
    cause: failure instanceof Error ? failure.message : String(failure),
  })
}

export async function recordChildDispatch(
  child: SessionImpl,
  record: ChildTaskRecord,
  dispatchSeq: number | undefined,
  laneId: string,
  toolUseId: string | undefined,
) {
  if (record.creationPhase === 'committed' || dispatchSeq === undefined || !toolUseId) return
  await child.d.log.append([
    child.ev(
      'x/core/child-dispatch',
      { childKey: child.key, dispatchSeq, laneId, toolUseId },
      { ignorable: true },
    ),
  ])
}
