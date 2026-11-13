import { randomUUID } from 'node:crypto'
import type { ObserverWriterPort } from '@agnes/observability/contract'
import { jcs, sha256Hex, validateAgainst } from '@agnes/protocol'
import { ObserverProjectionRules as RulesSchema } from '@agnes/protocol/gen/session-v1'
import { type ObserverContext, observerDenied, observerInput } from './observer-writer.js'

export async function installRules(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['installRules']>
) {
  const { deps, blocked, transact, witness } = context
  const input = observerInput(raw, ['rulesVersion'])
  const resolved = deps.rules(input.rulesVersion)
  if (!resolved || resolved.rulesVersion !== input.rulesVersion || !validateAgainst(RulesSchema, resolved).ok)
    observerDenied('projectionRulesUnavailable')
  const rules = structuredClone(resolved),
    rulesDigest = sha256Hex(jcs(rules))
  const result = await transact(
    id,
    signal,
    async ({ session, facts, policy, append }) => {
      const existing = facts.rules(rulesDigest)
      const seq = existing?.seq ?? (await append('x/observer/rules', { rules, rulesDigest }))
      // Local initialization is independent of every external destination/consent.
      let streamId: string | undefined
      let identitySeq = seq
      if (!facts.identity && !facts.imported && !session.d.log.parent) {
        blocked.add(id)
        streamId = randomUUID()
        identitySeq = await append('x/observer/identity', { streamId, rulesDigest, rulesEventSeq: seq })
      }
      return { seq, rulesDigest, streamId, identitySeq, revision: policy.revision }
    },
    { rulesDigest },
  )
  if (result.streamId) {
    await deps.continuity.enroll(id, result.streamId, signal)
    await witness(id, result.identitySeq, result.revision, signal)
    blocked.delete(id)
  }
  return { seq: result.seq, rulesDigest: result.rulesDigest }
}

export async function setRulesBoundary(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['setRulesBoundary']>
) {
  const { deps, transact, revision } = context
  const input = observerInput(raw, ['rulesDigest', 'expectedPolicyRevision'])
  return transact(
    id,
    signal,
    async ({ session, facts, policy, append }) => {
      revision(policy, input.expectedPolicyRevision)
      context.requireRules(facts, input.rulesDigest)
      for (const grant of facts.grants()) {
        deps.fenceRequests(id, grant.channel, grant.destinationId)
        await append('x/observer/revoke', {
          channel: grant.channel,
          destinationId: grant.destinationId,
          streamId: grant.streamId,
          epoch: facts.epoch(grant.channel) + 1,
          policyRevision: policy.revision,
          reason: 'rules',
        })
      }
      return {
        seq: await append('x/observer/rules-boundary', {
          rulesDigest: input.rulesDigest,
          effectiveAfterSeq: session.lastSeq,
        }),
      }
    },
    { rulesDigest: input.rulesDigest },
  )
}

export async function bindLocalRebuild(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['bindLocalRebuild']>
) {
  const { transact } = context
  const input = observerInput(raw, ['rulesDigest'])
  return transact(
    id,
    signal,
    async ({ session, facts, append }) => {
      context.requireRules(facts, input.rulesDigest)
      const existing = facts.rebuild()
      if (existing) {
        if (existing.data.rulesDigest !== input.rulesDigest) observerDenied('observerRebuildAlreadyBound')
        return { seq: existing.seq, fromSeq: existing.data.fromSeq, toSeq: existing.data.toSeq }
      }
      const fromSeq = 1,
        toSeq = session.lastSeq
      return {
        seq: await append('x/observer/rebuild-binding', { rulesDigest: input.rulesDigest, fromSeq, toSeq }),
        fromSeq,
        toSeq,
      }
    },
    { rulesDigest: input.rulesDigest, rebuild: true },
  )
}
