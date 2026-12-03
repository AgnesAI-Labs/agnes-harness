import { approveAndExecute as execute } from '../execution/turn/tools.js'

export * from '../execution/turn/tools.js'

export async function approveAndExecute(...args: Parameters<typeof execute>) {
  const outcome = await execute(...args)
  if ((outcome.result.details as { code?: string } | null)?.code === 'UNATTENDED_APPROVAL_REFUSED')
    return {
      ...outcome,
      result: { ...outcome.result, details: { code: 'UNATTENDED_APPROVAL_REFUSED', reason: 'no-approver' } },
    }
  return outcome
}
