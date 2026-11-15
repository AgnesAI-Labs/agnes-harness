import { jcs } from '@agnes/protocol'
import {
  type ObservabilityConfig,
  observabilityConfig,
  observabilityHome,
  readObservabilityConfig,
} from './config.js'
import type { ObservabilityProvider } from './contract.js'
import { createObservability } from './provider.js'

// Symbol registry survives module replacement; queues belong to a process/home, not a code fiber.
const key = Symbol.for('@agnes/observability/live-exporters/v1')
type Runtime = {
  provider: ReturnType<typeof createObservability>
  refs: number
  timer: ReturnType<typeof setInterval>
  config: string
  explicit: Partial<ObservabilityConfig>
  revision: number
  closing?: Promise<void>
}
const globals = globalThis as typeof globalThis & { [key]?: Map<string, Runtime> }
const facades = new WeakMap<ObservabilityProvider, { home: string; owner: Runtime; live(): boolean }>()
const runtimes = globals[key] ?? new Map<string, Runtime>()
globals[key] = runtimes
/** Generation leases share session watermarks and in-flight delivery until the final lease closes. */
export function acquireObservability(
  home = observabilityHome(),
  explicit: Partial<ObservabilityConfig> = {},
): ObservabilityProvider {
  let runtime = runtimes.get(home)
  if (!runtime) {
    const read = () => observabilityConfig(explicit, { ...process.env, AGH_HOME: home })
    const config = read()
    const provider = createObservability(config, { home, requireAuthorization: true })
    let reading = false
    runtime = {
      provider,
      refs: 0,
      config: jcs(config),
      explicit,
      revision: 0,
      timer: setInterval(async () => {
        if (reading) return
        reading = true
        const revision = runtime!.revision
        try {
          const next = await readObservabilityConfig(home, runtime!.explicit),
            identity = jcs(next)
          if (runtimes.get(home) !== runtime || runtime!.revision !== revision) return
          if (runtime!.config !== identity) {
            runtime!.revision = revision + 1
            provider.configure(next)
            runtime!.config = identity
          }
        } catch {
          if (runtimes.get(home) !== runtime || runtime!.revision !== revision) return
          if (runtime!.config !== '') {
            runtime!.revision = revision + 1
            provider.configure({ enabled: false })
            runtime!.config = ''
          }
          /* Invalid live configuration fences old bindings until a fresh binding is acquired. */
        } finally {
          reading = false
        }
      }, 1000),
    }
    runtime.timer.unref()
    runtimes.set(home, runtime)
  } else if (Object.keys(explicit).length) {
    const next = observabilityConfig(explicit, { ...process.env, AGH_HOME: home })
    runtime.provider.configure(next)
    runtime.config = jcs(next)
    runtime.explicit = explicit
    runtime.revision = (runtime.revision ?? 0) + 1
  }
  const owner = runtime
  owner.refs++
  let disposed = false
  const facade: ObservabilityProvider = {
    ...owner.provider,
    ...(owner.provider.drainScope
      ? {
          drainScope: (scope: Parameters<NonNullable<ObservabilityProvider['drainScope']>>[0]) =>
            owner.provider.drainScope!(scope),
        }
      : {}),
    ...(owner.provider.observeCanonicalRevision
      ? {
          observeCanonicalRevision: (
            ...args: Parameters<NonNullable<ObservabilityProvider['observeCanonicalRevision']>>
          ) => owner.provider.observeCanonicalRevision!(...args),
        }
      : {}),
    ...(owner.provider.lifetimeDrained ? { lifetimeDrained: owner.provider.lifetimeDrained } : {}),
    dispose() {
      if (disposed) return owner.closing ?? Promise.resolve()
      disposed = true
      if (--owner.refs > 0) return Promise.resolve()
      clearInterval(owner.timer)
      runtimes.delete(home)
      owner.closing = owner.provider.dispose()
      return owner.closing
    },
  }
  facades.set(facade, { home, owner, live: () => !disposed })
  return facade
}
export function exporterHealth(home = observabilityHome()) {
  return (
    runtimes.get(home)?.provider.health?.() ?? {
      status: 'disabled' as const,
      queued: 0,
      dropped: 0,
      failures: 0,
    }
  )
}

/** Host-owned service fitting may alias only an already-known original provider, never a brand/name. */
export function registerObservabilityFacade(raw: object, facade: object, current: () => boolean): void {
  const original = facades.get(raw as ObservabilityProvider)
  if (
    !original ||
    facades.has(facade as ObservabilityProvider) ||
    !original.live() ||
    runtimes.get(original.home) !== original.owner
  )
    return
  const live = () => {
    try {
      return original.live() && current() === true
    } catch {
      return false
    }
  }
  if (!live()) return
  facades.set(facade as ObservabilityProvider, { ...original, live })
}

export type ObservabilityRuntimeBinding = Readonly<{ revision: number; current(): boolean }>
export function configureExporter(home: string, config: ObservabilityConfig): void
export function configureExporter(
  home: string,
  config: ObservabilityConfig,
  selected: ObservabilityProvider,
): ObservabilityRuntimeBinding | undefined
export function configureExporter(
  home: string,
  config: ObservabilityConfig,
  selected?: ObservabilityProvider,
): ObservabilityRuntimeBinding | undefined {
  const runtime = runtimes.get(home),
    original = selected ? facades.get(selected) : undefined
  if (selected && (!original || original.owner !== runtime || original.home !== home || !original.live()))
    return
  if (!runtime || runtime.closing) return
  const identity = jcs(config)
  if (runtime.config !== identity) {
    runtime.provider.configure(config)
    runtime.explicit = {}
    runtime.config = identity
    runtime.revision = (runtime.revision ?? 0) + 1
  }
  if (!selected || !original) return
  const revision = runtime.revision
  return Object.freeze({
    revision,
    current: () =>
      original.live() &&
      !runtime.closing &&
      runtimes.get(home) === runtime &&
      runtime.revision === revision &&
      runtime.config === identity,
  })
}
