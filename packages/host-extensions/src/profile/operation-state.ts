import type { PreparedServiceEffect } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import { type Actor, type DecisionSnapshot, type ProfileServiceReceipt, rpcError } from '@agnes/protocol'
import type { ProfileOperation, ProfileOperationBinding } from './journal.js'

export function requireOperationBinding(
  operation: ProfileOperation,
  binding: ProfileOperationBinding | undefined,
): void {
  if (
    operation.additive?.rowId !== binding?.rowId ||
    operation.additive?.bindingDigest !== binding?.bindingDigest
  )
    throw rpcError('CAPABILITY_DENIED')
}

export function requireDecisionBinding(
  snapshot: DecisionSnapshot,
  actor: Actor,
  operation: ProfileOperation,
): void {
  const { requestedBy, operationId, spec } = snapshot.request
  const { subject } = spec
  if (
    requestedBy.id !== actor.id ||
    requestedBy.org !== actor.org ||
    operationId !== operation.receipt.operationId ||
    spec.key !== operation.key ||
    spec.purpose !== 'service.effect' ||
    !subject ||
    typeof subject !== 'object' ||
    !('digest' in subject) ||
    subject.digest !== operation.digest
  )
    throw rpcError('CAPABILITY_DENIED')
}

export function approvalStatus(
  snapshot: DecisionSnapshot,
  now: number,
): NonNullable<ProfileServiceReceipt['approvalStatus']> {
  if (snapshot.invalidation?.code === 'deadline' || snapshot.result?.reason === 'expired') return 'expired'
  if (snapshot.invalidation || snapshot.consumption) return 'withdrawn'
  if (snapshot.result?.reason === 'answered' && snapshot.result.response.option !== 'allowed-once')
    return 'rejected'
  if (snapshot.result && snapshot.result.reason !== 'answered') return 'withdrawn'
  if (snapshot.request.expiresAt !== null && now >= Date.parse(snapshot.request.expiresAt)) return 'expired'
  return snapshot.result ? 'allowed' : 'pending'
}

type OperationBase = Pick<ProfileOperation, 'key' | 'digest' | 'requestDigest' | 'input' | 'additive'> & {
  prepared: PreparedServiceEffect
}
type OperationIdentity = {
  actor: Actor
  source: string
  activationId: string
  entry: { owner: string; capability: { name: string } }
}
export function operationRow(
  id: OperationIdentity,
  base: OperationBase,
  receipt: ProfileServiceReceipt,
): ProfileOperation {
  return {
    ...base,
    prepared: base.prepared as unknown as JsonValue,
    control: null,
    actorId: id.actor.id,
    owner: id.entry.owner,
    source: id.source,
    service: id.entry.capability.name,
    activationId: id.activationId,
    receipt,
  }
}
/** A stated configuration revision is Host-prepared: bound as the resource revision, never plugin-prepared. */
export function hostPrepared(
  entry: { prepare?: unknown; capability: { name: string } },
  input: JsonValue,
  revision: string | undefined,
) {
  if (revision === undefined) return undefined
  // Only Host-registered managed configure effects reach here, and they have no preparation to skip.
  if (entry.prepare) throw rpcError('INTERNAL_ERROR')
  return { input, presentation: { service: entry.capability.name }, resourceRevision: revision }
}
