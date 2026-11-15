import type { OtlpSession } from './observer-otlp-state.js'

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
    // Only the exact successful install consumes this claim; it is not a provider-drain proof.
    if (session.nativeRetained !== original) throw Error('observerOtlpNativeRetained')
    original.off()
    delete session.nativeRetained
  }
}
