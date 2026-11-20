import type {
  ObserverChannel,
  ObserverContinuityPort,
  ObserverReadPort,
  ObserverWriterPort,
} from '@agnes/observability/contract'
import type {
  Actor,
  ObserverGrant,
  ObserverPrepared,
  ObserverProjectionRules,
  ObserverReceipt,
} from '@agnes/protocol'
import type { HostSession } from '../lifecycle/host.js'
import { queueObserverCommands } from './observer-queue.js'
import { createObserverContext } from './observer-writer.js'

export { observerDenied, observerInput } from './observer-writer.js'

import { acknowledge, admitRequest, prepare } from './observer-delivery-commands.js'
import { activate, enrollContinuation, revoke } from './observer-identity-commands.js'
import {
  bindLocalRebuild,
  initializeLocal,
  installRules,
  rebuildLocal,
  reconcileLocal,
  setRulesBoundary,
} from './observer-rules-commands.js'
export type ObserverPolicy = Readonly<{
  revision: number
  policyNamespaceId?: string
  minimumGrantRevisionByChannel?: Readonly<Record<ObserverChannel, number>>
  telemetryDisabled: boolean
  destinations: readonly { channel: ObserverChannel; destinationId: string }[]
}>
export type ObserverAuthorityDeps = {
  /** Exact local producer membership; a session key or cloned descriptor is not ownership. */
  originState?: import('./observer-origin-state.js').ObserverOriginState
  ownsSession?(session: HostSession): boolean
  originCommitted?(id: string): void
  /** Uses normal single-writer admission, including for a cold session; never dispatches a model. */
  session(id: string, signal: AbortSignal): Promise<HostSession>
  /** Trusted owner and effective configuration lookup. Unknown policy must reject. */
  authorize(id: string, signal: AbortSignal): Promise<{ actor: Actor; policy: ObserverPolicy }>
  /** Fixed local rebuild admission; it confers no external policy or grant authority. */
  authorizeLocalRebuild?(id: string, signal: AbortSignal): Promise<Actor>
  rules(version: string): Readonly<ObserverProjectionRules> | undefined
  continuity: ObserverContinuityPort
  /** Backend-admitted original-byte source, supplied only by trusted executable composition. */
  source?: ObserverReadPort
  localSourceSupported?: boolean
  /**
   * Whether a newly created root session gets its initial local facts: true only while the owner has
   * an Observer channel enabled. Missing means off, the default.
   */
  localAdmission?(): boolean
  integrityAt(id: string, seq: number, signal: AbortSignal): Promise<string>
  /** Strict synchronous executable incarnation/fence check; never a cached actor assertion. */
  authorityGeneration?(id: string, channel?: ObserverChannel): string
  /** Synchronous sender-owner fence: invalidate admission before revoke can finish. */
  fenceRequests(id: string, channel: ObserverChannel, destinationId: string): void
  /** Internal capability checks, never a schema-only assertion or a network call. Missing means refuse. */
  verifyPrepared?(id: string, manifest: Readonly<ObserverPrepared>, grant: Readonly<ObserverGrant>): boolean
  verifyReceipt?(
    id: string,
    receipt: Readonly<ObserverReceipt>,
    prepared: Readonly<ObserverPrepared>,
  ): boolean
}
export type ObserverExecution<T> = Readonly<{ result: Promise<T>; drained: Promise<void> }>
export interface ObserverAuthority extends ObserverWriterPort {
  readonly origin: import('@agnes/core').ObserverOriginBridge
  /** Exact original private command execution, including witness cleanup after outward cancellation. */
  executeCommand(
    id: string,
    operation: keyof ObserverWriterPort | 'admitRequest' | 'rebuildLocal' | 'reconcileLocal',
    input: unknown,
    signal: AbortSignal,
  ): ObserverExecution<unknown>
  /** Private delivery lifetime on this exact producer, including its witness reconciliation. */
  executeDelivery(
    id: string,
    operation: 'prepare' | 'acknowledge',
    input: ObserverPrepared | ObserverReceipt,
    signal: AbortSignal,
  ): ObserverExecution<{ seq: number }>

  reconcileLocal(id: string, signal: AbortSignal): Promise<void>
  rebuildLocal(
    id: string,
    input: { expectedPolicyRevision?: number },
    signal: AbortSignal,
  ): ReturnType<typeof rebuildLocal>
  /** Unpublished new session capability, only available to trusted Host admission. */
  initializeLocal(session: HostSession, signal: AbortSignal): Promise<void>
  /** Invoke request start synchronously inside the authorization boundary; await its result outside. */
  admitRequest<T>(
    id: string,
    grant: ObserverGrant,
    signal: AbortSignal,
    start: () => T | Promise<T>,
  ): Promise<T>
}
/** The only Observer fact producer. Consumers receive commands, never a ledger append port. */
export function createObserverAuthority(deps: ObserverAuthorityDeps): ObserverAuthority {
  const context = createObserverContext(deps)
  return queueObserverCommands(
    {
      origin: context.origin,
      reconcileLocal: (id, signal) => reconcileLocal(context, id, signal),
      rebuildLocal: (id, input, signal) => rebuildLocal(context, id, input, signal),
      initializeLocal: (session, signal) => initializeLocal(context, session, signal),
      installRules: (id, raw, signal) => installRules(context, id, raw, signal),
      setRulesBoundary: (id, raw, signal) => setRulesBoundary(context, id, raw, signal),
      bindLocalRebuild: (id, raw, signal) => bindLocalRebuild(context, id, raw, signal),
      enrollContinuation: (id, raw, signal) => enrollContinuation(context, id, raw, signal),
      activate: (id, raw, signal) => activate(context, id, raw, signal),
      revoke: (id, channel, destinationId, signal) => revoke(context, id, channel, destinationId, signal),
      prepare: (id, raw, signal) => prepare(context, id, raw, signal),
      acknowledge: (id, raw, signal) => acknowledge(context, id, raw, signal),
      admitRequest: (id, grant, signal, start) => admitRequest(context, id, grant, signal, start),
    },
    context.flush,
  )
}
