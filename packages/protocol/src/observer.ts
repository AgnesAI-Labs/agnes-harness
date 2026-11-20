export type {
  CreditObservation,
  ObserverCallView,
  ObserverChildOrigin,
  ObserverChildOriginV1,
  ObserverChildOriginV2,
  ObserverCost,
  ObserverGrant,
  ObserverIdentity,
  ObserverLocalAdmission,
  ObserverObservedUsage,
  ObserverPrepared,
  ObserverProjectionRules,
  ObserverRebuildBinding,
  ObserverReceipt,
  ObserverRevoke,
  ObserverRulesBoundary,
  ObserverRulesEvent,
  ObserverSettings,
  ObserverStatus,
  ObserverTiming,
  ObserverTokens,
  ObserverToolCategory,
  ObserverUsageRecord,
  TokenObservation,
} from '../gen/ts/session-v1.js'
export { observeTokenUsage, TOKEN_BUCKETS } from './observed-usage.js'

/** Reserved backend control facts are private on every exporter surface. */
export function isObserverControlEvent(type: string): boolean {
  return type.startsWith('x/observer/')
}

/** Imported authority rows remain private payloads even though their authority is neutralized. */
export function isPrivateControlEvent(event: { type: string; data: unknown }): boolean {
  const type =
    event.type === 'x/agnes/import/unmapped' &&
    event.data &&
    typeof event.data === 'object' &&
    !Array.isArray(event.data)
      ? (event.data as { originalType?: unknown }).originalType
      : event.type
  return typeof type === 'string' && (isObserverControlEvent(type) || type.startsWith('x/feedback/'))
}
