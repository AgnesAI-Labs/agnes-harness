import { jcs, type ObserverGrant } from '@agnes/protocol'
import type { OtlpSettledChild } from './observer-otlp-child.js'
import type { OtlpRootProof, OtlpSession } from './observer-otlp-state.js'

function refuse(): never {
  throw Error('observerOtlpActivationUnproved')
}
/** Explicit fresh grants use known original settlement; this never recovers a cold former owner. */
export async function prepareOtlpActivation(
  prior: OtlpSession | undefined,
  read: (input: unknown) => Promise<OtlpRootProof>,
  /** A same-Worker child session this owner already settled and dropped (I-1). */
  settled?: OtlpSettledChild,
) {
  if (!prior && settled) {
    const proof = await read({
      sourceProof: { throughSeq: settled.throughSeq, integrityDigest: settled.integrityDigest },
    })
    if (
      proof.startDigest !== settled.startDigest ||
      proof.otlpGrants !== settled.otlpGrants ||
      proof.throughSeq < settled.throughSeq
    )
      refuse()
    settled.prepared = proof
    return
  }
  if (!prior) {
    const proof = await read({})
    if (proof.otlpGrants !== 0) refuse()
    return
  }
  if (prior.nativeRetained && !prior.nativeRetained.settled) throw Error('observerOtlpNativeRetained')
  if (!prior.fenced) refuse()
  const originals = [...prior.scopes.values()].map((scope) => scope.retiring)
  if (originals.some((value) => !value)) refuse()
  await Promise.all(originals)
  await prior.progress.verify()
  const old = prior.progress.snapshot()
  if (!old) refuse()
  const proof = await read({ sourceProof: { throughSeq: old.proofThrough, integrityDigest: old.digest } })
  if (
    proof.startDigest !== prior.root.startDigest ||
    proof.otlpGrants !== prior.root.otlpGrants ||
    proof.throughSeq < old.proofThrough
  )
    refuse()
  prior.activationPrepared = proof
}
export async function settleOtlpActivation(
  prior: OtlpSession | undefined,
  proof: OtlpRootProof,
  grant: ObserverGrant,
  settled?: OtlpSettledChild,
) {
  if (!prior && settled) {
    const prepared = settled.prepared
    if (
      !prepared ||
      prepared.startDigest !== proof.startDigest ||
      proof.throughSeq <= prepared.throughSeq ||
      proof.otlpGrants !== prepared.otlpGrants + 1 ||
      grant.grantCut < prepared.throughSeq ||
      jcs(proof.grant) !== jcs(grant)
    )
      refuse()
    return
  }
  if (!prior) return
  if (prior.nativeRetained && !prior.nativeRetained.settled) throw Error('observerOtlpNativeRetained')
  const prepared = prior.activationPrepared
  if (
    !prepared ||
    !prior.fenced ||
    prepared.startDigest !== proof.startDigest ||
    proof.throughSeq <= prepared.throughSeq ||
    proof.otlpGrants !== prepared.otlpGrants + 1 ||
    grant.grantCut < prepared.throughSeq ||
    (grant.streamId === prior.grant.streamId && grant.epoch <= prior.grant.epoch) ||
    jcs(proof.grant) !== jcs(grant)
  )
    refuse()
  delete prior.activationPrepared
  await prior.progress.retire(proof)
}
