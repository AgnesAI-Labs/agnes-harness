import {
  type PackageAdminAuthorityResolver,
  requireLocalAdminAuthority,
} from '@agnes/daemon-admin/packages/index'
import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { rpcError } from '@agnes/protocol'
import type {
  ObserverAdminActivateParams,
  ObserverAdminConfigureParams,
  ObserverAdminContinuationParams,
  ObserverAdminEnrollPolicyParams,
  ObserverAdminGetParams,
  ObserverAdminRevokeParams,
  ObserverAdminSnapshot,
} from '@agnes/protocol/gen/app-server'

export interface ObserverOwnerAdminPort {
  get(input: ObserverAdminGetParams, context: unknown): Promise<ObserverAdminSnapshot>
  configure(input: ObserverAdminConfigureParams, context: unknown): Promise<ObserverAdminSnapshot>
  activate(input: ObserverAdminActivateParams, context: unknown): Promise<ObserverAdminSnapshot>
  revoke(input: ObserverAdminRevokeParams, context: unknown): Promise<ObserverAdminSnapshot>
  enrollContinuation(input: ObserverAdminContinuationParams, context: unknown): Promise<ObserverAdminSnapshot>
  enrollPolicy(input: ObserverAdminEnrollPolicyParams, context: unknown): Promise<ObserverAdminSnapshot>
}
const reasons = new Set([
  'observerRevisionChanged',
  'observerSetupChanged',
  'observerMutationPending',
  'observerPolicyUnavailable',
  'observerPolicyUnknown',
  'observerBindingUnsafe',
  'observerFormatUnsupported',
  'observerInventoryIncomplete',
  'observerFenceUnavailable',
  'observerContinuationRequired',
  'observerSourceUnsupported',
  'receiverUnverified',
  'observerDestinationRequired',
  'storageBlocked',
  'telemetryDisabled',
])
/** Closed owner API factory. An uninstalled owner remains unavailable. */
export function registerObserver(
  endpoint: LocalEndpoint,
  deps: {
    authority: PackageAdminAuthorityResolver
    readOnly(context: CallContext): Promise<boolean>
    requireSessionOwner(method: string, sessionId: string, context: CallContext): void
    observer?: ObserverOwnerAdminPort
  },
) {
  for (const operation of [
    'get',
    'configure',
    'activate',
    'revoke',
    'enrollContinuation',
    'enrollPolicy',
  ] as const) {
    const method = `_agnes/v1/admin.observer.${operation}` as const
    endpoint.register(method, async (params, context) => {
      requireLocalAdminAuthority(context, deps.authority, operation !== 'get')
      const input = params as ObserverAdminActivateParams
      if (input.sessionId !== undefined) deps.requireSessionOwner(method, input.sessionId, context)
      if (operation !== 'get' && (await deps.readOnly(context)))
        throw rpcError('SEMANTIC_REJECTED', { reason: 'E_ADMIN_READ_ONLY' })
      if (!deps.observer) throw rpcError('SEMANTIC_REJECTED', { reason: 'observerPolicyUnavailable' })
      try {
        return await deps.observer[operation](input as never, context)
      } catch (error) {
        throw rpcError('SEMANTIC_REJECTED', {
          reason:
            error instanceof Error && reasons.has(error.message)
              ? error.message
              : 'observerPolicyUnavailable',
        })
      }
    })
  }
}
