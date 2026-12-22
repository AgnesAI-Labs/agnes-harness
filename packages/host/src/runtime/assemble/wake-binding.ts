import type { SessionRef } from '@agnes/extension-api'
import type { AssemblyContext } from './context.js'
import type { ProcessServices } from './process-services.js'

/** Host facts bind a producer to this live session; no input can choose a different target or actor. */
export function bindSessionWake(
  ctx: AssemblyContext,
  proc: ProcessServices,
  input: {
    owner: string
    packageId?: string
    version?: string
    integrity: string
    revision?: string
    session: Pick<SessionRef, 'key' | 'lane'>
    operationId?: string
    handoff?: true
  },
) {
  const session = ctx.live.kernel.get().get(input.session.key)
  if (!session || session.closingOrClosed || session.lane !== input.session.lane)
    throw new Error('Wake target unavailable')
  proc.profileActivations.require(input.owner, input.integrity, undefined, input.revision)
  return proc.profileWakes.bind(
    {
      ...(input.packageId ? { producerPackageId: input.packageId } : {}),
      ...(input.version ? { producerVersion: input.version } : {}),
      actorOrg: session.d.actor.org,
      producerOwner: input.owner,
      producerIntegrity: input.integrity,
      profileId: ctx.profile.name,
      sessionId: session.key,
      laneId: session.lane,
      generationId: ctx.deps.sessionGeneration?.(session.key) ?? ctx.profile.hash,
      actorId: session.d.actor.id,
      ...(input.handoff ? { handoff: input.handoff } : {}),
    },
    input.operationId,
  )
}
