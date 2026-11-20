import { OTLP_SCOPE_DEAD } from '@agnes/worker-runtime'
import type { OtlpSession } from './observer-otlp-state.js'

/** Exactly `{supported: false}`: the Host's only refusal shape, always returned before publication. */
export const unpublishedOtlpRoot = (reply: unknown) =>
  !!reply &&
  typeof reply === 'object' &&
  !Array.isArray(reply) &&
  Object.keys(reply).join() === 'supported' &&
  (reply as { supported?: unknown }).supported === false

/**
 * N-2: the captured Worker's authenticated reply that it fenced a page's or an install's scope for good:
 * nothing more runs under it, and an install under it bound nothing. A local error is never this reply.
 */
export const deadOtlpScope = (reply: unknown) =>
  !!reply &&
  typeof reply === 'object' &&
  !(reply instanceof Error) &&
  (reply as { code?: unknown }).code === OTLP_SCOPE_DEAD

/** ONE unused native target claim remains charged by its original Session/frontier. */
export function retainOtlpNative(session: OtlpSession) {
  if (session.nativeRetained) throw Error('observerOtlpNativeRetained')
  let finish!: () => void
  const drained = new Promise<void>((resolve) => {
    finish = resolve
  })
  const original = { settled: false, drained, off() {} }
  original.off = session.control.watchExit(() => {
    original.settled = true
    finish()
  })
  session.nativeRetained = original
  return () => {
    // Only the exact successful install, or a reply that clearly published nothing, ends this claim;
    // it is not a provider-drain proof.
    if (session.nativeRetained !== original) throw Error('observerOtlpNativeRetained')
    original.off()
    delete session.nativeRetained
  }
}
