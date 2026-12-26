import type { LocalGate } from '@agnes/plugin-runtime/host'
import { deploymentMcpPolicy, syncManagedMcpExecutableAllowlist } from '@agnes/resource-control-worker'
import { commandReply } from './command-admission.js'
import { admitWorkerCommand, type WorkerResourceSlot } from './commands.js'
import {
  parseWorkerHello,
  type WorkerCommandFrame,
  type WorkerHello,
  type WorkerReplyFrame,
} from './frames.js'
import { encodeFrame, FrameTooLarge } from './framing.js'
import {
  isMcpBootRegistration,
  type McpBootConfirmReply,
  type McpBootConfirmRequest,
  sameMcpBootInstallation,
} from './mcp-boot-registration.js'
import type { McpRowApplyResult } from './mcp-row-runtime.js'
import type { McpServerSnapshotEntry } from './mcp-server-rows.js'
import type { createMcpStatusFrameBuffer } from './status-frame-buffer.js'

export function mcpBootAllowlist(env: NodeJS.ProcessEnv, managedAllowed: string[]) {
  const deploymentAllowed = deploymentMcpPolicy(env).allowedExecutables
  const restoreUnsetAllowlist = env.AGNES_MCP_STDIO_ALLOWLIST === undefined
  return (entries: readonly McpServerSnapshotEntry[]) =>
    syncManagedMcpExecutableAllowlist(entries, deploymentAllowed, managedAllowed, env, restoreUnsetAllowlist)
}

/** Read the selected boot mounts at the last synchronous step before sending hello. */
export function encodeMcpWorkerHello(hello: WorkerHello, mounted: McpRowApplyResult | undefined) {
  const registration = {
    snapshotRevision: hello.resources?.snapshotRevision,
    rows: mounted?.bootRegistration?.(),
  }
  if (hello.mcpObservation && mounted?.confirmBoot && isMcpBootRegistration(registration)) {
    try {
      const proof = { mcpObservation: hello.mcpObservation, mcpBootRegistration: registration }
      const frame = encodeFrame(parseWorkerHello({ ...hello, ...proof, mcpBootConfirm: true }))
      return { frame, proof }
    } catch (error) {
      // Keep the original handshake if the optional proof alone would exceed the frame limit.
      if (!(error instanceof FrameTooLarge)) throw error
    }
  }
  return { frame: encodeFrame(parseWorkerHello(hello)) }
}

const mcpBootConfirmationRefused = () =>
  Object.assign(new Error('MCP boot confirmation refused'), { code: 'E_MCP_BOOT_CONFIRM_REFUSED' })

function echoesProof(params: unknown, proof: McpBootConfirmRequest): boolean {
  if (!params || typeof params !== 'object' || Object.keys(params).length !== 2) return false
  const { mcpObservation, mcpBootRegistration } = params as Partial<McpBootConfirmRequest>
  const issued = proof.mcpBootRegistration
  return (
    mcpObservation === proof.mcpObservation &&
    isMcpBootRegistration(mcpBootRegistration) &&
    mcpBootRegistration.snapshotRevision === issued.snapshotRevision &&
    mcpBootRegistration.rows.length === issued.rows.length &&
    issued.rows.every((original, index) => {
      const echo = mcpBootRegistration.rows[index]
      return echo && sameMcpBootInstallation(original, echo) && echo.remainingMs === original.remainingMs
    })
  )
}

/** This only reads the current resource publication and sends its already observed statuses. */
function confirmMcpWorkerBoot(
  params: unknown,
  sent: McpBootConfirmRequest | undefined,
  slot: WorkerResourceSlot,
  mounted: McpRowApplyResult | undefined,
): McpBootConfirmReply {
  if (
    !sent ||
    slot.staleMarks !== slot.reloadedMarks ||
    slot.reloadInFlight ||
    slot.recoveryRequired ||
    slot.generation?.revision !== sent.mcpBootRegistration.snapshotRevision ||
    !echoesProof(params, sent)
  )
    throw mcpBootConfirmationRefused()
  const result = mounted?.confirmBoot?.(sent.mcpBootRegistration.rows)
  if (!result) throw mcpBootConfirmationRefused()
  return result
}

export async function dispatchMcpWorkerBootConfirm(
  frame: WorkerCommandFrame,
  gate: LocalGate,
  link: { live(): boolean; send(frame: WorkerReplyFrame): void },
  slot: WorkerResourceSlot,
  proof: McpBootConfirmRequest | undefined,
  mounted: McpRowApplyResult | undefined,
): Promise<void> {
  if (!link.live()) return
  if (!gate.isOpen || 'sessionKey' in frame) throw mcpBootConfirmationRefused()
  // Keep order with earlier stale/apply commands without waiting for a publication. The check,
  // status batch and reply all run in the same synchronous admission.
  await admitWorkerCommand(gate, () => {
    if (!link.live()) return
    if (!gate.isOpen) throw mcpBootConfirmationRefused()
    const result = confirmMcpWorkerBoot(frame.params, proof, slot, mounted)
    if (link.live()) link.send(commandReply(frame, { result }))
  })
}

export function createMcpGenerationForwarder(
  slot: WorkerResourceSlot,
  frames: ReturnType<typeof createMcpStatusFrameBuffer>,
) {
  let forwarded = slot.generation
  const open = (generation: WorkerResourceSlot['generation']) => {
    // reportMcpStatus closes over the manager created during bootstrap. Begin forwarding boot
    // health after hello, then re-arm against the live slot once per generation during reloads.
    generation?.reportMcpStatus((status) => frames.report(status.serverId, status))
  }
  return {
    open,
    update() {
      // Concurrent commands can observe the same swap. Only the first needs to re-arm forwarding.
      if (forwarded === slot.generation) return
      forwarded = slot.generation
      open(forwarded)
    },
  }
}
