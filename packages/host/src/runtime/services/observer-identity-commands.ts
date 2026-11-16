import { randomUUID } from 'node:crypto'
import type { ObserverWriterPort } from '@agnes/observability/contract'
import type { ObserverGrant } from '@agnes/protocol'
import {
  type ObserverContext,
  type ObserverTransaction,
  observerDenied,
  observerInput,
} from './observer-writer.js'

export async function activate(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['activate']>
) {
  const { deps, blocked, transact, revision, witness, currentGrant, channelAllowed } = context
  const input = observerInput(raw, ['channel', 'destinationId', 'expectedPolicyRevision'])
  // Registry I/O is outside turn admission. Normal initialized sessions commit their grant once.
  let continuity = await deps.continuity.inspect(id, signal)
  const commit = async ({ session, facts, policy, append }: ObserverTransaction) => {
    revision(policy, input.expectedPolicyRevision)
    if (!channelAllowed(policy, input.channel, input.destinationId)) observerDenied('observerPolicyDisabled')
    const identity = facts.identity,
      bound = facts.boundRules()
    if (!identity || !bound) return observerDenied('projectionRulesUnavailable')
    context.requireRules(facts, bound.digest)
    if (continuity.state !== 'continuous' || !continuity.continuityId)
      return observerDenied('observerContinuityUnavailable')
    for (const grant of facts.grants().filter((g) => g.channel === input.channel))
      deps.fenceRequests(id, grant.channel, grant.destinationId)
    blocked.add(id)
    const grant: ObserverGrant = {
      channel: input.channel,
      destinationId: input.destinationId,
      streamId: identity.streamId,
      epoch: facts.epoch(input.channel) + 1,
      grantCut: session.lastSeq,
      policyRevision: policy.revision,
      rulesDigest: bound.digest,
      rulesEventSeq: bound.seq,
      continuityId: continuity.continuityId,
    }
    return { grant, seq: await append('x/observer/grant', grant) }
  }
  const first = await transact(id, signal, async (tx) => {
    const { session, facts, policy, append } = tx
    revision(policy, input.expectedPolicyRevision)
    if (!channelAllowed(policy, input.channel, input.destinationId)) observerDenied('observerPolicyDisabled')
    if (facts.identity) {
      if (blocked.has(id)) return observerDenied('observerContinuityUnavailable')
      return { written: await commit(tx) }
    }
    const bound = facts.boundRules()
    if (!bound) return observerDenied('projectionRulesUnavailable')
    context.requireRules(facts, bound.digest)
    if (facts.imported || session.d.log.parent) return observerDenied('observerContinuationRequired')
    const streamId = randomUUID()
    blocked.add(id)
    await append('x/observer/identity', { streamId, rulesDigest: bound.digest, rulesEventSeq: bound.seq })
    return { streamId }
  })
  let written = first.written
  if (!written) {
    await deps.continuity.enroll(id, first.streamId ?? observerDenied('observerIdentityChanged'), signal)
    continuity = await deps.continuity.inspect(id, signal)
    written = await transact(id, signal, async (tx) => {
      if (tx.facts.identity?.streamId !== first.streamId) return observerDenied('observerIdentityChanged')
      return commit(tx)
    })
  }
  await witness(id, signal)
  await transact(id, signal, async ({ facts, policy, actor }) => {
    currentGrant(facts, policy, written.grant, actor)
  })
  context.clearBlocked(id)
  return written.grant
}

export async function enrollContinuation(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['enrollContinuation']>
) {
  const { deps, blocked, transact, revision, witness } = context
  const input = observerInput(raw, ['expectedPolicyRevision', 'reason'])
  if (context.pending.get(id)?.origin) observerDenied('observerOriginRepairRequired')
  if (!['restore', 'copy', 'import', 'fork'].includes(input.reason)) observerDenied()
  blocked.add(id)
  const result = await transact(id, signal, async ({ session, facts, policy, append }) => {
    revision(policy, input.expectedPolicyRevision)
    const bound = facts.boundRules()
    if (!bound) return observerDenied('projectionRulesUnavailable')
    context.requireRules(facts, bound.digest)
    const inheritedThrough = session.lastSeq,
      inheritedDigest = await deps.integrityAt(id, inheritedThrough, signal)
    if (!/^[0-9a-f]{64}$/.test(inheritedDigest)) observerDenied('observerIntegrityUnavailable')
    for (const grant of facts.grants()) deps.fenceRequests(id, grant.channel, grant.destinationId)
    const streamId = randomUUID()
    const seq = await append('x/observer/identity', {
      streamId,
      rulesDigest: bound.digest,
      rulesEventSeq: bound.seq,
      ...(facts.identity
        ? {
            lineage: {
              parentStreamId: facts.identity.streamId,
              inheritedThrough,
              inheritedDigest,
              reason: input.reason,
            },
          }
        : {}),
    })
    await append('x/observer/local-admission', {
      schemaVersion: 1,
      rulesEventSeq: bound.seq,
      identitySeq: seq,
      rulesDigest: bound.digest,
    })
    return { streamId, inheritedThrough, seq: session.lastSeq, revision: policy.revision }
  })
  await deps.continuity.enroll(id, result.streamId, signal)
  await witness(id, signal)
  context.clearBlocked(id)
  return { streamId: result.streamId, inheritedThrough: result.inheritedThrough }
}

export async function revoke(
  context: ObserverContext,
  ...[id, channel, destinationId, signal]: Parameters<ObserverWriterPort['revoke']>
) {
  const { deps, transact } = context
  // Fence synchronously, including requests already waiting for writer admission.
  await deps.authorize(id, signal)
  deps.fenceRequests(id, channel, destinationId)
  await transact(id, signal, async ({ facts, policy, append }) => {
    const grant = facts.grant(channel)
    if (!grant || grant.destinationId !== destinationId) return
    await append('x/observer/revoke', {
      channel,
      destinationId,
      streamId: grant.streamId,
      epoch: facts.epoch(channel) + 1,
      policyRevision: policy.revision,
      reason: 'owner',
    })
  })
}
