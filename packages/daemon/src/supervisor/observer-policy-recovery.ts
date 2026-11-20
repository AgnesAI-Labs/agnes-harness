import { type Actor, jcs, type ObserverGrant, sha256Hex, validateAgainst } from '@agnes/protocol'
import { ObserverGrant as GrantSchema } from '@agnes/protocol/gen/session-v1'
import type { ObserverPolicyDocument } from './observer-policy-contract.js'
import type { ObserverUsageReceiver } from './observer-usage-delivery.js'

/** The trusted receiver generation must cover actual route, auth and secret-version changes.
 * This fingerprint contains the secret reference identifier, never resolved credential bytes. */
export function observerUsageRouteDigest(receiver: ObserverUsageReceiver | undefined) {
  if (
    receiver?.contractVersion !== 'agh-observer-ingest/1' ||
    typeof receiver.generation !== 'string' ||
    !receiver.generation ||
    receiver.generation.length > 128 ||
    typeof receiver.verify !== 'function' ||
    typeof receiver.current !== 'function' ||
    typeof receiver.resolveSecret !== 'function'
  )
    return undefined
  return sha256Hex(
    jcs({
      destination: receiver.destination,
      contractVersion: receiver.contractVersion,
      generation: receiver.generation,
    }),
  )
}
export type ObserverPolicyRecoveryHead = {
  seq: number
  streamId: string
  policyRevision: number
  authoritySeq: number
  preparedIds: readonly string[]
  usageGrant?: ObserverGrant
  grantActorDigest?: string
}
type Owner = { generation: number; link: object }
export type ObserverPolicyRecoveryOptions = {
  id: string
  signal: AbortSignal
  receiver: ObserverUsageReceiver | undefined
  policy(): ObserverPolicyDocument | undefined
  current(): boolean
  owner(): Owner | undefined
  head(): Promise<ObserverPolicyRecoveryHead>
  continuity(): Promise<{ state: 'continuous' | 'continuationRequired' | 'continuityUnavailable' }>
  actor(credential: unknown): Promise<Actor>
  acknowledge(): Promise<{ owner: Owner; host: string }>
  principal(): string | undefined
}
/** Read-only recovery of existing authority. It never mints a source grant or a new selection/time. */
export async function recoverObserverPolicyUsage(options: ObserverPolicyRecoveryOptions) {
  const origin = options.owner(),
    receiver = options.receiver,
    digest = observerUsageRouteDigest(receiver)
  const stable = () => {
    options.signal.throwIfAborted()
    const current = options.owner()
    return (
      !!origin &&
      current?.link === origin.link &&
      current.generation === origin.generation &&
      options.current()
    )
  }
  if (!stable()) throw Error('observerOwnerChanged')
  const first = await options.head()
  if (!first.streamId) return { state: 'continuityUnavailable' as const }
  const continuity = await options.continuity()
  if (!stable()) throw Error('observerOwnerChanged')
  const grant = first.usageGrant
  const permitted = () => {
    const policy = options.policy(),
      selected = policy?.channels.usage
    return (
      !!grant &&
      !!policy &&
      !!selected?.enabled &&
      grant.streamId === first.streamId &&
      grant.destinationId === selected.destinationId &&
      grant.policyRevision >= policy.minimumGrantRevisionByChannel.usage &&
      grant.policyRevision <= policy.revision &&
      digest !== undefined &&
      selected.configurationDigest === digest
    )
  }
  if (
    continuity.state !== 'continuous' ||
    !grant ||
    !receiver ||
    !validateAgainst(GrantSchema, grant).ok ||
    !/^[a-f0-9]{64}$/.test(first.grantActorDigest ?? '') ||
    !permitted()
  )
    return continuity
  const credential = { kind: 'local' },
    principal = options.principal()
  if (!principal) throw Error('observerAuthorityDenied')
  const actor = await options.actor(credential)
  if (actor.role !== 'owner' || sha256Hex(jcs(actor)) !== first.grantActorDigest || !stable())
    return continuity
  if (
    receiver.current(options.id, grant) !== true ||
    (await receiver.verify(options.id, grant, options.signal)) !== true ||
    !stable() ||
    !permitted()
  )
    return continuity
  const acknowledged = await options.acknowledge()
  const last = await options.head(),
    freshActor = await options.actor(credential)
  if (
    !stable() ||
    !permitted() ||
    acknowledged.owner.link !== origin?.link ||
    acknowledged.owner.generation !== origin.generation ||
    last.streamId !== first.streamId ||
    jcs(last.usageGrant ?? null) !== jcs(grant) ||
    last.grantActorDigest !== first.grantActorDigest ||
    freshActor.role !== 'owner' ||
    sha256Hex(jcs(freshActor)) !== first.grantActorDigest ||
    options.principal() !== principal ||
    receiver.current(options.id, grant) !== true ||
    (await options.continuity()).state !== 'continuous' ||
    !stable()
  )
    return continuity
  return {
    ...continuity,
    restored: {
      grant: structuredClone(grant),
      credential,
      principal,
      generation: origin.generation,
      link: origin.link,
      host: acknowledged.host,
    },
  }
}

export function createObserverPolicySourceRecovery(ctx: {
  options: import('./observer-policy-runtime.js').RuntimeOptions
  live: import('./observer-policy-runtime.js').RuntimeLive
  active: import('./observer-policy-runtime.js').RuntimeActive
  source: import('./observer-policy-runtime.js').RuntimeSource
  disabled: boolean
  invalidOverride: boolean
  denied(id: string, channel: 'usage'): boolean
  fenceAcknowledged(channels: readonly ['usage'], id: string): Promise<void>
}) {
  const { options, live, active, source, disabled, invalidOverride, denied, fenceAcknowledged } = ctx
  const { state, pool, signal, storage } = options
  return async (id: string) => {
    const channels = live.policy?.channels
    // Local-only usage recording holds no session grant: nothing to restore, no writer to open.
    if (!channels || (!channels.otlp.enabled && !(channels.usage.enabled && channels.usage.destinationId)))
      return
    if (disabled || invalidOverride) return
    // A4: nothing is opened for an id with no active ordinary owner, such as a live child.
    if (!state.sessionOwnership.resolve(id)?.active) return
    const origin = pool.businessWorker(),
      warm = source.get(id)
    if (!origin || warm?.generation === origin.generation) return
    if (!source.has(id) && source.size >= 1024) return
    await options.withSourceBudget(id, signal, async (caller) => {
      const remote = await options.session(id, caller)
      const currentPolicy = () => live.policy
      const proof = await recoverObserverPolicyUsage({
        id,
        signal: caller,
        receiver: state.o.observerUsageReceiver,
        policy: currentPolicy,
        current: () =>
          !!live.policy && !denied(id, 'usage') && storage.isCurrent(live.policy, 'usage', live.policyHead),
        owner: () => pool.businessWorker(),
        head: () => options.head(id, caller, origin),
        continuity: () => options.inspectContinuity(id, caller),
        actor: (credential) => remote.resolveActor(credential, 'session'),
        principal: () => state.sessionOwnership.resolve(id)?.principalId,
        acknowledge: async () => {
          await fenceAcknowledged(['usage'], id)
          if (!live.ack) throw Error('observerFenceUnavailable')
          return { owner: live.ack.worker, host: live.ack.host }
        },
      })
      if (
        pool.businessWorker()?.link !== origin.link ||
        pool.businessWorker()?.generation !== origin.generation
      )
        throw Error('observerOwnerChanged')
      source.set(id, { generation: origin.generation, state: proof.state })
      if ('restored' in proof && proof.restored && live.policy)
        active.set(id, {
          grant: proof.restored.grant,
          hostIncarnation: proof.restored.host,
          namespace: live.policy.policyNamespaceId,
          route: jcs(state.o.observerUsageReceiver?.destination),
          generation: `${state.lock.owner.generation}:${proof.restored.generation}`,
          credential: proof.restored.credential,
          principal: proof.restored.principal,
        })
    })
  }
}
