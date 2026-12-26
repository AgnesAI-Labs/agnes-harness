import type { OpStateObj } from '@agnes/core-common/step/op-state'
import {
  buildToolContext,
  type FsOps,
  fetchPorts,
  type ToolContextDeps,
} from '@agnes/core-effects/effects/tool-context'
import type { ToolContext } from '@agnes/extension-api'
import { automaticPermissionDecision } from '@agnes/protocol'
import { bundledHistoryTool } from '@agnes/protocol/bundled-history-tool'
import type { ScopedSideCallPort } from '../../loop/scoped-side-call.js'
import type { RegisteredTool } from '../../registry/tools.js'
import type { freezeContextHistory } from '../../request/context-history.js'
import { readSessionAttachment } from '../../request/session-files.js'
import { readSessionImages } from '../../request/session-images.js'
import { imageInput, imageInputPolicy } from '../../request/tool-images.js'
import type { SessionImpl } from '../../step/session.js'
import { hasClarificationCallback } from '../../step/turn-restore.js'
import { searchCatalogAdmission, visibleCatalog } from './mcp-catalog.js'
import { planPorts } from './plan.js'
import type { toolArtifacts } from './tool-artifacts.js'
import { toolAvailability } from './tool-availability.js'
import { toolCallLimits } from './tool-call-limits.js'
import { discloseTool } from './tool-disclosure.js'
import type { PlannedCall } from './tools.js'

/** Resolve the owner when building the context, so the next call sees any later Host binding. */
function principalOf(s: SessionImpl): { principal?: string } {
  const principal = s.d.sessionPrincipal?.(s.key)
  return principal ? { principal } : {}
}

type InvocationContextInput = {
  op: OpStateObj
  turn: NonNullable<SessionImpl['turn']>
  depth: number
  signal: AbortSignal
  approvalProof: ToolContext['approval']
  fileBindings: Pick<ToolContextDeps, 'boundResources' | 'lexicalPaths'>
  memory: ToolContextDeps['memory']
  invokeNested: ToolContextDeps['invoke']
  history: Awaited<ReturnType<typeof freezeContextHistory>>
  computerUseAllowed: boolean
  markAttachmentRead(): void
  artifacts: ReturnType<typeof toolArtifacts>
  softTimeoutMs: number
  scoped: ScopedSideCallPort | undefined
}

/** Wire capabilities only after the invocation hands over its ready workspace. */
export function toolInvocationContext(
  s: SessionImpl,
  call: PlannedCall,
  def: RegisteredTool,
  input: InvocationContextInput,
  fsOps: FsOps,
  workspace?: ToolContextDeps['workspace'],
): ToolContext {
  const {
    op,
    turn: t,
    depth,
    signal,
    approvalProof,
    fileBindings,
    memory,
    invokeNested,
    history,
    computerUseAllowed,
    markAttachmentRead,
    artifacts,
    softTimeoutMs,
    scoped,
  } = input
  return buildToolContext(
    {
      sessionKey: s.key,
      lane: s.lane,
      turn: op.meta.turn,
      step: op.step,
      depth,
      generationDepth: s.generationDepth,
      actor: s.d.actor,
      decisions: s.decisions.port({
        owner: def.source.source,
        sourcePackage: def.packageIdentity ?? def.source.packageIdentity ?? def.source.source,
        packageVersion: def.packageVersion ?? def.source.packageVersion ?? 'unversioned',
        operationId: call.toolUseId,
        alive: () => signal.throwIfAborted(),
      }),
      ...(approvalProof ? { approval: approvalProof } : {}),
      cwd: s.d.cwd,
      workspaceRoot: s.workspaceRoot,
      ...principalOf(s),
      fullAccess: s.yolo || automaticPermissionDecision(s.permissionContext) !== undefined,
      runtime: s.d.runtime,
      preset: s.preset,
      children: s.d.children,
      ...fileBindings,
      fsOps,
      ...(memory && workspace ? { memory } : {}),
      ...(workspace ? { workspace } : {}),
      netFetch: s.d.netFetch,
      ...fetchPorts(s.d.publicFetch, def),
      ...(hasClarificationCallback(t) ? { clarificationCallback: true as const } : {}),
      log: s.d.logger,
      invoke: invokeNested,
      discloseTool: (name, signal) => discloseTool(s, name, signal, call.argsSeq),
      ...searchCatalogAdmission(s, call.name, def),
      ...(bundledHistoryTool(def.source.source, def.source.trust, def.packageIdentity, call.name) &&
      s.d.bindHistoryTool
        ? { historyTool: s.d.bindHistoryTool(s.d.log, s.lane, call.name, signal) }
        : {}),
      toolAvailability: (name) => toolAvailability(s, name, history, call.argsSeq),
      listTools: () =>
        visibleCatalog(s, t.snapshot, computerUseAllowed).defs.filter(
          (d) => t.snapshot.byName.get(d.name)?.executionDomain !== 'host-native-action',
        ),
      ...planPorts(s),
      requestCompaction: (i) => {
        t.compactionRequested = i ?? null
      },
      ...(s.d.requestMedia
        ? { readImages: (input) => readSessionImages(s, input, signal, artifacts.stageResultImage) }
        : {}),
      imageInputPolicy: async () => imageInputPolicy(s),
      imageInput: (input) => imageInput(s, input, signal, artifacts.stageResultImage),
      readAttachment: (input) => {
        markAttachmentRead()
        return readSessionAttachment(s, input, signal)
      },
      progress: () => undefined,
      ...artifacts,
      // What the writer lease actually has left, not a constant: a tool budgeting its own work
      // against a number the kernel invented plans against a deadline that is not the real one.
      lease: { remainingMs: () => s.d.log.leaseRemainingMs() },
    },
    {
      toolUseId: call.toolUseId,
      dispatchSeq: call.argsSeq,
      name: call.name,
      signal,
      ...toolCallLimits(s, t, softTimeoutMs),
      ...(scoped ? { sideCall: scoped } : {}),
    },
  )
}
