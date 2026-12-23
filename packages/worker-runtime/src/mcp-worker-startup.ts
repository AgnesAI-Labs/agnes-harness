import { deploymentMcpPolicy, syncManagedMcpExecutableAllowlist } from '@agnes/resource-control-worker'
import { parseWorkerHello, type WorkerHello } from './frames.js'
import { encodeFrame, FrameTooLarge } from './framing.js'
import { isMcpBootRegistration } from './mcp-boot-registration.js'
import type { McpRowApplyResult } from './mcp-row-runtime.js'
import type { McpServerSnapshotEntry } from './mcp-server-rows.js'

export function mcpBootAllowlist(env: NodeJS.ProcessEnv, managedAllowed: string[]) {
  const deploymentAllowed = deploymentMcpPolicy(env).allowedExecutables
  const restoreUnsetAllowlist = env.AGNES_MCP_STDIO_ALLOWLIST === undefined
  return (entries: readonly McpServerSnapshotEntry[]) =>
    syncManagedMcpExecutableAllowlist(entries, deploymentAllowed, managedAllowed, env, restoreUnsetAllowlist)
}

/** Read the selected boot mounts at the last synchronous step before sending hello. */
export function encodeMcpWorkerHello(hello: WorkerHello, mounted: McpRowApplyResult | undefined): Buffer {
  const registration = {
    snapshotRevision: hello.resources?.snapshotRevision,
    rows: mounted?.bootRegistration?.(),
  }
  if (isMcpBootRegistration(registration)) {
    try {
      return encodeFrame(parseWorkerHello({ ...hello, mcpBootRegistration: registration }))
    } catch (error) {
      // Keep the original handshake if the optional proof alone would exceed the frame limit.
      if (!(error instanceof FrameTooLarge)) throw error
    }
  }
  return encodeFrame(parseWorkerHello(hello))
}
