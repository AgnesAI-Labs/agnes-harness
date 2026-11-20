import type { ObservabilityExportScope, ObservabilityProvider } from '@agnes/observability/contract'

type Scope = {
  provider: ObservabilityProvider
  pending: Set<Promise<unknown>>
  sealed: boolean
  forwarded: boolean
  off(): void
}
/** Captures the original selected receiver and callback lifetimes, including invalidation between cuts. */
export function createObservabilityScopeDrain(
  finish: ((scope: ObservabilityExportScope, proof?: Promise<void>) => void) | undefined,
) {
  if (!finish)
    return {
      capture: (scope: ObservabilityExportScope, _provider: ObservabilityProvider) => !scope.signal.aborted,
      track: (_scope: ObservabilityExportScope, _pending: Promise<unknown>) => {},
      seal: (_scope: ObservabilityExportScope) => {},
      ended: (_scope: ObservabilityExportScope) => {},
      close() {},
    }
  const scopes = new Map<ObservabilityExportScope, Scope>(),
    sealed = new WeakSet<ObservabilityExportScope>()
  const forward = (scope: ObservabilityExportScope, original: Scope) => {
    if (!original.sealed || original.forwarded || original.pending.size) return
    original.forwarded = true
    let proof: Promise<void> | undefined
    try {
      const result = original.provider.drainScope
        ? original.provider.drainScope(scope)
        : original.provider.lifetimeDrained
      if (result instanceof Promise) proof = result
    } catch {
      /* An unavailable original proof retains the same counted scope. */
    }
    finish?.(scope, proof)
    if (proof)
      void proof
        .then(
          () => {
            if (scopes.get(scope) === original) scopes.delete(scope)
          },
          () => {},
        )
        .catch(() => undefined)
  }
  const seal = (scope: ObservabilityExportScope) => {
    const original = scopes.get(scope)
    if (!original) return
    original.sealed = true
    sealed.add(scope)
    original.off()
    forward(scope, original)
  }
  return {
    capture(scope: ObservabilityExportScope, provider: ObservabilityProvider) {
      const old = scopes.get(scope)
      if (old) return !old.sealed && old.provider === provider
      if (scope.signal.aborted || sealed.has(scope) || scopes.size >= 512) return false
      const abort = () => seal(scope)
      const original: Scope = {
        provider,
        pending: new Set(),
        sealed: false,
        forwarded: false,
        off: () => scope.signal.removeEventListener('abort', abort),
      }
      scopes.set(scope, original)
      scope.signal.addEventListener('abort', abort, { once: true })
      if (scope.signal.aborted) abort()
      return !original.sealed
    },
    track(scope: ObservabilityExportScope, pending: Promise<unknown>) {
      const original = scopes.get(scope)
      if (!original) return
      original.pending.add(pending)
      const settled = () => {
        original.pending.delete(pending)
        forward(scope, original)
      }
      void pending.then(settled, settled).catch(() => undefined)
    },
    seal,
    /**
     * N-2: the scope ended (invalidated, or its final page arrived) and serves nothing more. One this
     * feed captured seals as usual; one no provider ever received had no original work to drain.
     */
    ended(scope: ObservabilityExportScope) {
      if (scopes.has(scope)) return seal(scope)
      if (sealed.has(scope)) return
      sealed.add(scope)
      finish?.(scope, Promise.resolve())
    },
    close() {
      for (const scope of scopes.keys()) seal(scope)
    },
  }
}
