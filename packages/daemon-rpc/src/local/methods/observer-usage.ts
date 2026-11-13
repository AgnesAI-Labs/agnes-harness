import {
  type PackageAdminAuthorityResolver,
  requireLocalAdminAuthority,
} from '@agnes/daemon-admin/packages/index'
import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { rpcError } from '@agnes/protocol'
import type {
  ObserverUsageLocalStatus,
  ObserverUsageMutationParams,
  ObserverUsagePageParams,
  ObserverUsagePageResult,
  ObserverUsageStatusParams,
} from '@agnes/protocol/gen/app-server'
export interface ObserverLocalUsagePort {
  status(input: ObserverUsageStatusParams, context: CallContext): Promise<ObserverUsageLocalStatus>
  page(input: ObserverUsagePageParams, context: CallContext): Promise<ObserverUsagePageResult>
  rebuild(input: ObserverUsageMutationParams, context: CallContext): Promise<ObserverUsageLocalStatus>
  discard(input: ObserverUsageMutationParams, context: CallContext): Promise<ObserverUsageLocalStatus>
}
export function registerObserverUsage(
  endpoint: LocalEndpoint,
  deps: {
    authority: PackageAdminAuthorityResolver
    readOnly(context: CallContext): Promise<boolean>
    requireSessionOwner(method: string, id: string, context: CallContext): void
    usage?: ObserverLocalUsagePort
  },
) {
  for (const operation of ['usagePage', 'status', 'rebuild', 'discard'] as const) {
    const method = `_agnes/v1/admin.observer.${operation}` as const
    endpoint.register(method, async (params, context) => {
      const write = operation === 'rebuild' || operation === 'discard'
      requireLocalAdminAuthority(context, deps.authority, write)
      const input = params as ObserverUsageMutationParams & ObserverUsagePageParams
      deps.requireSessionOwner(method, input.sessionId, context)
      if (write && (await deps.readOnly(context)))
        throw rpcError('SEMANTIC_REJECTED', { reason: 'E_ADMIN_READ_ONLY' })
      if (!deps.usage) throw rpcError('SEMANTIC_REJECTED', { reason: 'observerSourceUnsupported' })
      try {
        return await deps.usage[operation === 'usagePage' ? 'page' : operation](input, context)
      } catch (error) {
        const reason =
          error instanceof Error &&
          [
            'observerRevisionChanged',
            'observerRetentionUnknown',
            'observerAuthorizedPending',
            'projectionRulesUnavailable',
            'observerContinuationRequired',
            'storageBlocked',
          ].includes(error.message)
            ? error.message
            : 'observerProjectionUnavailable'
        throw rpcError('SEMANTIC_REJECTED', { reason })
      }
    })
  }
}
