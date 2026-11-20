import { randomUUID } from 'node:crypto'
import type { ObserverWriterPort } from '@agnes/observability/contract'
import { jcs, sha256Hex, validateAgainst } from '@agnes/protocol'
import { ObserverProjectionRules as RulesSchema } from '@agnes/protocol/gen/session-v1'
import { repairObserverOrigins } from './observer-origin-repair.js'
import { type ObserverContext, observerDenied, observerInput } from './observer-writer.js'

export async function installRules(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['installRules']>
) {
  const { deps, blocked, transact, witness } = context
  const input = observerInput(raw, ['rulesVersion'])
  const { rules, rulesDigest } = resolveRules(context, input.rulesVersion)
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
    await witness(id, signal)
    context.clearBlocked(id)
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

function resolveRules(context: ObserverContext, version: string) {
  const resolved = context.deps.rules(version)
  if (!resolved || resolved.rulesVersion !== version || !validateAgainst(RulesSchema, resolved).ok)
    observerDenied('projectionRulesUnavailable')
  const rules = structuredClone(resolved)
  return { rules, rulesDigest: sha256Hex(jcs(rules)) }
}

/** The same sole fact producer admits minimal original facts; no published-session lookup or witness. */
export async function initializeLocal(
  context: ObserverContext,
  session: import('../lifecycle/host.js').HostSession,
  signal: AbortSignal,
): Promise<void> {
  // Off by default: with every Observer channel disabled a new session gets no Observer facts.
  if (!context.deps.localSourceSupported || context.deps.localAdmission?.() !== true) return
  try {
    const { rules, rulesDigest } = resolveRules(context, 'v1')
    await session.locked(async () => {
      signal.throwIfAborted()
      if (session.closingOrClosed || session.d.log.parent) return
      const rulesEventSeq = session.lastSeq + 1,
        identitySeq = rulesEventSeq + 1,
        streamId = randomUUID()
      const rows = [
        session.ev('x/observer/rules', { rules, rulesDigest }, { ignorable: true }),
        session.ev('x/observer/identity', { streamId, rulesDigest, rulesEventSeq }, { ignorable: true }),
        session.ev(
          'x/observer/local-admission',
          { schemaVersion: 1, rulesEventSeq, identitySeq, rulesDigest },
          { ignorable: true },
        ),
      ]
      await session.append(rows, {
        commitCheck: () => {
          signal.throwIfAborted()
          if (session.lastSeq !== rulesEventSeq - 1) observerDenied('observerWriterMoved')
        },
      })
      // Initial local facts confer no send authority: every grant/send still requires verified continuity.
      const record = context.localAdmissions.get(session.key)
      if (record) {
        record.streamId = streamId
        record.identitySeq = identitySeq
        record.initial = true
        record.generation++
      } else if (context.localAdmissions.size < 1024)
        context.localAdmissions.set(session.key, { streamId, identitySeq, initial: true, generation: 1 })
    }, signal)
  } catch {
    signal.throwIfAborted()
    // Optional local recording cannot refuse conversation. No later current-rules retrofit is allowed.
    await session
      .diag('observer-local-admission-unavailable', { state: 'projectionRulesUnavailable' })
      .catch(() => undefined)
  }
}

/** Internal local owner operation: policy checked, no delivery admission or outside witness. */
export async function rebuildLocal(
  context: ObserverContext,
  id: string,
  raw: { expectedPolicyRevision?: number },
  signal: AbortSignal,
) {
  const input = observerInput(raw, Object.keys(raw).length ? ['expectedPolicyRevision'] : [])
  if (
    input.expectedPolicyRevision !== undefined &&
    (!Number.isSafeInteger(input.expectedPolicyRevision) || input.expectedPolicyRevision < 0)
  )
    observerDenied()
  const fallback = resolveRules(context, 'v1')
  const work = async ({
    session,
    facts,
    append,
  }: Pick<import('./observer-writer.js').ObserverTransaction, 'session' | 'facts' | 'append'>) => {
    const bound = facts.boundRules(),
      existing = facts.rebuild()
    const rulesEvent = bound
      ? context.requireRules(facts, bound.digest)
      : { seq: await append('x/observer/rules', fallback), data: fallback }
    if (existing && existing.data.rulesDigest !== rulesEvent.data.rulesDigest)
      observerDenied('observerRebuildAlreadyBound')
    let streamId = facts.identity?.streamId
    if (!streamId) {
      if (facts.imported || session.d.log.parent) observerDenied('observerContinuationRequired')
      streamId = randomUUID()
      await append('x/observer/identity', {
        streamId,
        rulesDigest: rulesEvent.data.rulesDigest,
        rulesEventSeq: rulesEvent.seq,
      })
    }
    const data = { rulesDigest: rulesEvent.data.rulesDigest, fromSeq: 1, toSeq: session.lastSeq }
    const binding = existing ?? { seq: await append('x/observer/rebuild-binding', data), data }
    return { rulesEvent, binding, streamId }
  }
  const query = { rulesDigest: fallback.rulesDigest, rebuild: true }
  if (context.deps.authorizeLocalRebuild) return context.transactLocal(id, signal, work, query)
  return context.transact(
    id,
    signal,
    async (tx) => {
      if (input.expectedPolicyRevision === undefined) observerDenied('observerPolicyUnavailable')
      context.revision(tx.policy, input.expectedPolicyRevision)
      return work(tx)
    },
    query,
  )
}

/** Only a live creation capability can enroll an initial witness; a replayed marker is insufficient. */
export async function reconcileLocal(context: ObserverContext, id: string, signal: AbortSignal) {
  const created = context.localAdmissions.get(id)
  if (created?.initial && created.streamId) {
    const revision = await context.transact(id, signal, async ({ session, facts, policy }) => {
      if (
        session.d.log.parent ||
        facts.imported ||
        facts.identity?.streamId !== created.streamId ||
        facts.identity?.lineage
      )
        observerDenied('observerContinuationRequired')
      return policy.revision
    })
    await context.deps.continuity.enroll(id, created.streamId, signal)
    if ((await context.deps.continuity.inspect(id, signal)).state !== 'continuous')
      observerDenied('observerContinuityUnavailable')
    await context.transact(id, signal, async ({ facts, policy }) => {
      if (facts.identity?.streamId !== created.streamId || policy.revision !== revision)
        observerDenied('observerAuthorityChanged')
    })
    if (context.localAdmissions.get(id) !== created) observerDenied('observerAuthorityChanged')
    created.initial = false
    if (created.birth && context.deps.continuity.executeRecovery)
      return repairObserverOrigins(context, id, signal)
    context.clearBlocked(id)
    if (!created.birth && context.localAdmissions.get(id) === created) context.localAdmissions.delete(id)
    return
  }
  if (created?.birth) {
    if (context.deps.continuity.executeRecovery) return repairObserverOrigins(context, id, signal)
    return
  }
  if (context.deps.localSourceSupported === true) {
    const session = await context.deps.session(id, signal)
    const state = context.dirty.get(session)
    if (context.pending.get(id)?.origin || (state && !state.proof))
      return repairObserverOrigins(context, id, signal)
    if (
      !state &&
      context.recovery &&
      !context.recovery.owner(session) &&
      context.deps.continuity.executeRecovery
    )
      return repairObserverOrigins(context, id, signal, true)
  }
}
