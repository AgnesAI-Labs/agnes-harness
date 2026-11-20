import { AsyncLocalStorage } from 'node:async_hooks'
import type { Kernel, ObserverCanonicalCallContext, ObserverCanonicalCallCut } from '@agnes/core'
import type { ObservabilityObservationContext, ObserverWriterPort } from '@agnes/observability/contract'
import { inspectJsonData, jcs, sha256Hex } from '@agnes/protocol'
import {
  createObserverAuthority,
  type ObserverAuthority,
  type ObserverAuthorityDeps,
  observerDenied,
} from './observer-authority.js'

/** Local Host callable only; the wire/data backend contract remains four arguments. */
export type ObserverLocalBackendCommand = (
  ...args: [
    ...Parameters<import('@agnes/observability/contract').ObserverBackendCommand>,
    localScope?: ObservabilityObservationContext['scope'],
  ]
) => Promise<unknown>

/** Locally constructed SAME-process proof. It is never a wire response or client JSON capability. */
export type ObserverLocalOtlpGuard = Readonly<{ signal: AbortSignal; current(): unknown }>
export type ObserverLocalOtlpPreparation = Readonly<{
  configuration: Readonly<{
    configurationDigest: string
    destinationKey: string
    contentDigest: string
    revision: number
  }>
  guard: ObserverLocalOtlpGuard
}>

/** Trusted immutable evidence plus separately live owner authority; never accepted from client JSON. */
export type ObserverCanonicalExportPage = Readonly<{
  cut: ObserverCanonicalCallCut
  sourceSeq?: number
  projectionGeneration: string
  sourceProof: Readonly<{ throughSeq: number; integrityDigest: string }>
  destinationId: string
  completion?: 'turn-end' | 'revision'
  revision?: Readonly<{ sourceSeq: number; changeDigest: string; mode: 'replacement' }>
  /** Original trusted source evidence, never forwarded to the selected provider. */
  toolProof?: Readonly<{ callSeq: number; definitionFingerprint: string; version: 'sha256' }>
  page: Readonly<{ entries: readonly ObserverCanonicalCallContext[]; cursor?: string }>
  context: ObservabilityObservationContext
}>

export type ObserverAssemblyOptions = Omit<
  ObserverAuthorityDeps,
  'session' | 'authorize' | 'authorizeLocalRebuild'
> & {
  /** Current owner policy; the credential comes only from the supervisor command context. */
  authorize(
    id: string,
    credential: unknown,
    signal: AbortSignal,
    command?: { operation: string; inputDigest: string; runId?: string; hostIncarnation?: string },
  ): ReturnType<ObserverAuthorityDeps['authorize']>
  authorizeLocalRebuild?(
    id: string,
    credential: unknown,
    signal: AbortSignal,
    command: { operation: string; inputDigest: string; runId?: string; hostIncarnation?: string },
  ): Promise<import('@agnes/protocol').Actor>
  /** Outside-home private witness root, mandatory even while export is disabled. */
  privateRoot: string
  /**
   * Whether a profile's named persistence selection is the canonical session store the daemon owner
   * binds Observer policy to (`sessions.db` under the data directory). Without it only an absent
   * selection is; any other store has no Observer.
   */
  canonicalPersistence?(selection: { provider: string }): boolean
  workspace?(id: string, signal: AbortSignal): Promise<string>
  notify?(id: string): void
  /** Reads only already-verified indexed snapshots; never takes a source lease during export. */
  canonicalExport?(
    id: string,
    input: { sourceCut: number; cursor?: string; limit: number },
    signal: AbortSignal,
  ): Promise<ObserverCanonicalExportPage | undefined>
  /** Trusted in-process completion; the promise belongs to the original selected provider. */
  finishCanonicalExport?(scope: ObservabilityObservationContext['scope'], originalDrain?: Promise<void>): void
  /** Current server-owned grant and logical-turn eligibility; missing means no exporter delivery. */
  authorizeExport?(id: string, seqs: readonly number[], signal: AbortSignal): Promise<void>
}
export type ObserverHostDelivery = (
  id: string,
  operation: 'prepare' | 'acknowledge',
  input: Parameters<ObserverAuthority['executeDelivery']>[2],
  context: { credential: unknown; signal: AbortSignal },
) => ReturnType<ObserverAuthority['executeDelivery']>
/** The Observer ports a Host exposes to its backend owner; a Host without Observer has none of them. */
export type ObserverHostPorts = {
  observerBackend?: ObserverLocalBackendCommand
  observerCommand?: ObserverHostCommand
  observerDelivery?: ObserverHostDelivery
}
export type ObserverHostCommand = ((
  id: string,
  operation: keyof ObserverWriterPort | 'admitRequest' | 'rebuildLocal' | 'reconcileLocal',
  input: unknown,
  context: { credential: unknown; signal: AbortSignal; runId?: string },
) => Promise<unknown>) & {
  delivery?: ObserverHostDelivery
  execute?: (...args: Parameters<ObserverHostCommand>) => ReturnType<ObserverAuthority['executeCommand']>
}

export function assembleObserverAuthority(
  kernel: Kernel,
  options: ObserverAssemblyOptions | undefined,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
): ObserverHostCommand & {
  initializeLocal(session: import('../lifecycle/host.js').HostSession, signal: AbortSignal): Promise<void>
  origin?: import('@agnes/core').ObserverOriginBridge
} {
  const contexts = new AsyncLocalStorage<{
    credential: unknown
    command: { operation: string; inputDigest: string; runId?: string }
  }>()
  const telemetryOverride = env.AGH_TELEMETRY_DISABLED
  const authority = options
    ? createObserverAuthority({
        ...options,
        ownsSession: (session) => kernel.get(session.key) === session,
        originCommitted: (id) => options.notify?.(id),
        authorize: (id, abort) => {
          const context = contexts.getStore()
          if (!context) observerDenied()
          return options.authorize(id, context.credential, abort, context.command).then((current) => {
            const disabled = telemetryOverride
            if (!disabled) return current
            if (disabled !== '1' && disabled !== 'true')
              return { ...current, policy: { ...current.policy, destinations: [], telemetryDisabled: true } }
            return { ...current, policy: { ...current.policy, telemetryDisabled: true } }
          })
        },
        authorizeLocalRebuild: (id: string, abort: AbortSignal) => {
          const context = contexts.getStore()
          if (!context || context.command.operation !== 'rebuildLocal') observerDenied()
          return options.authorizeLocalRebuild
            ? options.authorizeLocalRebuild(id, context.credential, abort, context.command)
            : options
                .authorize(id, context.credential, abort, context.command)
                .then((current) => current.actor)
        },
        session: async (id, abort) => {
          abort.throwIfAborted()
          const session = kernel.get(id)
          if (!session) observerDenied('observerWriterUnavailable')
          return session!
        },
      })
    : undefined
  const execute: NonNullable<ObserverHostCommand['execute']> = (id, operation, input, context) => {
    signal.throwIfAborted()
    context.signal.throwIfAborted()
    if (!authority || !options) observerDenied('observerPolicyUnavailable')
    const abort = AbortSignal.any([signal, context.signal])
    const checked = inspectJsonData(input, 65536)
    if (!checked.ok) observerDenied()
    return contexts.run(
      {
        credential: context.credential,
        command: {
          operation,
          inputDigest: sha256Hex(jcs(checked.value)),
          ...(context.runId ? { runId: context.runId } : {}),
        },
      },
      () => authority.executeCommand(id, operation, checked.value, abort),
    )
  }
  const command: ObserverHostCommand = async (...args) => execute(...args).result
  const delivery: ObserverHostDelivery = (id, operation, input, context) => {
    signal.throwIfAborted()
    context.signal.throwIfAborted()
    if (!authority) observerDenied('observerPolicyUnavailable')
    return contexts.run(
      { credential: context.credential, command: { operation, inputDigest: sha256Hex(jcs(input)) } },
      () => authority.executeDelivery(id, operation, input, AbortSignal.any([signal, context.signal])),
    )
  }
  return Object.assign(command, {
    delivery,
    execute,
    ...(authority ? { origin: authority.origin } : {}),
    initializeLocal: async (session: import('../lifecycle/host.js').HostSession, abort: AbortSignal) => {
      await authority?.initializeLocal(session, abort)
    },
  })
}

/** The public command facade never carries the private delivery member. */
export function observerHostPorts(command: ObserverHostCommand, backend: ObserverLocalBackendCommand) {
  const observerDelivery: ObserverHostDelivery = (...args) => {
    const delivery = command.delivery
    if (!delivery) throw Error('observerDeliveryUnavailable')
    return delivery(...args)
  }
  return {
    observerBackend: backend,
    observerCommand: Object.assign((...args: Parameters<ObserverHostCommand>) => command(...args), {
      execute: (...args: Parameters<ObserverHostCommand>) => {
        if (!command.execute) throw Error('observerSourceUnsupported')
        return command.execute(...args)
      },
    }),
    observerDelivery,
  }
}
