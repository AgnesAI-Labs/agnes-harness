import type { AppServerAdmin } from '@agnes/daemon-admin/app-server'
import {
  configurationReadOnly,
  type PackageAdminAuthorityResolver,
  type PackageAdminService,
  requireLocalAdminAuthority,
} from '@agnes/daemon-admin/packages/index'
import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { type AdminMethodName, rpcError } from '@agnes/protocol'
import type {
  AdminBundlesSave,
  AdminContextParams,
  AdminHistoryCancelParams,
  AdminHistoryParams,
  AdminHistorySearchCancelableParams,
  AdminMcpOAuthComplete,
  AdminMcpOAuthGet,
  AdminMemoryParams,
  AdminPlanParams,
} from '@agnes/protocol/gen/app-server'

// Preserve the declared public factory export; implementations live with the admin owner.
export { type AppServerAdmin, createAppServerAdmin } from '@agnes/daemon-admin/app-server'

export function registerAppServerAdmin(
  endpoint: LocalEndpoint,
  service: AppServerAdmin,
  authority: PackageAdminAuthorityResolver,
  administration?: PackageAdminService,
): void {
  const register = (
    name: AdminMethodName,
    write: boolean,
    action: (input: unknown, ctx: CallContext) => Promise<unknown>,
  ) =>
    endpoint.register(name, async (input, ctx) => {
      requireLocalAdminAuthority(ctx, authority, write)
      try {
        return await action(input, ctx)
      } catch (error) {
        if (error && typeof error === 'object' && 'data' in error && 'code' in error) throw error
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        throw rpcError('SEMANTIC_REJECTED', {
          reason:
            typeof code === 'string' && /^(?:CONFIG|MEMORY)_[A-Z_]{1,48}$/.test(code)
              ? code
              : 'CONFIG_FAILED',
        })
      }
    })
  for (const action of ['list', 'create', 'set', 'rename', 'delete'] as const) {
    endpoint.register(`_agnes/v1/admin.credentials.${action}`, async (input, ctx) => {
      const write = action !== 'list'
      requireLocalAdminAuthority(ctx, authority, write)
      const grant = authority(ctx)
      if (!grant?.permissions.includes(write ? 'credentials.write' : 'credentials.read'))
        throw rpcError('CAPABILITY_DENIED')
      if (
        write &&
        (await configurationReadOnly(async () =>
          administration?.call('_agnes/v1/packages.list', { profile: ctx.conn.profile }, grant),
        ))
      )
        throw rpcError('SEMANTIC_REJECTED', { reason: 'CONFIG_CREDENTIAL_READ_ONLY' })
      return service.credentials(action, input, ctx.conn.principalId)
    })
  }
  endpoint.register('_agnes/v1/admin.cloud.authorize', async (input, ctx) => {
    // Exchanging a secret at a selected destination needs administration, not metadata-only access.
    requireLocalAdminAuthority(ctx, authority, true)
    const permissions = authority(ctx)?.permissions ?? []
    if (!permissions.includes('credentials.read') || !permissions.includes('credentials.write'))
      throw rpcError('CAPABILITY_DENIED')
    return service.authorizeCloud(
      input as import('@agnes/protocol/gen/app-server').AdminCloudAuthorize,
      ctx.signal,
    )
  })
  register('_agnes/v1/admin.bundles.get', false, () => service.bundles())
  register('_agnes/v1/admin.bundles.save', true, (input) => service.saveBundles(input as AdminBundlesSave))
  register('_agnes/v1/admin.composition.get', false, (input) =>
    service.composition((input as { preset?: string }).preset),
  )
  register('_agnes/v1/admin.search.get', false, () => service.search('GET', 'search', {}))
  register('_agnes/v1/admin.search.save', true, (input) => service.search('PUT', 'search', input))
  register('_agnes/v1/admin.search.test', true, (input) => service.search('POST', 'search/test', input))
  const activeHistory = new Set<{ principalId: string; requestId: string; controller: AbortController }>()
  const findHistory = (principalId: string, requestId: string) =>
    [...activeHistory].find((entry) => entry.principalId === principalId && entry.requestId === requestId)
  const history = async (input: AdminHistoryParams, ctx: CallContext) => {
    const { principalId } = ctx.conn
    const handle = await service.bindHistoryAudit(ctx)
    const page = await service.history(input, handle)
    const verify = () => {
      if (ctx.signal.aborted || ctx.conn.principalId !== principalId) throw rpcError('CAPABILITY_DENIED')
      requireLocalAdminAuthority(ctx, authority, false)
    }
    verify()
    ctx.beforeRespond?.(verify)
    return page
  }
  register('_agnes/v1/admin.history.search', false, (input, ctx) => history(input as AdminHistoryParams, ctx))
  register('_agnes/v1/admin.history.searchCancelable', false, async (params, ctx) => {
    const { requestId, input } = params as AdminHistorySearchCancelableParams
    const { principalId } = ctx.conn
    if (findHistory(principalId, requestId))
      throw rpcError('INVALID_PARAMS', { reason: 'DUPLICATE_REQUEST_ID' })
    if (activeHistory.size >= 8) throw rpcError('OVERLOADED')
    const controller = new AbortController()
    const entry = { principalId, requestId, controller }
    activeHistory.add(entry)
    try {
      return await history(input, { ...ctx, signal: AbortSignal.any([ctx.signal, controller.signal]) })
    } finally {
      activeHistory.delete(entry)
    }
  })
  register('_agnes/v1/admin.history.cancel', false, async (params, ctx) => {
    const { requestId } = params as AdminHistoryCancelParams
    findHistory(ctx.conn.principalId, requestId)?.controller.abort()
    return {}
  })
  register('_agnes/v1/admin.plan', true, (input) => service.plan(input as AdminPlanParams))
  register('_agnes/v1/admin.mcp.oauth.get', false, (input) => service.getMcpOAuth(input as AdminMcpOAuthGet))
  register('_agnes/v1/admin.mcp.oauth.complete', true, (input) =>
    service.completeMcpOAuth(input as AdminMcpOAuthComplete),
  )
  register('_agnes/v1/admin.mcp.oauth.refresh', true, (input) =>
    service.refreshMcpOAuth(input as AdminMcpOAuthGet),
  )
  register('_agnes/v1/admin.mcp.oauth.logout', true, (input) =>
    service.logoutMcpOAuth(input as AdminMcpOAuthGet),
  )
  // Config writes are optional on context; conservatively require activate for this combined method.
  register('_agnes/v1/admin.triggers', true, (input) =>
    service.triggers(input as import('@agnes/protocol/gen/app-server').WebhookRequest),
  )
  register('_agnes/v1/admin.memory', true, (input) => service.memory(input as AdminMemoryParams))
  register('_agnes/v1/admin.context', true, (input) => service.context(input as AdminContextParams))
}
