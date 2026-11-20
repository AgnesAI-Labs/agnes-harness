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
  configureExporter,
  createObservabilityIdentity,
  mapGenAiAttributes,
  mapReviewedToolAttributes,
  type ObservabilityProvider,
  type ObservabilitySession,
  observabilityConfig,
  observabilityContentAllowed,
  observabilityDestinationKey,
  observabilityKind,
  registerObservabilityFacade,
  selectedObservabilityPreview,
} from '@agnes/observability'
import type { ObserverReadPort } from '@agnes/observability/contract'
import type { RowOriginLookup } from '@agnes/plugin-runtime/host'
import { type EventEnvelope, isPrivateControlEvent, jcs, sha256Hex } from '@agnes/protocol'
import type { ExtensionServiceHost } from './author-port.js'
import { createObservabilityExportBinding } from './observability-export-binding.js'
import {
  canonicalExporterBatch,
  captureObservabilityContext,
  exporterEvent,
  liveObservabilityContext,
} from './observability-labels.js'
import { createObservabilityScopeDrain } from './observability-scope-drain.js'
import type { ObserverAssemblyOptions, ObserverCanonicalExportPage } from './observer-assembly.js'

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
  host.install(
    root,
    observabilityKind,
    { ports: [], audience: 'host', observabilityLifecycle: { onFacade: registerObservabilityFacade } },
    origins,
  )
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
  canonicalExport?: ObserverAssemblyOptions['canonicalExport']
  finishCanonicalExport?: ObserverAssemblyOptions['finishCanonicalExport']
  sourceCurrent?: ReturnType<typeof import('./observer-source-current.js').createObserverSourceCurrent>
  policyCurrent?: ReturnType<typeof import('./observer-policy-current.js').createHostObserverPolicyCurrent>
}) {
  const controller = new AbortController(),
    observations = new Map<string, () => void>()
  const releases = new Map<string, () => void>()
  const scopeDrain = createObservabilityScopeDrain(input.finishCanonicalExport)
  let identity: ReturnType<typeof createObservabilityIdentity> | undefined,
    dropped = 0
  let exporter: ObservabilityProvider | undefined, activeDelivery: Promise<unknown> | undefined
  const binding = createObservabilityExportBinding({
    signal: controller.signal,
    configuration: () => {
      const config = observabilityConfig({}, { ...process.env, AGH_HOME: input.home })
      return {
        enabled: config.enabled,
        configure: (original: ObservabilityProvider) => configureExporter(input.home, config, original),
        configurationDigest: sha256Hex(jcs(config)),
        destinationKey: observabilityDestinationKey(config),
        contentDigest: sha256Hex(jcs({ redaction: config.redaction ?? 'metadata' })),
      }
    },
    ...(input.sourceCurrent ? { sourceCurrent: input.sourceCurrent } : {}),
    ...(input.policyCurrent ? { policyCurrent: input.policyCurrent } : {}),
    ended: (scope) => scopeDrain.ended(scope),
    open: () =>
      openObservabilityExporter({
        providers: input.providers,
        host: input.host,
        home: input.home,
        signal: controller.signal,
      }),
  })
  const wake = (key: string) => {
    if (!controller.signal.aborted) input.notify?.(key)
  }
  const observeSession = (key: string): (() => void) => {
    if (controller.signal.aborted || observations.has(key)) return () => undefined
    if (observations.size >= 512) {
      dropped++
      return () => undefined
    }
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
    prepare: binding.prepare,
    prepareLocal: binding.prepareLocal,
    health: () => ({ dropped, bound: releases.size, observed: observations.size }),
    /** Called exclusively by the serialized background owner, never an append/run/hook callback. */
    async deliver(
      key: string,
      events: readonly Readonly<EventEnvelope>[],
      privacy: Awaited<ReturnType<ObserverReadPort['privacy']>>,
      signal: AbortSignal,
      metadata?: { sourceCut: number },
    ): Promise<void> {
      const joined = AbortSignal.any([signal, controller.signal])
      joined.throwIfAborted()
      if (activeDelivery) throw Error('observerExporterBusy')
      if (
        observerPrivateText(privacy)(key) ||
        observerSecretText(observerEnvironmentSecrets(process.env))(key)
      )
        throw Error('observerPrivateResource')
      if (!input.canonicalExport) {
        dropped += events.length
        return
      }
      exporter ??= await binding.selected()
      if (!exporter) return
      const deliver = async (
        action: () => unknown,
        scope: import('@agnes/observability/contract').ObservabilityExportScope,
        logicalTurnId: string,
      ) => {
        try {
          const installed = binding.wasInstalled(scope)
          if (installed && !binding.streaming(scope, key, logicalTurnId))
            throw Error('observerOtlpAuthorityRefused')
          // Register before invoking either original authorization or the selected SPI callback.
          // The microtask schedules admission; only original work settlement proves its drain.
          const pending = installed
            ? Promise.resolve().then(async () => {
                if (!scope.authorizeSend) throw Error('observerOtlpAuthorityRefused')
                await scope.authorizeSend(AbortSignal.any([joined, scope.signal]))
                joined.throwIfAborted()
                scope.signal.throwIfAborted()
                if (!binding.streaming(scope, key, logicalTurnId) || !captureObservabilityContext({ scope }))
                  throw Error('observerOtlpAuthorityRefused')
                return action()
              })
            : Promise.resolve(action())
          activeDelivery = pending
          scopeDrain.track(scope, pending)
          void pending
            .finally(() => {
              if (activeDelivery === pending) activeDelivery = undefined
            })
            .catch(() => undefined)
          await awaitDelivery(pending, joined)
        } catch (error) {
          joined.throwIfAborted()
          if (input.finishCanonicalExport) throw error
        }
      }
      const touched = new Set<import('@agnes/observability/contract').ObservabilityExportScope>()
      const completed = new Set<import('@agnes/observability/contract').ObservabilityExportScope>()
      // Scopes whose final page arrived; one this delivery never captured still ends (N-2).
      const finals = new Set<import('@agnes/observability/contract').ObservabilityExportScope>()
      try {
        for (const event of events) {
          if (metadata && event.seq > metadata.sourceCut) {
            dropped++
            continue
          }
          let page: ObserverCanonicalExportPage | undefined
          try {
            page = await input.canonicalExport(key, { sourceCut: event.seq, limit: 64 }, joined)
          } catch {
            joined.throwIfAborted()
            dropped++
            continue
          }
          if (
            !page ||
            (page.sourceSeq ?? page.cut?.sourceCut) !== event.seq ||
            !Number.isSafeInteger(page.sourceProof?.throughSeq) ||
            page.sourceProof.throughSeq < event.seq ||
            !Array.isArray(page.page?.entries) ||
            page.page.entries.length > 64 ||
            Buffer.byteLength(JSON.stringify(page.page)) > 1024 * 1024 ||
            !liveObservabilityContext(page.context)
          ) {
            dropped++
            continue
          }
          if (page.completion && !page.page.cursor) finals.add(page.context.scope)
          try {
            identity ??= createObservabilityIdentity(input.home)
          } catch {
            dropped++
            continue
          }
          signal.throwIfAborted()
          controller.signal.throwIfAborted()
          const safe = mandatoryObserverEvent<Readonly<EventEnvelope>>(event, privacy, false, {
            private: isPrivateControlEvent,
            structural: memoryPrivateEvent,
          })
          if (!safe) continue
          const ownerContext = page.context
          const actualContext = binding.context(ownerContext)
          if (!actualContext || !scopeDrain.capture(ownerContext.scope, exporter)) {
            dropped++
            continue
          }
          page = { ...page, context: actualContext }
          touched.add(ownerContext.scope)
          const destination = page.context.scope.destinationKey
          if (
            !captureObservabilityContext(page.context) ||
            page.context.scope.destinationKey !== destination
          ) {
            dropped++
            continue
          }
          if (!releases.has(key)) {
            if (releases.size >= 512) {
              const oldest = releases.keys().next().value!
              try {
                releases.get(oldest)?.()
              } catch {
                /* Passive bounded eviction. */
              }
              releases.delete(oldest)
              dropped++
            }
            const generation = input.sessionGeneration?.(key),
              // E1: only a child scope's verified descriptor names a parent; roots and forks get none.
              parentSessionKey = binding.childParent(page.context.scope, key)
            const resource: ObservabilitySession = {
              ...(generation ? { generation, pin: generation } : { pin: input.profileHash }),
              ...(parentSessionKey ? { parentSessionKey } : {}),
            }
            releases.set(key, exporter.bindSession(key, resource))
          }
          // A late accounting revision must never borrow the current generic turn/span.
          if (!page.revision) {
            const original = page
            await deliver(
              () => {
                const preview = selectedObservabilityPreview(
                  safe.event,
                  observabilityContentAllowed(original.context.scope),
                )
                const selected = exporterEvent(
                  preview,
                  original.context,
                  identity,
                  original.toolProof,
                  mapReviewedToolAttributes,
                )
                return exporter!.observe(key, selected.event, selected.context)
              },
              page.context.scope,
              page.cut.turnId,
            )
          }
          if (page.revision && !exporter.observeCanonicalRevision)
            throw Error('observerCanonicalRevisionUnsupported')
          if (
            !exporter.observeCanonical &&
            !page.revision &&
            !page.page.entries.length &&
            !page.page.cursor &&
            page.completion
          )
            completed.add(ownerContext.scope)
          if (
            page &&
            (page.revision ? exporter.observeCanonicalRevision : exporter.observeCanonical) &&
            identity
          ) {
            let pages = 0,
              lastCallSeq = 0
            const streaming = binding.streaming(ownerContext.scope, key, page.cut.turnId)
            while (page) {
              if (
                !captureObservabilityContext(page.context) ||
                (streaming && !binding.streaming(ownerContext.scope, key, page.cut.turnId))
              ) {
                dropped++
                if (input.finishCanonicalExport) throw Error('observerCanonicalPageCurrent')
                break
              }
              if (streaming) {
                // The original changed snapshot is ordered by unique source call seq. One scalar
                // bounds termination by the authenticated source cut without retaining old pages.
                for (const entry of page.page.entries) {
                  if (
                    !Number.isSafeInteger(entry.call.seq) ||
                    entry.call.seq <= lastCallSeq ||
                    entry.call.seq > page.cut.sourceCut
                  )
                    throw Error('observerCanonicalPageOrder')
                  lastCallSeq = entry.call.seq
                }
                if (page.page.cursor && !page.page.entries.length) throw Error('observerCanonicalPageOrder')
              }
              const batch = canonicalExporterBatch(page, identity, mapGenAiAttributes)
              await deliver(
                () =>
                  page!.revision
                    ? exporter!.observeCanonicalRevision!(
                        key,
                        batch as typeof batch & { revision: NonNullable<typeof batch.revision> },
                        page!.context,
                      )
                    : exporter!.observeCanonical!(key, batch, page!.context),
                page.context.scope,
                page.cut.turnId,
              )
              const cursor = page.page.cursor
              if (!cursor) {
                if (page.completion) completed.add(ownerContext.scope)
                break
              }
              if (++pages >= 16 && !streaming) {
                dropped++
                if (input.finishCanonicalExport) throw Error('observerCanonicalPageLimit')
                break
              }
              const next = await input.canonicalExport!(
                key,
                { sourceCut: event.seq, cursor, limit: 64 },
                joined,
              )
              if (
                !next ||
                next.page.cursor === cursor ||
                (next.sourceSeq ?? next.cut.sourceCut) !== event.seq ||
                next.projectionGeneration !== page.projectionGeneration ||
                !liveObservabilityContext(next.context) ||
                next.context.scope !== page.context.scope ||
                !Array.isArray(next.page?.entries) ||
                next.page.entries.length > 64 ||
                Buffer.byteLength(JSON.stringify(next.page)) > 1024 * 1024
              ) {
                dropped++
                if (input.finishCanonicalExport) throw Error('observerCanonicalPageChanged')
                break
              }
              page = next
              if (streaming) await new Promise<void>((resolve) => setImmediate(resolve))
            }
          }
        }
      } catch (error) {
        for (const scope of touched) binding.finishStreaming(scope)
        throw error
      } finally {
        for (const scope of touched) {
          if (completed.has(scope) || joined.aborted || scope.signal.aborted) {
            binding.finishStreaming(scope)
            scopeDrain.seal(scope)
          }
        }
        for (const scope of finals) if (!touched.has(scope)) scopeDrain.ended(scope)
      }
    },
    // Registration owns facade disposal. Abort admission only; early disposal would decref twice.
    stop: () => {
      for (const off of hooks) off()
      for (const off of observations.values()) off()
      observations.clear()
      controller.abort()
      scopeDrain.close()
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
