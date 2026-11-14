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

export type ObserverTransaction<P extends ObserverPolicy | undefined = ObserverPolicy> = {
  session: HostSession
  facts: ObserverFacts
  actor: Actor
  policy: P
  append(type: string, data: unknown): Promise<number>
  generation(channel?: string): void
}

export function createObserverContext(deps: ObserverAuthorityDeps) {
  const blocked = new Set<string>()
  const localAdmissions = new Map<string, { streamId: string; identitySeq: number }>()
  const pending = new Map<string, { seq: number; sourcePolicyRevision: number }>()
  const runTransaction = async <T, P extends ObserverPolicy | undefined>(
    id: string,
    signal: AbortSignal,
    work: (ctx: ObserverTransaction<P>) => Promise<T>,
    query: ObserverFactQuery,
    authorize: () => Promise<{ actor: Actor; policy: P }>,
    local = false,
  ): Promise<T> => {
    signal.throwIfAborted()
    const generations = new Map(
      [undefined, 'otlp', 'usage', 'trajectory'].map((channel) => [
        channel,
        deps.authorityGeneration?.(id, channel as never),
      ]),
    )
    const generation = (channel?: string) => {
      if (deps.authorityGeneration?.(id, channel as never) !== generations.get(channel))
        observerDenied('observerAuthorityChanged')
    }
    const initial = await authorize()
    const session = await deps.session(id, signal)
    for (;;) {
      signal.throwIfAborted()
      const head = session.lastSeq
      const facts = await observerFacts(session, signal, query, head)
      const outcome = await session.locked(async () => {
        if (session.lastSeq !== head) return { retry: true as const }

        signal.throwIfAborted()
        if (session.closingOrClosed) observerDenied('observerSessionClosed')
        const current = await authorize()
        if (!sameActor(initial.actor, current.actor)) observerDenied()
        const policy = current.policy
        if (!local) {
          if (
            !policy ||
            !Number.isSafeInteger(policy.revision) ||
            policy.revision < 0 ||
            typeof policy.telemetryDisabled !== 'boolean' ||
            !Array.isArray(policy.destinations) ||
            (policy.policyNamespaceId !== undefined && !/^[0-9a-f]{64}$/.test(policy.policyNamespaceId)) ||
            (policy.minimumGrantRevisionByChannel !== undefined &&
              (!policy.minimumGrantRevisionByChannel ||
                Object.keys(policy.minimumGrantRevisionByChannel).sort().join() !== 'otlp,trajectory,usage' ||
                Object.values(policy.minimumGrantRevisionByChannel).some(
                  (floor) => !Number.isSafeInteger(floor) || floor < 0 || floor > policy.revision,
                )))
          )
            observerDenied('observerPolicyUnavailable')
        }
        if (session.lastSeq !== head) return { retry: true as const }
        const append = async (type: string, data: unknown) => {
          signal.throwIfAborted()
          if (
            local &&
            !['x/observer/rules', 'x/observer/identity', 'x/observer/rebuild-binding'].includes(type)
          )
            observerDenied()
          const latest = await authorize()
          if (!sameActor(latest.actor, current.actor) || jcs(latest.policy ?? null) !== jcs(policy ?? null))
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
              const admitted = await authorize()
              signal.throwIfAborted()
              if (
                !sameActor(admitted.actor, current.actor) ||
                jcs(admitted.policy ?? null) !== jcs(policy ?? null)
              )
                observerDenied('observerAuthorityChanged')
            },
            commitCheck: () => {
              signal.throwIfAborted()
              generation((data as { channel?: string }).channel)
              if (session.lastSeq !== expected - 1) observerDenied('observerWriterMoved')
            },
          })
          if (result.seqs[0] !== expected || result.seqs.length !== 1)
            observerDenied('observerFactNotPersisted')
          facts.committed({
            ...row,
            v: 1,
            seq: expected,
            id: '00000000000000000000000000',
            ts: new Date(0).toISOString(),
          } as never)
          if (
            ['identity', 'grant', 'revoke', 'prepared', 'receipt'].some(
              (name) => type === `x/observer/${name}`,
            )
          ) {
            blocked.add(id)
            pending.set(id, { seq: expected, sourcePolicyRevision: facts.sourcePolicyRevision })
          }
          return expected
        }
        if (policy?.telemetryDisabled) {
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
          value: await work({ session, facts, actor: current.actor, policy, append, generation }),
        }
      }, signal)
      if (!outcome.retry) return outcome.value
    }
  }
  const transact = <T>(
    id: string,
    signal: AbortSignal,
    work: (ctx: ObserverTransaction) => Promise<T>,
    query: ObserverFactQuery = {},
  ) => runTransaction(id, signal, work, query, () => deps.authorize(id, signal))
  const transactLocal = <T>(
    id: string,
    signal: AbortSignal,
    work: (ctx: ObserverTransaction<undefined>) => Promise<T>,
    query: ObserverFactQuery = {},
  ) =>
    runTransaction(
      id,
      signal,
      work,
      query,
      async () => {
        if (!deps.authorizeLocalRebuild) observerDenied('observerSourceUnsupported')
        return { actor: await deps.authorizeLocalRebuild(id, signal), policy: undefined }
      },
      true,
    )
  const revision = (policy: ObserverPolicy, expected: number) => {
    if (!Number.isSafeInteger(expected) || policy.revision !== expected)
      observerDenied('observerPolicyChanged')
  }
  const witness = async (id: string, signal: AbortSignal) => {
    const head = await transact(id, signal, async ({ session, facts }) => ({
      seq: session.lastSeq,
      sourcePolicyRevision: facts.sourcePolicyRevision,
    }))
    const digest = await deps.integrityAt(id, head.seq, signal)
    if (!/^[0-9a-f]{64}$/.test(digest)) observerDenied('observerIntegrityUnavailable')
    await deps.continuity.witness(
      id,
      { seq: head.seq, integrityDigest: digest, policyRevision: head.sourcePolicyRevision },
      signal,
    )
    if ((pending.get(id)?.seq ?? Infinity) <= head.seq) pending.delete(id)
  }
  const flush = async (id: string, signal: AbortSignal) => {
    if (!pending.has(id)) return
    await witness(id, signal)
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
      current.policyRevision > policy.revision ||
      current.policyRevision < (policy.minimumGrantRevisionByChannel?.[grant.channel] ?? policy.revision) ||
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
    transactLocal,
    revision,
    witness,
    currentGrant,
    channelAllowed,
    flush,
    requireRules,
  }
}
export type ObserverContext = ReturnType<typeof createObserverContext>
