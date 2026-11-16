import type { ObserverWriterPort } from '@agnes/observability/contract'
import type { ObserverGrant } from '@agnes/protocol'
import { jcs, validateAgainst } from '@agnes/protocol'
import {
  ObserverPrepared as PreparedSchema,
  ObserverReceipt as ReceiptSchema,
} from '@agnes/protocol/gen/session-v1'
import { type ObserverContext, observerDenied } from './observer-writer.js'

export async function prepare(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['prepare']>
) {
  const { deps, blocked, transact, witness, currentGrant } = context
  const manifest = structuredClone(raw)
  if (!validateAgainst(PreparedSchema, manifest).ok) observerDenied()
  if ((await deps.continuity.inspect(id, signal)).state !== 'continuous' || blocked.has(id))
    observerDenied('observerContinuityUnavailable')
  const written = await transact(
    id,
    signal,
    async ({ session, facts, policy, actor, append }) => {
      const grant = facts.grant(manifest.channel)
      if (!grant) observerDenied('observerGrantInactive')
      currentGrant(facts, policy, grant, actor)
      if (
        manifest.streamId !== grant.streamId ||
        manifest.epoch !== grant.epoch ||
        manifest.destinationId !== grant.destinationId ||
        manifest.rulesDigest !== grant.rulesDigest ||
        (manifest.channel === 'trajectory' &&
          (manifest.fromSeq <= grant.grantCut ||
            manifest.toSeq > session.lastSeq ||
            manifest.fromSeq > manifest.toSeq)) ||
        deps.verifyPrepared?.(id, manifest, grant) !== true
      )
        observerDenied('observerPreparedUnverified')
      const previous = facts.prepared(manifest.batchId)
      if (previous) {
        if (jcs(previous.data) !== jcs(manifest)) observerDenied('observerPreparedConflict')
        return { seq: previous.seq, revision: policy.revision }
      }
      blocked.add(id)
      return { seq: await append('x/observer/prepared', manifest), revision: policy.revision }
    },
    { batchId: manifest.batchId },
  )
  blocked.add(id)
  await witness(id, signal)
  context.clearBlocked(id)
  return { seq: written.seq }
}

export async function acknowledge(
  context: ObserverContext,
  ...[id, raw, signal]: Parameters<ObserverWriterPort['acknowledge']>
) {
  const { deps, blocked, transact, witness, currentGrant } = context
  const receipt = structuredClone(raw)
  if (
    !validateAgainst(ReceiptSchema, receipt).ok ||
    blocked.has(id) ||
    (await deps.continuity.inspect(id, signal)).state !== 'continuous'
  )
    observerDenied('observerReceiptUnverified')
  const written = await transact(
    id,
    signal,
    async ({ facts, policy, actor, append }) => {
      const grant = facts.grant(receipt.channel),
        prepared = facts.prepared(receipt.batchId)
      if (!grant || !prepared || deps.verifyReceipt?.(id, receipt, prepared.data) !== true)
        observerDenied('observerReceiptUnverified')
      currentGrant(facts, policy, grant, actor)
      if (
        receipt.streamId !== grant.streamId ||
        receipt.epoch !== grant.epoch ||
        receipt.destinationId !== grant.destinationId
      )
        observerDenied('observerReceiptUnverified')
      const source = prepared.data
      if (
        source.channel !== receipt.channel ||
        source.streamId !== receipt.streamId ||
        source.epoch !== receipt.epoch ||
        source.destinationId !== receipt.destinationId ||
        (source.channel === 'usage' &&
          receipt.channel === 'usage' &&
          receipt.accepted.some((record) => !source.records.some((r) => jcs(r) === jcs(record)))) ||
        (source.channel === 'trajectory' &&
          receipt.channel === 'trajectory' &&
          (source.payloadDigest !== receipt.payloadDigest ||
            receipt.acceptedThrough > source.toSeq ||
            receipt.acceptedThrough < source.fromSeq))
      )
        observerDenied('observerReceiptUnverified')
      blocked.add(id)
      return { seq: await append('x/observer/receipt', receipt), revision: policy.revision }
    },
    { batchId: receipt.batchId },
  )
  await witness(id, signal)
  context.clearBlocked(id)
  return { seq: written.seq }
}

export async function admitRequest<T>(
  context: ObserverContext,
  id: string,
  grant: ObserverGrant,
  signal: AbortSignal,
  start: () => T | Promise<T>,
): Promise<T> {
  const { deps, blocked, transact, currentGrant } = context
  grant = structuredClone(grant)
  const source = deps.source
  if (!source) observerDenied('observerSourceUnsupported')
  if (!Number.isSafeInteger(grant.grantCut) || grant.grantCut < 0) observerDenied('observerGrantInactive')
  await deps.authorize(id, signal)
  for (;;) {
    const sourceSession = await deps.session(id, signal)
    const sourceHead = sourceSession.lastSeq
    const [digest, expectedDigest, privacy] = await Promise.all([
      source.integrityAt(id, grant.grantCut, signal),
      deps.integrityAt(id, grant.grantCut, signal),
      source.privacy(id, signal),
    ])
    if (!/^[0-9a-f]{64}$/.test(digest) || digest !== expectedDigest) observerDenied('observerSourceMismatch')
    if (
      typeof privacy?.memory !== 'boolean' ||
      (privacy.workspace !== undefined && typeof privacy.workspace !== 'string') ||
      !Array.isArray(privacy.privateRoots) ||
      privacy.privateRoots.some((root) => typeof root !== 'string')
    )
      observerDenied('observerSourceUnsupported')
    if (blocked.has(id) || (await deps.continuity.inspect(id, signal)).state !== 'continuous')
      observerDenied('observerContinuityUnavailable')
    const result = await transact(
      id,
      signal,
      async ({ session, facts, policy, actor, append, generation }) => {
        if (blocked.has(id)) observerDenied('observerContinuityUnavailable')
        if (session.lastSeq !== sourceHead) return { retry: true as const }
        if (policy.telemetryDisabled && grant.channel !== 'otlp') {
          deps.fenceRequests(id, grant.channel, grant.destinationId)
          if (facts.grant(grant.channel))
            await append('x/observer/revoke', {
              channel: grant.channel,
              destinationId: grant.destinationId,
              streamId: grant.streamId,
              epoch: facts.epoch(grant.channel) + 1,
              policyRevision: policy.revision,
              reason: 'environment',
            })
          observerDenied('observerPolicyDisabled')
        }
        const latest = await deps.authorize(id, signal)
        if (jcs(latest.actor) !== jcs(actor) || jcs(latest.policy) !== jcs(policy))
          observerDenied('observerAuthorityChanged')
        if (session.lastSeq !== sourceHead) return { retry: true as const }
        if (deps.source !== source) observerDenied('observerSourceUnsupported')
        currentGrant(facts, policy, grant, actor)
        signal.throwIfAborted()
        generation(grant.channel)
        return { retry: false as const, pending: start() }
      },
    ).catch(async (error) => {
      await context.flush(id, signal).catch(() => undefined)
      throw error
    })
    if (!result.retry) return await result.pending
  }
}
