import type { LoopSelection } from '@agnes/protocol'
import type { WorkspaceBindingFrame } from './frames.js'

/** What a session open asks the worker for: the params of its `session.open` frame. */
export type SessionOpenParams = Readonly<{
  binding: WorkspaceBindingFrame
  preset?: string
  permission?: string
  resumePermission?: string
  agent?: string
  agentDigest?: string
  bundles?: readonly string[]
  systemPromptAppend?: string
  loop?: LoopSelection
  resume?: boolean
  parent?: { key: string; boundarySeq: number }
  outwardCommandRules?: true
}>

/** Select only wire fields from the pool acquisition, which also carries process-local controls. */
export const sessionOpenFrame = (opts: SessionOpenParams): SessionOpenParams => ({
  binding: opts.binding,
  ...(opts.preset ? { preset: opts.preset } : {}),
  ...(opts.permission ? { permission: opts.permission } : {}),
  ...(opts.resumePermission ? { resumePermission: opts.resumePermission } : {}),
  ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
  ...(opts.agentDigest !== undefined ? { agentDigest: opts.agentDigest } : {}),
  ...(opts.bundles !== undefined ? { bundles: opts.bundles } : {}),
  ...(opts.systemPromptAppend !== undefined ? { systemPromptAppend: opts.systemPromptAppend } : {}),
  ...(opts.loop ? { loop: opts.loop } : {}),
  ...(opts.resume ? { resume: true } : {}),
  ...(opts.parent ? { parent: opts.parent } : {}),
  ...(opts.outwardCommandRules ? { outwardCommandRules: true as const } : {}),
})
