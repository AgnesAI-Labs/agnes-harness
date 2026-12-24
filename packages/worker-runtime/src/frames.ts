import type {
  DaemonNotice,
  EventEnvelope,
  LoopSelection,
  McpStatus,
  RpcError,
  RuntimeStaleFrame,
  SessionWorkspaceListBatchParams,
  SkillDescriptor,
  WorkerGeneration,
} from '@agnes/protocol'
import { workerGeneration } from '@agnes/protocol'
import { isMcpBootRegistration, type McpBootRegistration } from './mcp-boot-registration.js'

export type SessionMethod =
  | 'permissionContext'
  | 'deliverSystemInput'
  | 'inspectHandoffInput'
  | 'enqueue'
  | 'control'
  | 'controlState'
  | 'editQueuedInput'
  | 'sendQueuedNow'
  | 'removeQueuedInput'
  | 'run'
  | 'abort'
  | 'verifyHistory'
  | 'integrityStatus'
  | 'outwardCheckpoint'
  | 'auditHistory'
  | 'requireVerifiedHistory'
  | 'scan'
  | 'latest'
  | 'projectUI'
  | 'projectUIPatch'
  | 'projectUIOpening'
  | 'projectUIHistory'
  | 'toolCatalog'
  | 'approvalGrants'
  | 'revokeApprovalGrant'
  | 'readToolDetail'
  | 'readDeliverables'
  | 'readNavigationCardsPage'
  | 'feedback.draft'
  | 'btw'
  | 'channels.group.answer'
  | 'refine'
  | 'refineRollback'
  | 'refineSave'
  | 'voice.transcribe'
  | 'voice.speak'
  | 'ui.action'
  | 'ui.read'
  | 'ui.refresh'
  | 'references'
  | 'workspaceFiles'
  | 'workspaceListBatch'
  | 'workspaceReadIfChanged'
  | 'fileUpload'
  | 'workspaceChanges'
  | 'workspaceChangeSummary'
  | 'undoPreview'
  | 'undo'
  | 'append'
  | 'setPreset'
  | 'setToolFilter'
  | 'setModel'
  | 'setModelIfCurrent'
  | 'setYolo'
  | 'manualCompact'
  | 'decideApproval'
  | 'listDecisions'
  | 'resolveActor'
  | 'fork'
  | 'resume'
  | 'ping'
  | 'previewSnapshot'
  | 'systemPrompt.preview'

/** Process-wide methods available before runtime-target delivery exists. */
export type WorkerMethod =
  | 'channels.catalog'
  | 'channels.clear'
  | 'channels.pairing'
  | 'channels.auth.start'
  | 'channels.auth.poll'
  | 'channels.auth.submitCode'
  | 'channels.auth.cancel'
  | 'channels.auth.commitNew'
  | 'channels.auth.checkNew'
  | 'channels.receipts'
  | 'channels.session.list'
  | 'channels.session.bind'
  | 'channels.session.update'
  | 'channels.session.unbind'
  | 'channels.detachSession'
  | 'ping'
  | 'pluginGenerations.status'
  | 'pluginGenerations.publicationStatus'
  | 'pluginGenerations.migrate'
  | 'pluginGenerations.collect'
  | 'configuration.refreshMedia'
  | 'configuration.apply'
  | 'session.catalog'
  | 'agents.resolve'
  | 'session.providerSelections'
  | 'session.runtime'
  | 'session.view'
  | 'systemPrompt.defaults'
  | 'memory.manage'
  | 'observability.health'
  | 'boundWake.resolve'
  | 'boundWake.read'
  | 'boundWake.require'
  | 'profileManaged.status'
  | 'profileManaged.modelUsage'
  | 'profileManaged.superagentUpgradeSessions'
  | 'sessionEnvironment.write'
  | 'sessionEnvironment.release'
  | 'profileStreams.endpoint'
  | 'profileStreams.invalidate'
  | 'profileAdditive.backendRows'
  | 'profileService.identity'
  | 'profileService.authorizeControl'
  | 'profileService.call'
  | 'profileService.readOperation'
  | 'profileService.listDecisions'
  | 'profileService.answerDecision'
  | 'resolveService'
  | 'inspectService'
  | 'callService'
  | 'abortService'
  | 'computerUse.status'
  | 'computerUse.doctor'
  | 'computerUse.permissionsStatus'
  | 'computerUse.permissionsGrant'
  | 'computerUse.operationStart'
  | 'computerUse.operationStatus'
  | 'computerUse.operationCancel'
  | 'resourceSkillScan'
  | 'resourceSkillView'
  | 'resourceSkillRemove'
  | 'resourceMcpTest'
  | 'resourceMcpTools'
  | 'resourceMcpApply'
  | 'resourceMcpConfirmBoot'
  | 'resourceMcpReconnect'
  | 'resourceMcpSignOut'
  | 'resource.stale'

export type WorkerHello = {
  kind: 'hello'
  artifactMedia?: 1
  sessionReferenceFolders?: true
  historyCutReader?: true
  sessionReadCancellation?: readonly ['session.workspace.browse']
  sessionReadCancellationAdditional?: readonly ('session.workspace.list' | 'session.workspace.read')[]
  workspaceListBatch?: true
  workspaceReadIfChanged?: true
  sessionWorkspaceChangesCancellation?: true
  workspaceChangeSummary?: true
  mcpObservation?: string
  /** Historical startup evidence. A consumer must recheck the link, snapshot and installations. */
  mcpBootRegistration?: McpBootRegistration
  /** This link accepts a private read-only confirmation of its advertised registration. */
  mcpBootConfirm?: true
  sessionUIOpeningCancellation?: true
  sessionUIHistoryCancellation?: true
  sessionUIPatchCancellation?: true
  token: string
  workerKey: string
  workerGeneration: WorkerGeneration
  profileHash: string
  workerKind: 'session' | 'service'
  resources?: { snapshotRevision: string; skills: readonly SkillDescriptor[]; mcp: readonly McpStatus[] }
}

export function parseWorkerHello(value: unknown): WorkerHello {
  if (!value || typeof value !== 'object') throw new Error('invalid worker hello')
  const hello = value as Partial<WorkerHello>
  if (
    hello.kind !== 'hello' ||
    typeof hello.token !== 'string' ||
    hello.token.length === 0 ||
    typeof hello.workerKey !== 'string' ||
    hello.workerKey.length === 0 ||
    typeof hello.profileHash !== 'string' ||
    (hello.workerKind !== 'session' && hello.workerKind !== 'service')
  )
    throw new Error('invalid worker hello')
  if (hello.workerKind === 'session' && hello.workerKey !== '@shared')
    throw new Error('invalid shared worker key')
  if (
    Object.hasOwn(hello, 'mcpObservation') &&
    (hello.workerKind !== 'session' || !isMcpObservationId(hello.mcpObservation))
  )
    throw new Error('invalid MCP observation hello')
  if (
    Object.hasOwn(hello, 'mcpBootRegistration') &&
    (!hello.mcpObservation ||
      !isMcpBootRegistration(hello.mcpBootRegistration) ||
      hello.resources?.snapshotRevision !== hello.mcpBootRegistration.snapshotRevision ||
      !Array.isArray(hello.resources.mcp) ||
      hello.resources.mcp.length !== 0)
  )
    throw new Error('invalid MCP boot registration hello')
  if (
    Object.hasOwn(hello, 'mcpBootConfirm') &&
    (hello.mcpBootConfirm !== true || !Object.hasOwn(hello, 'mcpBootRegistration'))
  )
    throw new Error('invalid MCP boot confirmation capability')
  if (
    Object.hasOwn(hello, 'sessionReferenceFolders') &&
    (hello.workerKind !== 'session' || hello.sessionReferenceFolders !== true)
  )
    throw new Error('invalid worker hello')
  if (
    Object.hasOwn(hello, 'historyCutReader') &&
    (hello.workerKind !== 'session' || hello.historyCutReader !== true)
  )
    throw new Error('invalid worker hello')
  const reads = hello.sessionReadCancellation
  if (
    Object.hasOwn(hello, 'sessionReadCancellation') &&
    (hello.workerKind !== 'session' ||
      !Array.isArray(reads) ||
      reads.length !== 1 ||
      reads[0] !== 'session.workspace.browse')
  )
    throw new Error('invalid worker hello')
  if (Object.hasOwn(hello, 'sessionReadCancellationAdditional')) {
    const methods = hello.sessionReadCancellationAdditional
    if (
      !Object.hasOwn(hello, 'sessionReadCancellation') ||
      !Array.isArray(methods) ||
      methods.length === 0 ||
      methods.length > 2 ||
      new Set(methods).size !== methods.length
    )
      throw new Error('invalid worker hello')
    for (const method of methods)
      if (method !== 'session.workspace.list' && method !== 'session.workspace.read')
        throw new Error('invalid worker hello')
  }
  if (
    Object.hasOwn(hello, 'workspaceListBatch') &&
    (hello.workspaceListBatch !== true ||
      !Object.hasOwn(hello, 'sessionReadCancellationAdditional') ||
      !hello.sessionReadCancellationAdditional?.includes('session.workspace.list'))
  )
    throw new Error('invalid worker hello')
  if (
    Object.hasOwn(hello, 'workspaceReadIfChanged') &&
    (hello.workspaceReadIfChanged !== true ||
      hello.workerKind !== 'session' ||
      !Object.hasOwn(hello, 'sessionReadCancellationAdditional') ||
      !hello.sessionReadCancellationAdditional?.includes('session.workspace.read'))
  )
    throw new Error('invalid worker hello')
  for (const flag of [
    'sessionWorkspaceChangesCancellation',
    'sessionUIOpeningCancellation',
    'sessionUIHistoryCancellation',
    'sessionUIPatchCancellation',
  ] as const)
    if (
      Object.hasOwn(hello, flag) &&
      (hello[flag] !== true || !Object.hasOwn(hello, 'sessionReadCancellation'))
    )
      throw new Error('invalid worker hello')
  if (
    Object.hasOwn(hello, 'workspaceChangeSummary') &&
    (hello.workspaceChangeSummary !== true ||
      !Object.hasOwn(hello, 'sessionWorkspaceChangesCancellation') ||
      hello.sessionWorkspaceChangesCancellation !== true)
  )
    throw new Error('invalid worker hello')
  return { ...hello, workerGeneration: workerGeneration(hello.workerGeneration) } as WorkerHello
}

export function requireFirstMcpHello(hello: WorkerHello, first: boolean): void {
  if (hello.mcpObservation !== undefined && !first) throw new Error('duplicate MCP observation hello')
}

export type SessionOpenResult = {
  sessionKey: string
  writerRunId: string
  generation: number
  lastSeq: number
}

/** Authenticated daemon-to-worker workspace authority. This type is never part of public RPC. */
export type WorkspaceBindingFrame = Readonly<{
  legacyChatReadGrant?: Readonly<{
    sessionKey: string
    workspaceId: string
    root: string
    directoryIdentity?: string
    source: 'existing' | 'derived' | 'schedule'
  }>
  version: 1
  sessionKey: string
  workspaceId: string
  revision: number
  canonicalRoot: string
  /** Extra directories admitted at creation; absent for bindings that have none. */
  extraRoots?: readonly string[]
}>

export function parseWorkspaceBinding(value: unknown, sessionKey: string): WorkspaceBindingFrame {
  if (!value || typeof value !== 'object') throw new Error('invalid workspace binding')
  const binding = value as Partial<WorkspaceBindingFrame>
  if (
    binding.version !== 1 ||
    binding.sessionKey !== sessionKey ||
    typeof binding.workspaceId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(binding.workspaceId) ||
    !Number.isSafeInteger(binding.revision) ||
    (binding.revision as number) < 1 ||
    typeof binding.canonicalRoot !== 'string' ||
    binding.canonicalRoot.length === 0 ||
    (binding.extraRoots !== undefined &&
      (!Array.isArray(binding.extraRoots) || binding.extraRoots.some((root) => typeof root !== 'string')))
  )
    throw new Error('invalid workspace binding')
  return binding as WorkspaceBindingFrame
}

export type EventFrame = { kind: 'event'; sessionKey: string; seq: number; event: EventEnvelope }
/** Streamed model text for one inference. It is never a ledger row, so it carries no seq. */
export type PreviewFrame = {
  kind: 'preview'
  sessionKey: string
  lane: string
  effectId: string
  stream: 'text' | 'thinking'
  offset: number
  delta: string
}
export type SessionInterruptedFrame = {
  kind: 'session.interrupted'
  sessionKey: string
  reason: string
}
export type LogFrame = {
  traceId?: string
  spanId?: string
  kind: 'log'
  sessionKey: string
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
}
export type McpObservationTicket = Readonly<{ id: string; revision: string }>
export type McpObservation = McpObservationTicket & Readonly<{ sequence: number }>
export const MCP_OBSERVATION_ARG = '--mcp-observation-v1='

export function isMcpObservationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

export function isMcpObservationTicket(value: unknown): value is McpObservationTicket {
  const ticket = value as Partial<McpObservationTicket> | undefined
  return (
    !!ticket &&
    isMcpObservationId(ticket.id) &&
    typeof ticket.revision === 'string' &&
    /^[a-f0-9]{64}$/.test(ticket.revision)
  )
}

export function isMcpObservation(value: unknown): value is McpObservation {
  const sequence = (value as Partial<McpObservation> | undefined)?.sequence
  return (
    isMcpObservationTicket(value) &&
    typeof sequence === 'number' &&
    Number.isSafeInteger(sequence) &&
    sequence > 0
  )
}

export type ResourceStatusFrame = {
  kind: 'resourceStatus'
  serverId: string
  status: McpStatus
  observation?: McpObservation
}
export type WorkerReplyFrame = {
  kind: 'reply'
  permissionEvidence?: import('@agnes/protocol').JsonValue[]
  requestId: string
  result?: unknown
  error?:
    | RpcError
    | {
        code: string
        message: string
        reason?: string
        diagnostics?: import('@agnes/protocol').PackageAdminError['diagnostics']
      }
}
export type SessionReplyFrame = WorkerReplyFrame & { sessionKey: string }
export type RequestFrame = {
  kind: 'request'
  /** Host-stamped effective session policy, outside model-accessible params. */
  permissionContext?: import('@agnes/protocol').PermissionContext
  sessionKey: string
  requestId: string
  method:
    | 'scheduling'
    | 'bound-wake'
    | 'handoff-input-admission'
    | 'managed-session'
    | 'channel-interaction'
    | 'permission'
    | 'permission-abort'
    | 'permission-revoke'
    | 'notice'
    | 'artifact-media-read'
    | 'skill-install'
    | 'skill-install-abort'
    | 'plugin-manage'
    | 'plugin-manage-abort'
    | 'mcp-manage'
    | 'mcp-manage-abort'
    | 'refinement-save'
    | 'auto-title-eligible'
  params: unknown
}
export type WorkerCommandFrame = {
  kind: 'command'
  requestId: string
  method: WorkerMethod
  params: Record<string, unknown>
}
export type SessionOpenFrame = {
  kind: 'session.open'
  requestId: string
  sessionKey: string
  params: {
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
    /** Open with outward command rules on; never part of session.new JSON (see core's SessionOptions). */
    outwardCommandRules?: true
  }
}
export type SessionCommandFrame = {
  kind: 'command'
  requestId: string
  sessionKey: string
  method: SessionMethod
  /** Opt-in on a supervisor-generated requestId for a negotiated read. */
  cancellableRead?: true
  /** Private to authenticated projectUIHistory frames from the supervisor. */
  historyCutReader?: string
  /** Private to a cancellable projectUI fallback issued for an admitted patch read. */
  patchFallback?: true
  params: Record<string, unknown>
}

/** Indices in the command's compacted item array and corresponding reply. */
export type WorkspaceListBatchIndex = 0 | 1 | 2 | 3
export type WorkspaceListBatchCommandFrame = SessionCommandFrame & {
  method: 'workspaceListBatch'
  cancellableRead: true
  params: SessionWorkspaceListBatchParams
}
export type SessionReadCancelItemFrame = {
  kind: 'session.read.cancelItem'
  requestId: string
  sessionKey: string
  index: WorkspaceListBatchIndex
}
export type SessionTailFrame = {
  kind: 'session.tail'
  requestId: string
  sessionKey: string
  fromSeq: number
}
export type SessionCloseFrame = {
  kind: 'session.close'
  requestId: string
  sessionKey: string
  reason: string
}
/** Compatibility name for callers that accept either strict command-frame variant. */
export type CommandFrame = WorkerCommandFrame | SessionCommandFrame
/** @deprecated Prefer WorkerReplyFrame or SessionReplyFrame at the wire boundary. */
export type ReplyFrame = WorkerReplyFrame | SessionReplyFrame
export type CloseFrame = { kind: 'close'; reason: string }
export type WorkerToSupervisor =
  | { kind: 'session.loading'; requestId: string; sessionKey: string; verifiedSeq: number; lastSeq: number }
  | WorkerHello
  | EventFrame
  | PreviewFrame
  | SessionInterruptedFrame
  | LogFrame
  | { kind: 'decisionsChanged'; detail: Extract<DaemonNotice, { kind: 'decisions_changed' }>['detail'] }
  | ResourceStatusFrame
  | WorkerReplyFrame
  | SessionReplyFrame
  | RequestFrame
export type SupervisorToWorker =
  | { kind: 'session.read.cancel'; requestId: string; sessionKey: string }
  | SessionReadCancelItemFrame
  | { kind: 'session.open.cancel'; requestId: string; sessionKey: string }
  | RuntimeStaleFrame
  | WorkerCommandFrame
  | SessionOpenFrame
  | SessionTailFrame
  | SessionCloseFrame
  | SessionCommandFrame
  | CloseFrame
  | WorkerReplyFrame
  | SessionReplyFrame
