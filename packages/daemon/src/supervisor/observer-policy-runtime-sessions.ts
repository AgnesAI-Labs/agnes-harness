import type { ObserverGrant } from '@agnes/protocol'
import type { ObserverPolicyChannel, ObserverPolicySessionSnapshot } from './observer-policy-contract.js'
import type {
  RuntimeActive,
  RuntimeCommand,
  RuntimeLive,
  RuntimeOptions,
  RuntimeSource,
} from './observer-policy-runtime.js'
import { trajectorySessionRow } from './observer-trajectory-policy.js'

type SessionContext = {
  options: RuntimeOptions
  live: RuntimeLive
  active: RuntimeActive
  otlpActive: RuntimeActive
  trajectoryActive: RuntimeActive
  source: RuntimeSource
  receiver: RuntimeOptions['state']['o']['observerUsageReceiver']
  route: string
  approved(id: string, channel?: 'usage' | 'trajectory'): boolean
  current(id: string, channel: ObserverPolicyChannel): ObserverGrant | undefined
  commandGuard(context: unknown, id: string): Promise<{ readOnly: boolean }>
  credential(context: unknown): { credential: unknown; principal: string }
  command: RuntimeCommand
}
export function createPolicySessions(
  ctx: SessionContext,
): NonNullable<import('./observer-policy-contract.js').ObserverPolicyOwnerOptions['session']> {
  const {
    options,
    live,
    active,
    otlpActive,
    trajectoryActive,
    source,
    receiver,
    route,
    approved,
    current,
    credential,
    command,
  } = ctx
  const { state, pool, signal } = options
  return {
    snapshot: async (id, selected): Promise<ObserverPolicySessionSnapshot | undefined> => {
      const warm = source.get(id)
      if (!warm || warm.generation !== pool.businessWorker()?.generation) return undefined
      const blocked = {
        state: 'blocked' as const,
        reason: 'observerSourceUnsupported' as const,
        canActivate: false,
        canRevoke: false,
      }
      const grant = current(id, 'usage'),
        continuous = warm.state === 'continuous'
      return {
        sessionId: id,
        policyNamespaceId: selected.policyNamespaceId,
        policyRevision: selected.revision,
        channels: {
          otlp: options.otlp
            ? {
                state: current(id, 'otlp') ? 'active' : continuous ? 'local' : 'blocked',
                ...(!continuous ? { reason: 'observerSourceUnsupported' as const } : {}),
                canActivate: continuous,
                canRevoke: !!current(id, 'otlp'),
              }
            : blocked,
          trajectory: trajectorySessionRow(options.trajectory, id, continuous, current(id, 'trajectory')),
          usage: {
            state: grant ? 'active' : continuous ? 'local' : 'blocked',
            ...(continuous
              ? {}
              : ({
                  reason:
                    warm.state === 'continuationRequired'
                      ? 'observerContinuationRequired'
                      : 'observerSourceUnsupported',
                } as const)),
            canActivate: continuous,
            canRevoke: !!grant,
          },
        },
        canEnrollContinuation: warm.state === 'continuationRequired',
      }
    },
    async activate(input, selected, context) {
      const otlp = input.channel === 'otlp',
        configuration = options.otlp?.configuration()
      if (
        otlp
          ? !options.otlp || configuration?.destinationId !== input.destinationId
          : input.channel === 'otlp' || !approved(input.destinationId, input.channel)
      )
        throw Error('observerSourceUnsupported')
      const selectedActive = otlp ? otlpActive : input.channel === 'usage' ? active : trajectoryActive
      if (!selectedActive.has(input.sessionId) && selectedActive.size >= 1024)
        throw Error('observerMutationPending')
      const value = credential(context)
      if (state.sessionOwnership.resolve(input.sessionId)?.principalId !== value.principal)
        throw Error('observerAuthorityDenied')
      const origin = pool.businessWorker(),
        originAck = live.ack
      if (
        !origin ||
        !originAck ||
        origin.link !== originAck.worker.link ||
        origin.generation !== originAck.worker.generation
      )
        throw Error('observerOwnerChanged')
      live.policy = selected
      if (otlp) await options.otlp!.beforeActivate(input.sessionId)
      // Channel 3 grants only exist after the empty catalog was enrolled; that is never bootstrapped here.
      if (input.channel === 'trajectory') await options.trajectory!.ready()
      await command(input.sessionId, 'installRules', { rulesVersion: 'v1' }, context)
      await command(input.sessionId, 'reconcileLocal', {}, context)
      const grant = (await command(
        input.sessionId,
        'activate',
        {
          channel: input.channel,
          destinationId: input.destinationId,
          expectedPolicyRevision: selected.revision,
        },
        context,
      )) as ObserverGrant
      if (
        !otlp &&
        (receiver?.current(input.sessionId, grant) !== true ||
          (await receiver.verify(input.sessionId, grant, signal)) !== true)
      ) {
        await command(
          input.sessionId,
          'revoke',
          { channel: input.channel, destinationId: input.destinationId },
          context,
        )
        throw Error('receiverUnverified')
      }
      if ((await ctx.commandGuard(context, input.sessionId)).readOnly) throw Error('E_ADMIN_READ_ONLY')
      if (
        pool.businessWorker()?.link !== origin.link ||
        pool.businessWorker()?.generation !== origin.generation ||
        live.ack?.host !== originAck.host ||
        !options.storage.isCurrent(selected, input.channel, live.policyHead)
      )
        throw Error('observerOwnerChanged')
      selectedActive.set(input.sessionId, {
        grant: structuredClone(grant),
        hostIncarnation: originAck.host,
        namespace: selected.policyNamespaceId,
        route: otlp ? configuration!.configurationDigest : route,
        generation: `${state.lock.owner.generation}:${origin.generation}`,
        ...value,
      })
      if (otlp) {
        try {
          await options.otlp!.activate(input.sessionId, grant, selected)
        } catch (error) {
          selectedActive.delete(input.sessionId)
          throw error
        }
      }
      source.set(input.sessionId, { generation: origin.generation, state: 'continuous' })
      if (input.channel === 'trajectory') options.trajectory!.wake(input.sessionId)
      options.notify(input.sessionId)
    },
    async revoke(input, selected, context) {
      live.policy = selected
      await command(
        input.sessionId,
        'revoke',
        { channel: input.channel, destinationId: input.destinationId },
        context,
      )
      // Revocation purges unsent channel 3 bytes; the ledger revoke above is their proof.
      if (input.channel === 'trajectory') await options.trajectory?.revoked(input.sessionId)
      options.notify(input.sessionId)
    },
    async enrollContinuation(input, selected, context) {
      const origin = pool.businessWorker(),
        originAck = live.ack
      if (
        !origin ||
        !originAck ||
        origin.link !== originAck.worker.link ||
        origin.generation !== originAck.worker.generation
      )
        throw Error('observerOwnerChanged')
      live.policy = selected
      await command(
        input.sessionId,
        'enrollContinuation',
        { expectedPolicyRevision: selected.revision, reason: input.reason },
        context,
      )
      if ((await ctx.commandGuard(context, input.sessionId)).readOnly) throw Error('E_ADMIN_READ_ONLY')
      if (
        pool.businessWorker()?.link !== origin.link ||
        pool.businessWorker()?.generation !== origin.generation ||
        live.ack?.host !== originAck.host ||
        !options.storage.isCurrent(selected, 'usage', live.policyHead)
      )
        throw Error('observerOwnerChanged')
      source.set(input.sessionId, { generation: origin.generation, state: 'continuous' })
      options.notify(input.sessionId)
    },
  }
}
