// generated from schema by tools/gen.ts — do not edit
import { Type, type Static, type TImport, type TModule, type TProperties } from '@sinclair/typebox'

export const ContextPipelineSchema = Type.Module({
  "DiscardReason": Type.Union([Type.Literal('stale'), Type.Literal('cancelled'), Type.Literal('closed'), Type.Literal('unsafe'), Type.Literal('budget'), Type.Literal('invalid-output'), Type.Literal('terminal-rejected'), Type.Literal('auth-changed')]),
  "JobState": Type.Union([Type.Literal('idle'), Type.Literal('running'), Type.Literal('ready'), Type.Literal('applied'), Type.Literal('revoked'), Type.Literal('failed')]),
  "GateChoice": Type.Union([Type.Literal('continue-original'), Type.Literal('apply-ready'), Type.Literal('await-running'), Type.Literal('takeover'), Type.Literal('stop')]),
  "MissReason": Type.Union([Type.Literal('no-completed-source'), Type.Literal('skipped-hook'), Type.Literal('skipped-busy'), Type.Literal('stale'), Type.Literal('ready-unused'), Type.Literal('adopted'), Type.Literal('failed'), Type.Literal('takeover')]),
  "ExecutionOutcome": Type.Union([Type.Literal('ok'), Type.Literal('error'), Type.Literal('aborted'), Type.Literal('unknown'), Type.Literal('pending')]),
  "RefError": Type.Union([Type.Literal('DENIED'), Type.Literal('NOT_FOUND'), Type.Literal('EXPIRED'), Type.Literal('VERSION_MISMATCH'), Type.Literal('UNVERIFIED'), Type.Literal('UNAVAILABLE'), Type.Literal('INVALID_REF')]),
  "KeepDecision": Type.Union([Type.Literal('inline'), Type.Literal('excerpt-with-ref'), Type.Literal('protected'), Type.Literal('require-source'), Type.Literal('unavailable')]),
  "Stage": Type.Union([Type.Literal('assemble'), Type.Literal('disclose'), Type.Literal('retain'), Type.Literal('issue'), Type.Literal('generate'), Type.Literal('validate'), Type.Literal('commit'), Type.Literal('discard'), Type.Literal('takeover'), Type.Literal('reread'), Type.Literal('recall'), Type.Literal('answer'), Type.Literal('judge')]),
  "Bytes": Type.Array(Type.Integer({ minimum: 0, maximum: 9007199254740991 }), { minItems: 2, maxItems: 2 }),
  "ShortRef": Type.String({ pattern: "^r1\\.[1-9a-z][0-9a-z]{0,5}\\.(?:[1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-6])$" }),
  "Coord": Type.Object({ "session": Type.String({ minLength: 1 }), "incarnation": Type.String({ minLength: 1 }), "lane": Type.String({ minLength: 1 }), "seq": Type.Integer({ minimum: 1, maximum: 9007199254740991 }), "eventId": Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  "AuthDep": Type.Object({ "origin": Type.Object({ "session": Type.String({ minLength: 1 }), "incarnation": Type.String({ minLength: 1 }), "lane": Type.String({ minLength: 1 }) }, { additionalProperties: false }), "requiredSeq": Type.Integer({ minimum: 1, maximum: 9007199254740991 }) }, { additionalProperties: false }),
  "ResultPolicy": Type.Object({ "volatility": Type.Union([Type.Literal('immutable'), Type.Literal('volatile'), Type.Literal('transient')]), "rereadCost": Type.Union([Type.Literal('cheap'), Type.Literal('expensive'), Type.Literal('unavailable')]), "maxAgeMs": Type.Optional(Type.Integer({ minimum: 0, maximum: 9007199254740991 })), "evidenceFields": Type.Optional(Type.Array(Type.String({ minLength: 1 }))) }, { additionalProperties: false }),
  "ContextPipelinePins": Type.Union([Type.Object({ "assembly": Type.Union([Type.Literal('legacy'), Type.Literal('layered')]), "results": Type.Literal('legacy'), "summary": Type.Literal('legacy'), "refs": Type.Literal('legacy') }, { additionalProperties: false }), Type.Object({ "assembly": Type.Union([Type.Literal('legacy'), Type.Literal('layered')]), "results": Type.Union([Type.Literal('legacy'), Type.Literal('typed')]), "summary": Type.Union([Type.Literal('legacy'), Type.Literal('structured-sync'), Type.Literal('structured-async')]), "refs": Type.Literal('scoped-v1') }, { additionalProperties: false })]),
  "ContextMetadataV2": Type.Object({ "formatVersion": Type.Literal(2), "contextPipeline": Type.Ref('ContextPipelinePins'), "parentAnchor": Type.Optional(Type.Object({ "delegationKind": Type.Union([Type.Literal('fork'), Type.Literal('spawn'), Type.Literal('fresh')]), "parentKey": Type.String({ minLength: 1 }), "parentIncarnation": Type.String({ minLength: 1 }), "boundarySeq": Type.Integer({ minimum: 1, maximum: 9007199254740991 }), "boundaryEventId": Type.String({ minLength: 1 }) }, { additionalProperties: false })) }, { additionalProperties: false }),
  "SourceBlock": Type.Object({ "id": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "origin": Type.Ref('Coord'), "role": Type.String({ minLength: 1 }), "trust": Type.String({ minLength: 1 }), "purpose": Type.Union([Type.Literal('owner-task'), Type.Literal('material'), Type.Literal('kernel-receipt'), Type.Literal('derived')]), "objectDigest": Type.String({ minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" }), "block": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "bytes": Type.Ref('Bytes'), "spanSha": Type.String({ minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" }), "deps": Type.Array(Type.Ref('AuthDep')) }, { additionalProperties: false }),
  "StructuredSummaryV1": Type.Object({ "schema": Type.Literal('agh.summary/1'), "language": Type.String({ minLength: 1 }), "rendererVersion": Type.String({ minLength: 1 }), "sourceBlocks": Type.Array(Type.Ref('SourceBlock')), "coreQuotes": Type.Array(Type.Object({ "source": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "bytes": Type.Ref('Bytes'), "reason": Type.Union([Type.Literal('owner-task'), Type.Literal('owner-constraint'), Type.Literal('protected-evidence')]), "supersedes": Type.Optional(Type.Integer({ minimum: 0, maximum: 9007199254740991 })) }, { additionalProperties: false })), "effects": Type.Array(Type.Object({ "effectId": Type.String({ minLength: 1 }), "intentSeq": Type.Integer({ minimum: 1, maximum: 9007199254740991 }), "executionOutcome": Type.Ref('ExecutionOutcome'), "settlementSeq": Type.Union([Type.Integer({ minimum: 1, maximum: 9007199254740991 }), Type.Null()]), "businessProofSeq": Type.Union([Type.Integer({ minimum: 1, maximum: 9007199254740991 }), Type.Null()]), "source": Type.Integer({ minimum: 0, maximum: 9007199254740991 }) }, { additionalProperties: false })), "modelBlock": Type.Object({ "text": Type.String(), "markers": Type.Array(Type.Integer({ minimum: 0, maximum: 9007199254740991 })), "deps": Type.Array(Type.Ref('AuthDep')) }, { additionalProperties: false }), "refTable": Type.Array(Type.Object({ "source": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "provisionalId": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "ref": Type.Union([Type.Ref('ShortRef'), Type.Null()]) }, { additionalProperties: false })), "coverage": Type.Object({ "status": Type.Union([Type.Literal('complete-for-range'), Type.Literal('partial')]), "omittedSources": Type.Array(Type.Integer({ minimum: 0, maximum: 9007199254740991 })), "gaps": Type.Array(Type.String({ minLength: 1 })) }, { additionalProperties: false }) }, { additionalProperties: false }),
  "ContextSummaryData": Type.Object({ "ticketId": Type.String({ pattern: "^.+:[1-9][0-9]*$" }), "replaceEventId": Type.String({ minLength: 1 }), "primaryProjection": Type.Optional(Type.Object({ "trigger": Type.Integer({ minimum: 1 }), "step": Type.Integer({ minimum: 0 }), "routeFingerprint": Type.String({ pattern: "^[a-f0-9]{64}$" }), "modelSnapshot": Type.String({ minLength: 1, maxLength: 256 }), "wireStamp": Type.String({ pattern: "^[a-f0-9]{64}$" }), "surfaceStamp": Type.String({ pattern: "^[a-f0-9]{64}$" }), "output": Type.Integer({ minimum: 1 }), "reserve": Type.Integer({ minimum: 0 }), "input": Type.Integer({ minimum: 1 }) }, { additionalProperties: false })), "summary": Type.Ref('StructuredSummaryV1') }, { additionalProperties: false }),
  "ContextRefBatchData": Type.Object({ "sourceEventId": Type.String({ minLength: 1 }), "sourceOffset": Type.Integer({ minimum: -9007199254740991, maximum: -1 }), "batch": Type.Integer({ minimum: 1, maximum: 2176782335 }), "entries": Type.Array(Type.Object({ "source": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "block": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "byteBounds": Type.Ref('Bytes'), "spanSha": Type.String({ minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" }) }, { additionalProperties: false }), { minItems: 1, maxItems: 256 }) }, { additionalProperties: false }),
  "ContextDiagnosticV1": Type.Object({ "v": Type.Literal(1), "session": Type.String({ minLength: 1 }), "lane": Type.String({ minLength: 1 }), "turn": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "stage": Type.Ref('Stage'), "step": Type.Union([Type.Integer({ minimum: 0, maximum: 9007199254740991 }), Type.Null()]), "ticketId": Type.Union([Type.String({ pattern: "^.+:[1-9][0-9]*$" }), Type.Null()]), "requestHash": Type.Union([Type.String({ minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" }), Type.Null()]), "attemptId": Type.Union([Type.String({ minLength: 1 }), Type.Null()]), "sourceSeqs": Type.Array(Type.Integer({ minimum: 1, maximum: 9007199254740991 })), "decision": Type.String({ minLength: 1 }), "reason": Type.String({ minLength: 1 }), "prefixEpoch": Type.Union([Type.Integer({ minimum: 0, maximum: 9007199254740991 }), Type.Null()]), "generation": Type.Union([Type.Integer({ minimum: 0, maximum: 9007199254740991 }), Type.Null()]), "estimatedTokens": Type.Union([Type.Integer({ minimum: 0, maximum: 9007199254740991 }), Type.Null()]), "elapsedMs": Type.Union([Type.Number({ minimum: 0 }), Type.Null()]) }, { additionalProperties: false }),
  "ContextBreakdownData": Type.Object({ "sections": Type.Array(Type.Object({ "id": Type.String({ minLength: 1 }), "order": Type.Number(), "source": Type.String({ minLength: 1 }), "tokens": Type.Integer({ minimum: 0, maximum: 9007199254740991 }) }, { additionalProperties: false })), "turn": Type.Optional(Type.Integer({ minimum: 0, maximum: 9007199254740991 })), "step": Type.Optional(Type.Integer({ minimum: 0, maximum: 9007199254740991 })), "composition": Type.Optional(Type.Object({ "tokens": Type.Object({ "fixedPrefix": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "conversation": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "toolResultsCurrentStep": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "toolResultsEarlier": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "thinking": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "runtimeNotes": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "framing": Type.Integer({ minimum: 0, maximum: 9007199254740991 }) }, { additionalProperties: false }), "total": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "toolResultCount": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "largestToolResult": Type.Union([Type.Object({ "bytes": Type.Integer({ minimum: 0, maximum: 9007199254740991 }), "tool": Type.String({ minLength: 1 }) }, { additionalProperties: false }), Type.Null()]) }, { additionalProperties: false })), "diagnostics": Type.Optional(Type.Array(Type.Ref('ContextDiagnosticV1'))) }, { additionalProperties: false }),
})

export type ContextPipelineSchemaDefinitions = typeof ContextPipelineSchema extends TModule<TProperties, infer Definitions> ? Definitions : never

export const DiscardReason: TImport<ContextPipelineSchemaDefinitions, 'DiscardReason'> = ContextPipelineSchema.Import('DiscardReason')
export type DiscardReason = Static<typeof DiscardReason>
export const JobState: TImport<ContextPipelineSchemaDefinitions, 'JobState'> = ContextPipelineSchema.Import('JobState')
export type JobState = Static<typeof JobState>
export const GateChoice: TImport<ContextPipelineSchemaDefinitions, 'GateChoice'> = ContextPipelineSchema.Import('GateChoice')
export type GateChoice = Static<typeof GateChoice>
export const MissReason: TImport<ContextPipelineSchemaDefinitions, 'MissReason'> = ContextPipelineSchema.Import('MissReason')
export type MissReason = Static<typeof MissReason>
export const ExecutionOutcome: TImport<ContextPipelineSchemaDefinitions, 'ExecutionOutcome'> = ContextPipelineSchema.Import('ExecutionOutcome')
export type ExecutionOutcome = Static<typeof ExecutionOutcome>
export const RefError: TImport<ContextPipelineSchemaDefinitions, 'RefError'> = ContextPipelineSchema.Import('RefError')
export type RefError = Static<typeof RefError>
export const KeepDecision: TImport<ContextPipelineSchemaDefinitions, 'KeepDecision'> = ContextPipelineSchema.Import('KeepDecision')
export type KeepDecision = Static<typeof KeepDecision>
export const Stage: TImport<ContextPipelineSchemaDefinitions, 'Stage'> = ContextPipelineSchema.Import('Stage')
export type Stage = Static<typeof Stage>
export const Bytes: TImport<ContextPipelineSchemaDefinitions, 'Bytes'> = ContextPipelineSchema.Import('Bytes')
export type Bytes = Static<typeof Bytes>
export const ShortRef: TImport<ContextPipelineSchemaDefinitions, 'ShortRef'> = ContextPipelineSchema.Import('ShortRef')
export type ShortRef = Static<typeof ShortRef>
export const Coord: TImport<ContextPipelineSchemaDefinitions, 'Coord'> = ContextPipelineSchema.Import('Coord')
export type Coord = Static<typeof Coord>
export const AuthDep: TImport<ContextPipelineSchemaDefinitions, 'AuthDep'> = ContextPipelineSchema.Import('AuthDep')
export type AuthDep = Static<typeof AuthDep>
export const ResultPolicy: TImport<ContextPipelineSchemaDefinitions, 'ResultPolicy'> = ContextPipelineSchema.Import('ResultPolicy')
export type ResultPolicy = Static<typeof ResultPolicy>
export const ContextPipelinePins: TImport<ContextPipelineSchemaDefinitions, 'ContextPipelinePins'> = ContextPipelineSchema.Import('ContextPipelinePins')
export type ContextPipelinePins = Static<typeof ContextPipelinePins>
export const ContextMetadataV2: TImport<ContextPipelineSchemaDefinitions, 'ContextMetadataV2'> = ContextPipelineSchema.Import('ContextMetadataV2')
export type ContextMetadataV2 = Static<typeof ContextMetadataV2>
export const SourceBlock: TImport<ContextPipelineSchemaDefinitions, 'SourceBlock'> = ContextPipelineSchema.Import('SourceBlock')
export type SourceBlock = Static<typeof SourceBlock>
export const StructuredSummaryV1: TImport<ContextPipelineSchemaDefinitions, 'StructuredSummaryV1'> = ContextPipelineSchema.Import('StructuredSummaryV1')
export type StructuredSummaryV1 = Static<typeof StructuredSummaryV1>
export const ContextSummaryData: TImport<ContextPipelineSchemaDefinitions, 'ContextSummaryData'> = ContextPipelineSchema.Import('ContextSummaryData')
export type ContextSummaryData = Static<typeof ContextSummaryData>
export const ContextRefBatchData: TImport<ContextPipelineSchemaDefinitions, 'ContextRefBatchData'> = ContextPipelineSchema.Import('ContextRefBatchData')
export type ContextRefBatchData = Static<typeof ContextRefBatchData>
export const ContextDiagnosticV1: TImport<ContextPipelineSchemaDefinitions, 'ContextDiagnosticV1'> = ContextPipelineSchema.Import('ContextDiagnosticV1')
export type ContextDiagnosticV1 = Static<typeof ContextDiagnosticV1>
export const ContextBreakdownData: TImport<ContextPipelineSchemaDefinitions, 'ContextBreakdownData'> = ContextPipelineSchema.Import('ContextBreakdownData')
export type ContextBreakdownData = Static<typeof ContextBreakdownData>
export const X_AGNES_CONTEXT_RECORDS = {
  "x/core/context-summary": "ContextSummaryData",
  "x/core/context-ref-batch": "ContextRefBatchData",
  "x/core/context-breakdown": "ContextBreakdownData"
} as const
export const DiscardReasonValues = Object.freeze(["stale","cancelled","closed","unsafe","budget","invalid-output","terminal-rejected","auth-changed"] as const)
export const JobStateValues = Object.freeze(["idle","running","ready","applied","revoked","failed"] as const)
export const GateChoiceValues = Object.freeze(["continue-original","apply-ready","await-running","takeover","stop"] as const)
export const MissReasonValues = Object.freeze(["no-completed-source","skipped-hook","skipped-busy","stale","ready-unused","adopted","failed","takeover"] as const)
export const ExecutionOutcomeValues = Object.freeze(["ok","error","aborted","unknown","pending"] as const)
export const RefErrorValues = Object.freeze(["DENIED","NOT_FOUND","EXPIRED","VERSION_MISMATCH","UNVERIFIED","UNAVAILABLE","INVALID_REF"] as const)
export const KeepDecisionValues = Object.freeze(["inline","excerpt-with-ref","protected","require-source","unavailable"] as const)
export const StageValues = Object.freeze(["assemble","disclose","retain","issue","generate","validate","commit","discard","takeover","reread","recall","answer","judge"] as const)
