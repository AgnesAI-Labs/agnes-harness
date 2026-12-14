import { expandBundles, type ResolvedProfile } from '@agnes/host'
import type { McpServerDescriptor } from '@agnes/protocol'
import type { ResourceAuthority, ResourceControlService } from '@agnes/resource-control-store'

/** Reads the MCP connection list for plugin status; nothing else. */
const CONFIGURED_MCP_AUTHORITY: ResourceAuthority = Object.freeze({
  audience: 'admin',
  principalId: 'system:package-status',
  clientId: 'package-status',
  permissions: Object.freeze(['mcp.read'] as const),
})

/** Required connections that do not need user action before agent launch. */
export function configuredMcpReader(service: ResourceControlService) {
  return async (profile: string): Promise<ReadonlySet<string>> => {
    const enabled = new Set<string>()
    let cursor: string | undefined
    do {
      const page = (await service.call(
        '_agnes/v1/mcp.servers.list',
        { profile, ...(cursor ? { cursor } : {}) },
        CONFIGURED_MCP_AUTHORITY,
      )) as { items: McpServerDescriptor[]; nextCursor?: string }
      for (const item of page.items) {
        if (item.desired !== 'enabled' || item.trust !== 'trusted') continue
        // A failed OAuth attempt can leave an existing sign-in usable.
        if (item.authorizationStatus === 'pending' || item.authorizationStatus === 'needs-reconnect') continue
        // The list also reports connecting and unobserved connections as unavailable.
        const failure = item.lastSafeError?.code
        const awaitingObservation =
          failure === 'MCP_RESTART_REQUIRED' || failure === 'MCP_OBSERVATION_TIMEOUT'
        if (item.actual === 'unavailable' && failure && !awaitingObservation) continue
        enabled.add(item.serverId)
      }
      cursor = page.nextCursor
    } while (cursor)
    return enabled
  }
}

/**
 * The `profile.mcp` list the deployment's admin-layer bundles write last, for plugin status and the
 * agent-launch check. The Host applies it between an agent's preset and its own bundle. Admin bundles
 * are a deployment choice that waits for a restart, so the boot profile answers for this daemon's
 * life. Undefined when none writes a list, they cannot be expanded, or another profile is asked.
 */
export function adminMcpReader(profile: Pick<ResolvedProfile, 'name' | 'adminBundles' | 'bundleCatalog'>) {
  let list: readonly unknown[] | undefined
  try {
    for (const entry of expandBundles(profile.adminBundles ?? [], profile.bundleCatalog ?? {})) {
      const mcp = entry.document.profile?.mcp
      if (Array.isArray(mcp)) list = mcp
    }
  } catch {
    list = undefined
  }
  return (name: string): readonly unknown[] | undefined => (name === profile.name ? list : undefined)
}
