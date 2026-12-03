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

/**
 * The ids of the profile's MCP connections that are enabled and trusted (an enabled connection whose
 * trust was revoked never connects). Plugin status and the agent-launch check both read it. Live
 * connection state is left to the MCP page: a ready connection that is still connecting does not
 * need setup.
 */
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
      for (const item of page.items)
        if (item.desired === 'enabled' && item.trust === 'trusted') enabled.add(item.serverId)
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
