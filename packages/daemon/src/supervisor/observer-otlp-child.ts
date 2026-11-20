import type { OtlpScope, OtlpSession } from './observer-otlp-state.js'

/** What a settled child session leaves for a same-Worker re-activation: its recorded cut, no reservation. */
export type OtlpSettledChild = {
  worker: Readonly<{ link: object; generation: number }>
  startDigest: string
  otlpGrants: number
  throughSeq: number
  integrityDigest: string
  /** The re-activation's prefix proof, between its prepare and settle. */
  prepared?: import('./observer-otlp-state.js').OtlpRootProof
}

/**
 * The Host answered root admission with exactly `{supported: false}`, so nothing was published.
 * Same message as every other root refusal.
 */
export class OtlpRootRefused extends Error {
  constructor() {
    super('observerOtlpUnavailable')
  }
}

/** Thrown for a child session when the Host refuses its live-child target in root admission or install. */
export class OtlpChildRefused extends Error {
  constructor() {
    super('observerOtlpUnavailable')
  }
}

/**
 * Ends a live child's OTLP session for good (I-1). After every scope's original retirement, the reset
 * originals and any retained native work have drained, its progress retires against its own recorded cut and
 * its frontier reservation is released. An index already proven verified by a reset receipt is not read
 * again; an unverified one (or a failed verify) keeps every charge, as for any session. Returns the recorded
 * cut once settled.
 */
export async function settleOtlpChild(
  session: OtlpSession,
  retire: (scope: OtlpScope) => Promise<void>,
): Promise<{ throughSeq: number; integrityDigest: string } | undefined> {
  session.fenced = true
  session.progress.fence()
  await Promise.all([...session.scopes.values()].map(retire))
  await Promise.all(session.resetOriginals ?? [])
  if (session.nativeRetained && !session.nativeRetained.settled) await session.nativeRetained.drained
  const head = session.progress.snapshot()
  if (!head) return
  if (session.reset) {
    if (!session.reset.verified) return
  } else await session.progress.verify()
  const cut = { throughSeq: head.proofThrough, integrityDigest: head.digest }
  await session.progress.retire(cut)
  session.progress.releaseFrontier()
  return cut
}
