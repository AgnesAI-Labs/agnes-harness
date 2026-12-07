import type { RefReply, ResultPolicy, ShortRef } from '@agnes/extension-api'
import type * as Wire from '@agnes/protocol/gen/context-pipeline'
import type { DiscardReason, Stage } from './enums.js'

export type {
  BoundRefReader,
  ContextPipelinePins,
  ReadMode,
  RefReply,
  ResultPolicy,
  ShortRef,
} from '@agnes/extension-api'

export type Bytes = Extract<RefReply, { ok: true }>['pageBounds']
export type Digest = string
export type AuthEpoch = Digest
export type Incarnation = string
export type Coord = Readonly<Wire.Coord>
export type SeqRangeInclusive = Readonly<{ startSeq: number; endSeq: number }>
export type AuthDep = Readonly<{
  origin: Pick<Coord, 'session' | 'incarnation' | 'lane'>
  requiredSeq: number
}>

export interface StaticPrefix {
  readonly schemaEpoch: number
  readonly authEpoch: AuthEpoch
  readonly systemHash: Digest
  readonly offeredSchemaHash: Digest
  readonly catalogHash: Digest
  readonly adapterCapabilitiesHash: Digest
  readonly route: string
  readonly model: string
}

export interface DynamicSurface {
  readonly lane: string
  readonly replaceGeneration: number
  readonly visibleSeqs: readonly number[]
  readonly notes: readonly Readonly<{ id: string; sourceSeq: number; revision: string }>[]
}
export interface AssemblyPlan {
  readonly prefix: StaticPrefix
  readonly surface: DynamicSurface
  readonly offered: readonly string[]
}

export interface RefEntry {
  readonly ref: ShortRef
  readonly viewIncarnation: Incarnation
  readonly viewLane: string
  readonly issuance: Coord
  readonly origin: Coord
  readonly objectKind: 'ledger-block' | 'artifact'
  readonly objectDigest: Digest
  readonly objectSize: number
  readonly codec: 'utf8' | 'content-json-v1'
  readonly mime: string
  readonly block: number
  readonly byteBounds: Bytes
  readonly spanSha: Digest
  readonly version: string
  readonly expiresAt: string | null
  readonly deps: readonly AuthDep[]
}

export interface CallerCtx {
  readonly principal: string
  readonly workspace: string
  readonly workspaceBindingHash: Digest
  readonly viewSession: string
  readonly viewIncarnation: Incarnation
  readonly lane: string
  readonly purpose: 'model-read' | 'search' | 'send' | 'audit'
}

// Only the Host that verified the underlying evidence may issue this opaque handle.
declare const verifiedSnapshot: unique symbol
export interface VerifiedAuthSnapshot {
  readonly [verifiedSnapshot]: true
}
export interface HistoryReadAuthorizer {
  authorize(
    ctx: CallerCtx,
    deps: readonly AuthDep[],
    snapshot: VerifiedAuthSnapshot,
  ): { allow: true; authEpoch: AuthEpoch } | { allow: false }
}

export type RefreshDescriptor = Readonly<{
  toolId: string
  definitionVersion: string
  policyVersion: string
  resourceKey: string
  selector: string
  normalizedReadArgs: Readonly<Record<string, unknown>>
}>
export interface ResultStamp {
  readonly policy: ResultPolicy
  readonly observedAt: string
  readonly sourceVersion: string | null
  readonly sourceKey: string | null
  readonly refresh: RefreshDescriptor | null
  readonly deps: readonly AuthDep[]
  readonly archive: ShortRef | null
  readonly evidence: readonly Readonly<{ block: number; bytes: Bytes; spanSha: Digest }>[]
}

export interface FrozenBasis {
  readonly session: string
  readonly incarnation: Incarnation
  readonly lane: string
  readonly baseUpto: number
  readonly range: SeqRangeInclusive
  readonly baseGeneration: number
  readonly writerEpoch: string
  readonly sourceHash: Digest
  readonly authEpoch: AuthEpoch
  readonly configHash: Digest
  readonly abortRevision: number
  readonly admittedInputStamp: number
}
export interface CompactionTicket extends FrozenBasis {
  readonly issueSeq: number
  readonly logicalId: string
}
export interface FrozenPlan {
  readonly ticket: CompactionTicket
  readonly mode: 'sync' | 'async'
  readonly language: string
  readonly maxSummaryTokens: number
  readonly required: readonly number[]
}

// The wire schema fixes byte intervals at two integers. Expose that tuple and
// recursively read-only values to the writer and its lock-free planners.
type FrozenWire<T> = { readonly [K in keyof T]: K extends 'bytes' ? Bytes : FrozenWire<T[K]> }
export type SourceBlock = FrozenWire<Wire.SourceBlock>
export type StructuredSummaryV1 = FrozenWire<Wire.StructuredSummaryV1>
export interface Candidate {
  readonly ticket: CompactionTicket
  /** A planner can propose a mapping, but only the foreground writer issues refs. */
  readonly proposed: Omit<StructuredSummaryV1, 'refTable'> & {
    readonly refTable: readonly (StructuredSummaryV1['refTable'][number] & { readonly ref: null })[]
  }
  readonly attemptIds: readonly string[]
  readonly projectedWireHash: Digest
  readonly checkedTailStamp: Digest
  readonly measuredTokens: number
}
export type CommitResult =
  | { kind: 'applied'; replaceSeq: number }
  | { kind: 'discarded'; reason: DiscardReason }
export interface CompactionWriter {
  issue(plan: Omit<FrozenPlan, 'ticket'>, basis: FrozenBasis, logicalId: string): FrozenPlan
  tryCommit(value: Candidate): Promise<CommitResult>
}
export type ContextDiagnosticV1 = FrozenWire<Wire.ContextDiagnosticV1>

export interface CallUsage {
  readonly provider: string | null
  readonly account: string | null
  readonly attemptId: string | null
  readonly stage: Stage
  readonly rawSemantics: 'provider total' | 'disjoint buckets'
  readonly inputTotal: number | null
  readonly cachedRead: number | null
  readonly cachedWrite: number | null
  readonly output: number | null
  readonly disposition: 'used' | 'discarded' | 'failed' | 'pending'
}
