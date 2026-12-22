import {
  additiveServiceGuard,
  enqueueSystemInput,
  type Host,
  type HostSession,
  isValidNavigationCardPackageId,
  withLock,
} from '@agnes/host'
import {
  type Actor,
  type NavigationCardPayload,
  parseNavigationCardProjection,
  rpcError,
  type SystemInput,
} from '@agnes/protocol'
import { deliverBoundSystemInput } from './profile-commands.js'

/** The process writing the ledger owns the approval lock until Core's durable append settles. */
export async function deliverHandoffInput(
  session: HostSession,
  host: Host,
  input: Record<string, unknown>,
): Promise<number> {
  const { handoff, commandId } = input
  if (
    !handoff ||
    typeof handoff !== 'object' ||
    !('directory' in handoff) ||
    typeof handoff.directory !== 'string' ||
    !('proof' in handoff) ||
    input.targetActorId !== session.d.actor.id ||
    (input.targetActorOrg !== undefined && input.targetActorOrg !== session.d.actor.org) ||
    typeof commandId !== 'string' ||
    session.closingOrClosed ||
    input.laneId !== session.lane ||
    input.generationId !== (host.sessionGeneration?.(session.key) ?? host.profile.hash)
  )
    throw rpcError('CAPABILITY_DENIED')
  const directory = handoff.directory
  const proof = handoff.proof
  if (
    !proof ||
    typeof proof !== 'object' ||
    !('packageId' in proof) ||
    typeof proof.packageId !== 'string' ||
    !('extension' in proof) ||
    typeof proof.extension !== 'string' ||
    !('integrity' in proof) ||
    typeof proof.integrity !== 'string' ||
    !('service' in proof) ||
    typeof proof.service !== 'string'
  )
    throw rpcError('CAPABILITY_DENIED')
  const entry = {
    packageId: proof.packageId,
    owner: proof.extension,
    integrity: proof.integrity,
    capability: { name: proof.service },
  }
  let navigationCard: { packageId: string; card: NavigationCardPayload } | undefined
  if (input.navigationCard !== undefined) {
    const raw = input.navigationCard
    const proto = raw && typeof raw === 'object' ? Object.getPrototypeOf(raw) : undefined
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      (proto !== Object.prototype && proto !== null) ||
      !('packageId' in raw) ||
      !isValidNavigationCardPackageId(raw.packageId) ||
      raw.packageId !== proof.packageId
    )
      throw rpcError('CAPABILITY_DENIED')
    const parsed = parseNavigationCardProjection((raw as { card?: unknown }).card)
    if (parsed.ok) navigationCard = { packageId: proof.packageId, card: parsed.value }
  }
  return withLock(directory, async () => {
    try {
      additiveServiceGuard(host, proof, directory)(entry, 'client-web')
    } catch {
      // The supervisor reconciles exact authorization before it can classify this refusal.
      throw rpcError('SEMANTIC_REJECTED', { reason: 'HANDOFF_AUTHORIZATION_UNAVAILABLE' })
    }
    try {
      return await enqueueSystemInput(
        session,
        commandId,
        input.system as SystemInput,
        input.actor as Actor,
        new AbortController().signal,
        'next-turn',
        true,
        navigationCard,
      )
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'detail' in error &&
        error.detail &&
        typeof error.detail === 'object' &&
        'reason' in error.detail &&
        error.detail.reason === 'FIRST_INPUT_TAKEN'
      )
        throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_FIRST_INPUT_TAKEN' })
      throw error
    }
  })
}

export function deliverSessionSystemInput(session: HostSession, host: Host, input: Record<string, unknown>) {
  return input.handoff === undefined
    ? deliverBoundSystemInput(session, host, input)
    : deliverHandoffInput(session, host, input)
}
