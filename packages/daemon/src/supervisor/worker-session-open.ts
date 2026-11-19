import type { WorkspaceBindingEnvelope } from '@agnes/daemon-foundation/storage/workspaces'
import type { SessionOpenParams } from './worker-link.js'

/** Immutable session inputs selected when its shared worker channel is first acquired. */
export type SessionWorkerAcquireOptions = Readonly<{
  historySignal?: AbortSignal
  onHistoryProgress?: (progress: { verifiedSeq: number; lastSeq: number }) => void
  cwd?: string
  binding?: WorkspaceBindingEnvelope
}> &
  Omit<SessionOpenParams, 'binding'>

/** Only fitted backend fields cross the authenticated worker opening boundary. */
export function workerSessionOpen(
  opts: SessionWorkerAcquireOptions,
  binding: WorkspaceBindingEnvelope,
): SessionOpenParams {
  return {
    binding,
    ...(opts.preset ? { preset: opts.preset } : {}),
    ...(opts.permission ? { permission: opts.permission } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.agentDigest !== undefined ? { agentDigest: opts.agentDigest } : {}),
    ...(opts.bundles !== undefined ? { bundles: opts.bundles } : {}),
    ...(opts.systemPromptAppend !== undefined ? { systemPromptAppend: opts.systemPromptAppend } : {}),
    ...(opts.loop ? { loop: opts.loop } : {}),
    ...(opts.resume ? { resume: true } : {}),
    ...(opts.backendPurpose ? { backendPurpose: opts.backendPurpose } : {}),
    ...(opts.parent ? { parent: opts.parent } : {}),
    ...(opts.outwardCommandRules ? { outwardCommandRules: true as const } : {}),
  }
}
