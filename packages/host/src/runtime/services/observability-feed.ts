import type { Context } from '@agnes/cordis'
import type { Kernel } from '@agnes/core'
import {
  mandatoryObserverEvent,
  observerEnvironmentSecrets,
  observerPrivateText,
  observerSecretText,
} from '@agnes/error-sanitization/observer'
import { memoryPrivateEvent, type ProviderCatalogEntry } from '@agnes/extension-api'
import type { ProvidersService } from '@agnes/host-common/assemble/provider-registry'
import { type ServiceCall, serviceBindingScope } from '@agnes/host-common/assemble/service-binding'
import {
  type ObservabilityProvider,
  type ObservabilitySession,
  observabilityKind,
} from '@agnes/observability'
import type { ObserverReadPort } from '@agnes/observability/contract'
import type { RowOriginLookup } from '@agnes/plugin-runtime/host'
import { type EventEnvelope, isPrivateControlEvent } from '@agnes/protocol'
import type { ExtensionServiceHost } from './author-port.js'

/** Binding identity only. This kind grants no ledger or input authority. */
export const OBSERVABILITY_BINDING_OWNER = 'agnes/observability'

const EXPORTER_METHODS = [
  'bindSession',
  'observe',
  'child',
  'lifecycle',
  'queueDepth',
  'correlation',
  'flush',
  'dispose',
] as const

export function installObservabilityService(
  host: Pick<ExtensionServiceHost, 'install'>,
  root: Context,
  origins: RowOriginLookup,
): void {
  host.install(root, observabilityKind, { ports: [], audience: 'host' }, origins)
}

/** Active exporter, otherwise the sole candidate. Several unselected candidates export nothing. */
export function selectObservabilityProvider(
  entries: readonly ProviderCatalogEntry[],
): ProviderCatalogEntry | undefined {
  const exporters = entries.filter((entry) => entry.kind === observabilityKind.kind)
  return exporters.find((entry) => entry.active) ?? (exporters.length === 1 ? exporters[0] : undefined)
}

/**
 * Mandatory privacy filter. Feedback facts never reach the exporter. Memory sessions export
 * structural facts only. An exporter failure does not change execution.
 */
export function deliverCommittedEvents(
  observe: (key: string, event: Readonly<EventEnvelope>) => void,
  key: string,
  events: readonly Readonly<EventEnvelope>[],
  memory: boolean,
  privacy?: Awaited<ReturnType<ObserverReadPort['privacy']>>,
): void {
  if (!privacy) return
  for (const event of events) {
    try {
      if (isPrivateControlEvent(event)) continue
      const safe = mandatoryObserverEvent<Readonly<EventEnvelope>>(
        event,
        { ...privacy, memory: memory || privacy.memory },
        false,
        {
          private: isPrivateControlEvent,
          structural: memoryPrivateEvent,
        },
      )
      if (safe) observe(key, safe.event)
    } catch {
      /* Passive observation. */
    }
  }
}

export async function openObservabilityExporter(input: {
  providers: Pick<ProvidersService, 'catalog' | 'select'>
  host: Pick<ExtensionServiceHost, 'bindHost'>
  home: string
  signal: AbortSignal
}): Promise<ObservabilityProvider | undefined> {
  const owner = OBSERVABILITY_BINDING_OWNER
  try {
    const selected = selectObservabilityProvider(input.providers.catalog())
    if (!selected) return undefined
    const call: ServiceCall = {
      owner,
      packageId: selected.sourcePackage,
      processKey: input.home,
      signal: input.signal,
      live: () => ({ owner, active: !input.signal.aborted }),
    }
    const scope = serviceBindingScope(observabilityKind, call)
    input.providers.select(
      observabilityKind.kind,
      { provider: selected.id, version: selected.version },
      scope,
    )
    const instance = await input.host.bindHost(observabilityKind, call)
    return isExporter(instance) ? instance : undefined
  } catch {
    return undefined
  }
}

export async function startObservabilityFeed(input: {
  providers: Pick<ProvidersService, 'catalog' | 'select'>
  host: Pick<ExtensionServiceHost, 'bindHost'>
  home: string
  kernel: Kernel
  profileHash: string
  dataDir: string
  profileDir: string
  privateRoots?: readonly string[]
  secretsDir?: string
  sessionGeneration?: (sessionKey: string) => string | undefined
  notify?: (key: string) => void
}) {
  const controller = new AbortController(),
    observations = new Map<string, () => void>()
  const releases = new Map<string, () => void>()
  let exporter: ObservabilityProvider | undefined, activeDelivery: Promise<unknown> | undefined
  const wake = (key: string) => {
    if (!controller.signal.aborted) input.notify?.(key)
  }
  const observeSession = (key: string): (() => void) => {
    if (controller.signal.aborted || observations.has(key)) return () => undefined
    const session = input.kernel.get(key)
    if (!session) return () => undefined
    const off = session.onAppended(() => wake(key))
    const cleanup = () => {
      if (observations.delete(key)) off()
    }
    observations.set(key, cleanup)
    wake(key)
    return cleanup
  }
  const offSession = input.kernel.hooks.on(
    'session_start',
    (_payload, context) => {
      observeSession(context.session.key)
    },
    { source: 'agnes/observability', trust: 'builtin', hookRank: 0 },
  )
  const offShutdown = input.kernel.hooks.on(
    'shutdown',
    (_payload, context) => {
      wake(context.session.key)
      observations.get(context.session.key)?.()
    },
    { source: 'agnes/observability', trust: 'builtin', hookRank: 0 },
  )
  const offStart = input.kernel.hooks.on(
    'subagent_start',
    (payload, context) => {
      wake(context.session.key)
      observeSession(payload.childKey)
    },
    { source: 'agnes/observability', trust: 'builtin', hookRank: 0 },
  )
  const offEnd = input.kernel.hooks.on(
    'subagent_end',
    (payload, context) => {
      wake(context.session.key)
      wake(payload.childKey)
    },
    { source: 'agnes/observability', trust: 'builtin', hookRank: 0 },
  )
  const hooks = [offSession, offShutdown, offStart, offEnd]
  return {
    observeSession,
    /** Called exclusively by the serialized background owner, never an append/run/hook callback. */
    async deliver(
      key: string,
      events: readonly Readonly<EventEnvelope>[],
      privacy: Awaited<ReturnType<ObserverReadPort['privacy']>>,
      signal: AbortSignal,
    ): Promise<void> {
      const joined = AbortSignal.any([signal, controller.signal])
      joined.throwIfAborted()
      if (activeDelivery) throw Error('observerExporterBusy')
      if (
        observerPrivateText(privacy)(key) ||
        observerSecretText(observerEnvironmentSecrets(process.env))(key)
      )
        throw Error('observerPrivateResource')
      exporter ??= await openObservabilityExporter({
        providers: input.providers,
        host: input.host,
        home: input.home,
        signal: controller.signal,
      })
      if (!exporter) return
      if (!releases.has(key)) {
        const generation = input.sessionGeneration?.(key)
        const resource: ObservabilitySession = {
          ...(generation ? { generation, pin: generation } : { pin: input.profileHash }),
        }
        releases.set(key, exporter.bindSession(key, resource))
      }
      for (const event of events) {
        signal.throwIfAborted()
        controller.signal.throwIfAborted()
        const safe = mandatoryObserverEvent<Readonly<EventEnvelope>>(event, privacy, false, {
          private: isPrivateControlEvent,
          structural: memoryPrivateEvent,
        })
        if (!safe) continue
        try {
          const pending = Promise.resolve(exporter.observe(key, safe.event))
          activeDelivery = pending
          void pending
            .finally(() => {
              if (activeDelivery === pending) activeDelivery = undefined
            })
            .catch(() => undefined)
          await awaitDelivery(pending, joined)
        } catch {
          joined.throwIfAborted()
          /* Passive custom exporter. */
        }
      }
    },
    // Registration owns facade disposal. Abort admission only; early disposal would decref twice.
    stop: () => {
      for (const off of hooks) off()
      for (const off of observations.values()) off()
      observations.clear()
      controller.abort()
      for (const release of releases.values()) {
        try {
          release()
        } catch {
          /* Closing provider. */
        }
      }
      releases.clear()
    },
  }
}

function isExporter(value: object): value is ObservabilityProvider {
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    typeof record.version === 'string' &&
    EXPORTER_METHODS.every((name) => typeof record[name] === 'function')
  )
}

/** Cancellation stops owner work; a non-cooperative custom promise remains the single busy slot. */
function awaitDelivery(pending: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    if (signal.aborted) cancel()
  })
}
