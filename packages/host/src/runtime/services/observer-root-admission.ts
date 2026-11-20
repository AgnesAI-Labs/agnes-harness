import type { Kernel } from '@agnes/core'
import type { ObserverReadPort, ObserverReadSnapshot } from '@agnes/observability/contract'
import { createOriginalObserverTurnAdmission } from '@agnes/observability/contract'
import {
  type EventEnvelope,
  inspectJsonData,
  jcs,
  type ObserverGrant,
  sha256Hex,
  validateAgainst,
} from '@agnes/protocol'
import { ObserverGrant as GrantSchema } from '@agnes/protocol/gen/session-v1'
import {
  isObserverChildTarget,
  type ObserverChildLiveReader,
  type ObserverChildTarget,
} from './observer-child-live.js'
import { observerOwnBirth, observerParentPrefix, verifyObserverBirthLineage } from './observer-own-birth.js'
import {
  type createObserverSourceCurrent,
  observerSourceBinding,
  observerSourceControl,
} from './observer-source-current.js'

type Prefix = { sourceProof: { throughSeq: number; integrityDigest: string } }
type Query = Prefix & { grant: ObserverGrant; turnStartSeq: number; turnId: string }
/** Each closed query may name a delegated child target; it then admits only that same live child. */
function query(raw: unknown): { requested: Query | Prefix | undefined; child?: ObserverChildTarget } {
  const json = inspectJsonData(raw, 16 * 1024)
  if (!json.ok || !json.value || typeof json.value !== 'object' || Array.isArray(json.value))
    throw Error('observerSourceUnsupported')
  const { child, ...rest } = json.value as Record<string, unknown>
  if (Object.hasOwn(json.value, 'child') && !isObserverChildTarget(child))
    throw Error('observerSourceUnsupported')
  return { requested: prefixQuery(rest), ...(child ? { child: child as ObserverChildTarget } : {}) }
}
function prefixQuery(raw: Record<string, unknown>): Query | Prefix | undefined {
  const keys = Object.keys(raw).sort().join()
  if (!keys) return
  const value = raw as unknown as Query
  if (
    !value.sourceProof ||
    Object.keys(value.sourceProof).sort().join() !== 'integrityDigest,throughSeq' ||
    !Number.isSafeInteger(value.sourceProof.throughSeq) ||
    value.sourceProof.throughSeq < 1 ||
    !/^[a-f0-9]{64}$/.test(value.sourceProof.integrityDigest)
  )
    throw Error('observerSourceUnsupported')
  if (keys === 'sourceProof') return value as Prefix
  if (
    keys !== 'grant,sourceProof,turnId,turnStartSeq' ||
    !validateAgainst(GrantSchema, value.grant).ok ||
    value.grant.channel !== 'otlp' ||
    !Number.isSafeInteger(value.turnStartSeq) ||
    value.turnStartSeq < 1 ||
    value.turnId !== sha256Hex(jcs([value.grant.streamId, value.turnStartSeq])) ||
    value.sourceProof.throughSeq < value.turnStartSeq
  )
    throw Error('observerSourceUnsupported')
  return value
}
async function closeOriginal(original: ObserverReadSnapshot, token: { refuse(): void }) {
  try {
    await original.close()
  } catch (error) {
    token.refuse()
    throw error
  }
}
/** Locally minted default-factory provenance and SAME verified physical original start. */
export async function readObserverRoot(
  input: {
    kernel: Kernel
    continuation?: import('@agnes/observability/contract').ObserverContinuityPort['inspect']
    sourceCurrent?: ReturnType<typeof createObserverSourceCurrent>
    root?(id: string, signal: AbortSignal): Promise<NonNullable<ReturnType<Kernel['get']>>>
    child?: ObserverChildLiveReader
  },
  source: ObserverReadPort,
  id: string,
  signal: AbortSignal,
  raw: unknown = {},
) {
  if (!input.root || !source.snapshot || !input.sourceCurrent) return { supported: false as const }
  let actual: NonNullable<ReturnType<Kernel['get']>>,
    requested: Query | Prefix | undefined,
    resolve: () => Promise<NonNullable<ReturnType<Kernel['get']>>>,
    delegation: Parameters<typeof observerOwnBirth>[2]
  try {
    const parsed = query(raw)
    requested = parsed.requested
    const { child } = parsed,
      reader = input.child,
      root = input.root
    if (child && !reader) throw Error('observerSourceUnsupported')
    // A child target never falls back to the ordinary root, which refuses every task-record child.
    resolve = child ? async () => (await reader!.target(id, child, signal)).session : () => root(id, signal)
    if (child) {
      const value = await reader!.target(id, child, signal)
      delegation = { kind: value.live.kind, creationId: value.live.creationId }
      actual = value.session
    } else actual = await resolve()
  } catch {
    return { supported: false as const }
  }
  const targetQuery = requested && 'grant' in requested ? requested : undefined
  const token = input.sourceCurrent.begin(id, actual),
    head = actual.lastSeq
  if (!head || input.kernel.get(id) !== actual || (requested && requested.sourceProof.throughSeq > head)) {
    token.refuse()
    token.discard()
    return { supported: false as const }
  }
  let sourceClosed = false,
    published = false
  try {
    const birth = observerOwnBirth(id, actual.d.log.parent, delegation)
    let inherited: Awaited<ReturnType<typeof observerParentPrefix>>
    try {
      inherited = await observerParentPrefix(source, actual.d.log.parent, signal)
    } catch {
      token.refuse()
      sourceClosed = true
      return { supported: false as const }
    }
    let original: Awaited<ReturnType<NonNullable<ObserverReadPort['snapshot']>>>
    try {
      original = await source.snapshot(id, head, signal)
    } catch (error) {
      token.refuse()
      throw error
    }
    let startDigest: string | undefined,
      target: Readonly<EventEnvelope> | undefined,
      currentGrant: ObserverGrant | undefined,
      streamId: string | undefined,
      grantActorDigest: string | undefined,
      otlpGrants = 0,
      digest: string | undefined,
      valid = false,
      hasOrigins = false,
      unwitnessed = false
    try {
      const prefixes = [requested?.sourceProof, token.originProof, inherited]
        .filter((value) => value !== undefined)
        .sort((a, b) => a.throughSeq - b.throughSeq)
      for (const prefix of prefixes)
        if (
          prefix.throughSeq > head ||
          (await original.integrityAt(prefix.throughSeq, signal)) !== prefix.integrityDigest
        )
          throw Error('observerSourceMismatch')
      for (let from = 1; from <= head; ) {
        const page = await original.scan(
          { fromSeq: from, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
          signal,
        )
        if (page.nextSeq <= from || page.nextSeq > head + 1) throw Error('observerSourceUnsupported')
        for (const event of page.events) {
          const control = observerSourceControl(event)
          if (control === 'unknown') throw Error('observerSourceUnsupported')
          if (!birth.fold(event)) continue
          if (event.type === 'x/observer/child-origin') {
            hasOrigins = true
            unwitnessed = !token.originsCurrent()
            if (unwitnessed) throw Error('observerOriginRepairRequired')
          }
          if (event.seq === targetQuery?.turnStartSeq) target = structuredClone(event)
          if (control !== 'otlp') continue
          if (event.type === 'x/observer/identity') {
            streamId = (event.data as { streamId: string }).streamId
            currentGrant = undefined
            grantActorDigest = undefined
          }
          if (event.type === 'x/observer/grant') {
            const grant = event.data as ObserverGrant
            if (!Number.isSafeInteger(++otlpGrants)) throw Error('observerSourceUnsupported')
            currentGrant = grant.streamId === streamId ? grant : undefined
            grantActorDigest = currentGrant ? sha256Hex(jcs(event.actor)) : undefined
          }
          if (event.type === 'x/observer/revoke') {
            currentGrant = undefined
            grantActorDigest = undefined
          }
        }
        from = page.nextSeq
      }
      startDigest = birth.result().startDigest
      digest = await original.integrityAt(head, signal)
      if (!startDigest || !/^[a-f0-9]{64}$/.test(digest) || input.kernel.get(id) !== actual)
        throw Error('observerSourceUnsupported')
      valid = true
    } catch {
      // F5: waiting for the witness is not a source fault; it never aborts the session's live scopes.
      if (!unwitnessed) token.refuse()
    } finally {
      await closeOriginal(original, token)
      sourceClosed = true
    }
    if (!valid || !startDigest || !digest || !token.current() || (hasOrigins && !token.originsCurrent()))
      return { supported: false as const }
    const own = birth.result()
    if (own.requiresContinuity) {
      if (!input.continuation) {
        token.refuse()
        return { supported: false as const }
      }
      try {
        if (own.lineage) await verifyObserverBirthLineage(source, id, head, digest, own.lineage, signal)
        const continuity = await input.continuation(id, signal)
        if (
          continuity.state !== 'continuous' ||
          !continuity.continuityId ||
          (currentGrant && currentGrant.continuityId !== continuity.continuityId)
        )
          throw Error('observerContinuityUnavailable')
      } catch {
        token.refuse()
        return { supported: false as const }
      }
    }
    if (targetQuery) {
      if (
        target?.type !== 'turn/start' ||
        target.lane !== actual.lane ||
        jcs(targetQuery.grant) !== jcs(currentGrant ?? null)
      )
        return { supported: false as const }
      const admission = createOriginalObserverTurnAdmission(targetQuery.grant, actual.lane, target, head)
      let second: typeof original
      let eligible = false
      try {
        sourceClosed = false
        second = await source.snapshot(id, head, signal)
      } catch (error) {
        token.refuse()
        throw error
      }
      try {
        for (let from = 1; from <= head; ) {
          const page = await second.scan(
            { fromSeq: from, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
            signal,
          )
          if (page.nextSeq <= from || page.nextSeq > head + 1) throw Error('observerSourceUnsupported')
          admission.fold(page.events)
          from = page.nextSeq
        }
        if ((await second.integrityAt(head, signal)) !== digest) throw Error('observerSourceMismatch')
        eligible = admission.result().eligible
      } catch {
        token.refuse()
        valid = false
      } finally {
        await closeOriginal(second, token)
        sourceClosed = true
      }
      if (valid && !eligible) return { supported: false as const }
    }
    signal.throwIfAborted()
    if (
      !valid ||
      !token.current() ||
      input.kernel.get(id) !== actual ||
      (await resolve().catch(() => undefined)) !== actual
    ) {
      token.refuse()
      return { supported: false as const }
    }
    if (hasOrigins && !token.originsCurrent()) return { supported: false as const }
    const sourceBinding = targetQuery
      ? token.publish(currentGrant, startDigest, grantActorDigest, hasOrigins)
      : currentGrant && grantActorDigest
        ? observerSourceBinding(currentGrant, startDigest)
        : undefined
    published = !!targetQuery && !!sourceBinding
    return {
      supported: true as const,
      throughSeq: head,
      integrityDigest: digest,
      startDigest,
      otlpGrants,
      ...(sourceBinding ? { sourceBinding } : {}),
      ...(currentGrant && grantActorDigest ? { grant: structuredClone(currentGrant), grantActorDigest } : {}),
    }
  } finally {
    if (sourceClosed && !published) token.discard()
  }
}
