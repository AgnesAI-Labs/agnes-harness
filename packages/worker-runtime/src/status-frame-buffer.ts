import type { McpStatus } from '@agnes/protocol'
import type { McpObservation, ResourceStatusFrame } from './frames.js'

export type McpStatusEvidence = Readonly<{
  observation: McpObservation
  isCurrent: () => boolean
}>

/**
 * Queues `resourceStatus` frames a row reports before `hello` has gone out, and releases them once it
 * has. An MCP row can start connecting - and so report its first `connecting`/`ready`/`unavailable`
 * status - while `runWorker` is still assembling Host, strictly before `hello` is sent: the daemon's
 * link only learns this worker's key from `hello` itself, so a frame written ahead of it would arrive
 * unattributed and be silently dropped, leaving a freshly booted server's status stuck stale until
 * some later, unrelated event happened to report it again. Frames reported after `open()` runs go
 * straight through; nothing is buffered once this worker's identity is established.
 */
export function createMcpStatusFrameBuffer(send: (frame: ResourceStatusFrame) => void, negotiated = false) {
  let opened = false
  const pending: { frame: ResourceStatusFrame; isCurrent?: () => boolean }[] = []
  return {
    report(serverId: string, status: McpStatus, evidence?: McpStatusEvidence) {
      if (negotiated && !evidence?.isCurrent()) return
      const frame: ResourceStatusFrame = {
        kind: 'resourceStatus',
        serverId,
        status,
        ...(negotiated && evidence ? { observation: evidence.observation } : {}),
      }
      if (opened) send(frame)
      else pending.push({ frame, ...(negotiated && evidence ? { isCurrent: evidence.isCurrent } : {}) })
    },
    open() {
      if (opened) return
      opened = true
      for (const { frame, isCurrent } of pending.splice(0)) if (!isCurrent || isCurrent()) send(frame)
    },
  }
}
