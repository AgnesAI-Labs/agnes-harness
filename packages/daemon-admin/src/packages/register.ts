import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { PACKAGE_ADMIN_METHODS, type PackageAdminMethodName, rpcError } from '@agnes/protocol'
import type { PackageAdminService } from './handler.js'
import type { PackageAdminAuthorityResolver } from './permissions.js'

/** Register the same handler on in-process, Unix and supervisor endpoints. */
export function registerPackageAdmin(
  endpoint: LocalEndpoint,
  service: PackageAdminService,
  authority: PackageAdminAuthorityResolver,
  allowAdditiveEffects = true,
): void {
  for (const method of Object.keys(PACKAGE_ADMIN_METHODS) as PackageAdminMethodName[])
    endpoint.register(method, async (params, context) => {
      if (
        method === '_agnes/v1/clientModules.handoff' &&
        (!allowAdditiveEffects ||
          context.conn.authKind !== 'local' ||
          context.conn.credentialKind !== 'local')
      )
        throw rpcError('CAPABILITY_DENIED')
      if (
        !allowAdditiveEffects &&
        ((method.startsWith('_agnes/v1/additiveUi.') && method !== '_agnes/v1/additiveUi.list') ||
          ((method === '_agnes/v1/packages.enable' || method === '_agnes/v1/packages.update') &&
            !!params &&
            typeof params === 'object' &&
            'additiveUiReviewId' in params))
      )
        throw rpcError('CAPABILITY_DENIED')
      const granted = authority(context)
      const result =
        method === '_agnes/v1/packages.docs.get'
          ? await service.call(method, params, granted, context.signal)
          : await service.call(method, params, granted)
      // Successful roster authorization enrolls this exact connection for profile-scoped invalidation
      // notices. Transport/auth kind alone is insufficient: Unix launchers and denied remote clients
      // can share the same profile but must not receive browser roster events.
      if (
        method === '_agnes/v1/clientModules.list' ||
        method === '_agnes/v1/clientModules.listAdditive' ||
        method === '_agnes/v1/clientModules.uiEntries'
      )
        context.conn.clientModuleNotices = true
      return result
    })
}
