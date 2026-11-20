import {
  isOtlpScopeDescriptor,
  type ObservabilityExportScope,
  type ObservabilityObservationContext,
  type ObservabilityProvider,
} from '@agnes/observability/contract'
import { inspectJsonData } from '@agnes/protocol'
import type { ObserverLocalOtlpPreparation } from './observer-assembly.js'
import type { createHostObserverPolicyCurrent } from './observer-policy-current.js'
import type { createObserverSourceCurrent } from './observer-source-current.js'

type Configuration = { configurationDigest: string; contentDigest: string; destinationKey: string }
/** Selection/configuration metadata only; source/actor/grant permission remains on the original scope. */
export function createObservabilityExportBinding(options: {
  signal: AbortSignal
  sourceCurrent?: ReturnType<typeof createObserverSourceCurrent>
  policyCurrent?: ReturnType<typeof createHostObserverPolicyCurrent>
  /** An installed local scope was invalidated; it may end before the feed ever captured it. */
  ended?(scope: ObservabilityExportScope): void
  open(): Promise<ObservabilityProvider | undefined>
  configuration(): {
    enabled: boolean
    configurationDigest: string
    destinationKey: string
    contentDigest: string
    configure(original: ObservabilityProvider): { revision: number; current(): boolean } | undefined
  }
}) {
  let exporter: ObservabilityProvider | undefined,
    binding: { revision: number; current(): boolean } | undefined,
    strict = false
  // Identity-only negative classification survives streaming permission removal. It cannot
  // authorize a scope; active descriptor/guard metadata is still explicitly removed below.
  const installed = new WeakSet<ObservabilityExportScope>()
  const streaming = new WeakMap<
    ObservabilityExportScope,
    {
      guard: ObserverLocalOtlpPreparation['guard']
      descriptor: import('@agnes/observability/contract').OtlpScopeDescriptor
      off(): void
    }
  >()
  const finishStreaming = (scope: ObservabilityExportScope) => {
    const owned = streaming.get(scope)
    if (owned) {
      streaming.delete(scope)
      owned.off()
    }
  }
  const selected = async () => (exporter ??= await options.open())
  const prepare = async (raw: unknown, signal: AbortSignal) => {
    strict = true
    signal.throwIfAborted()
    const json = inspectJsonData(raw, 16 * 1024)
    if (!json.ok || !json.value || typeof json.value !== 'object')
      throw Error('observerOtlpProviderUnavailable')
    const value = json.value as unknown as Configuration
    if (
      Object.keys(value).sort().join() !== 'configurationDigest,contentDigest,destinationKey' ||
      !Object.values(value).every((item) => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item))
    )
      throw Error('observerOtlpProviderUnavailable')
    const original = await selected()
    signal.throwIfAborted()
    const actualConfig = options.configuration()
    if (
      !original ||
      !actualConfig.enabled ||
      actualConfig.configurationDigest !== value.configurationDigest ||
      actualConfig.destinationKey !== value.destinationKey ||
      actualConfig.contentDigest !== value.contentDigest
    )
      throw Error('observerOtlpProviderUnavailable')
    const actual = actualConfig.configure(original)
    if (!actual?.current()) throw Error('observerOtlpProviderUnavailable')
    signal.throwIfAborted()
    binding = actual
    return { ...value, revision: actual.revision }
  }
  return {
    selected,
    prepare,
    finishStreaming,
    wasInstalled: (scope: ObservabilityExportScope) => installed.has(scope),
    /** E1: the parent named by a streaming child scope's verified descriptor for this session (A6). */
    childParent(scope: ObservabilityExportScope, sessionId: string) {
      const original = streaming.get(scope)
      return original?.descriptor.sessionId === sessionId
        ? original.descriptor.child?.parentSessionId
        : undefined
    },
    streaming(scope: ObservabilityExportScope, sessionId: string, logicalTurnId: string) {
      const original = streaming.get(scope)
      if (
        !original ||
        original.descriptor.sessionId !== sessionId ||
        original.descriptor.logicalTurnId !== logicalTurnId ||
        scope.signal.aborted ||
        original.guard.current() !== true ||
        !binding?.current()
      ) {
        finishStreaming(scope)
        return false
      }
      return true
    },
    async prepareLocal(
      raw: unknown,
      signal: AbortSignal,
      scope?: ObservabilityExportScope,
    ): Promise<ObserverLocalOtlpPreparation> {
      const json = inspectJsonData(raw, 16 * 1024)
      if (!json.ok || !isOtlpScopeDescriptor(json.value) || !options.sourceCurrent || !options.policyCurrent)
        throw Error('observerOtlpProviderUnavailable')
      const value = json.value
      if (
        scope &&
        (!Object.isFrozen(scope) ||
          scope.signal !== signal ||
          scope.destinationKey !== value.destinationKey ||
          installed.has(scope))
      )
        throw Error('observerOtlpProviderUnavailable')
      const configuration = await prepare(
        {
          configurationDigest: value.configurationDigest,
          contentDigest: value.contentDigest,
          destinationKey: value.destinationKey,
        },
        signal,
      )
      signal.throwIfAborted()
      const runtime = binding,
        source = options.sourceCurrent.bind(
          value.sessionId,
          value.grant,
          value.sourceBinding,
          value.grantActorDigest,
        ),
        policy = options.policyCurrent.bind(value)
      if (!runtime || !source || !policy) {
        source?.release()
        throw Error('observerOtlpProviderUnavailable')
      }
      const joined = AbortSignal.any([signal, options.signal, source.signal, policy.signal])
      joined.addEventListener('abort', source.release, { once: true })
      if (joined.aborted) source.release()
      const guard = Object.freeze({
        signal: joined,
        current: () => !joined.aborted && runtime.current() && source.current() && policy.current(),
      })
      if (guard.current() !== true) throw Error('observerOtlpProviderUnavailable')
      if (scope) {
        const remove = () => finishStreaming(scope)
        installed.add(scope)
        streaming.set(scope, {
          guard,
          descriptor: value,
          off: () => joined.removeEventListener('abort', remove),
        })
        joined.addEventListener('abort', remove, { once: true })
        if (joined.aborted) remove()
        const ended = () => options.ended?.(scope)
        scope.signal.addEventListener('abort', ended, { once: true })
        if (scope.signal.aborted) ended()
      }
      return Object.freeze({ configuration, guard })
    },
    context(original: ObservabilityObservationContext): ObservabilityObservationContext | undefined {
      if (strict && !binding?.current()) return
      return original
    },
    scope(original: ObservabilityObservationContext['scope']) {
      return original
    },
  }
}
