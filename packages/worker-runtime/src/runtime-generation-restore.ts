import type { McpServerOpener } from '@agnes/base'
import type { HostOptions } from '@agnes/host'
import { jcs, validateResourceControlData } from '@agnes/protocol'
import {
  createMcpServerOpener,
  deploymentMcpPolicy,
  type WorkerResourceBootstrapInput,
} from '@agnes/resource-control-worker'
import { FIRST_ATTEMPT_TIMEOUT_MS, type McpInitialCatalogs } from './mcp-initial-catalogs.js'
import { type McpServerSnapshotEntry, mcpServerRowsFromDefinitions } from './mcp-server-rows.js'

/** Recreate current resource factories for cold code generations; resolve SecretRefs only when connecting. */
export function generationExtensionRestorer(
  input: WorkerResourceBootstrapInput,
  sharedOpener?: McpServerOpener,
  initialCatalogs?: McpInitialCatalogs,
): NonNullable<HostOptions['restoreGenerationExtension']> {
  return (metadata) => {
    if (metadata.kind !== 'mcp-server')
      throw new Error(`E_GENERATION_FACTORY_KIND: unsupported ${metadata.kind}`)
    const entry = metadata.data as unknown as McpServerSnapshotEntry
    if (
      !entry ||
      !validateResourceControlData('McpServerDefinitionInput', entry.definition).ok ||
      typeof entry.revision !== 'string' ||
      entry.trust !== 'trusted' ||
      entry.desired !== 'enabled'
    )
      throw new Error('E_GENERATION_MCP_DEFINITION: MCP definition is invalid or not enabled and trusted')
    const policy = deploymentMcpPolicy(input.env)
    const createMcpOAuthStore = input.createMcpOAuthStore
    const opener =
      sharedOpener ??
      createMcpServerOpener({
        resolver: async (ref) => input.createSecrets(input.profile).resolve(ref),
        ...(createMcpOAuthStore ? { oauthStore: () => createMcpOAuthStore(input.profile) } : {}),
        approvedLocalStart: (definition) =>
          Promise.resolve(policy.localStartApprovals === true && jcs(definition) === jcs(entry.definition)),
        sandbox: {
          dataDir: input.profile.dataDir,
          ...(input.cwd ? { workspace: input.cwd } : {}),
          ...(input.env.PATH ? { path: input.env.PATH } : {}),
        },
        baseEnv: {},
        stdioPolicy: { allowedExecutables: policy.allowedExecutables },
        httpPolicy: { allowLoopbackHttp: policy.allowLoopbackHttp, localDaemon: policy.localDaemon },
      })
    const { rows, skipped } = mcpServerRowsFromDefinitions([entry], opener, {
      env: input.env,
      startupCatalogWaitMs: FIRST_ATTEMPT_TIMEOUT_MS,
      onFirstAttempt: (serverId, ready) => {
        initialCatalogs?.track(ready, FIRST_ATTEMPT_TIMEOUT_MS, serverId)
      },
    })
    const row = rows[0]
    if (!row) throw new Error(`E_GENERATION_MCP_UNRESTORABLE: ${skipped[0]?.reason ?? 'factory unavailable'}`)
    // The row returns while its catalog loads. Ordinary messages do not wait on unrelated servers.
    // A turn that names this server's tool joins the same attempt inside its original deadline.
    return row
  }
}
