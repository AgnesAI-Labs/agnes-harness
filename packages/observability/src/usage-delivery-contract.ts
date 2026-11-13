import type { ObserverGrant, ObserverPrepared, ObserverReceipt } from '@agnes/protocol'
import type { UsageHomeScheduler } from './usage-home-scheduler.js'
import type { UsagePair, UsageStore } from './usage-store.js'

export type UsageManifest = Extract<ObserverPrepared, { channel: 'usage' }>
export type UsageReceipt = Extract<ObserverReceipt, { channel: 'usage' }>
export type UsageRecovery =
  | { kind: 'empty' }
  | { kind: 'selection'; pairs: readonly UsagePair[]; firstPreparedAt: string }
  | { kind: 'prepared'; manifest: UsageManifest }
  /** Returned only after the ledger and its continuity witness have been verified. */
  | { kind: 'receipt'; manifest: UsageManifest; receipt: UsageReceipt }
export type UsageDeliveryReason =
  | 'receiverUnverified'
  | 'observerGrantInactive'
  | 'observerRequestFenced'
  | 'observerClockRegression'
  | 'replayWindowExpired'
  | 'replayWindowUnknown'
  | 'usageDeliveryUnavailable'
  | 'usageDeliveryInvalid'
  | 'usageDeliveryAuth'
  | 'usageDeliveryConflict'
  | 'usageDeliveryWire'
  | 'usageDeliveryBusy'
  | 'usageDeliveryStopped'
  | 'storageBlocked'
export type UsageDeliveryState = UsageDeliveryReason | 'idle' | 'sending' | 'retrying'
export type UsageDeliveryResult =
  /** The real owner has committed the actual receiver receipt AND its continuity witness. */
  | { kind: 'committed'; receipt: UsageReceipt }
  | { kind: 'retry'; status?: number; retryAfterMs?: number }
  | { kind: 'blocked'; reason: UsageDeliveryReason }
/** Privileged executable composition. Wire validation cannot construct this authority. */
export interface UsageDeliveryOwner {
  ready(grant: ObserverGrant, signal: AbortSignal): Promise<void>
  recover(grant: ObserverGrant, signal: AbortSignal): Promise<UsageRecovery>
  prepared(
    grant: ObserverGrant,
    manifest: UsageManifest,
    bodyDigest: string,
    signal: AbortSignal,
  ): Promise<void>
  deliver(
    grant: ObserverGrant,
    manifest: UsageManifest,
    body: Uint8Array,
    signal: AbortSignal,
  ): Promise<UsageDeliveryResult>
}
export interface UsageSenderOptions {
  sessionId: string
  store: Pick<UsageStore, 'read' | 'pending' | 'prepare' | 'accept'>
  owner: UsageDeliveryOwner
  scheduler: UsageHomeScheduler
  state(state: UsageDeliveryState): void
  now?: () => number
  random?: () => number
  /** Abortable owned timer; cancellation must settle the actual work before this port resolves. */
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>
}
