import { HOOK_EVENTS as PROTOCOL_HOOK_EVENTS } from '@agnes/protocol'
import type * as Wire from '@agnes/protocol/gen/hooks'
import type { AiErrorCode } from '@agnes/protocol/gen/model'
import type { Actor, JsonValue } from '@agnes/protocol/gen/session-v1'
import type { LeaseView, Logger, PlatformFacts, Seq, SessionRef, WindowsWriteBoundary } from './common.js'
import type { OwnedStore } from './profile-services.js'
import type { ProjectionReader } from './projections.js'
import type { ResourceEntry } from './resources.js'
import type { SessionModelControlPort } from './session-model.js'
import type { PlanItem, ToolMeta, ToolResult } from './tool.js'
import type { HookInvocationSnapshot } from './workspace-hooks.js'

export const HOOK_EVENTS = Object.freeze([...PROTOCOL_HOOK_EVENTS] as const)
export type HookEvent = (typeof HOOK_EVENTS)[number]

export type HookSpec = {
  mode: 'emit' | 'parallel' | 'serial' | 'waterfall'
  category: 'observe' | 'transform' | 'directive'
  failPolicy: 'open' | 'closed'
  timeoutMs: number
  replayOnResume: boolean
}

export type PromptSection = {
  id: string
  order: number
  content: string
  source?: string
  /** Default: stable-section. Live notes append only on change and restore after compaction. */
  delivery?: 'stable-section' | 'live-note'
}
export type SurfaceNode = {
  seq: Seq
  type: 'user/message' | 'assistant/message' | 'tool/result' | 'summary'
  pinned?: boolean
  /** Distinguishes actual input from automatic runtime notes on user/message nodes. */
  messageKind?: 'prompt' | 'steer' | 'follow_up' | 'runtime_context'
  tokensEstimate?: number
}
export type ReadonlyRequestView = {
  readonly model: string
  readonly slot: string
  readonly messageCount: number
  readonly toolNames: readonly string[]
  readonly samplingParams: Readonly<Record<string, JsonValue>>
  readonly maxTokens?: number
}
export type ApprovalRequest = {
  tool: string
  argv: JsonValue
  risk: 'destructive' | 'always' | 'budget'
  actor: Actor
  context?: string
  summary?: string
}
export type CompactionPlan = Omit<Wire.CompactionPlan, 'summarizeRange' | 'turnPrefixRange'> & {
  summarizeRange: [Seq, Seq]
  turnPrefixRange?: [Seq, Seq]
}
export type Verdict = { passed: boolean; tier: 0 | 1 | 2; reasons: string[] }
export type PlanItems = PlanItem[]

export interface HookPayloadMap {
  session_start: Readonly<Wire.SessionStartPayload>
  resources_discover: Readonly<Omit<Wire.ResourcesDiscoverPayload, 'registered'>> & {
    readonly registered: ReadonlyArray<ResourceEntry>
  }
  before_step: {
    readonly turn: number
    readonly step: number
    readonly budget: { readonly remaining: number; readonly cap: number | null }
    readonly depth: number
  }
  context: {
    readonly sections: ReadonlyArray<PromptSection>
    readonly surfaceDigest: { readonly nodes: number; readonly tokensEstimate: number }
    getSurface(): ReadonlyArray<SurfaceNode>
  }
  before_request: Readonly<Omit<Wire.BeforeRequestPayload, 'request'>> & {
    readonly request: ReadonlyRequestView
  }
  request_error: Readonly<Omit<Wire.RequestErrorPayload, 'code'>> & { readonly code: AiErrorCode }
  tool_call: Readonly<Omit<Wire.ToolCallPayload, 'meta'>> & { readonly meta: ToolMeta }
  tool_result: Readonly<Omit<Wire.ToolResultPayload, 'result' | 'originalResult' | 'enforcement'>> & {
    readonly originalResult?: ToolResult
    readonly result: ToolResult
    readonly enforcement: {
      readonly level: 'full' | 'partial' | 'none'
      readonly scope: ReadonlyArray<'file' | 'network' | 'process'>
      readonly boundary?: WindowsWriteBoundary
    }
  }
  turn_stopping: {
    readonly turn: number
    readonly step: number
    readonly proposedReason: 'completed' | 'max_steps' | 'budget'
    readonly plan?: PlanItems
    readonly verifier?: Verdict
  }
  approval_request: { readonly request: ApprovalRequest }
  before_compact: Readonly<Wire.BeforeCompactPayload> & { getSurface(): ReadonlyArray<SurfaceNode> }
  compact: Readonly<Omit<Wire.CompactPayload, 'range'>> & { readonly range: readonly [Seq, Seq] }
  subagent_start: Readonly<Wire.SubagentStartPayload>
  subagent_end: {
    readonly childKey: string
    readonly outcome: 'completed' | 'failed' | 'cancelled'
    readonly credits: number
  }
  format_deviation: { readonly rule: string; readonly model: string; readonly sampleHash: string }
  turn_end: Readonly<Wire.TurnEndPayload>
  shutdown: { readonly reason: 'close' | 'revoke' | 'reload' }
}

export interface HookReturnMap {
  // biome-ignore lint/suspicious/noConfusingVoidType: synchronous and async observe handlers return void
  session_start: void
  resources_discover: { resources?: ResourceEntry[]; additionalContext?: string }
  /** Park releases the turn until new input arrives; block reports a policy refusal. */
  before_step: { block?: boolean; park?: boolean; reason?: string }
  context: {
    sections?: PromptSection[]
    additionalContext?: string
    untrustedContext?: string
    refreshOnRequest?: boolean
  }
  before_request: {
    patch?: {
      samplingParams?: Record<string, JsonValue>
      maxTokens?: number
      metadata?: Record<string, JsonValue>
    }
  }
  // biome-ignore lint/suspicious/noConfusingVoidType: observe handler return type
  request_error: void
  tool_call: { allow: true } | { allow: false; reason: string }
  tool_result: Omit<Wire.ToolResultReturn, 'result'> & { result?: ToolResult }
  turn_stopping: { action: 'stop' } | { action: 'continue'; note: string }
  /**
   * A returned `risk` only raises what the person is shown (`budget` < `destructive` < `always`); a
   * lower one is ignored. A returned `summary` or `context` is shown with the platform's own summary
   * and the source that rewrote it.
   */
  approval_request: { request?: Partial<Pick<ApprovalRequest, 'risk' | 'context' | 'summary'>> }
  before_compact: CompactionPlan | null
  // biome-ignore lint/suspicious/noConfusingVoidType: observe handler return type
  compact: void
  // biome-ignore lint/suspicious/noConfusingVoidType: observe handler return type
  subagent_start: void
  // biome-ignore lint/suspicious/noConfusingVoidType: observe handler return type
  subagent_end: void
  // biome-ignore lint/suspicious/noConfusingVoidType: observe handler return type
  format_deviation: void
  // biome-ignore lint/suspicious/noConfusingVoidType: observe handler return type
  turn_end: void
  // biome-ignore lint/suspicious/noConfusingVoidType: observe handler return type
  shutdown: void
}

export interface HookContext {
  readonly sessionModel?: SessionModelControlPort
  /** Own profile store, only for granted session_start handlers that declare storage. */
  readonly store?: OwnedStore
  /** Session-scoped permission to disclose MCP catalog metadata to this model request. */
  readonly canDescribeMcp?: (serverId: string, publicToolName?: string) => boolean
  /** Invocation-scoped side calls, present only with Host authorization. */
  readonly sideCall?: import('./side-call.js').SideCallPort
  /** Only available at turn_stopping. Competing input wins; false means nothing was queued.
   * The owner-bound input starts a separate turn after this run finishes. */
  readonly input?: {
    enqueueNextTurn(text: string, key: string, signal: AbortSignal): Promise<boolean>
  }
  readonly projections: ProjectionReader
  readonly session: SessionRef
  readonly replayed: boolean // True when replayOnResume resends; handlers must be idempotent.
  /**
   * Whether the model request being prepared offers this tool: listed in it, or loadable through tool
   * discovery. Only at `context`, and absent on a Host that cannot tell. The answer is for this
   * request; return `refreshOnRequest: true` to be asked again before the next one.
   */
  offersTool?(name: string): boolean
  /** The current turn has nobody attending it (`agh -p`, scheduled runs): no one can answer or act. */
  readonly unattended?: boolean
  readonly signal: AbortSignal
  readonly lease: LeaseView
  readonly log: Logger
  readonly platform: PlatformFacts // facts only: hooks run on every kernel event, no probe here
  /** Host-selected immutable workspace configuration for this one hook invocation. */
  readonly workspaceHooks?: HookInvocationSnapshot
}

export type HookHandler<E extends HookEvent> = (
  payload: HookPayloadMap[E],
  ctx: HookContext,
) => HookReturnMap[E] | Promise<HookReturnMap[E]>
