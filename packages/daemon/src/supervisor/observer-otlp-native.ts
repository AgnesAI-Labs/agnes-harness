import type { OtlpSession } from './observer-otlp-state.js'

/** The authenticated Host refused a target Root query before publishing anything. */
export class OtlpRootUnpublished extends Error {
  constructor() {
    super('observerOtlpUnavailable')
  }
}
/** Exactly `{supported: false}`: the Host's only refusal shape, always returned before publication. */
export const unpublishedOtlpRoot = (reply: unknown) =>
  !!reply &&
  typeof reply === 'object' &&
  !Array.isArray(reply) &&
  Object.keys(reply).join() === 'supported' &&
  (reply as { supported?: unknown }).supported === false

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
