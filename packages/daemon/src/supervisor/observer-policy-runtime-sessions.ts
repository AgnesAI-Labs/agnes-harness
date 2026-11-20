import type { ObserverGrant } from '@agnes/protocol'
import type { PolicyChildAccess } from './observer-policy-child.js'
import type { ObserverPolicyChannel, ObserverPolicySessionSnapshot } from './observer-policy-contract.js'
import type {
  RuntimeActive,
  RuntimeCommand,
  RuntimeLive,
  RuntimeOptions,
  RuntimeSource,
} from './observer-policy-runtime.js'

type SessionContext = {
  options: RuntimeOptions
  live: RuntimeLive
  otlpActive: RuntimeActive
  source: RuntimeSource
  current(id: string, channel: ObserverPolicyChannel): ObserverGrant | undefined
  commandGuard(context: unknown, id: string): Promise<{ readOnly: boolean }>
  credential(context: unknown): { credential: unknown; principal: string }
  command: RuntimeCommand
  children: PolicyChildAccess
}
type SessionPort = NonNullable<import('./observer-policy-contract.js').ObserverPolicyOwnerOptions['session']>
const blocked = {
  state: 'blocked' as const,
  reason: 'observerSourceUnsupported' as const,
  canActivate: false,
  canRevoke: false,
}
/**
 * N-1: a live child (reachable only through the guard's child branch) is described from the warm source
 * map alone; `get` takes no source authority and starts no Worker. Usage and trajectory stay blocked.
 */
function childSessionSnapshot(
  ctx: SessionContext,
  id: string,
  selected: Parameters<NonNullable<SessionPort['snapshot']>>[1],
): ObserverPolicySessionSnapshot {
  const warm = ctx.source.get(id),
    continuous =
      warm?.generation === ctx.options.pool.businessWorker()?.generation && warm?.state === 'continuous',
    active = !!ctx.current(id, 'otlp')
  return {
    sessionId: id,
    policyNamespaceId: selected.policyNamespaceId,
    policyRevision: selected.revision,
    channels: {
      otlp: active
        ? { state: 'active', canActivate: continuous, canRevoke: true }
        : continuous
          ? { state: 'local', canActivate: true, canRevoke: false }
          : blocked,
      usage: blocked,
      trajectory: blocked,
    },
    canEnrollContinuation: !continuous,
  }
}
export function createPolicySessions(ctx: SessionContext): SessionPort {
  const { options, live, otlpActive, source, current, credential, command, children } = ctx
  const { state, pool, signal } = options
  return {
    snapshot: async (id, selected): Promise<ObserverPolicySessionSnapshot | undefined> => {
      if (!state.sessionOwnership.resolve(id))
        return options.otlp && !state.sessionOwnership.reservationState?.(id)
          ? childSessionSnapshot(ctx, id, selected)
          : undefined
      const warm = source.get(id)
      if (!warm || warm.generation !== pool.businessWorker()?.generation) return undefined
      const continuous = warm.state === 'continuous'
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
          // Channel 3 was removed (design 16.10): it is never offered to a session.
          trajectory: blocked,
          // Channel 2 records on this device only: it has no session grant (design 16.10).
          usage: { state: 'local', canActivate: false, canRevoke: false },
        },
        canEnrollContinuation: warm.state === 'continuationRequired',
      }
    },
    async activate(input, selected, context) {
      // Only channel 1 is granted per session: channel 2 sends nothing and channel 3 was removed (16.10).
      const configuration = options.otlp?.configuration()
      if (input.channel !== 'otlp' || !options.otlp || configuration?.destinationId !== input.destinationId)
        throw Error('observerSourceUnsupported')
      if (!otlpActive.has(input.sessionId) && otlpActive.size >= 1024) throw Error('observerMutationPending')
      const value = credential(context),
        ordinary = state.sessionOwnership.resolve(input.sessionId)
      // N-4: an activation of a live child consults its operator entry (I-7).
      if (ordinary && ordinary.principalId !== value.principal) throw Error('observerAuthorityDenied')
      const child = ordinary ? undefined : await children.begin(input.sessionId, value.principal, signal)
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
      const binding = child && {
        parentSessionId: child.target.parentId,
        childIncarnation: child.target.childIncarnation,
      }
      const run = (operation: Parameters<RuntimeCommand>[1], body: unknown) =>
        command(input.sessionId, operation, body, context, false, child?.target)
      let grant: ObserverGrant
      try {
        await options.otlp.beforeActivate(input.sessionId, binding)
        await run('installRules', { rulesVersion: 'v1' })
        await run('reconcileLocal', {})
        grant = (await run('activate', {
          channel: input.channel,
          destinationId: input.destinationId,
          expectedPolicyRevision: selected.revision,
        })) as ObserverGrant
      } catch (error) {
        if (child) children.inert(input.sessionId, child.identity)
        throw error
      }
      if ((await ctx.commandGuard(context, input.sessionId)).readOnly) throw Error('E_ADMIN_READ_ONLY')
      if (
        pool.businessWorker()?.link !== origin.link ||
        pool.businessWorker()?.generation !== origin.generation ||
        live.ack?.host !== originAck.host ||
        !options.storage.isCurrent(selected, input.channel, live.policyHead)
      )
        throw Error('observerOwnerChanged')
      otlpActive.set(input.sessionId, {
        grant: structuredClone(grant),
        hostIncarnation: originAck.host,
        namespace: selected.policyNamespaceId,
        route: configuration.configurationDigest,
        generation: `${state.lock.owner.generation}:${origin.generation}`,
        ...value,
      })
      try {
        await options.otlp.activate(input.sessionId, grant, selected, binding)
      } catch (error) {
        otlpActive.delete(input.sessionId)
        if (child) children.inert(input.sessionId, child.identity)
        throw error
      }
      source.set(input.sessionId, { generation: origin.generation, state: 'continuous' })
      options.notify(input.sessionId)
    },
    async revoke(input, selected, context) {
      const ordinary = state.sessionOwnership.resolve(input.sessionId)
      if (!ordinary && input.channel !== 'otlp') throw Error('observerAuthorityDenied')
      const child = ordinary
        ? undefined
        : await children.existing(input.sessionId, credential(context).principal, signal)
      live.policy = selected
      try {
        await command(
          input.sessionId,
          'revoke',
          { channel: input.channel, destinationId: input.destinationId },
          context,
          false,
          child?.target,
        )
      } finally {
        // A child revoke ends its operator entry; it stays charged until its scopes drain.
        if (child) children.remove(input.sessionId)
      }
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
      const child = state.sessionOwnership.resolve(input.sessionId)
        ? undefined
        : await children.begin(input.sessionId, credential(context).principal, signal)
      try {
        await command(
          input.sessionId,
          'enrollContinuation',
          { expectedPolicyRevision: selected.revision, reason: input.reason },
          context,
          false,
          child?.target,
        )
      } catch (error) {
        if (child) children.inert(input.sessionId, child.identity)
        throw error
      }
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
