import { jcs, type ObserverGrant } from '@agnes/protocol'
import type { ObserverPolicyChannel, ObserverPolicyDocument } from './observer-policy-contract.js'
import {
  createObserverPolicySourceRecovery,
  observerUsageRouteDigest,
  recoverObserverPolicyUsage,
} from './observer-policy-recovery.js'
import type { RuntimeActive, RuntimeLive, RuntimeOptions, RuntimeSource } from './observer-policy-runtime.js'
import type { ObserverTrajectoryDelivery } from './observer-trajectory-delivery.js'
import type { ObserverUsageReceiver } from './observer-usage-delivery.js'

/** The channel 3 owner the home composition hands the policy runtime. */
export type ObserverTrajectoryPort = Pick<
  ObserverTrajectoryDelivery,
  'enroll' | 'ready' | 'revoked' | 'disabled' | 'status' | 'wake'
>
type Approved = (id: string, channel?: 'usage' | 'trajectory') => boolean

/** Owner-visible route of one channel. Production has no approved receiver: nothing is offered. */
export function observerPolicyDestination(
  options: RuntimeOptions,
  receiver: ObserverUsageReceiver | undefined,
  approved: Approved,
) {
  return (channel: ObserverPolicyChannel, id: string) => {
    const configuration = options.otlp?.configuration()
    if (channel === 'otlp' && configuration?.destinationId === id) return { ...configuration, approved: true }
    const digest = observerUsageRouteDigest(receiver)
    return channel !== 'otlp' && receiver && approved(id, channel) && digest
      ? {
          endpointHost: new URL(receiver.destination.origin).host,
          approved: true,
          configurationDigest: digest,
        }
      : undefined
  }
}
/** The approved route an owner may select for channel 3, offered before any selection exists. */
export function observerTrajectoryOffer(receiver: ObserverUsageReceiver | undefined, approved: Approved) {
  return (channel: ObserverPolicyChannel) =>
    channel === 'trajectory' && receiver && approved(receiver.destination.id, 'trajectory')
      ? receiver.destination.id
      : undefined
}

/** The owner policy's route callbacks, and channel 3's enrollment and disable settlement. */
export function observerPolicyRoutes(
  options: RuntimeOptions,
  receiver: ObserverUsageReceiver | undefined,
  approved: Approved,
) {
  return {
    destination: observerPolicyDestination(options, receiver, approved),
    offered: observerTrajectoryOffer(receiver, approved),
    ...(options.trajectory && {
      trajectoryEnrollment: options.trajectory.enroll,
      trajectoryDisable: options.trajectory.disabled,
    }),
  }
}

/** One session's channel 3 row: granted with its delivery state, not granted, or blocked. */
export function trajectorySessionRow(
  port: ObserverTrajectoryPort | undefined,
  id: string,
  continuous: boolean,
  grant: ObserverGrant | undefined,
) {
  if (!port || (!continuous && !grant))
    return {
      state: 'blocked' as const,
      reason: 'observerSourceUnsupported' as const,
      canActivate: false,
      canRevoke: false,
    }
  const status = grant ? port.status(id) : undefined
  return {
    state: grant ? (status?.state ?? 'active') : ('local' as const),
    ...(status?.reason ? { reason: status.reason } : {}),
    canActivate: continuous,
    canRevoke: !!grant,
  }
}

/** Channel view for the shared read-only recovery: the trajectory grant under its own floor. */
function trajectoryView(policy: ObserverPolicyDocument | undefined): ObserverPolicyDocument | undefined {
  return (
    policy && {
      ...policy,
      channels: { ...policy.channels, usage: policy.channels.trajectory },
      minimumGrantRevisionByChannel: {
        ...policy.minimumGrantRevisionByChannel,
        usage: policy.minimumGrantRevisionByChannel.trajectory,
      },
    }
  )
}

/**
 * Restart recovery for channels 2 and 3. The usage path is unchanged; channel 3 reuses the same
 * read-only recovery over its own grant, floor and route, so it never mints a grant, cut or time.
 */
export function createObserverSourceRecovery(
  ctx: Parameters<typeof createObserverPolicySourceRecovery>[0] & {
    trajectoryActive: RuntimeActive
    denied(id: string, channel: ObserverPolicyChannel): boolean
    fenceAcknowledged(channels: readonly ObserverPolicyChannel[], id: string): Promise<void>
  },
) {
  const usage = createObserverPolicySourceRecovery(ctx)
  const warm = new Map<string, number>()
  const { options, live, trajectoryActive, source, disabled, invalidOverride, denied, fenceAcknowledged } =
    ctx
  const { state, pool, signal, storage } = options
  const trajectory = async (id: string) => {
    const selected = live.policy?.channels.trajectory
    const origin = pool.businessWorker()
    if (!selected?.enabled || !selected.destinationId || disabled || invalidOverride || !origin) return
    if (warm.get(id) === origin.generation || (!warm.has(id) && warm.size >= 1024)) return
    await options.withSourceBudget(id, signal, async (caller) => {
      const remote = await options.session(id, caller)
      const proof = await recoverObserverPolicyUsage({
        id,
        signal: caller,
        receiver: state.o.observerUsageReceiver,
        policy: () => trajectoryView(live.policy),
        current: () =>
          !!live.policy &&
          !denied(id, 'trajectory') &&
          storage.isCurrent(live.policy, 'trajectory', live.policyHead),
        owner: () => pool.businessWorker(),
        head: async () => {
          const head = (await options.head(id, caller, origin)) as Awaited<
            ReturnType<RuntimeOptions['head']>
          > & {
            trajectoryGrant?: ObserverGrant
            trajectoryActorDigest?: string
          }
          const { usageGrant: _u, grantActorDigest: _a, ...rest } = head
          return {
            ...rest,
            ...(head.trajectoryGrant
              ? { usageGrant: head.trajectoryGrant, grantActorDigest: head.trajectoryActorDigest }
              : {}),
          }
        },
        continuity: () => options.inspectContinuity(id, caller),
        actor: (credential) => remote.resolveActor(credential, 'session'),
        principal: () => state.sessionOwnership.resolve(id)?.principalId,
        acknowledge: async () => {
          await fenceAcknowledged(['trajectory'], id)
          if (!live.ack) throw Error('observerFenceUnavailable')
          return { owner: live.ack.worker, host: live.ack.host }
        },
      })
      if (
        pool.businessWorker()?.link !== origin.link ||
        pool.businessWorker()?.generation !== origin.generation
      )
        throw Error('observerOwnerChanged')
      warm.set(id, origin.generation)
      if (source.get(id)?.generation !== origin.generation)
        source.set(id, { generation: origin.generation, state: proof.state })
      if ('restored' in proof && proof.restored && live.policy) {
        if (proof.restored.grant.channel !== 'trajectory') return
        trajectoryActive.set(id, {
          grant: proof.restored.grant,
          hostIncarnation: proof.restored.host,
          namespace: live.policy.policyNamespaceId,
          route: jcs(state.o.observerUsageReceiver?.destination),
          generation: `${state.lock.owner.generation}:${proof.restored.generation}`,
          credential: proof.restored.credential,
          principal: proof.restored.principal,
        })
        options.trajectory?.wake(id)
      }
    })
  }
  /** Channels 2 and 3 after a verified context; channel 3 alone runs before it, independent of 2. */
  return Object.assign(
    async (id: string) => {
      await usage(id)
      await trajectory(id)
    },
    { trajectory },
  )
}
export type { RuntimeLive, RuntimeSource }
