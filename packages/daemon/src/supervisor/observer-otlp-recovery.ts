import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import type { RuntimeActive, RuntimeLive, RuntimeOptions } from './observer-policy-runtime.js'
/** Read-only rebinding of the same grant after the manager proves an original reset receipt. */
export async function recoverOtlpPolicy(
  ctx: {
    options: RuntimeOptions
    live: RuntimeLive
    active: RuntimeActive
    readOnly(): Promise<boolean>
    denied(id: string): boolean
    acknowledge(): Promise<void>
  },
  id: string,
  grant: ObserverGrant,
  actorDigest: string,
) {
  const { options, live, active } = ctx,
    old = active.get(id),
    original = options.pool.businessWorker()
  if (!old || !original || jcs(old.grant) !== jcs(grant)) throw Error('observerOtlpResetUnproved')
  const stable = () => {
    const policy = live.policy,
      config = options.otlp?.configuration(),
      ack = live.ack,
      owner = options.state.sessionOwnership.resolve(id)
    return (
      !!policy &&
      !!config &&
      !ctx.denied(id) &&
      active.get(id) === old &&
      owner?.active &&
      owner.principalId === old.principal &&
      options.pool.businessWorker()?.link === original.link &&
      options.pool.businessWorker()?.generation === original.generation &&
      ack?.worker.link === original.link &&
      ack.worker.generation === original.generation &&
      policy.policyNamespaceId === old.namespace &&
      policy.channels.otlp.enabled &&
      policy.channels.otlp.destinationId === grant.destinationId &&
      policy.channels.otlp.configurationDigest === old.route &&
      config.destinationId === grant.destinationId &&
      config.configurationDigest === old.route &&
      grant.policyRevision <= policy.revision &&
      grant.policyRevision >= policy.minimumGrantRevisionByChannel.otlp &&
      options.storage.isCurrent(policy, 'otlp', live.policyHead)
    )
  }
  const require = async () => {
    options.signal.throwIfAborted()
    if (!stable() || (await ctx.readOnly()) || !stable()) throw Error('observerOtlpResetUnproved')
  }
  await require()
  await options.withSourceBudget(id, options.signal, async (signal) => {
    const remote = await options.session(id, signal)
    const fresh = async () => {
      const actor = await remote.resolveActor(old.credential, 'session')
      if (
        actor.role !== 'owner' ||
        sha256Hex(jcs(actor)) !== actorDigest ||
        (await options.inspectContinuity(id, signal)).state !== 'continuous'
      )
        throw Error('observerOtlpResetUnproved')
      await require()
    }
    await fresh()
    await ctx.acknowledge()
    await fresh()
  })
  await require()
  active.set(id, {
    ...old,
    hostIncarnation: live.ack!.host,
    generation: `${options.state.lock.owner.generation}:${original.generation}`,
  })
}
