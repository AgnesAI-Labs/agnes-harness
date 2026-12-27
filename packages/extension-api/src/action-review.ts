import type { JsonValue } from '@agnes/protocol'
import type { ToolDef } from './tool.js'

/** Internal, type-only contract for a publisher-verified action binding.
 * The host retains the actual decision and the single-use invocation authority. */
export type ComputerFrame = Readonly<{
  bytes: Uint8Array
  frame: string
  width: number
  height: number
  grantRevision: number
  until: number
  /** Optional deadline for the inference receipt only. Never extends image access. */
  receiptUntil?: number
  current(): boolean
  settle(delivered: boolean): void
}>

export type ActionReviewCall = Readonly<{
  session: string
  actor: string
  org: string
  lane: string
  toolUseId: string
  name: string
  definitionFingerprint: string
  policyHash: string
  generation: string
  imageInput: boolean
  approvalDecisionId?: string
  approvalRevision?: number
  approvalExpiresAt?: number
}>

export type ActionReady = Readonly<
  {
    reviewId: string
    subjectRevision: string
    operationId: string
    actionId: string
    cancelEpoch: number
    expiresAt: string
  } & (
    | { kind: 'read' | 'handoff' }
    | {
        kind: 'write'
        planRevision: string
        risk: 'ordinary' | 'outward' | 'critical'
        approval: 'covered' | 'outward_once' | 'human_once'
        /** Require a witnessed presentation on the original private channel. */
        localPreview?: true
        mode: 'app' | 'step'
        summary: string
      }
  )
>

export type ActionAccess = Readonly<{ kind: 'access'; subjectRevision: string }>
export type ActionReview = ActionReady | ActionAccess | { kind: 'deny'; code: string }
export type ActionPermitProof = ActionReady &
  Readonly<{
    effectId: string
    intentSeq: string
    attempt: 1
    generation: string
    decisionId?: string
    authorizationId: string
  }>

export interface ActionReviewPort {
  readonly instanceId: string
  readonly integrity: string
  readonly generation: string
  /** Presentation only. The registered execution schema and review remain authoritative. */
  textModelParameters?(): ToolDef['parameters']
  textModelDescription?(): string
  prepare(
    call: ActionReviewCall,
    input: JsonValue,
    signal: AbortSignal,
    directInput?: Readonly<{ seq: number; text: string }>,
    report?: (
      state: 'target' | 'waiting' | 'verifying',
      appLabel?: string,
      opening?: boolean,
    ) => Promise<void>,
  ): Promise<ActionReview>
  requestAccess?(call: ActionReviewCall, access: ActionAccess, signal: AbortSignal): Promise<boolean>
  recheck(call: ActionReviewCall, reviewId: string, signal: AbortSignal): Promise<ActionReady>
  /** Private presentation of an existing decision. The returned check cannot answer it. */
  present?(
    call: ActionReviewCall,
    ready: ActionReady,
    decision: {
      id: string
      revision: number
      expires: number
    },
    signal: AbortSignal,
  ): Promise<() => Promise<boolean>>
  commitCheck(call: ActionReviewCall, ready: ActionReady): boolean
  issuePermit(call: ActionReviewCall, proof: ActionPermitProof, signal: AbortSignal): Promise<string>
  invocation(permit: string): {
    invoke(
      toolUseId: string,
      input: JsonValue,
      signal: AbortSignal,
      stageComputerFrame?: ((frame: ComputerFrame, signal: AbortSignal) => Promise<void>) & {
        maxEdge: number
        maxBytes?: number
      },
      turnSignal?: AbortSignal,
      /** Kernel text output limit for this read, independent of any image allowance. */
      outputMaxBytes?: number,
    ): Promise<JsonValue>
  }
}
