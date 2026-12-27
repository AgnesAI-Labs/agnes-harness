import type { OpStateObj } from '@agnes/core-common/step/op-state'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { ApprovalGrant } from '@agnes/protocol'
import {
  type ApprovalGrantBinding,
  newPermanentGrant,
  type PersistedToolApproval,
} from '../../step/approval-grants.js'
import type { SessionImpl } from '../../step/session.js'
import type { PlannedCall } from './tools.js'

export async function activateRecoveredGrant(
  s: SessionImpl,
  call: PlannedCall,
  scope: string,
  durableBinding: ApprovalGrantBinding,
  recorded: PersistedToolApproval,
  durableGrants: readonly ApprovalGrant[],
  signal: AbortSignal,
) {
  const grantId = recorded.grantId
  if (!grantId) return false
  const alreadyStored = durableGrants.some((grant) => grant.grantId === grantId)
  const stored =
    alreadyStored ||
    (await s.d.runtime.approvalPutGrant(
      newPermanentGrant({
        ...durableBinding,
        grantId,
        createdAt: recorded.decidedAt,
        sourceDecisionId: recorded.requestId,
        issuer: recorded.answeredBy,
      }),
      signal,
    ))
  if (!stored) {
    await s.transition(
      [
        s.ev(
          'x/core/approval-grant-activation-failed',
          {
            requestId: recorded.requestId,
            grantId,
            toolUseId: call.toolUseId,
            scope,
            reason: 'durable grant store unavailable',
          },
          { ignorable: true, sourceEventSeqs: [call.argsSeq] },
        ),
      ],
      s.op() as OpStateObj,
    )
    return false
  }
  const activated = (
    await scanAll((q) => s.d.log.scan(q), {
      fromSeq: call.argsSeq,
      toSeq: s.lastSeq,
      type: 'x/core/approval-grant-activated',
      lane: s.lane,
    })
  ).some((row) => {
    const data = row.data as { requestId?: unknown; grantId?: unknown } | null
    return data?.requestId === recorded.requestId && data.grantId === grantId
  })
  if (!activated)
    await s.transition(
      [
        s.ev(
          'x/core/approval-grant-activated',
          {
            requestId: recorded.requestId,
            grantId,
            toolUseId: call.toolUseId,
            scope,
            recovered: alreadyStored,
          },
          { ignorable: true, sourceEventSeqs: [call.argsSeq] },
        ),
      ],
      s.op() as OpStateObj,
    )
  return true
}
