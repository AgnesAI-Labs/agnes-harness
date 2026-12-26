import { deliverBoundWake } from '@agnes/daemon-foundation/jobs/bound-wakes'
import type { HandoffStartProof } from '@agnes/daemon-foundation/storage/task-handoffs'
import { createPackageUiApprovalAssertion, isValidNavigationCardPackageId } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import type { SupervisorProfileServicesInput } from './profile-services.js'
import type { workerWakeBindings } from './service-worker.js'

function hasRpcErrorCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object' || !('data' in error)) return false
  const { data } = error
  return data !== null && typeof data === 'object' && 'code' in data && data.code === code
}

export function createBoundWakeDelivery(
  input: SupervisorProfileServicesInput,
  wakeBindings: ReturnType<typeof workerWakeBindings>,
) {
  const handoffs = input.handoffs
  const assertHandoffApproval =
    handoffs && createPackageUiApprovalAssertion(handoffs.directory, input.profile)
  const handoffApprovalRevoked = (proof: HandoffStartProof): boolean => {
    try {
      assertHandoffApproval?.(proof)
      return false
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'ADDITIVE_UI_REVOKED'
    }
  }
  const boundWake = (job: Parameters<typeof deliverBoundWake>[0], signal: AbortSignal) => {
    const candidate = handoffs?.engine.wake(job.sessionKey, job.idempotencyKey)
    return deliverBoundWake(job, signal, {
      requireTarget: candidate ? wakeBindings.read : wakeBindings.require,
      deliver: async (target, commandId, event, deliverySignal, navigationCard) => {
        const task = target.handoff ? candidate : undefined
        if (target.handoff && (!task || !handoffs)) throw rpcError('CAPABILITY_DENIED')
        if (!input.ownership.resolve(target.sessionId)) throw rpcError('CAPABILITY_DENIED')
        const binding = await input.workspaces.restoreBinding(target.sessionId)
        if (!task) await wakeBindings.require(target.bindingId)
        if (
          task &&
          (task.workspaceId !== binding.workspaceId || task.cwd !== binding.canonicalRoot || !target.handoff)
        )
          throw rpcError('CAPABILITY_DENIED')
        const entry = await input.registry.open({
          key: target.sessionId,
          cwd: binding.canonicalRoot,
          binding,
          resume: true,
        })
        deliverySignal.throwIfAborted()
        let lockedHandoff: { proof: HandoffStartProof; directory: string } | undefined
        if (task && handoffs) {
          const first = await entry.session.inspectHandoffInput()
          if (first?.commandId === commandId) {
            handoffs.engine.complete(task, commandId)
            if (first.pending && !entry.inflight)
              await entry.session.run({ until: 'turn-end', signal: deliverySignal })
            return first.seq
          }
          if (first) {
            handoffs.engine.refuse(task, 'HANDOFF_FIRST_INPUT_TAKEN')
            throw rpcError('CAPABILITY_DENIED')
          }
          if (!handoffs.engine.available(task)) {
            handoffs.engine.refuse(task, 'HANDOFF_TARGET_UNAVAILABLE')
            throw rpcError('CAPABILITY_DENIED')
          }
          try {
            const admission = await handoffs.authorize(task.request).catch((error: unknown) => {
              if (hasRpcErrorCode(error, 'CAPABILITY_DENIED') && !handoffApprovalRevoked(task.proof))
                throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
              throw error
            })
            await wakeBindings.require(target.bindingId)
            lockedHandoff = { proof: admission.start.proof, directory: handoffs.directory }
          } catch (error) {
            if (hasRpcErrorCode(error, 'CAPABILITY_DENIED'))
              handoffs.engine.refuse(task, 'HANDOFF_TARGET_REVOKED')
            throw error
          }
        } else await wakeBindings.require(target.bindingId)
        const cardPackageId = task && lockedHandoff ? lockedHandoff.proof.packageId : target.producerPackageId
        const trustedNavigationCard =
          navigationCard && isValidNavigationCardPackageId(cardPackageId)
            ? { packageId: cardPackageId, card: navigationCard }
            : undefined
        const seq = await entry.session
          .deliverSystemInput({
            commandId,
            ...(lockedHandoff ? { handoff: lockedHandoff } : {}),
            ...(trustedNavigationCard ? { navigationCard: trustedNavigationCard } : {}),
            laneId: target.laneId,
            generationId: target.generationId,
            targetActorId: target.actorId,
            ...(target.actorOrg !== undefined ? { targetActorOrg: target.actorOrg } : {}),
            actor: {
              id: target.producerOwner,
              org: 'local',
              role: 'extension',
              deptPath: [],
              attrs: {},
            },
            system: {
              source: target.producerOwner,
              type: event.name,
              data: event.data ?? null,
              summary: event.summary,
            },
          })
          .catch((error: unknown) => {
            if (
              task &&
              handoffs &&
              (error as { data?: { code?: string } })?.data?.code === 'HANDOFF_FIRST_INPUT_TAKEN'
            ) {
              handoffs.engine.refuse(task, 'HANDOFF_FIRST_INPUT_TAKEN')
              throw rpcError('CAPABILITY_DENIED')
            }
            throw error
          })
        if (task && handoffs) handoffs.engine.complete(task, commandId)
        if (!entry.inflight) await entry.session.run({ until: 'turn-end', signal: deliverySignal })
        return seq
      },
    })
  }
  return { boundWake, handoffApprovalRevoked }
}
