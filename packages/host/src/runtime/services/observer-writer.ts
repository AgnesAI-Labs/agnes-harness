import type { ObserverChannel } from '@agnes/observability/contract'
import type { Actor, ObserverGrant } from '@agnes/protocol'
import { inspectJsonData, jcs, sha256Hex, validateEvent } from '@agnes/protocol'
import type { HostSession } from '../lifecycle/host.js'
import type { ObserverAuthorityDeps, ObserverPolicy } from './observer-authority.js'
import { type ObserverFactQuery, type ObserverFacts, observerFacts } from './observer-facts.js'
export function observerDenied(reason = 'observerAuthorityDenied'): never {
  throw new Error(reason)
}
export function observerInput<T>(input: T, keys: readonly string[]): T {
  const checked = inspectJsonData(input, 65536)
  if (
    !checked.ok ||
    !checked.value ||
    typeof checked.value !== 'object' ||
    Array.isArray(checked.value) ||
    Object.keys(checked.value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(checked.value as object, key))
  )
    observerDenied()
  return structuredClone(input)
}
const sameActor = (a: Actor, b: Actor) => jcs(a) === jcs(b)
const channelAllowed = (policy: ObserverPolicy, channel: ObserverChannel, destinationId: string) =>
  !(policy.telemetryDisabled && channel !== 'otlp') &&
  policy.destinations.some((d) => d.channel === channel && d.destinationId === destinationId)

export type ObserverTransaction = {
  session: HostSession
  facts: ObserverFacts
  actor: Actor
  policy: ObserverPolicy
  append(type: string, data: unknown): Promise<number>
}

export function createObserverContext(deps: ObserverAuthorityDeps) {
  const blocked = new Set<string>()
  const localAdmissions = new Map<string, { streamId: string; identitySeq: number }>()
  const pending = new Map<string, { seq: number; policyRevision: number }>()
  const transact = async <T>(
    id: string,
    signal: AbortSignal,
    work: (ctx: ObserverTransaction) => Promise<T>,
    query: ObserverFactQuery = {},
  ): Promise<T> => {
    signal.throwIfAborted()
    const initial = await deps.authorize(id, signal)
    const session = await deps.session(id, signal)
    for (;;) {
      signal.throwIfAborted()
      const head = session.lastSeq
      const facts = await observerFacts(session, signal, query, head)
      const outcome = await session.locked(async () => {
        if (session.lastSeq !== head) return { retry: true as const }

        signal.throwIfAborted()
        if (session.closingOrClosed) observerDenied('observerSessionClosed')
        const current = await deps.authorize(id, signal)
        if (!sameActor(initial.actor, current.actor)) observerDenied()
        const policy = current.policy
        if (
          !policy ||
          !Number.isSafeInteger(policy.revision) ||
          policy.revision < 0 ||
          typeof policy.telemetryDisabled !== 'boolean' ||
          !Array.isArray(policy.destinations)
        )
          observerDenied('observerPolicyUnavailable')
        if (session.lastSeq !== head) return { retry: true as const }
        const append = async (type: string, data: unknown) => {
          signal.throwIfAborted()
          const latest = await deps.authorize(id, signal)
          if (!sameActor(latest.actor, current.actor) || jcs(latest.policy) !== jcs(policy))
            observerDenied('observerPolicyChanged')
          const row = {
            type,
            data,
            actor: current.actor,
            origin: 'system',
            trust: 'trusted',
            lane: 'main',
            ignorable: true,
          }
          if (
            !validateEvent({
              ...row,
              v: 1,
              seq: session.lastSeq + 1,
              id: '00000000000000000000000000',
              ts: new Date(0).toISOString(),
            }).ok
          )
            observerDenied('observerInvalidFact')
          signal.throwIfAborted()
          const expected = session.lastSeq + 1
          const value = data as {
            grantCut?: number
            effectiveAfterSeq?: number
            toSeq?: number
            lineage?: { inheritedThrough: number }
          }
          const cut =
            type === 'x/observer/grant'
              ? value.grantCut
              : type === 'x/observer/rules-boundary'
                ? value.effectiveAfterSeq
                : type === 'x/observer/rebuild-binding'
                  ? value.toSeq
                  : type === 'x/observer/identity'
                    ? value.lineage?.inheritedThrough
                    : undefined
          if (cut !== undefined && cut !== expected - 1) observerDenied('observerWriterMoved')
          const result = await session.append([row as never], {
            beforeCommit: async () => {
              const admitted = await deps.authorize(id, signal)
              signal.throwIfAborted()
              if (!sameActor(admitted.actor, current.actor) || jcs(admitted.policy) !== jcs(policy))
                observerDenied('observerAuthorityChanged')
            },
            commitCheck: () => {
              signal.throwIfAborted()
              if (session.lastSeq !== expected - 1) observerDenied('observerWriterMoved')
            },
          })
          if (result.seqs[0] !== expected || result.seqs.length !== 1)
            observerDenied('observerFactNotPersisted')
          if (
            ['identity', 'grant', 'revoke', 'prepared', 'receipt'].some(
              (name) => type === `x/observer/${name}`,
            )
          ) {
            blocked.add(id)
            pending.set(id, { seq: expected, policyRevision: policy.revision })
          }
          return expected
        }
        if (policy.telemetryDisabled) {
          for (const grant of facts.grants().filter((grant) => grant.channel !== 'otlp')) {
            deps.fenceRequests(id, grant.channel, grant.destinationId)
            const epoch = facts.epoch(grant.channel) + 1
            await append('x/observer/revoke', {
              channel: grant.channel,
              destinationId: grant.destinationId,
              streamId: grant.streamId,
              epoch,
              policyRevision: policy.revision,
              reason: 'environment',
            })
            facts.markRevoked(grant.channel, epoch)
          }
        }
        return {
          retry: false as const,
          value: await work({ session, facts, actor: current.actor, policy, append }),
        }
      }, signal)
      if (!outcome.retry) return outcome.value
    }
  }
  const revision = (policy: ObserverPolicy, expected: number) => {
    if (!Number.isSafeInteger(expected) || policy.revision !== expected)
      observerDenied('observerPolicyChanged')
  }
  const witness = async (id: string, seq: number, policyRevision: number, signal: AbortSignal) => {
    const digest = await deps.integrityAt(id, seq, signal)
    if (!/^[0-9a-f]{64}$/.test(digest)) observerDenied('observerIntegrityUnavailable')
    await deps.continuity.witness(id, { seq, integrityDigest: digest, policyRevision }, signal)
    if ((pending.get(id)?.seq ?? Infinity) <= seq) pending.delete(id)
  }
  const flush = async (id: string, signal: AbortSignal) => {
    const last = pending.get(id)
    if (!last) return
    await witness(id, last.seq, last.policyRevision, signal)
    blocked.delete(id)
  }
  const requireRules = (facts: ObserverFacts, digest: string) => {
    const installed = facts.rules(digest)
    const implementation = installed && deps.rules(installed.data.rules.rulesVersion)
    if (!installed || !implementation || sha256Hex(jcs(implementation)) !== digest)
      return observerDenied('projectionRulesUnavailable')
    return installed
  }
  const currentGrant = (facts: ObserverFacts, policy: ObserverPolicy, grant: ObserverGrant, actor: Actor) => {
    const current = facts.grant(grant.channel)
    if (
      !current ||
      jcs(current) !== jcs(grant) ||
      current.policyRevision !== policy.revision ||
      !channelAllowed(policy, grant.channel, grant.destinationId) ||
      jcs(facts.grantActor(grant.channel)) !== jcs(actor)
    )
      observerDenied('observerGrantInactive')
  }
  return {
    deps,
    blocked,
    localAdmissions,
    transact,
    revision,
    witness,
    currentGrant,
    channelAllowed,
    flush,
    requireRules,
  }
}
export type ObserverContext = ReturnType<typeof createObserverContext>
