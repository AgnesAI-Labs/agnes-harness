import { chargeToMicrocredits } from '@agnes/core-child-control/child/credits'
import { hasChildControl } from '@agnes/core-child-control/child/store'
import type { Seq } from '@agnes/core-common/types'
import { budgetEffectIdError } from '@agnes/extension-api'
import type { SessionImpl } from '../step/session.js'
import type { TreePermit } from './runtime-budget.js'

export const lastTreePermit = new WeakMap<object, TreePermit>()

export function setTreePermit(s: SessionImpl, permit: TreePermit): void {
  lastTreePermit.set(s.loopScope, permit)
}

export function primaryReservationPrefix(sessionKey: string) {
  if (!budgetEffectIdError(sessionKey)) return `preflight:${sessionKey}:`
  // Encode code units so even an unpaired surrogate retains its own identity.
  return `preflight-u16:${Buffer.from(sessionKey, 'utf16le').toString('hex')}:`
}

/** Session prefix, last ledger sequence, then the id of the inference effect the hold funds. */
export function primaryReservationId(s: SessionImpl, effectId: string) {
  return `${primaryReservationPrefix(s.key)}${s.lastSeq}:${effectId}`
}

/** The effect a reservation id names. Only a primary reservation wraps it in the session prefix. */
export function reservedEffectId(sessionKey: string, reservationId: string) {
  const prefix = primaryReservationPrefix(sessionKey)
  return reservationId.startsWith(prefix)
    ? reservationId.slice(prefix.length).replace(/^\d+:/, '')
    : reservationId
}

export function treePermitOf(s: SessionImpl, owner: object = s.loopScope): TreePermit | undefined {
  return lastTreePermit.get(owner)
}

/** Once admission finishes, the physical request owns its permit across intervening awaits. */
export function bindPrimaryPermit(owner: object, wire: object) {
  const permit = lastTreePermit.get(owner)
  if (permit && wire !== owner) {
    lastTreePermit.delete(owner)
    lastTreePermit.set(wire, permit)
  }
}

export function clearTreePermit(s: SessionImpl): void {
  lastTreePermit.delete(s.loopScope)
}

/** Release a reservation when the request is refused before any provider effect can start. */
export async function releaseTreeReservation(s: SessionImpl, owner: object = s.loopScope): Promise<void> {
  const permit = lastTreePermit.get(owner)
  if (!permit) return
  try {
    const storage = s.d.log.storage
    if (hasChildControl(storage))
      await storage.releaseReservation(
        permit.writerGeneration === undefined
          ? permit.permitId
          : { permitId: permit.permitId, writerGeneration: permit.writerGeneration },
      )
  } finally {
    lastTreePermit.delete(owner)
  }
}

/** Transfer a primary hold to a deferred receipt before a public iterator releases its scope. */
export function takeTreeSpend(
  s: SessionImpl,
  dispatched?: () => boolean,
  owner: object = s.loopScope,
):
  | ((credits: number | undefined, seq: Seq, source?: 'gateway' | 'estimated' | 'unknown') => Promise<void>)
  | undefined {
  const storage = s.d.log.storage
  if (!hasChildControl(storage)) return undefined
  const permit = lastTreePermit.get(owner)
  if (!permit) return undefined
  lastTreePermit.delete(owner)
  return async (credits, originSeq, source = credits === undefined ? 'unknown' : 'estimated') => {
    if (dispatched && !dispatched()) {
      await storage.releaseReservation({
        permitId: permit.permitId,
        writerGeneration: permit.writerGeneration!,
      })
      return
    }
    await storage.settleOrigin({
      permitId: permit.permitId,
      ...(permit.writerGeneration === undefined ? {} : { writerGeneration: permit.writerGeneration }),
      originSessionKey: s.key,
      originCostSeq: originSeq,
      actualMicro: credits === undefined ? null : chargeToMicrocredits(credits),
      complete: credits !== undefined,
      creditSource: credits === undefined ? 'unknown' : source,
    })
  }
}

export async function settleTreeSpend(
  s: SessionImpl,
  credits: number | undefined,
  originSeq: Seq,
  source?: 'gateway' | 'estimated' | 'unknown',
): Promise<void> {
  await takeTreeSpend(s)?.(credits, originSeq, source)
}
