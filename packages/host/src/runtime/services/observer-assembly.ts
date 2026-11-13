import { AsyncLocalStorage } from 'node:async_hooks'
import type { Kernel, ObserverCanonicalCallContext, ObserverCanonicalCallCut } from '@agnes/core'
import type { ObservabilityObservationContext, ObserverWriterPort } from '@agnes/observability/contract'
import {
  createObserverAuthority,
  type ObserverAuthority,
  type ObserverAuthorityDeps,
  observerDenied,
  observerInput,
} from './observer-authority.js'

/** Trusted immutable evidence plus separately live owner authority; never accepted from client JSON. */
export type ObserverCanonicalExportPage = Readonly<{
  cut: ObserverCanonicalCallCut
  projectionGeneration: string
  sourceProof: Readonly<{ throughSeq: number; integrityDigest: string }>
  destinationId: string
  /** Original trusted source evidence, never forwarded to the selected provider. */
  toolProof?: Readonly<{ callSeq: number; definitionFingerprint: string; version: 'sha256' }>
  page: Readonly<{ entries: readonly ObserverCanonicalCallContext[]; cursor?: string }>
  context: ObservabilityObservationContext
}>

export type ObserverAssemblyOptions = Omit<ObserverAuthorityDeps, 'session' | 'authorize'> & {
  /** Current owner policy; the credential comes only from the supervisor command context. */
  authorize(
    id: string,
    credential: unknown,
    signal: AbortSignal,
  ): ReturnType<ObserverAuthorityDeps['authorize']>
  /** Outside-home private witness root, mandatory even while export is disabled. */
  privateRoot: string
  workspace?(id: string, signal: AbortSignal): Promise<string>
  notify?(id: string): void
  /** Reads only already-verified indexed snapshots; never takes a source lease during export. */
  canonicalExport?(
    id: string,
    input: { sourceCut: number; cursor?: string; limit: number },
    signal: AbortSignal,
  ): Promise<ObserverCanonicalExportPage | undefined>
  /** Current server-owned grant and logical-turn eligibility; missing means no exporter delivery. */
  authorizeExport?(id: string, seqs: readonly number[], signal: AbortSignal): Promise<void>
}
export type ObserverHostDelivery = (
  id: string,
  operation: 'prepare' | 'acknowledge',
  input: Parameters<ObserverAuthority['executeDelivery']>[2],
  context: { credential: unknown; signal: AbortSignal },
) => ReturnType<ObserverAuthority['executeDelivery']>
export type ObserverHostCommand = ((
  id: string,
  operation: keyof ObserverWriterPort | 'admitRequest' | 'rebuildLocal' | 'reconcileLocal',
  input: unknown,
  context: { credential: unknown; signal: AbortSignal },
) => Promise<unknown>) & { delivery?: ObserverHostDelivery }

export function assembleObserverAuthority(
  kernel: Kernel,
  options: ObserverAssemblyOptions | undefined,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
): ObserverHostCommand & {
  initializeLocal(session: import('../lifecycle/host.js').HostSession, signal: AbortSignal): Promise<void>
} {
  const contexts = new AsyncLocalStorage<{ credential: unknown }>()
  const telemetryOverride = env.AGH_TELEMETRY_DISABLED
  const authority = options
    ? createObserverAuthority({
        ...options,
        authorize: (id, abort) => {
          const context = contexts.getStore()
          if (!context) observerDenied()
          return options.authorize(id, context.credential, abort).then((current) => {
            const disabled = telemetryOverride
            if (!disabled) return current
            if (disabled !== '1' && disabled !== 'true')
              return { ...current, policy: { ...current.policy, destinations: [], telemetryDisabled: true } }
            return { ...current, policy: { ...current.policy, telemetryDisabled: true } }
          })
        },
        session: async (id, abort) => {
          abort.throwIfAborted()
          const session = kernel.get(id)
          if (!session) observerDenied('observerWriterUnavailable')
          return session!
        },
      })
    : undefined
  const command: ObserverHostCommand = async (id, operation, input, context) => {
    signal.throwIfAborted()
    context.signal.throwIfAborted()
    if (!authority || !options) observerDenied('observerPolicyUnavailable')
    const abort = AbortSignal.any([signal, context.signal])
    return contexts.run({ credential: context.credential }, async () => {
      if (operation === 'admitRequest') {
        const args = observerInput(
          input as { grant: import('@agnes/protocol').ObserverGrant; attempt: string },
          ['grant', 'attempt'],
        )
        if (typeof args.attempt !== 'string' || args.attempt.length > 128) observerDenied()
        return authority.admitRequest(id, args.grant, abort, () => ({ attempt: args.attempt }))
      }
      if (operation === 'revoke') {
        const args = observerInput(
          input as { channel: Parameters<ObserverWriterPort['revoke']>[1]; destinationId: string },
          ['channel', 'destinationId'],
        )
        return authority.revoke(id, args.channel, args.destinationId, abort)
      }
      switch (operation) {
        case 'reconcileLocal':
          observerInput(input, [])
          return authority.reconcileLocal(id, abort)
        case 'rebuildLocal':
          return authority.rebuildLocal(id, input as never, abort)
        case 'installRules':
          return authority.installRules(id, input as never, abort)
        case 'setRulesBoundary':
          return authority.setRulesBoundary(id, input as never, abort)
        case 'bindLocalRebuild':
          return authority.bindLocalRebuild(id, input as never, abort)
        case 'enrollContinuation':
          return authority.enrollContinuation(id, input as never, abort)
        case 'activate':
          return authority.activate(id, input as never, abort)
        case 'prepare':
          return authority.prepare(id, input as never, abort)
        case 'acknowledge':
          return authority.acknowledge(id, input as never, abort)
        default:
          return observerDenied()
      }
    })
  }
  const delivery: ObserverHostDelivery = (id, operation, input, context) => {
    signal.throwIfAborted()
    context.signal.throwIfAborted()
    if (!authority) observerDenied('observerPolicyUnavailable')
    return contexts.run({ credential: context.credential }, () =>
      authority.executeDelivery(id, operation, input, AbortSignal.any([signal, context.signal])),
    )
  }
  return Object.assign(command, {
    delivery,
    initializeLocal: async (session: import('../lifecycle/host.js').HostSession, abort: AbortSignal) => {
      await authority?.initializeLocal(session, abort)
    },
  })
}

/** The public command facade never carries the private delivery member. */
export function observerHostPorts(
  command: ObserverHostCommand,
  backend: import('@agnes/observability/contract').ObserverBackendCommand,
) {
  const observerDelivery: ObserverHostDelivery = (...args) => {
    const delivery = command.delivery
    if (!delivery) throw Error('observerDeliveryUnavailable')
    return delivery(...args)
  }
  return {
    observerBackend: backend,
    observerCommand: (...args: Parameters<ObserverHostCommand>) => command(...args),
    observerDelivery,
  }
}
