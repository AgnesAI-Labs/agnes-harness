// Permanent ajv ↔ TypeBox differential testing. Every review round of the first eight tasks stood up
// a throwaway ajv comparison script and deleted it once it had served its purpose, so no guard was
// ever left behind — while the generator's semantics-losing failure modes (always-false validators,
// dropped outer constraints) are visible only to differential testing. Neither the unit tests nor the
// type checker can see them. This file turns that comparison into permanent cases that run on every
// `pnpm test`:
//   - Covers every $def of schema/session-v1.json and schema/agnes-v1.json, plus the params and
//     result (where a result exists) of every method in the METHODS table. Coverage itself is pinned
//     by a drift guard comparing `$defs` against the hand-written Record in both directions (see the
//     describe at the end of the file), so adding a $def to a schema and forgetting to register it
//     here goes red immediately.
//   - One valid sample plus **a set of** invalid samples per entry (`Sample.invalid: unknown[]`). The
//     important change: each $def used to have exactly one negative case, nearly always "missing a
//     required field" or "garbage enum value". ajv and TypeBox naturally agree on those two, so they
//     are precisely where a divergence is least likely to show. Real generator defects — a dropped
//     outer maxLength, an always-false validator, a parked const+combinator — all present as "one
//     constraint quietly vanished, everything else behaves" and can only be caught by a negative case
//     sitting **exactly one step outside that constraint's boundary**. So every node carrying
//     maxLength / minLength / pattern / minimum / maximum / minItems / format has at least one "one
//     step over the line" negative case.
//     Acceptance line: re-plant the dropped-maxLength defect in gen/ts/session-v1.ts (make the
//     EventEnvelope.type extension branch lose maxLength:128) and this file's
//     `EventEnvelope: invalid[1]` (a 208-character extension type) and `invalid[2]` (129 characters)
//     must both go red.
//   - Two known library-level differences live in the KNOWN_DIFFS table, consumed by the generic loop
//     as a **lookup**: a hit asserts the specific pair of verdicts registered in the table, and any
//     divergence not in the table is judged red under "both sides must agree". So deleting an entry
//     makes that sample fall back to the generic assertion and go red — removing an entry makes a
//     test fail rather than silently pass.
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { TSchema } from '@sinclair/typebox'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
// ajv and ajv-formats are both CJS packages and this repo's tsconfig does not enable
// esModuleInterop. A static `import Ajv2020 from 'ajv/dist/2020'` — or a namespace import reaching
// for `.default` — is judged by tsc under `module:NodeNext` + `verbatimModuleSyntax` as "the whole
// module namespace is neither constructable nor callable". Both spellings were reproduced; this is
// the known CJS interop trap for ajv-formats' `exports.default = module.exports` self-reference when
// esModuleInterop is off.
// The workaround is to fetch the real CJS value at runtime via `createRequire` and bring the types in
// separately with `import type` (type imports are unaffected by this interop rule under
// erasableSyntaxOnly) — rather than change a repo-wide esModuleInterop setting for one test file.
import type { Ajv2020 as Ajv2020Class } from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import * as AcpGen from '../gen/ts/acp.js'
import * as AgnesGen from '../gen/ts/agnes-v1.js'
import * as AppGen from '../gen/ts/app-server.js'
import * as AuthzGen from '../gen/ts/authz.js'
import * as BridgeGen from '../gen/ts/bridge.js'
import * as ChannelGen from '../gen/ts/channel.js'
import * as ContextPipelineGen from '../gen/ts/context-pipeline.js'
import * as DeployManifestGen from '../gen/ts/deploy-manifest.js'
import * as ExtensionManifestGen from '../gen/ts/extension-manifest.js'
import * as ServiceGen from '../gen/ts/extension-service.js'
import * as HooksGen from '../gen/ts/hooks.js'
import * as IntelligentUiGen from '../gen/ts/intelligent-ui.js'
import * as JobsGen from '../gen/ts/jobs.js'
import * as LockfileGen from '../gen/ts/lockfile.js'
import * as ManagedServiceGen from '../gen/ts/managed-service.js'
import * as ModelGen from '../gen/ts/model.js'
import * as NavigationCardGen from '../gen/ts/navigation-card.js'
import * as PackageAdminGen from '../gen/ts/package-admin.js'
import * as PluginStreamGen from '../gen/ts/plugin-stream.js'
import * as PresetGen from '../gen/ts/preset.js'
import * as ProfileGen from '../gen/ts/profile.js'
import * as ProjectionGen from '../gen/ts/projection.js'
import * as ResourceControlGen from '../gen/ts/resource-control.js'
import * as SessionGen from '../gen/ts/session-v1.js'
import * as SlotsGen from '../gen/ts/slots.js'
import * as SurfaceGen from '../gen/ts/surface.js'
import * as ToolDefGen from '../gen/ts/tooldef.js'
import * as WorkerGen from '../gen/ts/worker.js'
import { AgentPlan, AgentResolveParams } from '../src/agents.js'
import {
  METHODS,
  type MethodName,
  type MethodSpec,
  UI_PROJECTION_MAX_BYTES,
  validateAgainst,
  validateMethod,
  validateRequestMedia,
} from '../src/index.js'
import { ModelSlotsSnapshot } from '../src/model-slots.js'
import {
  ChildEnginesSaveParams,
  ChildEnginesState,
  RuntimeAdminEmpty,
  RuntimeAdminSnapshot,
} from '../src/runtime-admin.js'
import {
  ScheduleRun,
  ScheduleSelector,
  SchedulesArchiveParams,
  SchedulesArchiveResult,
  SchedulesControlParams,
  SchedulesControlResult,
  SchedulesHistoryParams,
  SchedulesHistoryResult,
  SchedulesListParams,
  SchedulesListResult,
  SchedulesReceiptParams,
  SchedulesReceiptResult,
  SchedulesUpsertParams,
  SchedulesUpsertResult,
  ScheduleTarget,
  ScheduleView,
} from '../src/schedules.js'
import { ScopedPromptRequest } from '../src/scoped-prompt.js'
import { SessionIntegrityParams, SessionIntegrityStatus } from '../src/session-integrity.js'
import { SessionRuntimeDescriptor, SessionRuntimeParams } from '../src/session-runtime.js'
import { SessionToolsParams, SessionToolsResult } from '../src/session-tools.js'
import { SuperagentSessionUpgradeParams, SuperagentSessionUpgradeResult } from '../src/superagent.js'
import { contextPipelineSamples } from './parity-context-pipeline-samples.js'
import { intelligentUiSamples } from './parity-intelligent-ui-samples.js'

type Json = Record<string, unknown>
type FixtureRow = { id: string; payload: unknown }
type Sample = { valid: unknown; invalid: unknown[]; note: string }

const SUPERAGENT_ID = 'https://agnes.ai/schema/superagent.json'
const SUPERAGENT_SAMPLES: Record<string, Sample> = {
  params: {
    valid: { integrity: 'sha256-payload', incarnation: 'current-service' },
    invalid: [
      {},
      { integrity: 'sha256-payload' },
      { integrity: '', incarnation: 'service' },
      { integrity: 'a'.repeat(257), incarnation: 'service' },
      { integrity: 'payload', incarnation: 'a'.repeat(129) },
      { integrity: 'payload', incarnation: 'service', sessionIds: ['claimed'] },
    ],
    note: 'private Superagent upgrade carries service identity and no caller roster',
  },
  result: {
    valid: { sessionIds: ['registered'] },
    invalid: [
      {},
      { sessionIds: ['duplicate', 'duplicate'] },
      { sessionIds: [''] },
      { sessionIds: ['a'.repeat(1025)] },
    ],
    note: 'upgrade returns the service-owned roster only',
  },
}

const pkgRoot = fileURLToPath(new URL('..', import.meta.url))

/** Build an n-character string, used to construct "one step over the line" length negatives. */
const rep = (n: number) => 'a'.repeat(n)
/** The canonical valid Sha256 value, used wherever this document requires one. */
const rep64 = 'a'.repeat(64)
/** Valid voice settings (the protocol defaults, spelled out so a default change cannot hide a regression). */
const VOICE_SETTINGS = {
  account: '',
  input: { enabled: true, language: '', autoSend: false, maxSeconds: 120 },
  reading: { enabled: true, voice: '', speed: 1, autoRead: false },
  conversation: { pauseSeconds: 1.2 },
}
/** Valid refinement settings: on, automatic (not the default, so a default change cannot hide a regression). */
const REFINEMENT_SETTINGS = {
  enabled: true,
  mode: 'auto',
  credentialRef: 'secret://generic/review',
  model: 'company/review-v2',
}
const REFINEMENT_MODEL = {
  id: REFINEMENT_SETTINGS.model,
  name: 'Review',
  contextWindow: 65536,
  maxTokens: 4096,
}
/** Deep copy for fixture baselines whose nested fields need changing — fixture objects are shared
 * across several negative cases and must not be mutated in place. */
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T

function loadJsonl(path: string): FixtureRow[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as FixtureRow)
}

function byId(rows: FixtureRow[], id: string): unknown {
  const row = rows.find((r) => r.id === id)
  if (!row) throw new Error(`fixture not found: ${id}`)
  return row.payload
}

const envelopeFixtures = loadJsonl(`${pkgRoot}fixtures/events/envelope.jsonl`)
const i1TypeFixtures = loadJsonl(`${pkgRoot}fixtures/events/i1-types.jsonl`)
const i2TypeFixtures = loadJsonl(`${pkgRoot}fixtures/events/i2-types.jsonl`)
const requestMediaFixtures = loadJsonl(`${pkgRoot}fixtures/events/request-media.jsonl`)
const methodFixtures = loadJsonl(`${pkgRoot}fixtures/methods/i1.jsonl`)

function dataOf(id: string): unknown {
  return (byId(i1TypeFixtures, id) as Json).data
}

function i2DataOf(id: string): unknown {
  return (byId(i2TypeFixtures, id) as Json).data
}

function requestMediaDataOf(id: string): unknown {
  return (byId(requestMediaFixtures, id) as Json).data
}

// ---------------------------------------------------------------------------
// The ajv side: real ajv (2020-12) plus ajv-formats. session-v1.json and agnes-v1.json reference each
// other across files (agnes-v1.json's relative `session-v1.json#/$defs/JsonValue` resolves via $id),
// so adding both to one instance with addSchema is enough. The upstream ACP schema carries no $id and
// is added under the explicit key 'acp'.
// strict:false / allowUnionTypes:true: both schemas use union types like `type:["string","null"]`,
// along with x-* extension keys and `discriminator` (on the ACP side). None of these are shapes ajv's
// strict mode recognises, yet all are either legal 2020-12 keywords or pure annotation keys — without
// relaxing these two options, compilation throws outright.
const AppDoc = JSON.parse(readFileSync(`${pkgRoot}schema/app-server.json`, 'utf8')) as Json
const sessionSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/session-v1.json`, 'utf8')) as Json
const agnesSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/agnes-v1.json`, 'utf8')) as Json
const modelSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/model.json`, 'utf8')) as Json
const toolDefSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/tooldef.json`, 'utf8')) as Json
const hooksSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/hooks.json`, 'utf8')) as Json
const slotsSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/slots.json`, 'utf8')) as Json
const presetSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/preset.json`, 'utf8')) as Json
const ProfileDoc = JSON.parse(readFileSync(`${pkgRoot}schema/profile.json`, 'utf8')) as Json
const LockfileDoc = JSON.parse(readFileSync(`${pkgRoot}schema/lockfile.json`, 'utf8')) as Json
const ExtensionManifestDoc = JSON.parse(
  readFileSync(`${pkgRoot}schema/extension-manifest.json`, 'utf8'),
) as Json
const DeployManifestDoc = JSON.parse(readFileSync(`${pkgRoot}schema/deploy-manifest.json`, 'utf8')) as Json
const JobsDoc = JSON.parse(readFileSync(`${pkgRoot}schema/jobs.json`, 'utf8')) as Json
const AuthzDoc = JSON.parse(readFileSync(`${pkgRoot}schema/authz.json`, 'utf8')) as Json
const ChannelDoc = JSON.parse(readFileSync(`${pkgRoot}schema/channel.json`, 'utf8')) as Json
const BridgeDoc = JSON.parse(readFileSync(`${pkgRoot}schema/bridge.json`, 'utf8')) as Json
const WorkerDoc = JSON.parse(readFileSync(`${pkgRoot}schema/worker.json`, 'utf8')) as Json
const acpSchemaDoc = JSON.parse(readFileSync(`${pkgRoot}schema/acp/schema.json`, 'utf8')) as Json
const acpUpstreamMd = readFileSync(`${pkgRoot}schema/acp/UPSTREAM.md`, 'utf8')

const nodeRequire = createRequire(import.meta.url)
const AjvCtor = nodeRequire('ajv/dist/2020.js').Ajv2020 as typeof Ajv2020Class
const addFormats = nodeRequire('ajv-formats') as (ajv: InstanceType<typeof Ajv2020Class>) => void

const ajv = new AjvCtor({ strict: false, allowUnionTypes: true })
addFormats(ajv)
// Public metadata documentation links require credential-free HTTPS and no whitespace/control bytes.
ajv.addFormat('agnes-plugin-docs-url', (value: string) => {
  try {
    const url = new URL(value)
    return (
      value.startsWith('https://') &&
      [...value].every((char) => {
        const code = char.charCodeAt(0)
        return code > 32 && (code < 127 || code > 159)
      }) &&
      url.username === '' &&
      url.password === ''
    )
  } catch {
    return false
  }
})
const SESSION_INTEGRITY_ID = 'https://agnes.dev/session-integrity'
const SESSION_TOOLS_ID = 'https://agnes.dev/session-tools'
const AGENTS_ID = 'https://agnes.dev/agents/schema.json'
const SESSION_RUNTIME_ID = 'https://agnes.dev/session-runtime'
const RUNTIME_ADMIN_ID = 'https://agnes.dev/runtime-admin'
const SCHEDULES_ID = 'https://agnes.dev/schedules'
ajv.addSchema({
  $id: RUNTIME_ADMIN_ID,
  $defs: {
    ChildEnginesSaveParams,
    ChildEnginesState,
    ModelSlotsSnapshot,
    RuntimeAdminEmpty,
    RuntimeAdminSnapshot,
  },
})
ajv.addSchema({
  $id: SCHEDULES_ID,
  $defs: {
    ScheduleRun,
    ScheduleSelector,
    ScheduleTarget,
    ScheduleView,
    SchedulesArchiveParams,
    SchedulesArchiveResult,
    SchedulesControlParams,
    SchedulesControlResult,
    SchedulesHistoryParams,
    SchedulesHistoryResult,
    SchedulesReceiptParams,
    SchedulesReceiptResult,
    SchedulesListParams,
    SchedulesListResult,
    SchedulesUpsertParams,
    SchedulesUpsertResult,
  },
})
ajv.addSchema({ $id: SESSION_INTEGRITY_ID, $defs: { SessionIntegrityParams, SessionIntegrityStatus } })
ajv.addSchema({
  $id: SUPERAGENT_ID,
  $defs: { SuperagentSessionUpgradeParams, SuperagentSessionUpgradeResult },
})
ajv.addSchema({ $id: SESSION_TOOLS_ID, $defs: { SessionToolsParams, SessionToolsResult } })
ajv.addSchema({ $id: AGENTS_ID, $defs: { AgentResolveParams, AgentPlan } })
ajv.addSchema({ $id: SESSION_RUNTIME_ID, $defs: { SessionRuntimeParams, SessionRuntimeDescriptor } })
// Reference validator uses URL parsing as required by the owned custom format's contract.
ajv.addFormat('agnes-git-source', (ref: string) => {
  if (!ref.startsWith('git:')) return false
  try {
    const url = new URL(ref.slice(4))
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      (!url.hash || /^#[A-Za-z0-9._/-]+$/.test(url.hash))
    )
  } catch {
    return false
  }
})
const SurfaceDoc = JSON.parse(readFileSync(`${pkgRoot}schema/surface.json`, 'utf8')) as Json
ajv.addSchema(SurfaceDoc)
const PackageAdminDoc = JSON.parse(readFileSync(`${pkgRoot}schema/package-admin.json`, 'utf8')) as Json
ajv.addSchema(PackageAdminDoc)
const ResourceControlDoc = JSON.parse(readFileSync(`${pkgRoot}schema/resource-control.json`, 'utf8')) as Json
ajv.addSchema(ResourceControlDoc)
const ServiceDoc = JSON.parse(readFileSync(`${pkgRoot}schema/extension-service.json`, 'utf8')) as Json
ajv.addSchema(ServiceDoc)
const ProjectionDoc = JSON.parse(readFileSync(`${pkgRoot}schema/projection.json`, 'utf8')) as Json
ajv.addSchema(ProjectionDoc)
const IntelligentUiDoc = JSON.parse(readFileSync(`${pkgRoot}schema/intelligent-ui.json`, 'utf8')) as Json
ajv.addSchema(IntelligentUiDoc)
const NavigationCardDoc = JSON.parse(readFileSync(`${pkgRoot}schema/navigation-card.json`, 'utf8')) as Json
ajv.addSchema(NavigationCardDoc)
ajv.addSchema(AppDoc)
const contextPipelineDoc = JSON.parse(readFileSync(`${pkgRoot}schema/context-pipeline.json`, 'utf8')) as Json
ajv.addSchema(contextPipelineDoc)
ajv.addSchema(sessionSchemaDoc)
ajv.addSchema(agnesSchemaDoc)
ajv.addSchema(modelSchemaDoc)
ajv.addSchema(toolDefSchemaDoc)
ajv.addSchema(hooksSchemaDoc)
ajv.addSchema(slotsSchemaDoc)
ajv.addSchema(presetSchemaDoc)
ajv.addSchema(ProfileDoc)
ajv.addSchema(LockfileDoc)
const PluginStreamDoc = JSON.parse(readFileSync(`${pkgRoot}schema/plugin-stream.json`, 'utf8')) as Json
const ManagedServiceDoc = JSON.parse(readFileSync(`${pkgRoot}schema/managed-service.json`, 'utf8')) as Json
ajv.addSchema(PluginStreamDoc)
ajv.addSchema(ManagedServiceDoc)
ajv.addSchema(ExtensionManifestDoc)
ajv.addSchema(DeployManifestDoc)
ajv.addSchema(JobsDoc)
ajv.addSchema(AuthzDoc)
ajv.addSchema(ChannelDoc)
ajv.addSchema(BridgeDoc)
ajv.addSchema(WorkerDoc)

ajv.addSchema(acpSchemaDoc, 'acp')
const SCOPED_PROMPT_ID = 'https://agnes.dev/scoped-prompt'
ajv.addSchema({
  $id: SCOPED_PROMPT_ID,
  $defs: {
    ...(acpSchemaDoc.$defs as Record<string, unknown>),
    ScopedPromptRequest: {
      allOf: [
        { $ref: '#/$defs/PromptRequest' },
        {
          type: 'object',
          required: ['_meta'],
          properties: {
            _meta: {
              type: 'object',
              required: ['ai.agnes.harness'],
              properties: {
                'ai.agnes.harness': {
                  type: 'object',
                  required: ['permissionReceipt'],
                  properties: { permissionReceipt: { type: 'string', minLength: 36, maxLength: 36 } },
                },
              },
            },
          },
        },
      ],
    },
  },
})

const SESSION_ID = 'https://agnes.ai/schema/session-v1.json'
const AGNES_ID = 'https://agnes.ai/schema/agnes-v1.json'
const NAVIGATION_CARD_ID = 'https://agnes.ai/schema/navigation-card.json'
const MODEL_ID = 'https://agnes.ai/schema/model.json'
const TOOLDEF_ID = 'https://agnes.ai/schema/tooldef.json'
const HOOKS_ID = 'https://agnes.ai/schema/hooks.json'
const SLOTS_ID = 'https://agnes.ai/schema/slots.json'
const PRESET_ID = 'https://agnes.ai/schema/preset.json'
const ACP_ID = 'acp'
// Comparison entries that come from no schema file (the format checkers themselves) hang under this
// scope and go through the same generic loop, rather than being free-standing `it`s.
const FORMATS_ID = 'format-checkers'

function ajvDef(fileId: string, name: string): (x: unknown) => boolean {
  const validate = ajv.getSchema(`${fileId}#/$defs/${name}`)
  if (!validate) throw new Error(`ajv: no compiled schema for ${fileId}#/$defs/${name}`)
  return (x: unknown) => validate(x) === true
}

// ---------------------------------------------------------------------------
// The TypeBox side: every $def constant exported by name from the generated module.
// These three tables **must** be name-for-name equal to the `$defs` key set of the corresponding
// schema document — the drift guard at the end of the file compares both directions, so adding a $def
// to a schema without registering it here (or the reverse) goes red.

const SESSION_DEFS: Record<string, TSchema> = {
  DecisionPresentation: SessionGen.DecisionPresentation,
  DecisionSpec: SessionGen.DecisionSpec,
  DecisionHandle: SessionGen.DecisionHandle,
  DecisionResponse: SessionGen.DecisionResponse,
  DecisionRequest: SessionGen.DecisionRequest,
  DecisionResult: SessionGen.DecisionResult,
  DecisionConsumption: SessionGen.DecisionConsumption,
  DecisionCommandReceipt: SessionGen.DecisionCommandReceipt,
  DecisionSnapshot: SessionGen.DecisionSnapshot,

  JsonValue: SessionGen.JsonValue,
  Actor: SessionGen.Actor,
  ContentBlock: SessionGen.ContentBlock,
  SurfaceOp: SessionGen.SurfaceOp,
  EventEnvelope: SessionGen.EventEnvelope,
  ExtensionEventType: SessionGen.ExtensionEventType,
  SessionStart: SessionGen.SessionStart,
  SessionModelSelection: SessionGen.SessionModelSelection,
  SubagentCost: SessionGen.SubagentCost,
  TurnStart: SessionGen.TurnStart,
  TurnEnd: SessionGen.TurnEnd,
  StepStart: SessionGen.StepStart,
  StepEnd: SessionGen.StepEnd,
  SystemInputPresentation: SessionGen.SystemInputPresentation,
  SystemInput: SessionGen.SystemInput,
  InputDeliverer: SessionGen.InputDeliverer,
  UserMessage: SessionGen.UserMessage,
  AssistantMessage: SessionGen.AssistantMessage,
  ResolvedToolCallPolicy: SessionGen.ResolvedToolCallPolicy,
  ExecutionDomain: SessionGen.ExecutionDomain,
  DispatchPhase: SessionGen.DispatchPhase,
  ToolPresentation: SessionGen.ToolPresentation,
  ToolCall: SessionGen.ToolCall,
  ToolResult: SessionGen.ToolResult,
  RequestMediaManifestEntry: SessionGen.RequestMediaManifestEntry,
  RequestMediaManifest: SessionGen.RequestMediaManifest,
  RequestMediaHeader: SessionGen.RequestMediaHeader,
  InlineToolImageSnapshot: SessionGen.InlineToolImageSnapshot,
  RequestHeader: SessionGen.RequestHeader,
  RequestSent: SessionGen.RequestSent,
  OpState: SessionGen.OpState,
  ToolCallState: SessionGen.ToolCallState,
  ArtifactRef: SessionGen.ArtifactRef,
  Verdict: SessionGen.Verdict,
  AssistantOutput: SessionGen.AssistantOutput,
  PlanItems: SessionGen.PlanItems,
  BudgetState: SessionGen.BudgetState,
  ArtifactJob: SessionGen.ArtifactJob,
  InboxItem: SessionGen.InboxItem,
  Inbox: SessionGen.Inbox,
  HarnessEntryValue: SessionGen.HarnessEntryValue,
  HarnessEntry: SessionGen.HarnessEntry,
  EffectIntent: SessionGen.EffectIntent,
  EffectSettled: SessionGen.EffectSettled,
  VerifierSignal: SessionGen.VerifierSignal,
  RepairDecision: SessionGen.RepairDecision,
  FormatDeviation: SessionGen.FormatDeviation,
  Billing: SessionGen.Billing,
  ResponseMeta: SessionGen.ResponseMeta,
  CostLedger: SessionGen.CostLedger,
  ApprovalGrant: SessionGen.ApprovalGrant,
  FeedbackRating: SessionGen.FeedbackRating,
  FeedbackImplicit: SessionGen.FeedbackImplicit,
  Participant: SessionGen.Participant,
  HarnessRefine: SessionGen.HarnessRefine,
}

const AGNES_DEFS: Record<string, TSchema> = {
  SessionControlsParams: AgnesGen.SessionControlsParams,
  SessionControlledChild: AgnesGen.SessionControlledChild,
  SessionControlFact: AgnesGen.SessionControlFact,
  SessionControlParams: AgnesGen.SessionControlParams,
  SessionEditQueuedParams: AgnesGen.SessionEditQueuedParams,
  SessionQueuedControlInput: AgnesGen.SessionQueuedControlInput,
  SessionControlStateResult: AgnesGen.SessionControlStateResult,

  FileUploadParams: AgnesGen.FileUploadParams,
  FileUploadResultSchema: AgnesGen.FileUploadResultSchema,
  SessionReadCancelParams: AgnesGen.SessionReadCancelParams,
  SessionReferenceSearchParams: AgnesGen.SessionReferenceSearchParams,
  SessionReferenceSearchCancelableParams: AgnesGen.SessionReferenceSearchCancelableParams,
  SessionReferenceCancelParams: AgnesGen.SessionReferenceCancelParams,
  SessionReferenceSearchResult: AgnesGen.SessionReferenceSearchResult,
  AutoReviewConfig: AgnesGen.AutoReviewConfig,
  ToolReviewFact: AgnesGen.ToolReviewFact,
  FactChainAnchor: AgnesGen.FactChainAnchor,
  FactChainParams: AgnesGen.FactChainParams,
  FactChainPackage: AgnesGen.FactChainPackage,
  FactChainNode: AgnesGen.FactChainNode,
  FactChainEdge: AgnesGen.FactChainEdge,
  FactChainGap: AgnesGen.FactChainGap,
  FactChainResult: AgnesGen.FactChainResult,
  ManagedInputListParams: AgnesGen.ManagedInputListParams,
  ManagedInputListResult: AgnesGen.ManagedInputListResult,
  ManagedInputCountParams: AgnesGen.ManagedInputCountParams,
  ManagedInputCountResult: AgnesGen.ManagedInputCountResult,
  ManagedInputGetParams: AgnesGen.ManagedInputGetParams,
  ManagedInputGetResult: AgnesGen.ManagedInputGetResult,
  ManagedInputDecideParams: AgnesGen.ManagedInputDecideParams,
  ManagedInputDecideResult: AgnesGen.ManagedInputDecideResult,

  AuthoringFile: AgnesGen.AuthoringFile,
  AuthoringOrigin: AgnesGen.AuthoringOrigin,
  AuthoringTests: AgnesGen.AuthoringTests,
  AuthoringCandidate: AgnesGen.AuthoringCandidate,
  AuthoringCandidateList: AgnesGen.AuthoringCandidateList,
  AuthoringCandidateSummary: AgnesGen.AuthoringCandidateSummary,
  AuthoringCreateParams: AgnesGen.AuthoringCreateParams,
  AuthoringWriteParams: AgnesGen.AuthoringWriteParams,
  AuthoringTestParams: AgnesGen.AuthoringTestParams,
  AuthoringSubmitParams: AgnesGen.AuthoringSubmitParams,
  AuthoringApproveParams: AgnesGen.AuthoringApproveParams,
  AuthoringRejectParams: AgnesGen.AuthoringRejectParams,
  AuthoringShowParams: AgnesGen.AuthoringShowParams,
  AuthoringProvenance: AgnesGen.AuthoringProvenance,
  SystemPromptConfig: AgnesGen.SystemPromptConfig,
  SystemPromptSection: AgnesGen.SystemPromptSection,
  SystemPromptGetParams: AgnesGen.SystemPromptGetParams,
  SystemPromptSaveParams: AgnesGen.SystemPromptSaveParams,
  SystemPromptSnapshot: AgnesGen.SystemPromptSnapshot,
  ModelRequestAttempt: AgnesGen.ModelRequestAttempt,
  ModelRequestClearParams: AgnesGen.ModelRequestClearParams,
  ModelRequestClearResult: AgnesGen.ModelRequestClearResult,
  ModelRequestSnapshot: AgnesGen.ModelRequestSnapshot,
  ModelRequestParams: AgnesGen.ModelRequestParams,
  ModelRequestResult: AgnesGen.ModelRequestResult,

  SessionLoopCatalogResult: AgnesGen.SessionLoopCatalogResult,
  SessionAdapterCatalogResult: AgnesGen.SessionAdapterCatalogResult,
  SessionDefaultsState: AgnesGen.SessionDefaultsState,
  PackageActivationTrust: AgnesGen.PackageActivationTrust,
  PackageActivationRequest: AgnesGen.PackageActivationRequest,
  PackageRollbackTarget: AgnesGen.PackageRollbackTarget,
  PackageAdminContext: AgnesGen.PackageAdminContext,
  PackageCatalogDescriptor: AgnesGen.PackageCatalogDescriptor,
  PackageCatalogGetParams: AgnesGen.PackageCatalogGetParams,
  PackageCatalogListParams: AgnesGen.PackageCatalogListParams,
  PackageCatalogRefreshParams: AgnesGen.PackageCatalogRefreshParams,
  PackageCatalogPage: AgnesGen.PackageCatalogPage,
  PackageDisableParams: AgnesGen.PackageDisableParams,
  PackageEnableParams: AgnesGen.PackageEnableParams,
  PackageInspectParams: AgnesGen.PackageInspectParams,
  PackageInstallParams: AgnesGen.PackageInstallParams,
  PackageListParams: AgnesGen.PackageListParams,
  SkinReadParams: AgnesGen.SkinReadParams,
  ClientModuleReadParams: AgnesGen.ClientModuleReadParams,
  PluginGenerationStatus: AgnesGen.PluginGenerationStatus,
  PluginPublicationReport: AgnesGen.PluginPublicationReport,
  PluginPublicationStatusResult: AgnesGen.PluginPublicationStatusResult,
  SessionGenerationMigrationParams: AgnesGen.SessionGenerationMigrationParams,
  SessionGenerationMigrationResult: AgnesGen.SessionGenerationMigrationResult,

  PackageListResult: AgnesGen.PackageListResult,
  PackageOperation: AgnesGen.PackageOperation,
  PackageOperationCancelParams: AgnesGen.PackageOperationCancelParams,
  PackageOperationGetParams: AgnesGen.PackageOperationGetParams,
  PackageOperationReceipt: AgnesGen.PackageOperationReceipt,
  PackagePinsInspectParams: AgnesGen.PackagePinsInspectParams,
  PackagePinsInspectResult: AgnesGen.PackagePinsInspectResult,
  PackagePinsReleaseParams: AgnesGen.PackagePinsReleaseParams,
  PackagePinsReleaseResult: AgnesGen.PackagePinsReleaseResult,
  PackageRemoveParams: AgnesGen.PackageRemoveParams,
  PackageRollbackParams: AgnesGen.PackageRollbackParams,
  PackageTrustParams: AgnesGen.PackageTrustParams,
  PackageUntrustParams: AgnesGen.PackageUntrustParams,
  PackageTrustWorkspaceParams: AgnesGen.PackageTrustWorkspaceParams,
  PackageTrustWorkspaceResult: AgnesGen.PackageTrustWorkspaceResult,
  PackageUpdateParams: AgnesGen.PackageUpdateParams,
  PluginTreeApplyParams: AgnesGen.PluginTreeApplyParams,
  PluginTreeRollbackParams: AgnesGen.PluginTreeRollbackParams,
  PluginTreeView: AgnesGen.PluginTreeView,
  PluginTreeApplyResult: AgnesGen.PluginTreeApplyResult,
  PluginTreeRollbackResult: AgnesGen.PluginTreeRollbackResult,

  ExtensionCallParams: AgnesGen.ExtensionCallParams,
  ExtensionCallResult: AgnesGen.ExtensionCallResult,
  ExtensionAckParams: AgnesGen.ExtensionAckParams,
  ExtensionCallError: AgnesGen.ExtensionCallError,
  ConfigAccount: AgnesGen.ConfigAccount,
  ConfigAccountInput: AgnesGen.ConfigAccountInput,
  ConfigOAuthInput: AgnesGen.ConfigOAuthInput,
  ConfigOAuthResult: AgnesGen.ConfigOAuthResult,
  ConfigOAuthPrompt: AgnesGen.ConfigOAuthPrompt,
  ConfigOAuthNotice: AgnesGen.ConfigOAuthNotice,
  ConfigProvider: AgnesGen.ConfigProvider,
  ConfigModel: AgnesGen.ConfigModel,
  ConfigSnapshot: AgnesGen.ConfigSnapshot,
  ConfigTestInput: AgnesGen.ConfigTestInput,
  ConfigTestResult: AgnesGen.ConfigTestResult,
  ConfigSaveInput: AgnesGen.ConfigSaveInput,
  ConfigProvidersParams: AgnesGen.ConfigProvidersParams,
  ConfigProvidersResult: AgnesGen.ConfigProvidersResult,
  ConfigEmptyParams: AgnesGen.ConfigEmptyParams,

  JwtCredential: AgnesGen.JwtCredential,
  SourceAuthCredential: AgnesGen.SourceAuthCredential,
  PortalIdentityCredential: AgnesGen.PortalIdentityCredential,
  LocalCredential: AgnesGen.LocalCredential,
  SurfaceAuthCredential: AgnesGen.SurfaceAuthCredential,

  BudgetState: AgnesGen.BudgetState,
  SystemInput: AgnesGen.SystemInput,
  InputDeliverer: AgnesGen.InputDeliverer,
  ArtifactRef: AgnesGen.ArtifactRef,
  ArtifactJob: AgnesGen.ArtifactJob,
  ArtifactReadParams: AgnesGen.ArtifactReadParams,
  ArtifactReadResult: AgnesGen.ArtifactReadResult,
  Credential: AgnesGen.Credential,
  DirectoryEntry: AgnesGen.DirectoryEntry,
  JobSpec: AgnesGen.JobSpec,
  JobStatus: AgnesGen.JobStatus,
  SessionBudgetResult: AgnesGen.SessionBudgetResult,
  SessionProjectUIParams: AgnesGen.SessionProjectUIParams,
  SessionProjectUIPatchParams: AgnesGen.SessionProjectUIPatchParams,
  SessionProjectUIOpeningParams: AgnesGen.SessionProjectUIOpeningParams,
  SessionViewParams: AgnesGen.SessionViewParams,
  SessionViewNotice: AgnesGen.SessionViewNotice,
  SessionViewResult: AgnesGen.SessionViewResult,
  UIHistoryCursor: AgnesGen.UIHistoryCursor,
  SessionProjectUIHistoryParams: AgnesGen.SessionProjectUIHistoryParams,
  SessionReadToolDetailParams: AgnesGen.SessionReadToolDetailParams,
  SessionReadToolDetailResult: AgnesGen.SessionReadToolDetailResult,
  SessionDeliverablesParams: AgnesGen.SessionDeliverablesParams,
  SessionDeliverableSource: AgnesGen.SessionDeliverableSource,
  SessionDeliverablesResult: AgnesGen.SessionDeliverablesResult,
  SessionNavigationCardsParams: AgnesGen.SessionNavigationCardsParams,
  SessionNavigationCardsResult: AgnesGen.SessionNavigationCardsResult,
  SlotFillView: AgnesGen.SlotFillView,
  UINode: AgnesGen.UINode,
  UIPendingInput: AgnesGen.UIPendingInput,
  UsageView: AgnesGen.UsageView,
  UITurnCall: AgnesGen.UITurnCall,
  UITurnUsage: AgnesGen.UITurnUsage,
  UISpan: AgnesGen.UISpan,
  ModelRetryAttempt: AgnesGen.ModelRetryAttempt,
  UITurn: AgnesGen.UITurn,
  UIOperationState: AgnesGen.UIOperationState,
  UITimeline: AgnesGen.UITimeline,
  UIHistoryInfo: AgnesGen.UIHistoryInfo,
  UIOpeningResult: AgnesGen.UIOpeningResult,
  UIHistoryPage: AgnesGen.UIHistoryPage,
  UIProjectionNodeChange: AgnesGen.UIProjectionNodeChange,
  UIProjectionTurnChange: AgnesGen.UIProjectionTurnChange,
  UITimelinePatch: AgnesGen.UITimelinePatch,
  UIProjectionUpdate: AgnesGen.UIProjectionUpdate,
  WorkspaceEntry: AgnesGen.WorkspaceEntry,
  WorkspaceListParams: AgnesGen.WorkspaceListParams,
  WorkspaceListResult: AgnesGen.WorkspaceListResult,
  WorkspaceRevealParams: AgnesGen.WorkspaceRevealParams,
  WorkspaceRevealResult: AgnesGen.WorkspaceRevealResult,
  WorkspaceRemoveParams: AgnesGen.WorkspaceRemoveParams,
  WorkspaceRemoveResult: AgnesGen.WorkspaceRemoveResult,
  WorkspaceEnsureParams: AgnesGen.WorkspaceEnsureParams,
  WorkspaceAddParams: AgnesGen.WorkspaceAddParams,
  WorkspaceAddResult: AgnesGen.WorkspaceAddResult,
  PluginRuntimeStatusParams: AgnesGen.PluginRuntimeStatusParams,
  PluginRuntimeStatusResult: AgnesGen.PluginRuntimeStatusResult,
  PluginStreamsEndpointParams: AgnesGen.PluginStreamsEndpointParams,
  PluginStreamsEndpointResult: AgnesGen.PluginStreamsEndpointResult,
  SurfacesMountsParams: AgnesGen.SurfacesMountsParams,
  SurfacesMountsResult: AgnesGen.SurfacesMountsResult,
  JsonValue: AgnesGen.JsonValue,
  // `ContentBlock` used to be injected into the generated module by tools/gen.ts alone, with no name
  // in agnes-v1.json's $defs, and therefore **escaped this table's two-way coverage guard** — the
  // guard compares against the $defs on disk. agnes-v1.json now spells it as an honest cross-file
  // alias, `{"$ref":"session-v1.json#/$defs/ContentBlock"}`, exactly like JsonValue, so the two agree
  // and this entry has to be registered.
  ContentBlock: AgnesGen.ContentBlock,
  // Three more cross-file aliases, on the same footing and for the same reason: SessionEventParams
  // carries a whole ledger row, so EventEnvelope (and the Actor / SurfaceOp it references) is copied
  // into the generated module by tools/gen.ts. Spelled in agnes-v1.json as $refs so the guard below
  // demands them here rather than letting them ride along unnamed.
  Actor: AgnesGen.Actor,
  SurfaceOp: AgnesGen.SurfaceOp,
  EventEnvelope: AgnesGen.EventEnvelope,
  ExtensionEventType: AgnesGen.ExtensionEventType,
  HarnessMeta: AgnesGen.HarnessMeta,
  Auth: AgnesGen.Auth,
  InitializeMeta: AgnesGen.InitializeMeta,
  NewSessionMeta: AgnesGen.NewSessionMeta,
  Cursor: AgnesGen.Cursor,
  AttachFilter: AgnesGen.AttachFilter,
  SessionAttachParams: AgnesGen.SessionAttachParams,
  SessionAttachResult: AgnesGen.SessionAttachResult,
  SessionCompactParams: AgnesGen.SessionCompactParams,
  SessionSteerParams: AgnesGen.SessionSteerParams,
  SessionSendNowParams: AgnesGen.SessionSendNowParams,
  SessionRemoveQueuedParams: AgnesGen.SessionRemoveQueuedParams,
  SessionSteerResult: AgnesGen.SessionSteerResult,
  ApisListParams: AgnesGen.ApisListParams,
  ApisListResult: AgnesGen.ApisListResult,
  SubmitParams: AgnesGen.SubmitParams,
  CommandAckParams: AgnesGen.CommandAckParams,
  Ack: AgnesGen.Ack,
  CompactOutcome: AgnesGen.CompactOutcome,
  ErrorData: AgnesGen.ErrorData,
  SessionIdParams: AgnesGen.SessionIdParams,
  SessionOpenParams: AgnesGen.SessionOpenParams,
  SessionLoadingCancelParams: AgnesGen.SessionLoadingCancelParams,
  SessionRevealWorkspaceParams: AgnesGen.SessionRevealWorkspaceParams,
  SessionRevealWorkspaceResult: AgnesGen.SessionRevealWorkspaceResult,
  SessionJob: AgnesGen.SessionJob,
  SessionJobsReadParams: AgnesGen.SessionJobsReadParams,
  SessionJobsReadResult: AgnesGen.SessionJobsReadResult,
  SessionJobsReadVersion: AgnesGen.SessionJobsReadVersion,
  SessionJobsReadIfChangedParams: AgnesGen.SessionJobsReadIfChangedParams,
  SessionJobsReadIfChangedResult: AgnesGen.SessionJobsReadIfChangedResult,
  SessionJobsControlParams: AgnesGen.SessionJobsControlParams,
  SessionJobsControlResult: AgnesGen.SessionJobsControlResult,
  SessionWorkspaceListParams: AgnesGen.SessionWorkspaceListParams,
  SessionUndoPreviewParams: AgnesGen.SessionUndoPreviewParams,
  SessionUndoPreviewResult: AgnesGen.SessionUndoPreviewResult,
  SessionUndoFile: AgnesGen.SessionUndoFile,
  SessionUndoParams: AgnesGen.SessionUndoParams,
  SessionUndoResult: AgnesGen.SessionUndoResult,
  SessionUndoPathReason: AgnesGen.SessionUndoPathReason,
  SessionWorkspaceChangesParams: AgnesGen.SessionWorkspaceChangesParams,
  SessionWorkspaceChangesResult: AgnesGen.SessionWorkspaceChangesResult,
  SessionWorkspaceChange: AgnesGen.SessionWorkspaceChange,
  SessionWorkspaceChangeEvidence: AgnesGen.SessionWorkspaceChangeEvidence,
  SessionWorkspaceChangesSelected: AgnesGen.SessionWorkspaceChangesSelected,
  SessionWorkspaceChangeSummaryParams: AgnesGen.SessionWorkspaceChangeSummaryParams,
  SessionWorkspaceChangeSummaryResult: AgnesGen.SessionWorkspaceChangeSummaryResult,
  SessionWorkspaceEntry: AgnesGen.SessionWorkspaceEntry,
  SessionWorkspaceListBatchParams: AgnesGen.SessionWorkspaceListBatchParams,
  SessionWorkspaceListBatchResult: AgnesGen.SessionWorkspaceListBatchResult,
  SessionWorkspaceListResult: AgnesGen.SessionWorkspaceListResult,
  SessionWorkspaceReadParams: AgnesGen.SessionWorkspaceReadParams,
  SessionWorkspaceReadResult: AgnesGen.SessionWorkspaceReadResult,
  SessionWorkspaceReadIfChangedParams: AgnesGen.SessionWorkspaceReadIfChangedParams,
  SessionWorkspaceReadIfChangedResult: AgnesGen.SessionWorkspaceReadIfChangedResult,
  ApprovalGrantListParams: AgnesGen.ApprovalGrantListParams,
  ApprovalGrantRecord: AgnesGen.ApprovalGrantRecord,
  ApprovalGrantRevokeParams: AgnesGen.ApprovalGrantRevokeParams,
  ApprovalGrantListResult: AgnesGen.ApprovalGrantListResult,
  SessionApprovalGrant: AgnesGen.SessionApprovalGrant,
  ApprovalGrantSessionParams: AgnesGen.ApprovalGrantSessionParams,
  ApprovalGrantSessionResult: AgnesGen.ApprovalGrantSessionResult,
  ApprovalGrantSessionRevokeParams: AgnesGen.ApprovalGrantSessionRevokeParams,
  Empty: AgnesGen.Empty,
  ComputerUseLockedPackageMutationStatus: AgnesGen.ComputerUseLockedPackageMutationStatus,
  ComputerUseStatusResult: AgnesGen.ComputerUseStatusResult,
  ComputerUsePermissionsStatusResult: AgnesGen.ComputerUsePermissionsStatusResult,
  ComputerUseDoctorParams: AgnesGen.ComputerUseDoctorParams,
  ComputerUseDoctorResult: AgnesGen.ComputerUseDoctorResult,
  ComputerUseOperationStartParams: AgnesGen.ComputerUseOperationStartParams,
  ComputerUseOperationStatusParams: AgnesGen.ComputerUseOperationStatusParams,
  ComputerUseOperationIdParams: AgnesGen.ComputerUseOperationIdParams,
  ComputerUseOperationResult: AgnesGen.ComputerUseOperationResult,
  AuthClaimParams: AgnesGen.AuthClaimParams,
  AuthClaimResult: AgnesGen.AuthClaimResult,
  SessionEventParams: AgnesGen.SessionEventParams,
  SessionLoadingParams: AgnesGen.SessionLoadingParams,
  SessionPreviewParams: AgnesGen.SessionPreviewParams,
  DaemonNotice: AgnesGen.DaemonNotice,
  // SlotName is a cross-file alias of model.json's closed seven-value enum, on the same footing as
  // the JsonValue/ContentBlock/Actor/SurfaceOp/EventEnvelope aliases above: spelled in agnes-v1.json
  // as an honest $ref, so the coverage guard demands it registered here too.
  SlotName: AgnesGen.SlotName,
  SessionForkParams: AgnesGen.SessionForkParams,
  SessionBtwParams: AgnesGen.SessionBtwParams,
  SessionBtwResult: AgnesGen.SessionBtwResult,
  SessionRefineParams: AgnesGen.SessionRefineParams,
  SessionRefineResult: AgnesGen.SessionRefineResult,
  SessionRefineRollbackParams: AgnesGen.SessionRefineRollbackParams,
  SessionRefineRollbackResult: AgnesGen.SessionRefineRollbackResult,
  SessionRefineSaveParams: AgnesGen.SessionRefineSaveParams,
  SessionRefineSaveResult: AgnesGen.SessionRefineSaveResult,
  RefinementSaveReceipt: AgnesGen.RefinementSaveReceipt,
  RefinementCredentialRef: AgnesGen.RefinementCredentialRef,
  RefinementModelId: AgnesGen.RefinementModelId,
  RefinementModelOption: AgnesGen.RefinementModelOption,
  RefinementModelsResult: AgnesGen.RefinementModelsResult,
  RefinementBaseUrl: AgnesGen.RefinementBaseUrl,
  RefinementSettings: AgnesGen.RefinementSettings,
  RefinementSettingsSnapshot: AgnesGen.RefinementSettingsSnapshot,
  RefinementSettingsSaveParams: AgnesGen.RefinementSettingsSaveParams,
  RefinementSettingsSaveResult: AgnesGen.RefinementSettingsSaveResult,
  RefinementSkillsParams: AgnesGen.RefinementSkillsParams,
  RefinementSavedSkill: AgnesGen.RefinementSavedSkill,
  RefinementSkillDraft: AgnesGen.RefinementSkillDraft,
  RefinementSkillsResult: AgnesGen.RefinementSkillsResult,
  VoiceSettings: AgnesGen.VoiceSettings,
  VoiceSettingsSnapshot: AgnesGen.VoiceSettingsSnapshot,
  VoiceSettingsSaveParams: AgnesGen.VoiceSettingsSaveParams,
  VoiceFeatureState: AgnesGen.VoiceFeatureState,
  VoiceStatusResult: AgnesGen.VoiceStatusResult,
  SessionVoiceTranscribeParams: AgnesGen.SessionVoiceTranscribeParams,
  SessionVoiceTranscribeResult: AgnesGen.SessionVoiceTranscribeResult,
  SessionVoiceSpeakParams: AgnesGen.SessionVoiceSpeakParams,
  SessionVoiceSpeakResult: AgnesGen.SessionVoiceSpeakResult,
  MediaKind: AgnesGen.MediaKind,
  MediaWire: AgnesGen.MediaWire,
  MediaCandidateSource: AgnesGen.MediaCandidateSource,
  MediaCandidate: AgnesGen.MediaCandidate,
  MediaSlotSelection: AgnesGen.MediaSlotSelection,
  MediaCatalogResult: AgnesGen.MediaCatalogResult,
  MediaReferenceImage: AgnesGen.MediaReferenceImage,
  SessionPreferences: AgnesGen.SessionPreferences,
  SessionRenameParams: AgnesGen.SessionRenameParams,
  SessionArchiveParams: AgnesGen.SessionArchiveParams,
  SessionPinParams: AgnesGen.SessionPinParams,
  SessionBookmarksSetParams: AgnesGen.SessionBookmarksSetParams,
  DiagnosticsExportParams: AgnesGen.DiagnosticsExportParams,
  DiagnosticsExportResult: AgnesGen.DiagnosticsExportResult,
  DiagnosticRecord: AgnesGen.DiagnosticRecord,
  DiagnosticsCollectParams: AgnesGen.DiagnosticsCollectParams,
  DiagnosticsCollectResult: AgnesGen.DiagnosticsCollectResult,
  ShareCreateParams: AgnesGen.ShareCreateParams,
  ShareSnapshot: AgnesGen.ShareSnapshot,
  ShareCreateResult: AgnesGen.ShareCreateResult,
  ShareOpenParams: AgnesGen.ShareOpenParams,
  ShareRevokeParams: AgnesGen.ShareRevokeParams,
  ShareAuditEntry: AgnesGen.ShareAuditEntry,
  ShareAuditResult: AgnesGen.ShareAuditResult,
  TreeUsageTokens: AgnesGen.TreeUsageTokens,
  TreeUsageChild: AgnesGen.TreeUsageChild,
  PermissionAdmission: AgnesGen.PermissionAdmission,
  ResumePermissionParams: AgnesGen.ResumePermissionParams,
  TreeUsageResult: AgnesGen.TreeUsageResult,
  DiagnosticsEventsParams: AgnesGen.DiagnosticsEventsParams,
  DiagnosticsEventsResult: AgnesGen.DiagnosticsEventsResult,
  SessionMeta: AgnesGen.SessionMeta,
  SessionListParams: AgnesGen.SessionListParams,
  SessionActivityParams: AgnesGen.SessionActivityParams,
  SessionActivity: AgnesGen.SessionActivity,
  SessionActivityResult: AgnesGen.SessionActivityResult,
  SessionGroupsParams: AgnesGen.SessionGroupsParams,
  SessionGroupsResult: AgnesGen.SessionGroupsResult,
  SessionGroup: AgnesGen.SessionGroup,
  SessionSidebarListParams: AgnesGen.SessionSidebarListParams,
  SessionLegacyListParams: AgnesGen.SessionLegacyListParams,
  PageSessionMeta: AgnesGen.PageSessionMeta,
  SessionSetPresetParams: AgnesGen.SessionSetPresetParams,
  ModelSwitchRef: AgnesGen.ModelSwitchRef,
  SessionSetModelParams: AgnesGen.SessionSetModelParams,
  SessionSetModelResult: AgnesGen.SessionSetModelResult,
  SessionSetYoloParams: AgnesGen.SessionSetYoloParams,
  SessionToolFilterName: AgnesGen.SessionToolFilterName,
  SessionToolFilterNames: AgnesGen.SessionToolFilterNames,
  SessionToolFilterRequest: AgnesGen.SessionToolFilterRequest,
  SessionToolFilter: AgnesGen.SessionToolFilter,
  SessionSetToolFilterParams: AgnesGen.SessionSetToolFilterParams,
  SessionSetToolFilterResult: AgnesGen.SessionSetToolFilterResult,
  EffectiveFromResult: AgnesGen.EffectiveFromResult,
  SeqResult: AgnesGen.SeqResult,
  PermissionWithdrawParams: AgnesGen.PermissionWithdrawParams,
  ApprovalDecideParams: AgnesGen.ApprovalDecideParams,
  DecisionListResult: AgnesGen.DecisionListResult,
  DecisionCommandReceipt: AgnesGen.DecisionCommandReceipt,
  DecisionResponse: AgnesGen.DecisionResponse,
  DecisionSnapshot: AgnesGen.DecisionSnapshot,
  ParticipantParams: AgnesGen.ParticipantParams,
  ParticipantListResult: AgnesGen.ParticipantListResult,
  DirectoryUpsertParams: AgnesGen.DirectoryUpsertParams,
  DirectoryUpsertResult: AgnesGen.DirectoryUpsertResult,
  JobIdParams: AgnesGen.JobIdParams,
  JobIdResult: AgnesGen.JobIdResult,
  ExtUiResponseParams: AgnesGen.ExtUiResponseParams,
}

// model.json is the third self-owned document. Its `JsonValue` / `ContentBlock` / `ToolCall` entries
// are cross-file aliases of session-v1's definitions (the generator inlines them), so they are
// registered here for the two-way coverage guard exactly as agnes-v1's aliases are.
const MODEL_DEFS: Record<string, TSchema> = {
  JsonValue: ModelGen.JsonValue,
  ContentBlock: ModelGen.ContentBlock,
  ToolCall: ModelGen.ToolCall,
  Billing: ModelGen.Billing,
  ResponseMeta: ModelGen.ResponseMeta,
  SlotName: ModelGen.SlotName,
  ThinkingLevel: ModelGen.ThinkingLevel,
  ModelSettings: ModelGen.ModelSettings,
  AiErrorCode: ModelGen.AiErrorCode,
  DecodeRule: ModelGen.DecodeRule,
  Sha256: ModelGen.Sha256,
  ToolSchema: ModelGen.ToolSchema,
  RequestMessage: ModelGen.RequestMessage,
  RequestBody: ModelGen.RequestBody,
  ModelInputLimits: ModelGen.ModelInputLimits,
  ModelCost: ModelGen.ModelCost,
  ModelRecord: ModelGen.ModelRecord,
  ContractStamp: ModelGen.ContractStamp,
  TokenCounts: ModelGen.TokenCounts,
  Timing: ModelGen.Timing,
  CountResult: ModelGen.CountResult,
  InferenceEvent: ModelGen.InferenceEvent,
  RouteDecl: ModelGen.RouteDecl,
  RouteTarget: ModelGen.RouteTarget,
  RouteTable: ModelGen.RouteTable,
  ProbeReport: ModelGen.ProbeReport,
  ContractManifest: ModelGen.ContractManifest,
}

// tooldef.json, the fourth self-owned document. Its JsonValue entry is a cross-file alias of
// session-v1's definition, registered here for the two-way coverage guard like the others.
const TOOLDEF_DEFS: Record<string, TSchema> = {
  JsonValue: ToolDefGen.JsonValue,
  ToolMeta: ToolDefGen.ToolMeta,
  ParametersSchema: ToolDefGen.ParametersSchema,
  ToolDef: ToolDefGen.ToolDef,
}

// hooks.json, the fifth self-owned document. Seven of its $defs are cross-file aliases (six of
// session-v1's and tooldef's ToolMeta), registered here for the two-way coverage guard like the rest.
const HOOKS_DEFS: Record<string, TSchema> = {
  TurnEndPayload: HooksGen.TurnEndPayload,
  TurnEndReturn: HooksGen.TurnEndReturn,
  JsonValue: HooksGen.JsonValue,
  Actor: HooksGen.Actor,
  ContentBlock: HooksGen.ContentBlock,
  ToolResult: HooksGen.ToolResult,
  PlanItems: HooksGen.PlanItems,
  Verdict: HooksGen.Verdict,
  ToolMeta: HooksGen.ToolMeta,
  ResolvedToolCallPolicy: HooksGen.ResolvedToolCallPolicy,
  ExecutionDomain: HooksGen.ExecutionDomain,
  HookEvent: HooksGen.HookEvent,
  PromptSection: HooksGen.PromptSection,
  ResourceEntry: HooksGen.ResourceEntry,
  SurfaceDigest: HooksGen.SurfaceDigest,
  ApprovalRequest: HooksGen.ApprovalRequest,
  CompactionPlan: HooksGen.CompactionPlan,
  SessionStartPayload: HooksGen.SessionStartPayload,
  SessionStartReturn: HooksGen.SessionStartReturn,
  ResourcesDiscoverPayload: HooksGen.ResourcesDiscoverPayload,
  ResourcesDiscoverReturn: HooksGen.ResourcesDiscoverReturn,
  BeforeStepPayload: HooksGen.BeforeStepPayload,
  BeforeStepReturn: HooksGen.BeforeStepReturn,
  ContextPayload: HooksGen.ContextPayload,
  ContextReturn: HooksGen.ContextReturn,
  BeforeRequestPayload: HooksGen.BeforeRequestPayload,
  BeforeRequestReturn: HooksGen.BeforeRequestReturn,
  RequestErrorPayload: HooksGen.RequestErrorPayload,
  RequestErrorReturn: HooksGen.RequestErrorReturn,
  ToolCallPayload: HooksGen.ToolCallPayload,
  ToolCallReturn: HooksGen.ToolCallReturn,
  ToolResultPayload: HooksGen.ToolResultPayload,
  ToolResultReturn: HooksGen.ToolResultReturn,
  TurnStoppingPayload: HooksGen.TurnStoppingPayload,
  TurnStoppingReturn: HooksGen.TurnStoppingReturn,
  ApprovalRequestPayload: HooksGen.ApprovalRequestPayload,
  ApprovalRequestReturn: HooksGen.ApprovalRequestReturn,
  BeforeCompactPayload: HooksGen.BeforeCompactPayload,
  BeforeCompactReturn: HooksGen.BeforeCompactReturn,
  CompactPayload: HooksGen.CompactPayload,
  CompactReturn: HooksGen.CompactReturn,
  SubagentStartPayload: HooksGen.SubagentStartPayload,
  SubagentStartReturn: HooksGen.SubagentStartReturn,
  SubagentEndPayload: HooksGen.SubagentEndPayload,
  SubagentEndReturn: HooksGen.SubagentEndReturn,
  FormatDeviationPayload: HooksGen.FormatDeviationPayload,
  FormatDeviationReturn: HooksGen.FormatDeviationReturn,
  ShutdownPayload: HooksGen.ShutdownPayload,
  ShutdownReturn: HooksGen.ShutdownReturn,
}

// slots.json, the sixth self-owned document. It borrows nothing, so it has no cross-file aliases.
const SLOTS_DEFS: Record<string, TSchema> = {
  GoalSnapshot: SlotsGen.GoalSnapshot,
  UiSlotName: SlotsGen.UiSlotName,
  ToolCardInlinePayload: SlotsGen.ToolCardInlinePayload,
  SidebarActionPayload: SlotsGen.SidebarActionPayload,
  StatusLinePayload: SlotsGen.StatusLinePayload,
  NotificationPayload: SlotsGen.NotificationPayload,
}

// The 16 ACP method definitions listed on the "definitions used by this repo" line of
// schema/acp/UPSTREAM.md — 10 until Task 6b pulled authenticate / session/load / session/set_mode
// forward from I3, which added their six request and response definitions. This is every ACP $def the
// METHODS table actually references, not all 170 $defs in acp/schema.json. The rest — including the 4 UNSUPPORTED_NODES elicitation nodes — are
// neither referenced nor advertised as a capability by this package and are outside the coverage
// requirement; UPSTREAM.md and DEVIATIONS.md record that with a $ref reachability analysis.
// The drift guard at the end of the file compares this table against both that UPSTREAM.md line and
// the names METHOD_DEF actually references.
const ACP_DEFS: Record<string, TSchema> = {
  InitializeRequest: AcpGen.InitializeRequest,
  InitializeResponse: AcpGen.InitializeResponse,
  NewSessionRequest: AcpGen.NewSessionRequest,
  NewSessionResponse: AcpGen.NewSessionResponse,
  PromptRequest: AcpGen.PromptRequest,
  PromptResponse: AcpGen.PromptResponse,
  CancelNotification: AcpGen.CancelNotification,
  SessionNotification: AcpGen.SessionNotification,
  RequestPermissionRequest: AcpGen.RequestPermissionRequest,
  RequestPermissionResponse: AcpGen.RequestPermissionResponse,
  AuthenticateRequest: AcpGen.AuthenticateRequest,
  AuthenticateResponse: AcpGen.AuthenticateResponse,
  LoadSessionRequest: AcpGen.LoadSessionRequest,
  LoadSessionResponse: AcpGen.LoadSessionResponse,
  SetSessionModeRequest: AcpGen.SetSessionModeRequest,
  SetSessionModeResponse: AcpGen.SetSessionModeResponse,
}

// The format checkers get compared too. They are not a $def, but the library-level difference for
// `uri` (see KNOWN_DIFFS) has to hang off an entry the generic loop genuinely runs, not a
// free-standing `it`.
const FORMAT_DEFS: Record<string, TSchema> = {
  UriFormat: Type.String({ format: 'uri' }),
  DateTimeFormat: Type.String({ format: 'date-time' }),
}
const FORMAT_AJV: Record<string, (x: unknown) => boolean> = {
  UriFormat: (() => {
    const v = ajv.compile({ type: 'string', format: 'uri' })
    return (x: unknown) => v(x) === true
  })(),
  DateTimeFormat: (() => {
    const v = ajv.compile({ type: 'string', format: 'date-time' })
    return (x: unknown) => v(x) === true
  })(),
}

// ---------------------------------------------------------------------------
// Table of known library-level differences. The generic loop looks up every sample here first:
//   - hit → assert the **specific** pair of verdicts registered in the table (what ajv says, what
//     TypeBox says);
//   - miss → fall through to the generic assertion (valid accepted by both / invalid rejected by
//     both).
// So deleting an entry makes that sample fall back to the generic assertion and go red immediately.
// The entries themselves are pinned by a guard requiring each to be hit by some sample (see the end
// of the file), which prevents zombie entries that can never take effect.

type KnownDiff = {
  scope: string
  def: string
  /** The exact input value; matched in two stages, Object.is (so NaN compares) then JSON structural equality. */
  sample: unknown
  /** The verdict on the ajv side. */
  ajv: boolean
  /** The verdict on the TypeBox side. */
  typebox: boolean
  reason: string
}

const KNOWN_DIFFS: KnownDiff[] = [
  {
    scope: 'https://agnes.ai/schema/authz.json',
    def: 'Decision',
    sample: {
      decisionId: 'fixture',
      effect: 'allow',
      reason: 'fixture',
      rowFilter: 'named_regions[region_a,region-b]',
      fieldMask: { visible: [], masked: [] },
      limits: { maxRows: 0, exportRequiresGrant: false },
      expiresAt: '2026-09-09T00:00:00+01',
    },
    ajv: true,
    typebox: false,
    reason:
      'Ajv full date-time accepts hour-only timezone offsets. RFC3339 requires HH:MM; public validator preserves strict syntax. Exact payload exception.',
  },
  {
    scope: 'https://agnes.ai/schema/channel.json',
    def: 'DirectoryEntry',
    sample: {
      kind: 'dept',
      id: 'dept',
      name: 'Fixture',
      syncedAt: '2026-09-09T00:00:00+01',
      attrs: { label: 'untrusted' },
    },
    ajv: true,
    typebox: false,
    reason:
      'Ajv full date-time accepts hour-only timezone offsets. RFC3339 requires HH:MM; public validator preserves strict syntax. Exact payload exception.',
  },
  ...['date-short-offset', 'date-colonless-offset', 'date-newline-separator', 'date-tab-separator'].map(
    (id) => ({
      scope: 'https://agnes.ai/schema/jobs.json',
      def: 'JobStatus',
      sample: byId(loadJsonl(`${pkgRoot}fixtures/configs/task20.jsonl`), id),
      ajv: true,
      typebox: false,
      reason:
        'Ajv full mode tolerates non-colon offsets and whitespace separators. Preserve the existing protocol date-time wire shape: T/t plus Z/z or signed HH:MM. Exception matches this complete fixture only.',
    }),
  ),
  ...['date-hour-overflow-leap', 'date-minute-overflow-leap', 'date-hour-overflow-normal'].map((id) => ({
    scope: 'https://agnes.ai/schema/jobs.json',
    def: 'JobStatus',
    sample: byId(loadJsonl(`${pkgRoot}fixtures/configs/task20.jsonl`), id),
    ajv: true,
    typebox: false,
    reason:
      'Ajv full date-time leap branch admits an out-of-range local hour/minute. Public validation enforces RFC3339 local bounds before considering a leap second. This is an exact payload exception, not a schema-wide exclusion.',
  })),
  {
    scope: 'https://agnes.ai/schema/profile.json',
    def: 'JsonValue',
    sample: Number.NaN,
    ajv: true,
    typebox: false,
    reason: 'Same measured NaN library difference as session-v1 JsonValue; this is its external alias.',
  },
  {
    scope: 'https://agnes.ai/schema/jobs.json',
    def: 'JsonValue',
    sample: Number.NaN,
    ajv: true,
    typebox: false,
    reason: 'Same measured NaN library difference as session-v1 JsonValue; this is its external alias.',
  },

  {
    scope: SESSION_ID,
    def: 'JsonValue',
    sample: Number.NaN,
    ajv: true,
    typebox: false,
    reason:
      'JsonValue number branch: ajv decides by `typeof x === "number"`, and NaN is a number, so it ' +
      "accepts; TypeBox's Number check excludes NaN/Infinity, so it rejects. This is the general " +
      'disagreement between the two libraries over whether `type:"number"` includes NaN, unrelated to ' +
      'this generator (NaN is not a legal JSON literal either, so it never appears on the wire).',
  },
  {
    scope: AGNES_ID,
    def: 'JsonValue',
    sample: Number.NaN,
    ajv: true,
    typebox: false,
    reason: "Same as session-v1's JsonValue — agnes-v1's JsonValue is a cross-file $ref to it.",
  },
  {
    scope: MODEL_ID,
    def: 'JsonValue',
    sample: Number.NaN,
    ajv: true,
    typebox: false,
    reason: "Same as session-v1's JsonValue — model.json's JsonValue is a cross-file $ref to it.",
  },
  {
    scope: TOOLDEF_ID,
    def: 'JsonValue',
    sample: Number.NaN,
    ajv: true,
    typebox: false,
    reason: "Same as session-v1's JsonValue - tooldef.json's JsonValue is a cross-file $ref to it.",
  },
  {
    scope: HOOKS_ID,
    def: 'JsonValue',
    sample: Number.NaN,
    ajv: true,
    typebox: false,
    reason: "Same as session-v1's JsonValue - hooks.json's JsonValue is a cross-file $ref to it.",
  },
  {
    scope: FORMATS_ID,
    def: 'UriFormat',
    sample: 'http://',
    ajv: true,
    typebox: false,
    reason:
      'ajv-formats implements `uri` with an RFC 3986 regex, which `"http://"` (a scheme with an ' +
      'empty host) matches. The FORMAT_CHECKERS entry the generator registers uses `new URL()` and ' +
      'requires a non-empty host, so it rejects — see the FORMAT_CHECKERS comment in ' +
      'tools/gen-core.ts. A library-level difference, not a defect on our side.',
  },
]

function sameSample(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === undefined || b === undefined) return false
  if (typeof a !== 'object' || typeof b !== 'object') return false
  return JSON.stringify(a) === JSON.stringify(b)
}

const usedDiffs = new Set<number>()

/** Resolved at collection time (while describes expand), so usedDiffs is fully populated before any
 * it runs. */
function matchDiff(scope: string, def: string, sample: unknown): KnownDiff | undefined {
  const idx = KNOWN_DIFFS.findIndex((d) => d.scope === scope && d.def === def && sameSample(d.sample, sample))
  if (idx < 0) return undefined
  usedDiffs.add(idx)
  return KNOWN_DIFFS[idx]
}

// ---------------------------------------------------------------------------
// Sample table: one valid plus a set of invalid. Fixtures under fixtures/ are reused wherever
// possible (the `note` records the origin) and hand-written samples record why. Every invalid marked
// "boundary" sits exactly one step over the line — those are the only samples that can touch the
// class of defect this file exists to catch, a constraint being silently dropped.

const envOk = byId(envelopeFixtures, 'env-ok-user-message') as Json
const envMissingTrust = byId(envelopeFixtures, 'env-missing-trust') as Json
const actorOk = envOk.actor as Json
const userMessageOk = dataOf('i1-user-message-ok') as Json
const userMessageContent0 = userMessageOk.content as unknown[]
const sessionStartOk = dataOf('i1-session-start-ok') as Json
const turnStartOk = dataOf('i1-turn-start-ok') as Json
const turnEndOk = dataOf('i1-turn-end-ok') as Json
const assistantMessageOk = dataOf('i1-assistant-message-ok') as Json
const toolCallOk = dataOf('i1-tool-call-ok') as Json
const resolvedToolCallPolicyOk = toolCallOk.resolvedPolicy as Json
const toolResultOk = dataOf('i1-tool-result-ok') as Json
const requestHeaderOk = dataOf('i1-request-header-ok') as Json
const requestMediaHeaderOk = requestMediaDataOf('request-media-header-ok') as Json
const requestMediaOk = requestMediaHeaderOk.media as Json
const requestMediaManifestOk = requestMediaOk.manifest as unknown[]
const requestMediaManifestEntryOk = requestMediaManifestOk[1] as Json
const inlineToolImageOk = {
  nodeSeq: 9,
  blockIndex: 1,
  deliverySha256: 'a'.repeat(64),
  mime: 'image/png',
  width: 16,
  height: 16,
}
const requestSentOk = requestMediaDataOf('request-sent-ok') as Json
const opStateOk = dataOf('i1-op-state-ok') as Json
const opStateOkBatch = (opStateOk.phase as Json).batch as Json
const toolCallStateOk = (opStateOkBatch.calls as unknown[])[0] as Json

// Two EventEnvelope.type samples that reproduce the dropped-maxLength defect: both match the
// extension namespace pattern and are over the line on length alone. The 208-character one is the
// original instance real ajv caught during review.
const EXT_TYPE_208 = `x/agnes/${rep(200)}`
const EXT_TYPE_129 = `x/agnes/${rep(121)}`

function opStateWithMeta(patch: Json): Json {
  const base = clone(opStateOk)
  return { ...base, meta: { ...(base.meta as Json), ...patch } }
}

const parityActor: Json = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }
const harnessEntryOk: Json = {
  kind: 'skill',
  id: 'x',
  title: 't',
  content: 'c',
  scope: 'local',
  version: 1,
  source: 'refine',
}
const costLedgerOk: Json = {
  purpose: 'inference',
  effectId: 'e1',
  creditSource: 'estimated',
  model: 'm',
  tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
}
const harnessRefineOk: Json = {
  trigger: 'auto',
  proposalId: 'p1',
  rationale: 'because',
  edits: [{ op: 'delete', kind: 'skill', id: 'x' }],
  baseline: [{ key: 'skill/x', version: 2 }],
  outcome: 'applied',
}
const decisionSpec = {
  key: 'review',
  purpose: 'business.confirm',
  subject: { text: 'Complete review' },
  prompt: 'Continue?',
  options: ['yes', 'no'],
}
const decisionHandle = { id: 'decision-1', sessionId: 'session' }
const decisionRequest = {
  spec: decisionSpec,
  subjectDigest: 'a'.repeat(64),
  owner: 'sample/reviewer',
  operationId: 'call-1',
  sourcePackage: '@sample/reviewer',
  packageVersion: '1.0.0',
  requestedBy: actorOk,
  lane: 'main',
  createdAt: '2026-10-11T00:00:00Z',
  expiresAt: '2026-10-12T00:00:00Z',
}
const decisionResponse = { option: 'yes', value: null }
const decisionResult = {
  reason: 'answered',
  at: '2026-10-11T00:01:00Z',
  response: decisionResponse,
  answeredBy: actorOk,
}
const decisionConsumption = { at: '2026-10-11T00:02:00Z', operationId: 'call-1', effectId: null }
const decisionReceipt = { commandId: 'answer-1', digest: 'b'.repeat(64), revision: 2, seq: 4 }
const decisionSnapshot = {
  handle: decisionHandle,
  revision: 1,
  request: decisionRequest,
  result: null,
  answerCommand: null,
  consumption: null,
  invalidation: null,
}

const SESSION_SAMPLES: Record<string, Sample> = {
  DecisionPresentation: {
    valid: {
      en: {
        title: 'Review',
        fields: [{ label: 'Meaning', value: 'I approve', href: '/?session=s' }],
        responseValue: 'I approve',
      },
    },
    invalid: [
      { en: { title: '', fields: [] } },
      { en: { title: 'x'.repeat(1025), fields: [] } },
      { en: { title: 'Review', fields: [{ label: 'x'.repeat(257), value: 'v' }] } },
      { en: { title: 'Review', fields: [{ label: 'Meaning', value: 'x'.repeat(8193) }] } },
      { en: { title: 'Review', fields: [], responseValue: 'x'.repeat(8193) } },
      { en: { title: 'Review', fields: [], responseValue: null } },
      { en: { title: 'Review', fields: [], unreviewed: true } },
      { en: { title: 'Review', fields: [{ label: 'Evidence', value: 'Open', href: '//external.test' }] } },
      { en: { title: 'Review', fields: [{ label: 'Evidence', value: 'Open', href: '/\\external.test' }] } },
      {
        en: { title: 'Review', fields: [{ label: 'Evidence', value: 'Open', href: 'javascript:alert(1)' }] },
      },
      { en: { title: 'Review', fields: Array.from({ length: 17 }, () => ({ label: 'L', value: 'V' })) } },
      { en: { title: 'Review', fields: [{ label: 'Evidence', value: 'Open', href: '/\n/external.test' }] } },
      { invalid_locale: { title: 'Review', fields: [] } },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`en-${i}`, { title: 'Review', fields: [] }])),
    ],
    note: 'bounded localized plain fields, same-origin evidence and immutable answer value',
  },
  DecisionSpec: {
    valid: decisionSpec,
    invalid: [
      { ...decisionSpec, owner: 'spoofed' },
      { ...decisionSpec, key: '' },
      { ...decisionSpec, key: 'nul\0key' },
      { ...decisionSpec, options: ['yes', 'yes'] },
      { ...decisionSpec, options: [] },
      { ...decisionSpec, prompt: 'x'.repeat(65537) },
    ],
    note: 'bounded closed author content, without authority fields',
  },
  DecisionHandle: {
    valid: decisionHandle,
    invalid: [
      { id: 'decision-1' },
      { ...decisionHandle, sessionId: '' },
      { ...decisionHandle, owner: 'spoofed' },
    ],
    note: 'stable session-bound identity',
  },
  DecisionResponse: {
    valid: decisionResponse,
    invalid: [
      { option: 'yes' },
      { ...decisionResponse, actor: actorOk },
      { ...decisionResponse, option: '' },
    ],
    note: 'typed response without self-reported provenance',
  },
  DecisionRequest: {
    valid: decisionRequest,
    invalid: [
      { ...decisionRequest, subjectDigest: 'invalid' },
      { ...decisionRequest, createdAt: 'not-a-date' },
      { ...decisionRequest, owner: '' },
    ],
    note: 'backend-stamped immutable request and original deadline',
  },
  DecisionResult: {
    valid: decisionResult,
    invalid: [
      { ...decisionResult, answeredBy: undefined },
      { reason: 'detached', at: decisionResult.at, code: 'transport' },
      { reason: 'expired', at: decisionResult.at },
    ],
    note: 'delivery failure is not a terminal human answer',
  },
  DecisionConsumption: {
    valid: decisionConsumption,
    invalid: [
      { ...decisionConsumption, effectId: false },
      { ...decisionConsumption, operationId: '' },
      { ...decisionConsumption, at: 'not-a-date' },
    ],
    note: 'existing effect identity or pure checkpoint consumption',
  },
  DecisionCommandReceipt: {
    valid: decisionReceipt,
    invalid: [
      { ...decisionReceipt, revision: 0 },
      { ...decisionReceipt, seq: 0 },
      { ...decisionReceipt, digest: 'not-a-hash' },
    ],
    note: 'exact command receipt rather than a spent ticket',
  },
  DecisionSnapshot: {
    valid: decisionSnapshot,
    invalid: [
      { ...decisionSnapshot, revision: 0 },
      { ...decisionSnapshot, result: false },
      { ...decisionSnapshot, actor: actorOk },
    ],
    note: 'one complete register snapshot',
  },
  ExtensionEventType: {
    valid: 'x/acme/budget',
    invalid: [1, '', 'x/acme', 'x/acme/', 'x/invalid plugin/budget', 'x/acme/budget state', EXT_TYPE_129],
    note: 'canonical Loop extension names and the bounded replay contract',
  },
  EventEnvelope: {
    valid: envOk,
    invalid: [
      envMissingTrust,
      // ↓ The original defect instance. The generator once dropped `type`'s outer maxLength:128
      //   along with its anyOf, so this 208-character type (which matches the extension pattern) got
      //   through validation. Re-plant that defect in the generated module and this case goes red.
      { ...envOk, type: EXT_TYPE_208 },
      { ...envOk, type: EXT_TYPE_129 }, // boundary: one over maxLength:128
      { ...envOk, type: 'nope/nope' }, // neither in the enum nor matching the extension pattern
      { ...envOk, seq: 0 }, // boundary: one below minimum:1
      { ...envOk, ts: 'not-a-date' }, // format: date-time
      { ...envOk, id: 'not-a-ulid' }, // ULID pattern
      { ...envOk, origin: `tool:${rep(300)}` }, // boundary: matches the pattern but exceeds maxLength:256
      { ...envOk, origin: 'nonsense' }, // pattern
      { ...envOk, lane: '' }, // boundary: one below minLength:1
      { ...envOk, lane: rep(65) }, // boundary: one over maxLength:64
      { ...envOk, v: 0 }, // boundary: one below minimum:1
      { ...envOk, register: rep(129) }, // boundary: one over maxLength:128
      { ...envOk, ignorable: false }, // const: true
      { ...envOk, sourceEventSeqs: [0] }, // boundary: one below items.minimum:1
      { ...envOk, seams: {} }, // additionalProperties:false
    ],
    note: 'valid and the first two invalid reuse fixtures/events/envelope.jsonl; the rest are per-constraint boundary negatives',
  },
  SessionModelSelection: {
    valid: { slot: 'primary', route: 'r', model: 'm', settings: { thinking: 'high', contextWindow: 32000 } },
    invalid: [
      { slot: 'primary', route: 'r', model: 'm' },
      { slot: 'primary', route: 'r', model: 'm', settings: { contextWindow: 0 } },
      { slot: 'primary', route: 'r', model: 'm', settings: { thinking: 'unknown' } },
    ],
    note: 'a session snapshot includes settings and validates their window and thinking level',
  },
  SessionStart: {
    valid: sessionStartOk,
    invalid: [
      dataOf('i1-session-start-missing-agnesversion'),
      { ...sessionStartOk, key: rep(513) }, // boundary: maxLength:512
      { ...sessionStartOk, agnesVersion: rep(65) }, // boundary: maxLength:64
      { ...sessionStartOk, resolvedProfileHash: rep(129) }, // boundary: maxLength:128 on the string branch of the union type
      { ...sessionStartOk, presetId: rep(129) }, // boundary: maxLength:128
      { ...sessionStartOk, resolvedPresetHash: rep(129) }, // boundary: maxLength:128
      { ...sessionStartOk, platform: { os: rep(33) } }, // boundary: maxLength:32
      { ...sessionStartOk, parent: { key: 'k', boundarySeq: 0 } }, // boundary: minimum:1
      { ...sessionStartOk, imported: { source: 'nope', sourceId: 'x', cwd: '/x' } }, // enum
      { ...sessionStartOk, imported: { source: 'codex', sourceId: 'x', cwd: rep(4097) } }, // boundary: maxLength:4096
      {
        ...sessionStartOk,
        modelSettings: Array.from({ length: 8 }, () => ({
          slot: 'primary',
          route: 'r',
          model: 'm',
          settings: {},
        })),
      }, // maxItems:7
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  SubagentCost: {
    valid: i2DataOf('i2-subagent-cost-ok'),
    invalid: [
      i2DataOf('i2-subagent-cost-bad-source'),
      { ...(i2DataOf('i2-subagent-cost-ok') as Record<string, Json>), creditSource: 'free' },
      { ...(i2DataOf('i2-subagent-cost-ok') as Record<string, Json>), originCostSeq: 0 },
      { ...(i2DataOf('i2-subagent-cost-ok') as Record<string, Json>), childKey: '' },
      { ...(i2DataOf('i2-subagent-cost-ok') as Record<string, Json>), extra: true },
      {
        childKey: '',
        originSessionKey: 'parent/child',
        originCostSeq: 12,
        settlementRevision: 1,
      }, // boundary: one below childKey.minLength:1
      {
        childKey: rep(513),
        originSessionKey: 'parent/child',
        originCostSeq: 12,
        settlementRevision: 1,
      }, // boundary: one over childKey.maxLength:512
      {
        childKey: 'parent/child',
        originSessionKey: '',
        originCostSeq: 12,
        settlementRevision: 1,
      }, // boundary: one below originSessionKey.minLength:1
      {
        childKey: 'parent/child',
        originSessionKey: rep(513),
        originCostSeq: 12,
        settlementRevision: 1,
      }, // boundary: one over originSessionKey.maxLength:512
      {
        childKey: 'parent/child',
        originSessionKey: 'parent/child',
        originCostSeq: 0,
        settlementRevision: 1,
      }, // boundary: one below originCostSeq.minimum:1
      {
        childKey: 'parent/child',
        originSessionKey: 'parent/child',
        originCostSeq: 12,
        settlementRevision: 0,
      }, // boundary: one below settlementRevision.minimum:1
      {
        childKey: 'parent/child',
        originSessionKey: 'parent/child',
        originCostSeq: 12,
        settlementRevision: 1,
        credits: -1,
      }, // boundary: one below credits.minimum:0
      {
        childKey: 'parent/child',
        originSessionKey: 'parent/child',
        originCostSeq: 12,
        settlementRevision: 1,
        complete: 'yes',
      }, // type: complete is boolean when present
    ],
    note: 'valid and the enum negative reuse fixtures/events/i2-types.jsonl; the rest cover every bounded scalar in the settlement row',
  },
  TurnStart: {
    valid: { ...turnStartOk, inputTainted: true },
    invalid: [
      dataOf('i1-turn-start-bad-trigger'),
      { ...turnStartOk, inputTainted: 'true' },
      { ...turnStartOk, turn: 0 }, // boundary: minimum:1
      { ...turnStartOk, continues: { turn: 1, step: 1, toolUseId: rep(129) } }, // boundary: maxLength:128
      // continues.requestId also carries maxLength:128
      { ...turnStartOk, continues: { turn: 1, step: 1, toolUseId: 't1', requestId: rep(129) } },
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  TurnEnd: {
    valid: turnEndOk,
    invalid: [
      dataOf('i1-turn-end-bad-reason'),
      { ...turnEndOk, lastAssistantSeq: 0 }, // boundary: minimum:1 on the integer branch of the union type
      { ...turnEndOk, error: { code: rep(65), message: 'x' } }, // boundary: maxLength:64
      { ...turnEndOk, error: { code: 'c', message: rep(4097) } }, // boundary: maxLength:4096
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  StepStart: {
    valid: dataOf('i1-step-start-ok'),
    invalid: [
      dataOf('i1-step-start-missing-step'),
      { turn: 0, step: 1 }, // boundary: minimum:1
      { turn: 1, step: 0 }, // boundary: minimum:1
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  StepEnd: {
    valid: dataOf('i1-step-end-ok'),
    invalid: [
      dataOf('i1-step-end-missing-step'),
      { turn: 0, step: 1 }, // boundary: minimum:1
      { turn: 1, step: 0 }, // boundary: minimum:1
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  SystemInputPresentation: {
    valid: {
      kind: 'ui-action',
      operation: 'submit',
      status: 'succeeded',
      label: 'Submit',
      fields: ['name', 'email'],
    },
    invalid: [
      { kind: 'ui-action' },
      { kind: 'ui-action', operation: 'submit', status: 'executing', label: 'Submit', fields: [] },
    ],
    note: 'Backend UI action presentation is additive, bounded, and terminal only.',
  },
  SystemInput: {
    valid: {
      source: 'agnes/intelligent-ui',
      type: 'action-result',
      summary: 'Submitted',
      data: { answers: { name: 'Fixture' } },
    },
    invalid: [
      { source: 'agnes/intelligent-ui', type: 'action-result', data: {} },
      { source: '', type: 'action-result', summary: 'Submitted', data: {} },
      { source: 'owner', type: '', summary: 'Submitted', data: {} },
      { source: 'owner', type: 'result', summary: rep(2049), data: {} },
      { source: 'owner', type: 'result', summary: 'Done', data: {}, actor: {} },
    ],
    note: 'One bounded platform notification owns machine data and presentation.',
  },
  InputDeliverer: {
    valid: { kind: 'bundled-app', appId: '@agnes/superagent/superagent' },
    invalid: [
      { kind: 'bundled-app' },
      { kind: 'person', appId: 'x' },
      { kind: 'bundled-app', appId: '' },
      { kind: 'bundled-app', appId: rep(257) },
      { kind: 'bundled-app', appId: 'x', trusted: true },
    ],
    note: 'A display-only, closed and bounded fact the backend stamps; no other kind exists.',
  },
  UserMessage: {
    valid: userMessageOk,
    invalid: [
      dataOf('i1-user-message-empty-content'), // boundary: one below minItems:1 (empty array)
      { ...userMessageOk, kind: 'nope' }, // enum
      { content: [{ type: 'text', text: rep(1048577) }] }, // boundary: ContentBlock.text maxLength:1048576
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  AssistantMessage: {
    valid: assistantMessageOk,
    invalid: [
      dataOf('i1-assistant-message-bad-stopreason'),
      { ...assistantMessageOk, requestSeq: 0 }, // boundary: minimum:1
      { content: [{ type: 'bogus', text: 'x' }], stopReason: 'end_turn' }, // no matching branch in the content discriminated union
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  ResolvedToolCallPolicy: {
    valid: resolvedToolCallPolicyOk,
    invalid: [
      { ...resolvedToolCallPolicyOk, replay: 'retry' },
      { ...resolvedToolCallPolicyOk, requiresApproval: 'sometimes' },
      { ...resolvedToolCallPolicyOk, approvalScopes: ['screen.front', 'screen.front'] },
      { ...resolvedToolCallPolicyOk, approvalScopes: Array.from({ length: 17 }, (_, i) => `scope.${i}`) },
      { ...resolvedToolCallPolicyOk, approvalScopes: ['1screen'] },
      { ...resolvedToolCallPolicyOk, approvalScopes: [rep(65)] },
      { ...resolvedToolCallPolicyOk, policyVersion: '' },
      { ...resolvedToolCallPolicyOk, policyVersion: '1' },
      { ...resolvedToolCallPolicyOk, policyVersion: rep(65) },
      { ...resolvedToolCallPolicyOk, executionDomain: 'host-computer-use' },
    ],
    note: 'the resolved call policy is closed, versioned and bounds a unique scope set; execution domain is deliberately not one of its writable fields',
  },
  ExecutionDomain: {
    valid: 'workspace',
    invalid: ['ordinary-sandbox', 'host', '', 1],
    note: 'Host attestation has exactly the workspace and host-computer-use domains',
  },
  DispatchPhase: {
    valid: 'not_sent',
    invalid: ['dispatch_pending', 'sent', 'unknown', 1],
    note: 'transport outcome uses the three-value phase vocabulary and never infers sent state from errors',
  },
  ToolPresentation: {
    valid: { title: rep(256), description: rep(4096), summary: rep(1024) },
    invalid: [
      { title: 'Read' },
      { description: 'Read a file' },
      { title: '', description: 'Read a file' },
      { title: 'Read', description: '' },
      { title: rep(257), description: 'Read a file' },
      { title: 'Read', description: rep(4097) },
      { title: 'Read', description: 'Read a file', summary: '' },
      { title: 'Read', description: 'Read a file', summary: rep(1025) },
      { title: 'Read', description: 'Read a file', extra: true },
    ],
    note: 'tool presentation requires bounded title and description, bounds the optional summary, and rejects undeclared fields',
  },
  ToolCall: {
    valid: toolCallOk,
    invalid: [
      dataOf('i1-tool-call-bad-name'),
      { ...toolCallOk, toolUseId: rep(129) }, // boundary: maxLength:128
      { ...toolCallOk, name: rep(65) }, // boundary: the pattern allows 1+63=64 chars, so 65 is one over
      { ...toolCallOk, ordinal: -1 }, // boundary: minimum:0
      { ...toolCallOk, depth: -1 }, // boundary: minimum:0
      { ...toolCallOk, executionDomain: 'ordinary-sandbox' },
      { ...toolCallOk, definitionFingerprint: rep(63) },
      { ...toolCallOk, policyHash: rep(65) },
      { ...toolCallOk, resolvedPolicy: { ...resolvedToolCallPolicyOk, domain: 'host-computer-use' } },
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  ToolResult: {
    valid: toolResultOk,
    invalid: [
      dataOf('i1-tool-result-missing-enforcement'),
      { ...toolResultOk, toolUseId: rep(129) }, // boundary: maxLength:128
      { ...toolResultOk, code: rep(65) }, // boundary: maxLength:64
      { ...toolResultOk, transformedBy: rep(129) }, // boundary: maxLength:128
      { ...toolResultOk, authz: { decisionId: rep(129) } }, // boundary: maxLength:128
      { ...toolResultOk, enforcement: { level: 'nope', scope: [] } }, // enum
      { ...toolResultOk, enforcement: { level: 'full', scope: ['nope'] } }, // items enum
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  RequestMediaManifestEntry: {
    valid: requestMediaManifestEntryOk,
    invalid: [
      { ...requestMediaManifestEntryOk, nodeSeq: 0 },
      { ...requestMediaManifestEntryOk, artifactUri: `artifact://${'A'.repeat(64)}` },
      { ...requestMediaManifestEntryOk, sha256: rep(63) },
      { ...requestMediaManifestEntryOk, mime: 'image/gif' },
      { ...requestMediaManifestEntryOk, width: 0 },
      { ...requestMediaManifestEntryOk, height: 0 },
      { ...requestMediaManifestEntryOk, selected: 'yes' },
      { ...requestMediaManifestEntryOk, reason: 'oldest' },
      { ...requestMediaManifestEntryOk, elementMapDigest: rep(63) },
      { ...requestMediaManifestEntryOk, extra: true },
    ],
    note: 'artifact-backed image metadata is closed and exact; dimensions have no guessed P0 ceiling',
  },
  RequestMediaManifest: {
    valid: requestMediaManifestOk,
    invalid: [{ manifest: requestMediaManifestOk }, [{ ...requestMediaManifestEntryOk, width: 0 }]],
    note: 'the manifest preserves ordered entries and delegates every entry constraint to its schema',
  },
  RequestMediaHeader: {
    valid: requestMediaOk,
    invalid: [
      { ...requestMediaOk, version: 2 },
      { ...requestMediaOk, selectionOrder: [-1] },
      { ...requestMediaOk, selectionOrder: [1, 1] },
      { ...requestMediaOk, route: 'provider-fallback' },
      { ...requestMediaOk, manifest: [{ ...requestMediaManifestEntryOk, mime: 'image/gif' }] },
      { version: 1, route: 'text-only', manifest: [] },
      { ...requestMediaOk, extra: true },
    ],
    note: 'one optional closed header makes version, order, pre-routed capability path and manifest all-or-none',
  },
  InlineToolImageSnapshot: {
    valid: inlineToolImageOk,
    invalid: [
      { ...inlineToolImageOk, nodeSeq: 0 },
      { ...inlineToolImageOk, blockIndex: -1 },
      { ...inlineToolImageOk, blockIndex: Number.MAX_SAFE_INTEGER + 1 },
      { ...inlineToolImageOk, deliverySha256: 'short' },
      { ...inlineToolImageOk, mime: 'image/svg+xml' },
      { ...inlineToolImageOk, width: 0 },
      { ...inlineToolImageOk, height: 0 },
      { ...inlineToolImageOk, data: 'forbidden' },
    ],
    note: 'a frozen inline position carries verified delivery metadata only',
  },
  RequestHeader: {
    valid: { ...requestMediaHeaderOk, inlineToolImages: [inlineToolImageOk] },
    invalid: [
      dataOf('i1-request-header-missing-envelopenonce'),
      { ...requestHeaderOk, envelopeNonce: rep(65) }, // boundary: maxLength:64
      { ...requestHeaderOk, parser_version: rep(33) }, // boundary: maxLength:32
      { ...requestHeaderOk, model: rep(257) }, // boundary: maxLength:256
      { ...requestHeaderOk, derived_hash: rep(129) }, // boundary: maxLength:128
      { ...requestHeaderOk, contract_id: rep(129) }, // boundary: maxLength:128 on the string branch of the union type
      { ...requestHeaderOk, transforms: [{ event: rep(65), ext: 'e' }] }, // boundary: maxLength:64
      { ...requestHeaderOk, transforms: [{ event: 'e', ext: rep(129) }] }, // boundary: maxLength:128
      { ...requestHeaderOk, media: { ...requestMediaOk, version: 2 } },
    ],
    note: 'the new valid fixture carries media; the legacy missing-field fixture and flat hash bounds remain covered',
  },
  RequestSent: {
    valid: requestSentOk,
    invalid: [
      requestMediaDataOf('request-sent-short-hash'),
      requestMediaDataOf('request-sent-missing-transforms'),
      { ...requestSentOk, prompt_prefix_hash: rep(63) },
      { ...requestSentOk, tool_schema_hash: rep(63) },
      { ...requestSentOk, parser_version: rep(33) },
      { ...requestSentOk, contract_id: rep(129) },
      { ...requestSentOk, model: { route: rep(129), id: 'm' } },
      { ...requestSentOk, model: { route: 'r', id: rep(257) } },
      { ...requestSentOk, model: { route: 'r', id: 'm', responseModel: rep(257) } },
      { ...requestSentOk, derived_hash: rep(63) },
      { ...requestSentOk, transforms: [{ event: rep(65), ext: 'e' }] },
      { ...requestSentOk, transforms: [{ event: 'e', ext: rep(129) }] },
      { ...requestSentOk, extra: true },
    ],
    note: 'the provider stamp is a strict post-dispatch event and mirrors ContractStamp without reusing a cyclic schema ref',
  },
  OpState: {
    valid: opStateOk,
    invalid: [
      dataOf('i1-op-state-bad-phase-kind'),
      opStateWithMeta({ turn: 0 }), // boundary: minimum:1
      opStateWithMeta({ triggerSeq: 0 }), // boundary: minimum:1
      opStateWithMeta({ depthLimit: -1 }), // boundary: minimum:0
      { ...clone(opStateOk), step: -1 }, // boundary: minimum:0
      // deferred.jobs elements are closed objects; jobId/toolUseId each carry maxLength:128
      {
        ...clone(opStateOk),
        phase: { kind: 'deferred', jobs: [{ jobId: rep(129), toolUseId: 't1' }], resumeAfter: {} },
      },
      { ...clone(opStateOk), phase: { kind: 'deferred', jobs: [{ jobId: 'j1' }], resumeAfter: {} } },
      {
        ...clone(opStateOk),
        phase: {
          kind: 'deferred',
          jobs: [{ jobId: 'j1', toolUseId: 't1', callSeq: 0 }],
          resumeAfter: {},
        },
      },
    ],
    note: 'valid and the first invalid reuse the .data of fixtures/events/i1-types.jsonl; the rest are boundary negatives',
  },
  Actor: {
    valid: actorOk,
    invalid: [
      { id: 'u', org: 'local', role: 'owner' }, // missing required deptPath/attrs
      { ...actorOk, id: '' }, // boundary: one below minLength:1
      { ...actorOk, id: rep(257) }, // boundary: maxLength:256
      { ...actorOk, org: rep(257) }, // boundary: maxLength:256
      { ...actorOk, role: rep(65) }, // boundary: maxLength:64
      { ...actorOk, deptPath: [rep(257)] }, // boundary: items.maxLength:256
      { ...actorOk, attrs: { k: rep(1025) } }, // boundary: dictionary value maxLength:1024
    ],
    note: 'valid reuses .payload.actor from the envelope fixture; invalid are hand-written (no fixture records an illegal Actor on its own)',
  },
  ContentBlock: {
    valid: userMessageContent0[0],
    invalid: [
      {
        type: 'text',
        text: 'data',
        reference: { source: 'file', id: 'a', label: 'a', hash: 'invalid', truncated: false },
      },
      { type: 'bogus' }, // matches none of the three discriminated-union branches
      { type: 'text', text: rep(1048577) }, // boundary: maxLength:1048576
      { type: 'image', data: 'x', mimeType: rep(129) }, // boundary: maxLength:128
      { type: 'resource_link', uri: rep(4097) }, // boundary: maxLength:4096
      { type: 'resource_link', uri: 'u', name: rep(257) }, // boundary: maxLength:256
    ],
    note: 'valid reuses .data.content[0] from the user/message fixture; invalid are hand-written (no separate illegal-ContentBlock fixture)',
  },
  ToolCallState: {
    valid: toolCallStateOk,
    invalid: [
      { ...toolCallStateOk, status: 'bogus' }, // enum
      { ...toolCallStateOk, replay: 'bogus' }, // enum
      { ...toolCallStateOk, ordinal: -1 }, // boundary: minimum:0
      { ...toolCallStateOk, argsSeq: 0 }, // boundary: minimum:1
      { ...toolCallStateOk, dispatchPhase: 'dispatched' },
      { ...toolCallStateOk, executionDomain: 'ordinary-sandbox' },
      { ...toolCallStateOk, definitionFingerprint: rep(63) },
      { ...toolCallStateOk, policyHash: rep(65) },
      { ...toolCallStateOk, effectId: 'effect-1' }, // planned may not carry dispatch state
      {
        ...toolCallStateOk,
        status: 'dispatch_pending',
        effectId: 'effect-1',
        dispatchAttempt: 1,
        dispatchPhase: 'may_have_sent',
      }, // dispatch_pending may only be unobserved or host-attested not_sent
    ],
    note:
      'valid reuses .data.phase.batch.calls[0] from the op.state fixture (an event type no longer, ' +
      'kept for its data), which was written with ' +
      "phase.kind='tools' precisely to cover this $def; invalid are hand-written",
  },
  SurfaceOp: {
    valid: 'append',
    invalid: [
      { op: 'replace', start: 0, end: 1 }, // boundary: minimum:1
      { op: 'replace', start: 1, end: 0 }, // boundary: minimum:1
      'appended', // a string other than the const 'append'
    ],
    note: 'no fixture ever sets EventEnvelope.surfaceOp (an optional field no event type uses yet), so every sample is hand-written',
  },
  JsonValue: {
    valid: { a: [1, 'x', true, null, { b: 2 }] },
    invalid: [
      undefined, // belongs to none of the null/boolean/number/string/array/object branches
      Number.NaN, // library-level difference, see KNOWN_DIFFS (delete that entry and this falls back to "both must reject" and goes red)
    ],
    note: "JsonValue's anyOf covers nearly every expressible JS value; NaN is registered in KNOWN_DIFFS rather than avoided in the samples",
  },
  // -- The 18 event data shapes wired into stage two, plus the three shapes they share -----------
  // Every valid sample below is the shape core writes on main today, copied from the writer. The
  // negatives sit one step outside a named constraint rather than merely omitting a required key,
  // because a dropped maxLength or a dropped pattern is invisible to a "missing field" negative.
  ArtifactRef: {
    valid: { sha256: rep64, size: 12, mime: 'text/plain' },
    invalid: [
      { sha256: rep(63), size: 12, mime: 'text/plain' }, // boundary: the pattern demands exactly 64 hex digits
      { sha256: rep64, size: -1, mime: 'text/plain' }, // boundary: one below minimum:0
      { sha256: rep64, size: 1, mime: rep(129) }, // boundary: one over maxLength:128
      { sha256: rep64, size: 1 }, // missing required mime
    ],
    note: 'hand-written; the artifact seam hands this back from put() and carries it on a finished job',
  },
  Verdict: {
    valid: { outcome: 'pass', reasons: [] },
    invalid: [
      { outcome: 'passed', reasons: [] }, // enum
      { outcome: 'pass' }, // missing required reasons
      { outcome: 'pass', reasons: [rep(1025)] }, // boundary: one over maxLength:1024
    ],
    note: 'hand-written; the verdict object hooks.json hands to turn_stopping, distinct from the flat verifier/signal row',
  },
  AssistantOutput: {
    valid: { state: 'started', effectId: 'e1', chars: { text: 5, thinking: 0 }, estimatedTokens: 2 },
    invalid: [
      { state: 'started', effectId: 'e1', chars: { text: 5 }, estimatedTokens: 2 }, // missing chars.thinking
      { state: 'done', effectId: 'e1', chars: { text: 5, thinking: 0 }, estimatedTokens: 2 }, // enum
      { state: 'interrupted', effectId: 'e1', chars: { text: 5, thinking: 0 }, estimatedTokens: 2 }, // missing content
      {
        state: 'progress',
        effectId: 'e1',
        chars: { text: 5, thinking: 0 },
        estimatedTokens: 2,
        content: [{ type: 'text', text: 'x' }],
      }, // additionalProperties:false: a live row carries no text
      { state: 'started', effectId: rep(129), chars: { text: 5, thinking: 0 }, estimatedTokens: 2 }, // boundary: maxLength:128
      { state: 'started', effectId: 'e1', chars: { text: 5, thinking: 0 }, estimatedTokens: -1 }, // boundary: minimum:0
    ],
    note: 'hand-written; the started / progress / interrupted rows that replace assistant/chunk',
  },
  PlanItems: {
    valid: { items: [{ id: 'a', text: 'do', status: 'todo' }] },
    invalid: [
      { items: [{ id: 'a', text: 'do', status: 'later' }] }, // enum
      { items: [{ id: 'a', text: 'do' }] }, // missing required status
      { items: [{ id: rep(65), text: 'do', status: 'todo' }] }, // boundary: one over maxLength:64
      {}, // missing required items
    ],
    note: 'valid is the register cell core writes through the plan tool; null is legal too and is covered by the register tombstone fixtures',
  },
  BudgetState: {
    valid: {
      slot: 'primary',
      escalate: false,
      creditsUsed: 0,
      creditsCap: null,
      lastPreflight: { tokens: 12, source: 'estimate' },
    },
    invalid: [
      { escalate: false, creditsUsed: 0, creditsCap: null }, // missing required slot
      { slot: 'primary', escalate: false, creditsUsed: -1, creditsCap: null }, // boundary: one below minimum:0
      {
        slot: 'primary',
        escalate: false,
        creditsUsed: 0,
        creditsCap: null,
        lastPreflight: { tokens: 1, source: 'guess' },
      }, // enum
      { slot: rep(33), escalate: false, creditsUsed: 0, creditsCap: null }, // boundary: one over maxLength:32
    ],
    note: 'valid is the cell core/src/step/gate.ts writes in budgetPreflight, lastPreflight included',
  },
  ArtifactJob: {
    valid: { jobId: 'j1', status: 'queued' },
    invalid: [
      { jobId: 'j1', status: 'submitted' }, // enum: the pre-I2 vocabulary, not the seam's
      { jobId: 'j1' }, // missing required status
      { jobId: 'j1', status: 'done', ref: { sha256: rep(63), size: 1, mime: 'text/plain' } }, // the nested ArtifactRef pattern
    ],
    note: "valid is what the artifacts tool writes on submit; the status vocabulary is ArtifactsSeam.poll()'s",
  },
  InboxItem: {
    valid: {
      itemId: 'i1',
      target: 'next-turn',
      content: [{ type: 'text', text: 'hi' }],
      actor: parityActor,
      enqueuedAt: '2026-09-09T00:00:00Z',
    },
    invalid: [
      { target: 'next-turn', content: [{ type: 'text', text: 'hi' }], actor: parityActor, enqueuedAt: 'x' }, // missing required itemId
      {
        itemId: 'i1',
        target: 'later',
        content: [{ type: 'text', text: 'hi' }],
        actor: parityActor,
        enqueuedAt: 'x',
      }, // enum
      { itemId: 'i1', target: 'next-turn', content: [], actor: parityActor, enqueuedAt: 'x' }, // boundary: one below minItems:1
      {
        itemId: 'i1',
        target: 'next-turn',
        content: [{ type: 'text', text: 'hi' }],
        actor: parityActor,
        enqueuedAt: 'x',
        origin: 'external',
        trust: 'maybe',
      }, // enum
    ],
    note: 'hand-written from core/src/step/inbox.ts; kind and trust are set by whoever enqueued and default at the reader',
  },
  Inbox: {
    valid: {
      items: [
        {
          itemId: 'i1',
          target: 'next-turn',
          content: [{ type: 'text', text: 'hi' }],
          actor: parityActor,
          enqueuedAt: '2026-09-09T00:00:00Z',
        },
      ],
    },
    invalid: [
      {
        items: [
          {
            target: 'next-turn',
            content: [{ type: 'text', text: 'hi' }],
            actor: parityActor,
            enqueuedAt: 'x',
          },
        ],
      }, // the nested item is missing itemId
      { nextTurn: null, nextStep: null }, // the pre-I2 two-slot shape
      {}, // missing required items
    ],
    note: 'one register cell holding the whole queue, so every write replaces it entire',
  },
  HarnessEntryValue: {
    valid: harnessEntryOk,
    invalid: [
      { ...harnessEntryOk, version: 0 }, // boundary: one below minimum:1
      { ...harnessEntryOk, kind: 'note' }, // enum
      { ...harnessEntryOk, scope: 'team' }, // enum
      { ...harnessEntryOk, tombstone: true }, // additionalProperties:false - the tombstone is a sibling branch, not an extra key
    ],
    note: 'the live half of a harness/entry cell; the tombstone half is a separate branch of HarnessEntry',
  },
  HarnessEntry: {
    valid: { kind: 'skill', id: 'x', tombstone: true },
    invalid: [
      { kind: 'skill', id: 'x', tombstone: false }, // const: true - a tombstone says so or is not one
      { kind: 'skill', id: 'x' }, // neither branch: no tombstone flag and none of the live fields
      { ...harnessEntryOk, version: 0 }, // the live branch, one below minimum:1
    ],
    note:
      'this register deletes with a keyed tombstone rather than data:null, because its cell key is ' +
      'read out of data.kind/data.id and a null payload cannot name the key it removes',
  },
  EffectIntent: {
    valid: {
      effectId: 'e1',
      kind: 'tool',
      replay: 'safe',
      tool: { toolUseId: 't1', name: 'read' },
      argsSeq: 3,
    },
    invalid: [
      { effectId: 'e1', kind: 'tool', replay: 'maybe' }, // enum
      { effectId: 'e1', kind: 'artifact', replay: 'safe' }, // enum: the pre-I2 kind vocabulary
      { effectId: 'e1', kind: 'media', replay: 'safe' }, // media is a never-replay auxiliary effect
      { effectId: 'e1', kind: 'side-call', replay: 'safe' }, // a side call is never replayed either
      { effectId: 'e1', kind: 'side-call', replay: 'idempotent' }, // the constraint covers both replayable modes
      { effectId: 'e1', kind: 'tool', replay: 'safe', tool: 'read' }, // tool is the object pair, not a bare name
      { effectId: 'e1', kind: 'tool', replay: 'safe', argsSeq: 0 }, // boundary: one below minimum:1
    ],
    note: 'valid is what core/src/effects/effect.ts writes for a tool call, the hottest row in the ledger',
  },
  EffectSettled: {
    valid: { effectId: 'e1', outcome: 'ok', durationMs: 4 },
    invalid: [
      { effectId: 'e1' }, // missing required outcome
      { effectId: 'e1', outcome: 'fine' }, // enum
      { effectId: 'e1', outcome: 'ok', durationMs: -1 }, // boundary: one below minimum:0
    ],
    note: 'the closing half of the effect sandwich',
  },
  VerifierSignal: {
    valid: { scope: 'turn', tier: 0, verdict: 'pass', reasons: [] },
    invalid: [
      { scope: 'turn', tier: 3, verdict: 'pass', reasons: [] }, // enum: tiers are 0/1/2
      { scope: 'turn', tier: 0, verdict: { outcome: 'pass', reasons: [] } }, // the nested shape; the row is flat
      { scope: 'run', tier: 0, verdict: 'pass', reasons: [] }, // enum
      { scope: 'turn', tier: 0, verdict: 'pass' }, // missing required reasons
    ],
    note: 'flat, matching what VerifierSeam.verify() returns; the nested Verdict object is the hooks-side shape',
  },
  RepairDecision: {
    valid: { round: 1, decision: 'repair', verdictSeq: 9 },
    invalid: [
      { round: 1, decision: 'retry', verdictSeq: 9 }, // enum
      { round: 0, decision: 'repair', verdictSeq: 9 }, // boundary: one below minimum:1
      { round: 1, action: 'repair', verifierSeq: 9 }, // the pre-I2 field names
    ],
    note: 'field names follow RepairSeam.decide, whose history argument reads these rows straight back',
  },
  FormatDeviation: {
    valid: { rule: 'fence', model: 'm', sampleHash: rep64, parserVersion: '1' },
    invalid: [
      { rule: 'fence', model: 'm', sampleHash: 'xyz', parserVersion: '1' }, // pattern: 64 hex digits
      { rule: 'fence', model: 'm', sample_hash: rep64, parser_version: '1' }, // the pre-I2 snake_case spelling
      { rule: 'fence', model: 'm', sampleHash: rep64 }, // missing required parserVersion
      { rule: rep(65), model: 'm', sampleHash: rep64, parserVersion: '1' }, // boundary: one over maxLength:64
    ],
    note: 'camelCase like every other field in this document; the snake_case negative is the spelling this replaced',
  },
  Billing: {
    valid: { usdMicros: 1250, source: 'gateway', subscription: true },
    invalid: [
      { usdMicros: -1, source: 'gateway', subscription: true },
      { usdMicros: 1.5, source: 'gateway', subscription: true },
      { usdMicros: 1250, source: 'provider', subscription: true },
      { usdMicros: 1250, source: 'gateway' },
    ],
    note: 'USD is represented as non-negative integer micros; source is closed and subscription is explicit',
  },
  ResponseMeta: {
    valid: {
      status: 200,
      id: 'chatcmpl-1',
      model: 'served-model',
      headers: { 'x-request-id': 'req-1' },
      headerNames: ['set-cookie', 'x-request-id'],
    },
    invalid: [
      { status: 200.5 }, // integer
      { headers: { 'X-Request-Id': 'req-1' } }, // header names are recorded lowercased
      { headers: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`h-${i}`, 'v'])) }, // maxProperties:16
      { headers: { 'x-request-id': rep(257) } }, // boundary: one over maxLength:256
      { headerNames: Array.from({ length: 65 }, (_, i) => `h-${i}`) }, // maxItems:64
      { status: 200, body: '{}' }, // additionalProperties:false
    ],
    note: 'every member is optional; values are recorded only for allowlisted headers, names for all of them',
  },
  CostLedger: {
    valid: costLedgerOk,
    invalid: [
      { ...costLedgerOk, creditSource: 'guess' }, // enum
      { ...costLedgerOk, model: { route: 'r', id: 'm' } }, // the model is a bare id; the provider route lives on request/sent
      { ...costLedgerOk, credits: -1 }, // boundary: one below minimum:0
      { ...costLedgerOk, billing: { usdMicros: -1, source: 'gateway', subscription: true } },
      { ...costLedgerOk, tokens: { input: 1, output: 1, cacheRead: 0 } }, // missing cacheWrite
      { ...costLedgerOk, timing: { ttftMs: 1, wallMs: 2 } }, // additionalProperties:false on the closed timing keys
      { ...costLedgerOk, response: { status: '200' } }, // the response status is an integer
      { ...costLedgerOk, route: rep(129) }, // boundary: one over maxLength:128
      { ...costLedgerOk, endpointHost: rep(254) }, // boundary: one over maxLength:253
      { ...costLedgerOk, endpointHost: 7 }, // the host is a string
      { ...costLedgerOk, adapter: {} }, // missing required id
      { ...costLedgerOk, adapter: { id: rep(129) } }, // boundary: one over maxLength:128
      { ...costLedgerOk, adapter: { id: 'x', version: rep(65) } }, // boundary: one over maxLength:64
      { ...costLedgerOk, adapter: { id: 'x', digest: 'd' } }, // additionalProperties:false
      { ...costLedgerOk, slot: 'primary' }, // the row records no slot
    ],
    note: 'valid is the row core/src/step/inference.ts writes; credits is optional because only a gateway supplies one',
  },
  ApprovalGrant: {
    valid: {
      grantId: 'g1',
      policyDigest: `sha256-${rep64}`,
      actorId: 'u',
      actorOrg: 'o',
      toolId: 'computer_use',
      scope: 'cua:click:background',
      policyVersion: 'cua-v1',
      sourceDecisionId: 'decision-fixture',
      issuer: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
      definitionFingerprint: 'd'.repeat(64),
      policyBinding: 'e'.repeat(64),
      createdAt: '2026-09-17T00:00:00.000Z',
    },
    invalid: [
      { grantId: 'g1' },
      {
        grantId: 'g1',
        policyDigest: rep64,
        actorId: 'u',
        actorOrg: 'o',
        toolId: 'computer_use',
        scope: 'cua:click:background',
        policyVersion: 'cua-v1',
        createdAt: 'now',
      },
    ],
    note: 'durable grants bind profile, actor, tool, scope, and policy version',
  },
  FeedbackRating: {
    valid: { targetSeq: 3, rating: 'up' },
    invalid: [
      { targetSeq: 3, rating: 3 }, // enum
      { targetSeq: 0, rating: 'up' }, // boundary: one below minimum:1
      { targetSeq: 3, rating: 'up', comment: rep(4097) }, // boundary: one over maxLength:4096
    ],
    note: 'no writer yet; the first one is responsible for reconciling the placeholder type in core with this shape',
  },
  FeedbackImplicit: {
    valid: { targetSeq: 3, kind: 'regenerate' },
    invalid: [
      { targetSeq: 3, kind: 'hover' }, // enum
      { targetSeq: 3 }, // missing required kind
      { targetSeq: 3, kind: 'copy', value: rep(257) }, // boundary: one over maxLength:256
    ],
    note: 'no writer yet; same caveat as FeedbackRating',
  },
  Participant: {
    valid: { action: 'join', participant: parityActor, surface: 'tui' },
    invalid: [
      { action: 'kick', participant: parityActor, surface: 'tui' }, // enum
      { action: 'join', participant: parityActor }, // missing required surface
      { action: 'join', participant: { id: 'u' }, surface: 'tui' }, // the nested Actor is incomplete
    ],
    note: 'no writer yet; surface is required because a join nobody can attribute to a surface is not reconstructible',
  },
  HarnessRefine: {
    valid: harnessRefineOk,
    invalid: [
      { ...harnessRefineOk, outcome: 'rejected:other' }, // enum
      { ...harnessRefineOk, trigger: 'nightly' }, // enum
      { ...harnessRefineOk, edits: [{ op: 'add', kind: 'skill', id: 'x' }] }, // the edit vocabulary is upsert/delete
      { ...harnessRefineOk, baseline: [{ key: 'skill x' }] }, // the baseline entry is missing version
      { ...harnessRefineOk, rejectedEdits: [{ index: 1 }] }, // a skipped edit must say why
      { ...harnessRefineOk, outcome: 'partial' }, // apply is atomic: there is no partial outcome
      { ...harnessRefineOk, rejectedEdits: [{ index: -1, reason: 'stale-edit' }] }, // indices are non-negative
    ],
    note: 'edits match RefineProposal.edits so the base implementation writes what the seam already hands it',
  },
}

const attachOk = byId(methodFixtures, 'attach-ok') as Json
const attachSeams = byId(methodFixtures, 'attach-seams') as Json
const attachResultOk = byId(methodFixtures, 'attach-result-ok') as Json
const steerOk: Json = { sessionId: 's', content: [{ type: 'text', text: 'x' }], commandId: 'c1' }
const steerActor: Json = { ...steerOk, actor: { id: 'me' } }
const steerResultOk: Json = { seq: 3 }
const apisListParamsOk = byId(methodFixtures, 'apis-list-params-ok') as Json
const apisListParamsExtra = byId(methodFixtures, 'apis-list-params-extra-key') as Json
const apisListResultOk = byId(methodFixtures, 'apis-list-result') as Json
const submitParamsOk = byId(methodFixtures, 'submit-params-ok') as Json
const submitParamsBadKind = byId(methodFixtures, 'submit-params-bad-kind') as Json
const submitAckOk = byId(methodFixtures, 'submit-ack-uncertain') as Json
const submitAckBad = byId(methodFixtures, 'submit-ack-bad-status') as Json
const detachParamsOk = byId(methodFixtures, 'session-detach-params-ok') as Json
const detachParamsExtra = byId(methodFixtures, 'session-detach-params-extra-key') as Json
const detachResultNotEmpty = byId(methodFixtures, 'session-detach-result-not-empty') as Json
const authClaimOnce = byId(methodFixtures, 'auth-claim-params-once') as Json
const authClaimWindowed = byId(methodFixtures, 'auth-claim-params-windowed') as Json
const authClaimMixed = byId(methodFixtures, 'auth-claim-params-mixed-shapes') as Json
const authClaimResultOk = byId(methodFixtures, 'auth-claim-result-ok') as Json
const authClaimResultMissing = byId(methodFixtures, 'auth-claim-result-missing-granted') as Json
const sessionEventOk = byId(methodFixtures, 'session-event-params-ok') as Json
const sessionEventNoActor = byId(methodFixtures, 'session-event-params-row-missing-actor') as Json
const daemonNoticeOk = byId(methodFixtures, 'daemon-notice-params-ok') as Json
const daemonNoticeBadKind = byId(methodFixtures, 'daemon-notice-params-unknown-kind') as Json
const authenticateOk = byId(methodFixtures, 'authenticate-params-ok') as Json
const authenticateNoMethodId = byId(methodFixtures, 'authenticate-params-missing-methodid') as Json
const loadParamsOk = byId(methodFixtures, 'session-load-params-ok') as Json
const loadParamsNoMcpServers = byId(methodFixtures, 'session-load-params-missing-mcpservers') as Json
const setModeOk = byId(methodFixtures, 'session-set-mode-params-ok') as Json
const setModeNoModeId = byId(methodFixtures, 'session-set-mode-params-missing-modeid') as Json

const harnessMetaOk: Json = {
  promptTurnId: 'pt1',
  eventSequence: 1,
  generation: 1,
  lane: 'main',
  phase: 'event',
}

const REVIEW_REVISION = 'a'.repeat(64)
const REVIEW_EVIDENCE = {
  callSeq: 1,
  resultSeq: 3,
  receiptSeq: 2,
  toolUseId: 'u',
  tool: 'write',
  turn: 1,
  observedAt: '2026-10-09T00:00:00Z',
  decisionId: 'decision',
  enforcement: 'full',
}
const REVIEW_CHANGE = {
  path: 'src/a.ts',
  kind: 'added',
  basis: 'session',
  added: 1,
  removed: 0,
  diffStatus: 'available',
  freshness: 'current',
  afterRevision: REVIEW_REVISION,
  currentRevision: REVIEW_REVISION,
  effects: [REVIEW_EVIDENCE],
}
const REVIEW_SELECTED = {
  ...REVIEW_CHANGE,
  beforeRevision: REVIEW_REVISION,
  diff: '--- a\n+++ b\n+one\n',
  viewerChanged: false,
}
const REVIEW_RESULT = {
  scope: 'session',
  revision: REVIEW_REVISION,
  observedAt: '2026-10-09T00:00:00Z',
  fromSeq: 1,
  toSeq: 3,
  turn: 1,
  truncated: false,
  unrecorded: false,
  files: [REVIEW_CHANGE],
  selected: REVIEW_SELECTED,
}
const CHANGE_MARK = { path: REVIEW_CHANGE.path, kind: REVIEW_CHANGE.kind, removed: 0 }
const CHANGE_MARKS = {
  mode: 'marks',
  count: 50,
  truncated: true,
  unrecorded: true,
  files: Array.from({ length: 50 }, (_, index) => ({ ...CHANGE_MARK, path: `src/${index}.ts` })),
}
const LIST_BATCH_ROOT = { path: '', requestId: 'root' }
const LIST_BATCH_PARAMS = {
  sessionId: 's',
  items: [
    LIST_BATCH_ROOT,
    { path: '.hidden/..name', requestId: 'hidden' },
    { path: rep(4096), requestId: rep(128) },
    { path: '资料/notes.txt', requestId: 'notes' },
  ],
}
const LIST_BATCH_SUCCESS = {
  index: 0,
  result: {
    gitStatus: 'not-repository',
    revision: 'synthetic-revision',
    observedAt: '2026-10-08T00:00:00Z',
    path: '',
    truncated: false,
    entries: [],
  },
}
const LIST_BATCH_RESULTS = {
  items: [
    LIST_BATCH_SUCCESS,
    { index: 1, error: 'WORKSPACE_PATH_DENIED' },
    { index: 2, error: 'WORKSPACE_PATH_INVALID' },
    { index: 3, error: 'WORKSPACE_PATH_NOT_FOUND' },
  ],
}

const providerRow = {
  id: 'openai',
  label: 'OpenAI',
  api: 'openai-completions',
  baseUrl: 'https://api.example/v1',
}
const selection = { providerId: 'openai', model: 'm', modelSelection: ['m'] }
const MANAGED_INPUT_COUNT_PARAMS: Sample = {
  valid: {},
  invalid: [{ sessionId: 'owned' }, { owner: 'plugin' }, [], null],
  note: 'the owner page supplies no input filters',
}
const MANAGED_INPUT_COUNT_RESULT: Sample = {
  valid: { count: 512 },
  invalid: [{}, { count: -1 }, { count: 513 }, { count: 1.5 }, { count: '1' }, { count: 0, inputs: [] }],
  note: 'one integer for the bounded lists of inputs and parked receipts',
}

const AGNES_SAMPLES: Record<string, Sample> = {
  SessionOpenParams: {
    valid: { sessionId: 's', cwd: '/synthetic', requestId: 'open-1' },
    invalid: [
      { sessionId: 's' },
      { sessionId: 's', requestId: '' },
      { sessionId: 's', requestId: 'r', history: 'none' },
    ],
    note: 'Admission requires a request-scoped cancellation identity',
  },
  SessionLoadingCancelParams: {
    valid: { sessionId: 's', requestId: 'open-1' },
    invalid: [{}, { sessionId: 's', requestId: '' }, { sessionId: 's', requestId: 1 }],
    note: 'Request-specific cancellation and legacy session-only cancellation are supported',
  },
  SessionRevealWorkspaceParams: {
    valid: { sessionId: 's' },
    invalid: [{}, { sessionId: '' }, { sessionId: 's', path: '/untrusted' }],
    note: 'only a session identity, never a client path',
  },
  SessionRevealWorkspaceResult: {
    valid: { opened: true },
    invalid: [{}, { opened: false }, { opened: true, path: '/private' }],
    note: 'native opener launch receipt contains no private path',
  },
  SessionControlsParams: {
    note: 'bounded control fact cursor',
    valid: { sessionId: 's1', afterSeq: 0 },
    invalid: [
      { sessionId: 's1', afterSeq: -1 },
      { sessionId: 's1', afterSeq: '0' },
    ],
  },
  SessionControlledChild: {
    note: 'owned child controls and observed metrics',
    valid: {
      id: 'child1',
      parentId: 's1',
      providerId: 'native',
      status: 'interrupted',
      controls: { stop: false, continue: true },
      durationMs: 100,
      totalTokens: null,
    },
    invalid: [
      { id: 'child1' },
      {
        id: 'child1',
        parentId: 's1',
        providerId: 'native',
        status: 'running',
        controls: { stop: true, continue: true },
        durationMs: -1,
        totalTokens: null,
      },
    ],
  },
  SessionControlFact: {
    valid: {
      seq: 1,
      ts: '2026-10-09T00:00:00.000Z',
      actor: { id: 'human', org: '', role: 'user', deptPath: [], attrs: {} },
      action: 'pause',
      outcome: 'requested',
      details: {},
    },
    invalid: [
      {
        seq: 0,
        ts: '',
        actor: { kind: 'principal', id: 'human' },
        action: 'pause',
        outcome: 'requested',
        details: {},
      },
    ],
    note: 'human control ledger fact',
  },
  SessionControlParams: {
    valid: { sessionId: 's', action: 'pause', commandId: 'c' },
    invalid: [{ sessionId: 's', action: 'stop', commandId: 'c' }],
    note: 'explicit human control action',
  },
  SessionEditQueuedParams: {
    valid: { sessionId: 's', itemId: 'i', commandId: 'c', content: [{ type: 'text', text: 'edited' }] },
    invalid: [{ sessionId: 's', itemId: 'i', commandId: 'c', content: [] }],
    note: 'undelivered input edit',
  },
  SessionQueuedControlInput: {
    valid: { itemId: 'i', target: 'next-step', kind: 'steer', content: [{ type: 'text', text: 'steer' }] },
    invalid: [{ itemId: 'i', target: 'now', kind: 'steer', content: [] }],
    note: 'authoritative pending item',
  },
  SessionControlStateResult: {
    valid: {
      controls: { steer: true, interrupt: false, pause: true, cancel: true },
      paused: true,
      pending: [],
    },
    invalid: [{ controls: {}, paused: 'yes', pending: [] }],
    note: 'durable pause with pinned controls',
  },
  FileUploadParams: {
    note: 'closed upload operation and session identity',
    valid: { operation: 'limits', sessionId: 'owned' },
    invalid: [
      { operation: 'start', sessionId: 'owned' },
      { operation: 'unknown', sessionId: 'owned' },
      { operation: 'limits', sessionId: '' },
    ],
  },
  FileUploadResultSchema: {
    note: 'bounded byte progress and closed result',
    valid: { offset: 0 },
    invalid: [{ offset: -1 }, { offset: '0' }, { unknown: true }],
  },
  SessionReferenceSearchParams: {
    valid: { sessionId: 'owned', query: 'file src/', includeFolders: true },
    invalid: [
      { sessionId: 'owned' },
      { sessionId: '', query: '' },
      { sessionId: 'owned', query: rep(257) },
      { sessionId: 'owned', query: 'x', requestId: 'new-only' },
      ...[false, null, 'true', 1].map((includeFolders) => ({
        sessionId: 'owned',
        query: '',
        includeFolders,
      })),
    ],
    note: 'Owned-session reference search is bounded and folder selection requires literal true',
  },
  SessionReferenceSearchCancelableParams: {
    valid: { sessionId: 'owned', query: 'file src/', requestId: 'request-1', includeFolders: true },
    invalid: [
      { sessionId: 'owned', query: 'x' },
      { sessionId: 'owned', query: 'x', requestId: '' },
      ...[false, null, 'true', 1].map((includeFolders) => ({
        sessionId: 'owned',
        query: '',
        requestId: 'request-1',
        includeFolders,
      })),
    ],
    note: 'Cancelable search uses a separate protocol method',
  },
  SessionReadCancelParams: {
    valid: { sessionId: rep(512), requestId: rep(128) },
    invalid: [
      { requestId: 'r' },
      { sessionId: 's' },
      { sessionId: '', requestId: 'r' },
      { sessionId: 's', requestId: '' },
      { sessionId: rep(513), requestId: 'r' },
      { sessionId: 's', requestId: rep(129) },
      { sessionId: 's', requestId: 'r', runId: 'run' },
    ],
    note: 'One scoped read cancellation with no turn or worker identifier',
  },
  SessionReferenceCancelParams: {
    valid: { sessionId: 'owned', requestId: 'request-1' },
    invalid: [{ sessionId: 'owned' }, { sessionId: 'owned', requestId: '' }],
    note: 'One owner-scoped reference request cancellation',
  },
  SessionReferenceSearchResult: {
    valid: {
      items: [{ source: 'file', id: 'a', label: 'a' }],
      truncated: false,
      folders: { paths: ['src/资料', rep(4096)], truncated: true },
    },
    invalid: [
      { items: [], truncated: 'no' },
      { items: Array(41).fill({ source: 'file', id: 'a', label: 'a' }), truncated: false },
      { folders: { paths: [], truncated: false }, truncated: false },
      { items: [], folders: { paths: [], truncated: false } },
      { items: [], truncated: false, extra: true },
      ...[
        null,
        { paths: [] },
        { truncated: false },
        { paths: [], truncated: 'no' },
        { paths: [], truncated: false, extra: true },
        { paths: Array(41).fill('src'), truncated: true },
        ...[
          null,
          '',
          rep(4097),
          '/src',
          'C:/src',
          'C:src',
          '\\src',
          'src\\sub',
          'src/',
          'src//sub',
          '.',
          '..',
          'src/../sub',
          'src/.',
          'src/\0sub',
        ].map((path) => ({ paths: [path], truncated: false })),
      ].map((folders) => ({ items: [], truncated: false, folders })),
    ],
    note: 'Bounded source locators and optional independently truncated relative workspace folders',
  },
  AutoReviewConfig: {
    note: 'Optional bounded automatic review settings',
    valid: { enabled: true, modelSlot: 'fast' },
    invalid: [{ maxReviews: -1 }, { maxRisk: 'high' }],
  },
  ToolReviewFact: {
    note: 'Review facts require complete decision provenance and bounded costs',
    valid: {
      model: 'scripted',
      promptHash: 'a'.repeat(64),
      argsHash: 'b'.repeat(64),
      scopeHash: 'c'.repeat(64),
      costSource: 'estimated',
      decision: 'allow',
      risk: 'low',
      reason: 'Bounded work',
      latencyMs: 1,
      cost: 0,
      source: 'model',
    },
    invalid: [{ decision: 'allow' }, { model: 'x', promptHash: 'bad' }],
  },
  FactChainAnchor: {
    valid: { kind: 'tool', toolUseId: 'tool-1' },
    invalid: [
      { kind: 'tool', toolUseId: 'x'.repeat(129) },
      { kind: 'authoring', candidateId: '../escape' },
    ],
    note: 'exact source identities, bounded public anchors',
  },
  FactChainParams: {
    valid: { sessionId: 'owned', laneId: 'main', anchor: { kind: 'request', callId: 'call-1' } },
    invalid: [
      { sessionId: '', laneId: 'main', anchor: { kind: 'tool', toolUseId: 't' } },
      { sessionId: 'owned', laneId: '', anchor: { kind: 'tool', toolUseId: 't' } },
    ],
    note: 'required session and lane',
  },
  FactChainPackage: {
    valid: { packageId: 'plugin', version: '1.0.0', snapshotId: 's', integrity: 'i', treeIntegrity: 't' },
    invalid: [
      { packageId: 'x'.repeat(513), version: '1', snapshotId: 's', integrity: 'i', treeIntegrity: 't' },
    ],
    note: 'retained generation metadata only',
  },
  FactChainNode: {
    valid: {
      id: 'receipt:1',
      kind: 'receipt',
      toolUseId: 't',
      resultSeq: null,
      settledSeq: null,
      isError: null,
      code: null,
      outcome: 'unknown',
      resultKind: 'unavailable',
      partial: false,
      externalOutcome: 'unknown',
    },
    invalid: [
      {
        id: 'a',
        kind: 'artifact',
        seq: 0,
        ref: { sha256: 'a'.repeat(64), size: 1, mime: 'text/plain' },
        relation: 'produced',
      },
      {
        id: 'r',
        kind: 'receipt',
        toolUseId: 't',
        resultSeq: 1,
        settledSeq: null,
        isError: false,
        code: null,
        outcome: 'ok',
        resultKind: 'actual',
        partial: false,
        externalOutcome: 'exactly-once',
      },
    ],
    note: 'no external exactly-once, explicit nullable receipts',
  },
  FactChainEdge: {
    valid: { from: 'tool:t', to: 'receipt:1', relation: 'status', evidence: [1], basis: 'ledger' },
    invalid: [
      { from: 't', to: 'r', relation: 'settled', evidence: Array(9).fill(1), basis: 'ledger' },
      { from: 't', to: 'r', relation: 'settled', evidence: [0], basis: 'ledger' },
    ],
    note: 'bounded real source event sequences',
  },
  FactChainGap: {
    valid: { at: null, reason: 'not-retained' },
    invalid: [{ at: null, reason: 'success' }],
    note: 'explicit evidence gaps',
  },
  FactChainResult: {
    valid: { sessionId: 'owned', laneId: 'main', atSeq: 0, nodes: [], edges: [], gaps: [] },
    invalid: [
      { sessionId: 'owned', laneId: 'main', atSeq: -1, nodes: [], edges: [], gaps: [] },
      {
        sessionId: 'owned',
        laneId: 'main',
        atSeq: 0,
        nodes: [],
        edges: [],
        gaps: Array(257).fill({ at: null, reason: 'truncated' }),
      },
    ],
    note: 'bounded immutable read watermark',
  },

  ManagedInputCountParams: MANAGED_INPUT_COUNT_PARAMS,
  ManagedInputCountResult: MANAGED_INPUT_COUNT_RESULT,
  ManagedInputListParams: {
    valid: {},
    invalid: [{ sessionId: 'owned' }, { owner: 'plugin' }],
    note: 'owner input list: no session, no key, no caller-chosen owner',
  },
  ManagedInputListResult: {
    valid: {
      inputs: [
        {
          sessionId: 's1',
          key: 'k1',
          kind: 'ownerMessage',
          state: 'needsOwner',
          reason: 'receiptUnknown',
          version: 2,
          at: '2026-11-14T00:00:00Z',
        },
        {
          sessionId: 's1',
          key: 'k2',
          kind: 'ownerMessage',
          state: 'enqueued',
          reason: 'busy',
          version: 2,
          at: '2026-11-14T00:00:00Z',
          held: 'gatesUnreadable',
        },
      ],
      parkedReceipts: [
        {
          sessionId: null,
          receiptId: 'r1',
          service: 'companion',
          kind: 'message',
          text: 'hi',
          at: '',
          attempts: 5,
        },
      ],
    },
    invalid: [
      { inputs: [] },
      {
        inputs: [
          {
            sessionId: 's1',
            key: 'k1',
            kind: 'ownerMessage',
            state: 'needsOwner',
            reason: 'x',
            version: 1,
            at: '',
            held: 'stuck',
          },
        ],
        parkedReceipts: [],
      },
      {
        inputs: [],
        parkedReceipts: [{ receiptId: 'r1', service: 's', kind: 'message', text: '', at: '', attempts: 5 }],
      },
    ],
    note: 'every input waiting on the owner or held without progress, and every parked receipt, across sessions',
  },
  ManagedInputGetParams: {
    valid: { sessionId: 'owned', key: 'k1' },
    invalid: [
      { sessionId: 'owned', key: '' },
      { sessionId: 'owned', key: 'k'.repeat(257) },
      { sessionId: 'owned' },
    ],
    note: 'owner input review read: one session, one admission key',
  },
  ManagedInputGetResult: {
    valid: {
      input: {
        key: 'k1',
        kind: 'recoveryContinuation',
        state: 'consumed',
        reason: 'eligible',
        version: 2,
        text: null,
        source: { turnEndSeq: 7 },
        binding: { taskId: 'T-1', taskGeneration: 0, startKey: 'start' },
        turn: 3,
        seq: 9,
        history: [
          { version: 1, state: 'queued', reason: 'eligible', at: '2026-11-14T00:00:00Z', by: 'platform' },
        ],
      },
      parkedReceipts: [
        { receiptId: 'r1', service: 'companion', kind: 'action', text: '', at: '', attempts: 5 },
      ],
    },
    invalid: [
      { input: null },
      { input: {}, parkedReceipts: [] },
      {
        input: null,
        parkedReceipts: [{ receiptId: 'r1', service: 's', kind: 'reply', text: '', at: '', attempts: 5 }],
      },
      {
        input: {
          key: 'k1',
          kind: 'ownerMessage',
          state: 'absent',
          reason: 'eligible',
          version: 1,
          text: 'x',
          source: null,
          binding: { taskId: 'T-1', taskGeneration: 0, startKey: 'start' },
          history: [],
        },
        parkedReceipts: [],
      },
      {
        input: {
          key: 'k1',
          kind: 'ownerMessage',
          state: 'queued',
          reason: 'eligible',
          version: 1,
          text: 'x',
          source: null,
          binding: { taskId: 'T-1', taskGeneration: 0, startKey: 'start' },
          history: [{ version: 1, state: 'queued', reason: 'eligible', at: '', by: 'plugin' }],
        },
        parkedReceipts: [],
      },
    ],
    note: 'the owner-only review projection of one input, or null, beside the parked receipts',
  },
  ManagedInputDecideParams: {
    valid: { sessionId: 'owned', target: { kind: 'input', key: 'k1', decision: 'deliver', version: 2 } },
    invalid: [
      { sessionId: 'owned', target: { kind: 'input', key: 'k1', decision: 'deliver' } },
      { sessionId: 'owned', target: { kind: 'input', key: 'k1', decision: 'redeliver', version: 2 } },
      { sessionId: 'owned', target: { kind: 'receipt', receiptId: 'r1', decision: 'retain' } },
    ],
    note: 'owner decision on one input at a shown version, or on one parked receipt',
  },
  ManagedInputDecideResult: {
    valid: { receipt: 'pending' },
    invalid: [{ receipt: 'acked' }, { state: 'retained', version: 0 }],
    note: 'the new input state and version, or the receipt outcome',
  },

  SystemPromptConfig: {
    note: 'prompt and local request snapshot boundary',
    valid: { personaPrefix: 'hello' },
    invalid: [{ personaPrefix: 'a'.repeat(8193) }, { fullOverride: 'a'.repeat(65537) }, { unknown: true }],
  },
  SystemPromptSection: {
    note: 'prompt and local request snapshot boundary',
    valid: { id: 'persona', order: 1, source: 'plugin:file', text: 'hello' },
    invalid: [{ id: 'x', order: 1, text: 'missing source' }],
  },
  SystemPromptGetParams: {
    note: 'prompt and local request snapshot boundary',
    valid: {},
    invalid: [{ sessionId: '' }],
  },
  SystemPromptSaveParams: {
    note: 'prompt and local request snapshot boundary',
    valid: { config: {} },
    invalid: [{ config: { personaSuffix: 1 } }],
  },
  SystemPromptSnapshot: {
    note: 'prompt and local request snapshot boundary',
    valid: {
      config: {},
      effect: 'new-sessions',
      sections: [],
      hash: 'a'.repeat(64),
      preview: 'default-sections',
    },
    invalid: [
      {
        config: {},
        effect: 'current-session',
        sections: [],
        hash: 'a'.repeat(64),
        preview: 'default-sections',
      },
    ],
  },
  ModelRequestClearParams: {
    valid: { sessionId: 'owned', callId: '00000000-0000-4000-8000-000000000000' },
    invalid: [{ sessionId: 'owned' }],
    note: 'owner-scoped explicit clear',
  },
  ModelRequestClearResult: {
    valid: { cleared: true },
    invalid: [{ cleared: 'true' }],
    note: 'owner-scoped explicit clear',
  },
  ModelRequestAttempt: {
    valid: {
      attemptId: '00000000-0000-4000-8000-000000000000',
      parentCallId: '00000000-0000-4000-8000-000000000000',
      index: 0,
      adapter: { id: 'test', version: null, api: 'test', endpoint: null },
      status: 'not-sent',
      wire: null,
      wireUnavailable: 'adapter-no-tap',
      promptHash: null,
      toolSchemaHash: null,
      providerActualTokens: null,
      estimatedTokens: null,
      response: {},
    },
    invalid: [{ status: 'success' }],
    note: 'actual attempt boundary',
  },
  ModelRequestSnapshot: {
    note: 'prompt and local request snapshot boundary',
    valid: {
      id: '00000000-0000-4000-8000-000000000000',
      createdAt: '2026-10-08T00:00:00.000Z',
      derivedHash: 'a'.repeat(64),
      systemHash: 'a'.repeat(64),
      toolsHash: 'b'.repeat(64),
      sectionsHash: 'c'.repeat(64),
      system: 'sys',
      sections: [],
      tools: [],
      messages: [],
      params: {},
      response: {},
      wire: null,
      capture: 'logical-request',
      messagesHash: 'a'.repeat(64),
      sourceHashes: [],
      generationId: null,
      promptHash: 'a'.repeat(64),
      toolSchemaHash: 'b'.repeat(64),
      memoryRevision: null,
      memoryHash: null,
      compactionBoundary: null,
      hashBasis: 'redacted-json',
      incomplete: false,
      wireUnavailable: 'adapter-no-tap',
      tokens: { providerActual: null, estimated: null },
      attempts: [],
      redacted: false,
    },
    invalid: [{ id: 'invalid' }],
  },
  ModelRequestParams: {
    note: 'prompt and local request snapshot boundary',
    valid: { sessionId: 'session', callId: '00000000-0000-4000-8000-000000000000' },
    invalid: [
      { sessionId: 'session', callId: '../other' },
      { callId: '00000000-0000-4000-8000-000000000000' },
    ],
  },
  ModelRequestResult: {
    note: 'prompt and local request snapshot boundary',
    valid: { snapshot: null, previous: null, unavailable: 'not-retained' },
    invalid: [{ snapshot: null }],
  },
  SessionLoopCatalogResult: {
    note: 'Only public loop descriptions cross the wire',
    valid: { loops: [] },
    invalid: [{ loops: [{ id: 'x' }] }, { loops: [], factory: 'private' }],
  },
  SessionAdapterCatalogResult: {
    note: 'Only public adapter descriptions cross the wire',
    valid: {
      modelAdapters: [
        {
          id: 'adapter',
          version: '1.0.0',
          wireApi: 'wire',
          sourcePackage: '@acme/adapter',
          capabilities: { imageInput: false, tools: true, streaming: true },
          models: [],
        },
      ],
    },
    invalid: [
      { modelAdapters: [{ id: 'x' }] },
      { modelAdapters: [], secret: 'private' },
      {
        modelAdapters: [
          {
            id: 'adapter',
            version: '1.0.0',
            wireApi: 'wire',
            sourcePackage: '@acme/adapter',
            capabilities: { imageInput: false, tools: true, streaming: true, payload: 'yes' },
            models: [],
          },
        ],
      },
      {
        modelAdapters: [
          {
            id: 'adapter',
            version: '1.0.0',
            wireApi: 'wire',
            sourcePackage: '@acme/adapter',
            capabilities: { imageInput: false, tools: true, streaming: true, payloadOnly: 1 },
            models: [],
          },
        ],
      },
      {
        modelAdapters: [
          {
            id: 'adapter',
            version: '1.0.0',
            wireApi: 'wire',
            sourcePackage: '@acme/adapter',
            capabilities: { imageInput: false, tools: true, streaming: true, batch: true },
            models: [],
          },
        ],
      },
      {
        modelAdapters: [
          {
            id: 'adapter',
            version: '1.0.0',
            wireApi: 'wire',
            api: 'wire',
            sourcePackage: '@acme/adapter',
            capabilities: { imageInput: false, tools: true, streaming: true },
            models: [],
          },
        ],
      },
    ],
  },
  SessionDefaultsState: {
    note: 'Defaults use closed identities and revision CAS',
    valid: { revision: 0, defaults: {} },
    invalid: [
      { revision: -1, defaults: {} },
      { revision: 0, defaults: { loop: { id: 'x' } } },
    ],
  },
  ConfigOAuthInput: {
    note: 'OAuth input',
    valid: { action: 'poll', operationId: 'a' },
    invalid: [{ action: 'invalid' }],
  },
  ConfigOAuthResult: {
    note: 'No credentials in results',
    valid: { operationId: 'a', state: 'ready' },
    invalid: [{ operationId: 'a', state: 'ready', refresh: 'secret' }],
  },
  ConfigOAuthPrompt: {
    note: 'Manual code prompt',
    valid: { id: 'p', type: 'manual_code', message: 'Code' },
    invalid: [{ id: 'p', type: 'html', message: 'Code' }],
  },
  ConfigOAuthNotice: {
    note: 'Bounded login notice',
    valid: { message: 'Login', url: 'https://auth.openai.com' },
    invalid: [{ message: '' }],
  },
  ArtifactReadParams: {
    valid: {
      sessionId: 'session-a',
      laneId: 'lane-a',
      artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
      range: 'bytes=0-7',
    },
    invalid: [
      {
        sessionId: 'session-a',
        laneId: 'lane-a',
        artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
        path: '/tmp/secret',
      },
      {
        sessionId: 'session-a',
        laneId: 'lane-a',
        artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
        range: 'bytes=0-1,4-5',
      },
      {
        sessionId: 'session-a',
        laneId: 'lane-a',
        artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
        range: 'bytes=-',
      },
    ],
    note: 'artifact read binds a complete ref and one range without path or owner authority',
  },
  ArtifactReadResult: {
    valid: {
      ok: true,
      status: 206,
      artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
      acceptRanges: 'bytes',
      contentLength: 3,
      etag: `"${'a'.repeat(64)}"`,
      contentRange: 'bytes 0-2/16',
      base64: 'AQID',
    },
    invalid: [
      { ok: false, status: 500, code: 'artifact_unavailable', message: 'secret' },
      { ok: false, status: 404, code: 'artifact_forbidden' },
      {
        ok: true,
        status: 200,
        artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
        acceptRanges: 'bytes',
        contentLength: 3,
        etag: `"${'a'.repeat(64)}"`,
        contentRange: 'bytes 0-2/16',
        base64: 'AQID',
      },
      {
        ok: true,
        status: 206,
        artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
        acceptRanges: 'bytes',
        contentLength: 3,
        etag: `"${'a'.repeat(64)}"`,
        base64: 'AQID',
      },
      {
        ok: true,
        status: 200,
        artifact: { sha256: 'a'.repeat(64), size: 16, mime: 'image/png' },
        acceptRanges: 'bytes',
        contentLength: 1048577,
        etag: `"${'a'.repeat(64)}"`,
        base64: '',
      },
    ],
    note: 'artifact read response is strict, fixed-error and bounded to one MiB raw bytes',
  },
  ConfigAccount: {
    valid: {
      accountId: 'work',
      label: 'Work',
      providerId: 'openai',
      route: 'account-work',
      baseUrl: 'http://localhost/v1',
      model: 'm',
      models: [{ id: 'm', name: 'M' }],
      enabled: true,
      credentialConfigured: true,
    },
    invalid: [{ accountId: '../bad' }],
    note: 'account snapshot is credential-free',
  },
  ConfigAccountInput: {
    valid: { accountId: 'work', action: 'enable', expectedRevision: 0 },
    invalid: [{ accountId: 'work', action: 'unknown', expectedRevision: 0 }],
    note: 'account action requires concurrency revision',
  },

  ConfigProvider: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: { ...providerRow, modelEditor: true, explicitModelRemovals: true },
    invalid: [
      { id: '' },
      { ...providerRow, apiKey: 'secret' },
      { ...providerRow, explicitModelRemovals: true },
      { ...providerRow, modelEditor: true, explicitModelRemovals: false },
    ],
  },
  ConfigModel: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: { id: 'm', name: 'm', audioRole: 'speech' },
    invalid: [
      { id: '', name: 'Model' },
      { id: 'm', name: 'm', audioRole: 'music' },
      { id: 'm', name: 'Model', secret: true },
      { id: 'm', name: 'Model', maxTokens: 0 },
      { id: 'm', name: 'Model', cost: { input: 0, output: 0, cacheRead: 0 } },
    ],
  },
  ConfigSnapshot: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: { profile: 'default', revision: 0, configured: false, provider: null, effect: 'new-sessions' },
    invalid: [
      { profile: 'default', revision: -1, configured: false, provider: null, effect: 'new-sessions' },
      {
        profile: 'default',
        revision: 1,
        configured: true,
        provider: { id: 'p', baseUrl: 'x', model: 'm', credentialConfigured: true, apiKey: 'secret' },
        effect: 'new-sessions',
      },
    ],
  },
  ConfigTestInput: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: { providerId: 'openai', apiKey: 'test', previewOnly: true, includeRetainedModels: true },
    invalid: [
      { providerId: '' },
      { providerId: 'p', apiKey: rep(65537) },
      { providerId: 'p', previewOnly: false },
      { providerId: 'p', includeRetainedModels: true },
      { providerId: 'p', previewOnly: true, includeRetainedModels: false },
      { providerId: 'p', baseUrl: rep(2049) },
      { providerId: 'p', credentialRef: 'not-a-secret-ref' },
    ],
  },
  ConfigTestResult: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: {
      models: [{ id: 'm', name: 'Model' }],
      retainedModels: [
        { id: 'm', name: 'Recovered' },
        { id: 'n', name: 'Unavailable' },
      ],
      verified: true,
    },
    invalid: [
      { models: [], verified: 'yes' },
      { models: [], verified: true, apiKey: 'secret' },
      { models: [], verified: true, retainedModels: [{ id: 'm', name: 'M', secret: true }] },
      { models: [], verified: true, retainedModels: Array(4097).fill({ id: 'm', name: 'M' }) },
    ],
  },
  ConfigSaveInput: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: { ...selection, expectedRevision: 0, removedModelIds: [], preserveModelSelection: true },
    invalid: [
      { providerId: 'openai', model: 'm', expectedRevision: -1 },
      { providerId: 'openai', model: 'm', expectedRevision: 1.1 },
      { providerId: 'openai', model: 'm', modelSelection: [] },
      { providerId: 'openai', model: 'm', modelLimitResets: [{ id: 'm', field: 'name' }] },
      { providerId: 'openai', model: 'm', modelSelection: ['m', 'm'] },
      { providerId: 'openai', model: 'm', removedModelIds: [] },
      { ...selection, removedModelIds: ['', 'n'] },
      { ...selection, removedModelIds: [rep(257)] },
      { ...selection, removedModelIds: ['n', 'n'] },
      { ...selection, removedModelIds: Array.from({ length: 4097 }, (_, i) => String(i)) },
      { ...selection, preserveModelSelection: true },
      { ...selection, removedModelIds: ['n'], preserveModelSelection: true },
      { ...selection, removedModelIds: [], preserveModelSelection: false },
      { providerId: 'openai' },
      { providerId: 'openai', model: 'm', credentialRef: 'not-a-secret-ref' },
      { providerId: 'openai', model: 'm', models: [{ id: 'm', name: 'M', maxTokens: 0 }] },
    ],
  },
  ConfigProvidersParams: {
    note: 'Model editing is advertised only on explicit opt-in.',
    valid: { modelEditor: true, explicitModelRemovals: true },
    invalid: [
      { modelEditor: false },
      { explicitModelRemovals: true },
      { modelEditor: true, explicitModelRemovals: false },
      { apiKey: 'secret' },
    ],
  },
  ConfigProvidersResult: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: { providers: [{ id: 'p', label: 'Provider', api: 'a', baseUrl: 'http://localhost' }] },
    invalid: [{ providers: 'p' }, { providers: [], apiKey: 'secret' }],
  },
  ConfigEmptyParams: {
    note: 'Configuration RPC rejects malformed revisions and credential disclosure; hand-written boundary cases.',
    valid: {},
    invalid: [{ apiKey: 'secret' }, []],
  },

  BudgetState: SESSION_SAMPLES.BudgetState as Sample,
  SystemInput: SESSION_SAMPLES.SystemInput as Sample,
  InputDeliverer: SESSION_SAMPLES.InputDeliverer as Sample,
  ArtifactRef: SESSION_SAMPLES.ArtifactRef as Sample,
  ArtifactJob: SESSION_SAMPLES.ArtifactJob as Sample,
  Credential: {
    valid: { kind: 'local' },
    invalid: [{ kind: 'sso' }, { kind: 'jwt' }],
    note: 'cross-file alias of channel Credential; sso is a resolved daemon identity, not a wire credential',
  },
  DirectoryEntry: {
    valid: { kind: 'user', id: 'u', name: 'Alice', syncedAt: '2026-09-11T00:00:00Z' },
    invalid: [
      { kind: 'user', id: 'u', name: 'Alice' },
      { kind: 'user', id: 'u', name: 'Alice', syncedAt: '2026-09-11T00:00:00Z', actor: {} },
    ],
    note: 'cross-file alias of channel DirectoryEntry; syncedAt is required and the row is closed',
  },
  JobSpec: {
    valid: {
      idempotencyKey: 'daily-report',
      sessionKey: 'agnes:local:default:cli:dm:main',
      payload: { prompt: 'prepare report' },
      schedule: { kind: 'once' },
    },
    invalid: [
      {
        sessionKey: 'agnes:local:default:cli:dm:main',
        payload: { prompt: 'prepare report' },
        schedule: { kind: 'once' },
      },
      {
        idempotencyKey: 'daily-report',
        sessionKey: 'agnes:local:default:cli:dm:main',
        payload: { prompt: 'prepare report' },
        schedule: { kind: 'every', everyMs: 999 },
      },
    ],
    note: 'cross-file alias of jobs JobSpec; idempotency and the schedule minimum are enforced',
  },
  JobStatus: {
    valid: {
      jobId: 'job-1',
      status: 'waiting',
      attempts: 0,
      createdAt: '2026-09-11T00:00:00Z',
      updatedAt: '2026-09-11T00:00:00Z',
    },
    invalid: [
      {
        jobId: 'job-1',
        status: 'unknown',
        attempts: 0,
        createdAt: '2026-09-11T00:00:00Z',
        updatedAt: '2026-09-11T00:00:00Z',
      },
      { jobId: 'job-1', status: 'waiting', attempts: -1, createdAt: 'x', updatedAt: 'x' },
    ],
    note: 'cross-file alias of jobs JobStatus; status is closed and attempts are non-negative',
  },
  SessionBudgetResult: {
    valid: { state: null, ledger: [{ creditSource: 'estimated', seq: 1 }] },
    invalid: [
      { ledger: [] },
      { state: null, ledger: [{ creditSource: 'invented', seq: 1 }] },
      { state: null, ledger: Array.from({ length: 201 }, () => ({ creditSource: 'estimated', seq: 1 })) },
    ],
    note: 'nullable state, unknown credits, closed source and recent 200 ceiling',
  },
  SessionProjectUIParams: {
    valid: { sessionId: 's' },
    invalid: [{ sessionId: 's', upto: -1 }, { sessionId: 's', surface: 'ide' }, { sessionId: rep(513) }],
    note: 'default request and seq/surface/id boundaries',
  },
  SessionProjectUIPatchParams: {
    valid: { sessionId: 's', after: 7, upto: 9, surface: 'tui' },
    invalid: [
      { sessionId: 's', after: -1 },
      { sessionId: 's', after: 7, surface: 'ide' },
      { sessionId: rep(513), after: 7 },
    ],
    note: 'exclusive applied cursor and optional target cut use the same seq and surface boundaries',
  },
  SessionViewParams: {
    valid: { sessionId: 's', maxNodes: 200 },
    invalid: [{ sessionId: 's', maxNodes: 0 }, { sessionId: 's', maxNodes: 5001 }, { maxNodes: 1 }],
    note: 'a read-only view has a bounded node window and no surface or byte budget',
  },
  SessionViewNotice: {
    valid: {
      code: 'E_SESSION_VERSION_OLDER',
      issue: 'older',
      actions: ['new-session'],
      localized: { en: 'Older.', 'zh-CN': '你的会话较旧。' },
    },
    invalid: [
      { code: 'E_FORMAT_CORRUPT', issue: 'corrupt', actions: [], localized: { en: '', 'zh-CN': '' } },
      {
        code: 'E_SESSION_CORRUPT',
        issue: 'corrupt',
        actions: ['delete'],
        localized: { en: '', 'zh-CN': '' },
      },
      { code: 'E_SESSION_CORRUPT', issue: 'corrupt', actions: [], localized: { en: '' } },
    ],
    note: 'the same three codes and follow-up actions as the open refusal',
  },
  SessionViewResult: {
    valid: {
      sessionId: 's',
      readOnly: true,
      lastSeq: 0,
      timeline: { sessionId: 's', upto: 0, generation: 1, opState: null, nodes: [], turns: [] },
      history: { hasEarlier: false, startIndex: 0, totalNodes: 0 },
    },
    invalid: [
      {
        sessionId: 's',
        readOnly: false,
        lastSeq: 0,
        timeline: { sessionId: 's', upto: 0, generation: 1, opState: null, nodes: [], turns: [] },
        history: { hasEarlier: false, startIndex: 0, totalNodes: 0 },
      },
      { sessionId: 's', readOnly: true, lastSeq: 0 },
    ],
    note: 'a read result is always flagged read-only and carries one timeline plus window coordinates',
  },
  SessionProjectUIOpeningParams: {
    valid: { sessionId: 's', surface: 'tui', maxNodes: 200, maxBytes: 262_144 },
    invalid: [
      { sessionId: 's', maxNodes: 0 },
      { sessionId: 's', maxNodes: 501 },
      { sessionId: 's', maxBytes: 16_383 },
      { sessionId: 's', maxBytes: UI_PROJECTION_MAX_BYTES + 1 },
      { sessionId: 's', surface: 'ide' },
    ],
    note: 'opening request has closed surface plus bounded node and byte budgets',
  },
  UIHistoryCursor: {
    valid: 'opaque-history-cursor',
    invalid: ['', rep(2049)],
    note: 'history cursors are non-empty opaque tokens with a hard transport ceiling',
  },
  SessionProjectUIHistoryParams: {
    valid: { sessionId: 's', cursor: 'opaque-history-cursor', limit: 100, maxBytes: 262_144 },
    invalid: [
      { sessionId: 's' },
      { sessionId: 's', cursor: '' },
      { sessionId: 's', cursor: 'c', limit: 0 },
      { sessionId: 's', cursor: 'c', limit: 201 },
      { sessionId: 's', cursor: 'c', maxBytes: UI_PROJECTION_MAX_BYTES + 1 },
    ],
    note: 'history reads require an opaque cursor and clamp caller node/byte budgets',
  },
  SessionReadToolDetailParams: {
    valid: { sessionId: 's', callSeq: 3, resultSeq: 7, offset: 262_144, maxBytes: 262_144 },
    invalid: [
      { sessionId: 's', callSeq: 0 },
      { sessionId: 's', callSeq: 3, resultSeq: 0 },
      { sessionId: 's', callSeq: 3, offset: -1 },
      { sessionId: 's', callSeq: 3, maxBytes: 262_145 },
    ],
    note: 'session-scoped tool detail reads use positive event sequences and bounded byte chunks',
  },
  SessionReadToolDetailResult: {
    valid: {
      sessionId: 's',
      callSeq: 3,
      resultSeq: 7,
      offset: 0,
      totalBytes: 2,
      data: 'e30=',
      nextOffset: null,
    },
    invalid: [
      { sessionId: 's', callSeq: 3, offset: 0, totalBytes: 2, data: 'invalid!', nextOffset: null },
      { sessionId: 's', callSeq: 3, offset: 0, totalBytes: 2, data: 'e30=', nextOffset: -1 },
    ],
    note: 'base64 chunks carry bounded encoded bytes and a nullable next offset',
  },
  SessionDeliverablesParams: {
    valid: { sessionId: 's', afterSeq: 12, limit: 200 },
    invalid: [
      { sessionId: 's', afterSeq: -1 },
      { sessionId: 's', limit: 0 },
      { sessionId: 's', limit: 201 },
      { sessionId: 's', cursor: 'c' },
    ],
    note: 'deliverable source pages start after an exclusive seq and hold at most 200 items',
  },
  SessionDeliverableSource: {
    valid: {
      callSeq: 3,
      resultSeq: 5,
      toolUseId: 'call-1',
      turnId: 'turn:1',
      structured: { deliverables: [], surfaceId: 'card-1', laneId: 'main', owner: 'agnes/deliverables' },
    },
    invalid: [
      { callSeq: 0, resultSeq: 5, toolUseId: 'call-1' },
      { callSeq: 3, toolUseId: 'call-1' },
      { callSeq: 3, resultSeq: 5, toolUseId: 'call-1', name: 'present' },
    ],
    note: 'one present call, its paired result seq and the structured data recorded with it',
  },
  SessionDeliverablesResult: {
    valid: {
      sessionId: 's',
      upto: 9,
      items: [{ callSeq: 3, resultSeq: 5, toolUseId: 'call-1' }],
      nextAfterSeq: 9,
    },
    invalid: [
      { sessionId: 's', items: [] },
      { sessionId: 's', upto: 9, items: [], nextAfterSeq: -1 },
      { sessionId: 's', upto: 9, items: [{ callSeq: 3, resultSeq: 5 }] },
    ],
    note: 'a page names the seq it covers and continues only through nextAfterSeq',
  },
  SessionNavigationCardsParams: {
    valid: { sessionId: 's', afterSeq: 12, limit: 100 },
    invalid: [
      { sessionId: '' },
      { sessionId: 's', afterSeq: -1 },
      { sessionId: 's', limit: 0 },
      { sessionId: 's', limit: 101 },
      { sessionId: 's', extra: true },
    ],
    note: 'navigation card pages start after an exclusive seq and hold at most 100 items',
  },
  SessionNavigationCardsResult: {
    valid: {
      sessionId: 's',
      upto: 9,
      items: [
        {
          seq: 3,
          completedSeq: 5,
          turnId: 'turn:1',
          packageId: 'acme/board',
          source: { kind: 'tool', toolUseId: 'call-1', callSeq: 3 },
          surface: {
            id: 'card-1',
            revision: 1,
            title: 'Summary',
            placement: { inline: true, workbench: false },
            components: [
              {
                id: 'detail',
                kind: 'detail-card',
                dataKey: 'item',
                fields: [{ key: 'status', label: 'Status' }],
              },
            ],
            data: { item: { status: 'ok' } },
            actions: [],
          },
          navigation: { label: 'Open board', pageId: 'acme.board', selection: { id: '1' } },
        },
      ],
      nextAfterSeq: 9,
    },
    invalid: [
      { sessionId: 's', items: [] },
      { sessionId: 's', upto: -1, items: [] },
      { sessionId: 's', upto: 9, items: [], nextAfterSeq: -1 },
      { sessionId: 's', upto: 9, items: [{ seq: 3 }] },
    ],
    note: 'cross-file alias of navigation-card SessionNavigationCardsResult',
  },
  SlotFillView: {
    valid: { slot: 'status.line', extId: 'test/e', payload: { text: 'ok' } },
    invalid: [
      { slot: 'invented', extId: 'e', payload: null },
      { slot: 'status.line', extId: rep(129), payload: null },
      { slot: 'status.line', extId: 'e', payload: null, requestSeq: 0 },
    ],
    note: 'closed slot and ext/id/requestSeq boundaries',
  },
  UIPendingInput: {
    valid: { itemId: 'queued-1', preview: 'next prompt' },
    invalid: [
      { preview: 'next prompt' }, // missing required itemId
      { itemId: 'queued-1' }, // missing required preview
      { itemId: 'queued-1', preview: rep(2001) }, // boundary: maxLength:2000
      { itemId: 'queued-1', preview: 'next prompt', extra: true }, // additionalProperties:false
    ],
    note: 'a queued input is projected as an id plus a bounded text preview, never its content blocks',
  },
  UINode: {
    valid: {
      kind: 'compaction',
      id: 'c',
      seq: 5,
      range: [1, 4],
      summary: 'summary',
      customInstructions: 'retain facts',
    },
    invalid: [
      { kind: 'compaction', id: 'c', seq: 5, range: [1] },
      { kind: 'compaction', id: 'c', seq: 5, range: [1, 2, 3] },
      { kind: 'cost', id: 'c', seq: 1, source: 'forecast' },
    ],
    note: 'historical compaction lacks token measurements; range cardinality and source are enforced',
  },
  UsageView: {
    valid: {
      totals: { input: 10, output: 4, cacheRead: 2, cacheWrite: 0, reasoning: 1 },
      cost: { usdMicros: 12, source: 'gateway', subscription: true },
      context: { tokens: 17, window: 128000, autoCompact: true },
      model: { route: 'agnes-gateway', id: 'deepseek-v4-pro', thinking: 'high' },
    },
    invalid: [
      {
        totals: { input: 10, output: 4, cacheRead: 2, cacheWrite: 0 },
        context: { tokens: 16, window: 128000, autoCompact: true },
        model: { route: 'agnes-gateway', id: 'deepseek-v4-pro', thinking: 'high' },
      },
      {
        totals: { input: 10, output: 4, cacheRead: 2, cacheWrite: 0, reasoning: 0 },
        context: { tokens: 16, window: 0, autoCompact: true },
        model: { route: 'agnes-gateway', id: 'deepseek-v4-pro', thinking: 'high' },
      },
      {
        totals: { input: 10, output: 4, cacheRead: 2, cacheWrite: 0, reasoning: 0 },
        context: { tokens: 16, window: 128000, autoCompact: true },
        model: { route: 'Agnes-Gateway', id: 'deepseek-v4-pro', thinking: 'max' },
      },
    ],
    note: 'footer projection is a closed aggregate with token totals, context capacity and route/model selection',
  },
  UITurnCall: {
    valid: {
      id: 'effect-1',
      seq: 7,
      purpose: 'inference',
      model: 'm1',
      creditSource: 'gateway',
      tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 1 },
      credits: 1,
      billing: { usdMicros: 5, source: 'gateway', subscription: true },
    },
    invalid: [{ id: 'e', seq: 0, purpose: 'other', model: 'm', creditSource: 'gateway' }],
    note: 'one committed cost row retains measured token, credit and billing evidence',
  },
  UITurnUsage: {
    valid: {
      totals: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 1 },
      reasoningComplete: true,
      billingComplete: true,
      calls: [],
    },
    invalid: [{ totals: {}, reasoningComplete: true, billingComplete: true, calls: [] }],
    note: 'per-turn usage makes incomplete reasoning and billing explicit',
  },
  UISpan: {
    valid: {
      id: 'turn:1',
      kind: 'turn',
      name: 'Turn 1',
      status: 'completed',
      startSeq: 1,
      startedAt: '2026-09-17T00:00:00.000Z',
      children: [],
    },
    invalid: [
      {
        id: 's',
        kind: 'trace',
        name: 'x',
        status: 'completed',
        startSeq: 1,
        startedAt: '2026-09-17T00:00:00.000Z',
        children: [],
      },
      {
        id: 's',
        kind: 'turn',
        name: 'x',
        status: 'completed',
        startSeq: 1,
        startedAt: '2026-09-17T00:00:00.000Z',
      },
      {
        id: rep(129),
        kind: 'turn',
        name: 'x',
        status: 'completed',
        startSeq: 1,
        startedAt: '2026-09-17T00:00:00.000Z',
        children: [],
      },
      {
        id: 's',
        kind: 'turn',
        name: rep(257),
        status: 'completed',
        startSeq: 1,
        startedAt: '2026-09-17T00:00:00.000Z',
        children: [],
      },
    ],
    note: 'trace tree node; children required; kind closed',
  },
  ModelRetryAttempt: {
    valid: {
      attempt: 1,
      maxRetries: 5,
      delayMs: 477,
      code: 'RATE_LIMIT',
      status: 429,
      message: '{"message":"Too many requests"}',
      requestId: 'req_example',
    },
    invalid: [
      { attempt: 0, maxRetries: 5, delayMs: 477, code: 'RATE_LIMIT' },
      { attempt: 1, maxRetries: 5, delayMs: -1, code: 'TRANSPORT' },
      { attempt: 1, maxRetries: 5, delayMs: 0, code: 'RATE_LIMIT', message: rep(4001) },
    ],
    note: 'scheduled model retries are one-based with nonnegative delays and bounded diagnostics',
  },
  UITurn: {
    valid: {
      id: 'turn:1',
      turn: 1,
      startSeq: 2,
      endSeq: 9,
      startedAt: '2026-09-13T00:00:00.000Z',
      endedAt: '2026-09-13T00:00:01.000Z',
      durationMs: 1000,
      status: 'completed',
      reason: 'completed',
      nodeIds: ['u1', 'a1'],
      modelRetries: [
        {
          effectId: 'inference-1',
          seq: 4,
          retryAt: 1789257600477,
          attempts: [{ attempt: 1, maxRetries: 5, delayMs: 477, code: 'RATE_LIMIT' }],
          outcome: 'ok',
        },
      ],
      usage: {
        totals: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 1 },
        reasoningComplete: true,
        billingComplete: false,
        calls: [],
      },
      inherited: false,
      forkable: true,
    },
    invalid: [{ id: 't', turn: 0, startSeq: 1, startedAt: 'bad', status: 'done', nodeIds: [] }],
    note: 'a stable user-visible turn carries an exact fork boundary only when complete',
  },
  UIOperationState: {
    valid: null,
    invalid: [
      { turn: 1, step: 0 },
      { turn: 1, step: 0, phase: rep(33) },
      { turn: 1, step: 0, phase: 'parked', parked: { ticket: 't' } },
    ],
    note: 'nullable idle state or one complete active operation state',
  },
  UITimeline: {
    valid: { sessionId: 's', upto: 0, generation: 1, opState: null, nodes: [], turns: [] },
    invalid: [
      { sessionId: 's', upto: 0, opState: null, nodes: [] },
      { sessionId: 's', upto: 0, generation: 0, opState: null, nodes: [] },
      { sessionId: 's', upto: -1, generation: 1, opState: null, nodes: [] },
    ],
    note: 'wire generation required, empty ledger upto zero valid',
  },
  UIHistoryInfo: {
    valid: { hasEarlier: true, cursor: 'opaque-history-cursor', startIndex: 8, totalNodes: 9 },
    invalid: [
      { hasEarlier: true, startIndex: 8, totalNodes: 9 },
      { hasEarlier: false, cursor: 'ambiguous', startIndex: 0, totalNodes: 9 },
      { hasEarlier: false, startIndex: -1, totalNodes: 9 },
      { hasEarlier: false, startIndex: 0, totalNodes: 9_007_199_254_740_992 },
    ],
    note: 'global window coordinates are safe integers and continuation is present exactly when earlier history exists',
  },
  UIOpeningResult: {
    valid: {
      timeline: {
        sessionId: 's',
        upto: 9,
        generation: 2,
        opState: null,
        nodes: [{ kind: 'user', id: 'u9', seq: 9, content: [] }],
        turns: [],
      },
      history: { hasEarlier: true, cursor: 'opaque-history-cursor', startIndex: 8, totalNodes: 9 },
    },
    invalid: [
      { timeline: { sessionId: 's', upto: 0, generation: 1, opState: null, nodes: [] } },
      {
        timeline: { sessionId: 's', upto: 0, generation: 1, opState: null, nodes: [] },
        history: { hasEarlier: true, startIndex: 0, totalNodes: 0 },
      },
    ],
    note: 'opening is one bounded live timeline plus explicit earlier-history metadata',
  },
  UIHistoryPage: {
    valid: {
      sessionId: 's',
      generation: 2,
      cut: 9,
      nodes: [{ kind: 'user', id: 'u1', seq: 1, content: [] }],
      turns: [],
      hasEarlier: false,
      startIndex: 0,
      totalNodes: 9,
    },
    invalid: [
      { sessionId: 's', generation: 2, cut: 9, nodes: [], hasEarlier: true, startIndex: 1, totalNodes: 9 },
      {
        sessionId: 's',
        generation: 2,
        cut: 9,
        nodes: [],
        hasEarlier: false,
        cursor: 'ambiguous',
        startIndex: 0,
        totalNodes: 9,
      },
      { sessionId: 's', generation: 0, cut: 9, nodes: [], hasEarlier: false, startIndex: 0, totalNodes: 9 },
      { sessionId: 's', generation: 2, cut: -1, nodes: [], hasEarlier: false, startIndex: 0, totalNodes: 9 },
    ],
    note: 'history pages keep stable cut/global coordinates and an unambiguous earlier-page continuation',
  },
  UIProjectionNodeChange: {
    valid: { op: 'remove', id: 'old-node' },
    invalid: [
      { op: 'remove' },
      { op: 'upsert', index: -1, node: { kind: 'user', id: 'u', seq: 1, content: [] } },
      { op: 'move', id: 'u' },
    ],
    note: 'closed remove/upsert operations; upserts carry final non-negative positions',
  },
  UIProjectionTurnChange: {
    valid: { op: 'remove', id: 'turn:1' },
    invalid: [{ op: 'upsert', index: -1, turn: {} }],
    note: 'turn patches use the same remove/upsert discipline as node patches',
  },
  UITimelinePatch: {
    valid: {
      sessionId: 's',
      generation: 1,
      from: 7,
      upto: 9,
      totalNodes: 4,
      opState: null,
      changes: [],
      turnChanges: [],
    },
    invalid: [
      { sessionId: 's', generation: 1, from: 7, upto: 9, changes: [] },
      { sessionId: 's', generation: 0, from: 7, upto: 9, opState: null, changes: [] },
      { sessionId: 's', generation: 1, from: -1, upto: 9, opState: null, changes: [] },
    ],
    note: 'patch always carries its old/new watermarks and complete replacement metadata',
  },
  UIProjectionUpdate: {
    valid: {
      kind: 'patch',
      patch: {
        sessionId: 's',
        generation: 1,
        from: 7,
        upto: 9,
        totalNodes: 0,
        opState: null,
        changes: [],
        turnChanges: [],
      },
    },
    invalid: [
      { kind: 'patch' },
      { kind: 'replace' },
      {
        kind: 'patch',
        patch: { sessionId: 's', generation: 1, from: 7, upto: 9, opState: null, changes: [] },
        timeline: { sessionId: 's', generation: 1, upto: 9, opState: null, nodes: [] },
      },
    ],
    note: 'one response is exactly a patch or a replacement snapshot, never both',
  },
  // Same definition as the like-named $def in session-v1 (a cross-file alias), so the same samples
  // are reused — one source of truth, rather than a second hand-written set here.
  ContentBlock: SESSION_SAMPLES.ContentBlock as Sample,
  Actor: SESSION_SAMPLES.Actor as Sample,
  SurfaceOp: SESSION_SAMPLES.SurfaceOp as Sample,
  EventEnvelope: SESSION_SAMPLES.EventEnvelope as Sample,
  ExtensionEventType: SESSION_SAMPLES.ExtensionEventType as Sample,
  Cursor: {
    valid: attachOk.cursor,
    invalid: [
      { fromSeq: -1, generation: 1 }, // boundary: minimum:0
      { fromSeq: 0, generation: 0 }, // boundary: minimum:1
    ],
    note: 'valid reuses .cursor from the attach-ok fixture; invalid are hand-written boundary negatives',
  },
  AttachFilter: {
    valid: attachOk.filter,
    invalid: [
      { preview: 'no' }, // wrong type
      { chunks: false }, // additionalProperties:false: streamed text is asked for with preview
      { types: [rep(129)] }, // boundary: items.maxLength:128
      { lanes: [rep(65)] }, // boundary: items.maxLength:64
    ],
    note: 'valid reuses .filter from the attach-ok fixture; invalid are hand-written boundary negatives',
  },
  SessionAttachParams: {
    valid: { ...attachOk, workspaceReadOnAttach: true },
    invalid: [
      attachSeams,
      { ...attachOk, sessionId: rep(513) }, // boundary: maxLength:512
      ...[false, null, 'true', 1, {}, []].map((workspaceReadOnAttach) => ({
        ...attachOk,
        workspaceReadOnAttach,
      })),
      { ...attachOk, workspaceReadOnAttach: true, workspaceListBatch: true },
    ],
    note: 'the workspace-read opt-in is optional and accepts only literal true',
  },
  SessionAttachResult: {
    valid: {
      ...attachResultOk,
      workspaceReadOnAttach: {
        workspaceListBatch: true,
        workspaceReadIfChanged: true,
        workspaceChangeSummary: true,
      },
    },
    invalid: [
      { generation: 0, lastSeq: 0, resolvedProfileHash: null }, // boundary: minimum:1
      { generation: 1, lastSeq: -1, resolvedProfileHash: null }, // boundary: minimum:0
      ...[
        null,
        true,
        [],
        {},
        { workspaceListBatch: false },
        { workspaceReadIfChanged: 'true' },
        { workspaceChangeSummary: null },
        { workspaceListBatch: true, workspaceReadIfChanged: false },
        { workspaceListBatch: true, sessionReadCancellation: ['session.workspace.read'] },
        { workspaceListBatch: true, 'session.workspace.list': true },
        { workspaceReadIfChanged: true, 'session.workspace.browse': true },
        { workspaceChangeSummary: true, 'session.projectUIOpening': true },
        { workspaceChangeSummary: true, 'session.projectUIHistory': true },
        { workspaceChangeSummary: true, 'session.projectUIPatch': true },
      ].map((workspaceReadOnAttach) => ({ ...attachResultOk, workspaceReadOnAttach })),
      { ...attachResultOk, workspaceListBatch: true },
    ],
    note: 'the optional offer contains a nonempty subset of the three workspace-read flags',
  },
  SessionCompactParams: {
    valid: { sessionId: 's', commandId: 'compact-1', instructions: 'keep decisions', generation: 1 },
    invalid: [
      { sessionId: rep(513), commandId: 'compact-1' },
      { sessionId: 's', commandId: rep(129) },
      { sessionId: 's', commandId: 'compact-1', instructions: rep(4097) },
      { sessionId: 's', commandId: 'compact-1', generation: 0 },
    ],
    note: 'manual compaction is journal-bound and carries only an optional bounded instruction',
  },
  SessionSteerParams: {
    valid: steerOk,
    invalid: [
      steerActor,
      { ...steerOk, sessionId: rep(513) }, // boundary: maxLength:512
      { ...steerOk, commandId: rep(129) }, // boundary: maxLength:128
      { ...steerOk, content: [] }, // boundary: one below minItems:1
      { ...steerOk, generation: 0 }, // boundary: one below minimum:1
    ],
    note: 'Shared steer DTO remains closed; submit carries command metadata outside the payload',
  },
  SessionSendNowParams: {
    valid: { sessionId: 's', itemId: 'queued-1', commandId: 'send-now-1' },
    invalid: [
      { sessionId: 's', commandId: 'send-now-1' }, // missing required itemId
      { sessionId: 's', itemId: '', commandId: 'send-now-1' }, // boundary: one below minLength:1
      { sessionId: rep(513), itemId: 'queued-1', commandId: 'send-now-1' }, // boundary: maxLength:512
      { sessionId: 's', itemId: rep(513), commandId: 'send-now-1' }, // boundary: maxLength:512
      { sessionId: 's', itemId: 'queued-1', commandId: rep(129) }, // boundary: maxLength:128
      { sessionId: 's', itemId: 'queued-1', commandId: 'send-now-1', generation: 0 }, // boundary: minimum:1
      { sessionId: 's', itemId: 'queued-1', commandId: 'send-now-1', extra: true }, // additionalProperties:false
    ],
    note: 'send-now rides the journal-bound submit command; the schema names one queued item to run first',
  },
  SessionRemoveQueuedParams: {
    valid: { sessionId: 's', itemId: 'queued-1', commandId: 'remove-1' },
    invalid: [
      { sessionId: 's', commandId: 'remove-1' },
      { sessionId: 's', itemId: '', commandId: 'remove-1' },
      { sessionId: rep(513), itemId: 'queued-1', commandId: 'remove-1' },
      { sessionId: 's', itemId: rep(513), commandId: 'remove-1' },
      { sessionId: 's', itemId: 'queued-1', commandId: rep(129) },
      { sessionId: 's', itemId: 'queued-1', commandId: 'remove-1', generation: 0 },
      { sessionId: 's', itemId: 'queued-1', commandId: 'remove-1', extra: true },
    ],
    note: 'queue removal shares the bounded selection shape with send-now',
  },
  SessionSteerResult: {
    valid: steerResultOk,
    invalid: [{ seq: 0 }], // boundary: minimum:1
    note: 'Shared seq result DTO retains its integer boundary',
  },
  ApisListParams: {
    valid: apisListParamsOk,
    invalid: [apisListParamsExtra],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl (apis-list-params-ok / apis-list-params-extra-key)',
  },
  ApisListResult: {
    valid: apisListResultOk,
    invalid: [
      { profile: apisListResultOk.profile, families: 'not-an-array' }, // wrong type
      {
        profile: apisListResultOk.profile,
        families: [{ name: 'session', methods: [], guidance: rep(4097) }], // boundary: maxLength:4096
      },
    ],
    note: 'valid reuses the apis-list-result fixture; invalid are hand-written',
  },
  SubmitParams: {
    valid: submitParamsOk,
    invalid: [
      submitParamsBadKind,
      { ...submitParamsOk, clientId: rep(129) }, // boundary: maxLength:128
      { ...submitParamsOk, commandId: rep(129) }, // boundary: maxLength:128
      { ...submitParamsOk, generation: 0 }, // boundary: one below minimum:1
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (submit-params-ok / submit-params-bad-kind)',
  },
  CommandAckParams: {
    valid: { clientId: 'client-one', sessionId: 'agnes:local:test:cli:dm:one', commandId: 'command-one' },
    invalid: [
      { clientId: 'client-one', sessionId: 'agnes:local:test:cli:dm:one' },
      { clientId: rep(129), sessionId: 's', commandId: 'c' },
      { clientId: 'c', sessionId: rep(513), commandId: 'c' },
      { clientId: 'c', sessionId: 's', commandId: rep(129) },
    ],
    note: 'hand-written; all three identity components are required and independently bounded',
  },
  Ack: {
    valid: submitAckOk,
    invalid: [
      submitAckBad,
      { replayed: false, seq: 0 }, // boundary: minimum:1
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (submit-ack-uncertain / submit-ack-bad-status)',
  },
  CompactOutcome: {
    valid: { state: 'completed', endSeq: 9 },
    invalid: [
      { state: 'completed' },
      { state: 'failed', endSeq: 0 },
      { state: 'unknown', endSeq: 9 },
      { state: 'cancelled', endSeq: 9 },
    ],
    note: 'K01 compact acknowledgements certify only completed, failed, or unknown',
  },
  HarnessMeta: {
    valid: harnessMetaOk,
    invalid: [
      { ...harnessMetaOk, phase: 'bogus' }, // enum
      { ...harnessMetaOk, promptTurnId: rep(65) }, // boundary: maxLength:64
      { ...harnessMetaOk, lane: rep(65) }, // boundary: maxLength:64
      { ...harnessMetaOk, eventSequence: 0 }, // boundary: minimum:1
      { ...harnessMetaOk, generation: 0 }, // boundary: minimum:1
      { ...harnessMetaOk, credits: { used: 1, source: 'bogus' } }, // enum
      { ...harnessMetaOk, turnEnd: { reason: 'bogus' } }, // enum
    ],
    note:
      'HarnessMeta travels the ACP `_meta["ai.agnes.harness"]` side channel ' +
      '(getHarnessMeta/setHarnessMeta) and is not the params/result schema of any METHODS entry, so no ' +
      'fixture produces it naturally — every sample is hand-written',
  },
  Auth: {
    valid: { kind: 'local' },
    invalid: [
      { kind: 'local', extra: 'x' }, // additionalProperties:false
      { kind: 'jwt', token: rep(8193) }, // boundary: maxLength:8192
      // boundary: the signature pattern demands exactly 64 hex digits; this gives 63
      { kind: 'source-auth', timestamp: 1, signature: `v0=${rep(63)}`, nonce: rep(32) },
      // boundary: the nonce pattern demands exactly 32 hex digits; this gives 33
      { kind: 'source-auth', timestamp: 1, signature: `v0=${rep(64)}`, nonce: rep(33) },
      { kind: 'portal-identity', token: rep(8193) }, // boundary: maxLength:8192
    ],
    note: 'Auth appears only in InitializeMeta.auth, on the `_meta` side channel, so every sample is hand-written',
  },
  InitializeMeta: {
    valid: {},
    invalid: [
      { unknownKey: 1 }, // additionalProperties:false
      { clientId: rep(129) }, // boundary: maxLength:128
    ],
    note: 'same as Auth: appears only on the `_meta` side channel, so every sample is hand-written',
  },
  NewSessionMeta: {
    valid: { preset: 'standard', permission: 'default' },
    invalid: [
      { preset: 123 }, // wrong type
      { preset: rep(129) }, // boundary: maxLength:128
      { permission: rep(17) }, // boundary: maxLength:16
      { sessionKey: rep(513) }, // boundary: maxLength:512
    ],
    note: 'same as Auth: appears only on the `_meta` side channel, so every sample is hand-written',
  },
  ErrorData: {
    valid: { code: 'X', extra: 'allowed-by-e42-exemption' },
    invalid: [
      {}, // missing required code
      { code: rep(65) }, // boundary: maxLength:64
    ],
    note:
      'ErrorData is the shape of JSON-RPC error.data and is not in the METHODS params/result table, ' +
      'so the samples are hand-written. valid deliberately carries an undeclared extra key, pinning ' +
      'that the additionalProperties:true exemption really does let unknown keys through',
  },
  JsonValue: {
    valid: { a: [1, 'x', true, null, { b: 2 }] },
    invalid: [undefined, Number.NaN],
    note: "semantically identical to session-v1's JsonValue (a cross-file $ref); NaN is likewise registered in KNOWN_DIFFS",
  },
  SessionIdParams: {
    valid: detachParamsOk,
    invalid: [
      detachParamsExtra,
      { sessionId: rep(513) }, // boundary: maxLength:512
      {}, // missing required sessionId
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (session-detach-params-ok / session-detach-params-extra-key)',
  },
  SessionJob: {
    valid: {
      id: 'j',
      owner: 'human',
      ownerSessionId: 's',
      kind: 'pty',
      command: 'bash',
      cwd: '/workspace',
      status: 'running',
      code: null,
      truncated: false,
    },
    invalid: [
      {
        ...{
          id: 'j',
          owner: 'human',
          ownerSessionId: 's',
          kind: 'pty',
          command: 'bash',
          cwd: '/workspace',
          status: 'running',
          code: null,
          truncated: false,
        },
        owner: 'unknown',
      },
      {
        ...{
          id: 'j',
          owner: 'human',
          ownerSessionId: 's',
          kind: 'pty',
          command: 'bash',
          cwd: '/workspace',
          status: 'running',
          code: null,
          truncated: false,
        },
        stdout: rep(65537),
      },
      {
        ...{
          id: 'j',
          owner: 'human',
          ownerSessionId: 's',
          kind: 'pty',
          command: 'bash',
          cwd: '/workspace',
          status: 'running',
          code: null,
          truncated: false,
        },
        ownerSessionId: '',
      },
    ],
    note: 'backend job identity, status and bounded retained output',
  },
  SessionJobsReadParams: {
    valid: { sessionId: 's' },
    invalid: [{}, { sessionId: 's', jobId: '' }, { sessionId: 's', cwd: '../foreign' }],
    note: 'owner-scoped job query',
  },
  SessionJobsReadResult: {
    valid: {
      jobs: [
        {
          id: 'j',
          owner: 'human',
          ownerSessionId: 's',
          kind: 'pty',
          command: 'bash',
          cwd: '/workspace',
          status: 'running',
          code: null,
          truncated: false,
        },
      ],
      completions: [],
    },
    invalid: [
      { jobs: [], completions: [], extra: true },
      {
        jobs: Array(129).fill({
          id: 'j',
          owner: 'human',
          ownerSessionId: 's',
          kind: 'pty',
          command: 'bash',
          cwd: '/workspace',
          status: 'running',
          code: null,
          truncated: false,
        }),
        completions: [],
      },
    ],
    note: 'bounded job snapshots',
  },
  SessionJobsReadVersion: {
    valid: '0123456789abcdef'.repeat(4),
    invalid: ['', rep(63), rep(65), 'A'.repeat(64), 'g'.repeat(64), `${rep64}\n`, null, 64],
    note: 'exactly 64 lowercase hexadecimal characters',
  },
  SessionJobsReadIfChangedParams: {
    valid: { sessionId: rep(512), jobId: rep(512), ifVersion: rep64 },
    invalid: [
      { ifVersion: rep64 },
      ...['', rep(513)].map((sessionId) => ({ sessionId, ifVersion: rep64 })),
      ...['', rep(513), null].map((jobId) => ({ sessionId: 's', jobId, ifVersion: rep64 })),
      ...[rep(63), rep(65), 'A'.repeat(64), 'g'.repeat(64), null].map((ifVersion) => ({
        sessionId: 's',
        ifVersion,
      })),
      { sessionId: 's', ifVersion: rep64, extra: true },
    ],
    note: 'ordinary job read scope with an optional version',
  },
  SessionJobsReadIfChangedResult: {
    valid: { changed: true, version: rep64, snapshot: { jobs: [], completions: [] } },
    invalid: [
      { version: rep64, snapshot: { jobs: [], completions: [] } },
      { changed: 'false', version: rep64 },
      { changed: true, snapshot: { jobs: [], completions: [] } },
      { changed: true, version: rep64 },
      { changed: true, version: rep64, snapshot: { jobs: [] } },
      { changed: true, version: rep64, snapshot: { completions: [] } },
      { changed: true, version: rep64, snapshot: { jobs: [], completions: [], extra: true } },
      { changed: true, version: rep64, snapshot: { jobs: [], completions: [] }, extra: true },
      { changed: false, version: rep64, snapshot: { jobs: [], completions: [] } },
      { changed: false, version: rep64, extra: true },
      { changed: false },
      ...[rep(63), rep(65), 'A'.repeat(64), 'g'.repeat(64), null].flatMap((version) => [
        { changed: true, version, snapshot: { jobs: [], completions: [] } },
        { changed: false, version },
      ]),
    ],
    note: 'changed requires the complete ordinary snapshot; unchanged only carries the version',
  },
  SessionJobsControlParams: {
    valid: { sessionId: 's', commandId: 'c', operation: 'send', jobId: 'j', text: 'hello' },
    invalid: [
      { sessionId: 's', commandId: 'c', operation: 'send', jobId: 'j' },
      { sessionId: 's', commandId: 'c', operation: 'resize', jobId: 'j', columns: 0, rows: 30 },
      { sessionId: 's', commandId: 'c', operation: 'open', cwd: '../foreign' },
    ],
    note: 'durable terminal actions with operation-specific requirements',
  },
  SessionJobsControlResult: {
    valid: { output: { ok: true } },
    invalid: [{ output: { ok: false } }, { output: {} }],
    note: 'process or acknowledged terminal operation',
  },
  SessionUndoPreviewParams: {
    valid: { sessionId: 's', turn: 2 },
    invalid: [{}, { sessionId: 's', turn: 0 }, { sessionId: 's', extra: true }],
    note: 'optional turn; default is the latest file-changing turn',
  },
  SessionUndoFile: {
    valid: { path: 'a.ts', action: 'restore', undoable: false, reason: 'changed-since' },
    invalid: [
      { path: '', action: 'restore', undoable: true },
      { path: 'a', action: 'force', undoable: true },
    ],
    note: 'one file of an undo preview',
  },
  SessionUndoPreviewResult: {
    valid: {
      sessionId: 's',
      turn: 2,
      busy: false,
      undoable: true,
      blockedBy: 'none',
      laterTurns: [],
      shellChanges: false,
      files: [{ path: 'a.ts', action: 'restore', undoable: true }],
    },
    invalid: [
      { sessionId: 's' },
      {
        sessionId: 's',
        turn: 2,
        busy: false,
        undoable: true,
        blockedBy: 'force',
        laterTurns: [],
        shellChanges: false,
        files: [],
      },
    ],
    note: 'read-only preview',
  },
  SessionUndoParams: {
    valid: { sessionId: 's', turn: 2, commandId: 'c1' },
    invalid: [
      { sessionId: 's', turn: 2 },
      { sessionId: 's', turn: 2, commandId: 'c1', force: true },
    ],
    note: 'submit-class; no force',
  },
  SessionUndoPathReason: {
    valid: { path: 'a.ts', reason: 'changed-since' },
    invalid: [{ path: '', reason: 'x' }, { path: 'a.ts' }],
    note: 'path with a short reason',
  },
  SessionUndoResult: {
    valid: { sessionId: 's', turn: 2, seq: 9, restored: ['a.ts'], failed: [], conflicts: [] },
    invalid: [
      { sessionId: 's', turn: 2, restored: [], failed: [], conflicts: [] },
      { sessionId: 's', turn: 2, seq: 0, restored: [], failed: [], conflicts: [] },
    ],
    note: 'honest restored and failed lists',
  },
  SessionWorkspaceChangesParams: {
    valid: { sessionId: 's', path: 'src/a.ts', scope: 'session', expectedRevision: REVIEW_REVISION },
    invalid: [
      {},
      { sessionId: 's', cwd: '../outside' },
      { sessionId: 's', scope: 'all' },
      { sessionId: 's', path: '' },
      { sessionId: 's', expectedRevision: 'x'.repeat(129) },
    ],
    note: 'session-bound review parameters',
  },
  SessionWorkspaceChangeEvidence: {
    valid: REVIEW_EVIDENCE,
    invalid: [
      { ...REVIEW_EVIDENCE, callSeq: -1 },
      { ...REVIEW_EVIDENCE, tool: 'shell' },
      { ...REVIEW_EVIDENCE, enforcement: 'guessed' },
    ],
    note: 'actual confirmed tool coordinates',
  },
  SessionWorkspaceChange: {
    valid: REVIEW_CHANGE,
    invalid: [
      { ...REVIEW_CHANGE, added: -1 },
      { ...REVIEW_CHANGE, basis: 'git-guessed' },
      { ...REVIEW_CHANGE, effects: Array(101).fill(REVIEW_EVIDENCE) },
    ],
    note: 'bounded file attribution',
  },
  SessionWorkspaceChangesSelected: {
    valid: REVIEW_SELECTED,
    invalid: [
      { ...REVIEW_SELECTED, diff: 'x'.repeat(65537) },
      { ...REVIEW_SELECTED, beforeRevision: 'wrong' },
    ],
    note: 'bounded read-only diff',
  },
  SessionWorkspaceChangesResult: {
    valid: REVIEW_RESULT,
    invalid: [
      { ...REVIEW_RESULT, files: Array(51).fill(REVIEW_CHANGE) },
      { ...REVIEW_RESULT, turn: -1 },
      { ...REVIEW_RESULT, unrecorded: 'false' },
    ],
    note: 'bounded review projection and coverage',
  },
  SessionWorkspaceChangeSummaryParams: {
    valid: { sessionId: 's', mode: 'marks' },
    invalid: [
      { sessionId: 's' },
      { mode: 'marks' },
      { sessionId: '', mode: 'count' },
      { sessionId: rep(513), mode: 'count' },
      { sessionId: 's', mode: 'full' },
      { sessionId: 's', mode: 'marks', scope: 'session' },
      { sessionId: 's', mode: 'marks', path: 'src/a.ts' },
      { sessionId: 's', mode: 'marks', expectedRevision: REVIEW_REVISION },
    ],
    note: 'session-wide summary with a required closed mode',
  },
  SessionWorkspaceChangeSummaryResult: {
    valid: CHANGE_MARKS,
    invalid: [
      { ...CHANGE_MARKS, mode: 'count' },
      { mode: 'marks', count: 0, truncated: false, unrecorded: true },
      { mode: 'count', count: 0, truncated: false },
      { mode: 'count', count: -1, truncated: false, unrecorded: false },
      { ...CHANGE_MARKS, count: 51 },
      { ...CHANGE_MARKS, count: 0.5 },
      { ...CHANGE_MARKS, unrecorded: null },
      { ...CHANGE_MARKS, truncated: 'true' },
      { ...CHANGE_MARKS, selected: REVIEW_SELECTED },
      { ...CHANGE_MARKS, files: [...CHANGE_MARKS.files, CHANGE_MARK] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, path: rep(4097) }] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, kind: 'deleted' }] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, added: null }] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, removed: -1 }] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, removed: 1.5 }] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, text: 'body' }] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, diff: '+ line' }] },
      { ...CHANGE_MARKS, count: 1, files: [{ ...CHANGE_MARK, effects: [] }] },
    ],
    note: 'bounded and exclusive result variants with closed file marks',
  },
  SessionWorkspaceListParams: {
    valid: { sessionId: 's', path: 'src' },
    invalid: [
      {},
      { sessionId: '' },
      { sessionId: 's', path: rep(4097) },
      { sessionId: 's', path: 'src', extra: true },
    ],
    note: 'relative workspace listing; path is optional and bounded',
  },
  SessionWorkspaceListBatchParams: {
    valid: LIST_BATCH_PARAMS,
    invalid: [
      { ...LIST_BATCH_PARAMS, sessionId: '' },
      { ...LIST_BATCH_PARAMS, sessionId: rep(513) },
      { sessionId: 's' },
      { sessionId: 's', items: [] },
      { ...LIST_BATCH_PARAMS, items: [...LIST_BATCH_PARAMS.items, { path: 'fifth', requestId: '5' }] },
      { sessionId: 's', items: [LIST_BATCH_ROOT, LIST_BATCH_ROOT] },
      { ...LIST_BATCH_PARAMS, _meta: { 'ai.agnes.harness': { readRequestId: 'whole-batch' } } },
      ...[
        { path: '' },
        { requestId: 'root' },
        { ...LIST_BATCH_ROOT, requestId: '' },
        { ...LIST_BATCH_ROOT, requestId: rep(129) },
        { ...LIST_BATCH_ROOT, extra: true },
        ...[
          '/src',
          'C:src',
          'src\\sub',
          '.',
          '..',
          './src',
          'src/..',
          'src/./sub',
          'src//sub',
          'src/',
          '\0',
          rep(4097),
        ].map((path) => ({ ...LIST_BATCH_ROOT, path })),
      ].map((item) => ({ sessionId: 's', items: [item] })),
    ],
    note: 'one to four closed directory requests with canonical paths and bounded item IDs',
  },
  SessionWorkspaceListBatchResult: {
    valid: LIST_BATCH_RESULTS,
    invalid: [
      {},
      { items: [] },
      { items: [...LIST_BATCH_RESULTS.items, LIST_BATCH_SUCCESS] },
      { ...LIST_BATCH_RESULTS, extra: true },
      ...[
        { index: 0 },
        { result: LIST_BATCH_SUCCESS.result },
        { ...LIST_BATCH_SUCCESS, index: -1 },
        { ...LIST_BATCH_SUCCESS, index: 4 },
        { ...LIST_BATCH_SUCCESS, index: 0.5 },
        { ...LIST_BATCH_SUCCESS, error: 'WORKSPACE_PATH_INVALID' },
        { ...LIST_BATCH_SUCCESS, extra: true },
        { ...LIST_BATCH_SUCCESS, result: { ...LIST_BATCH_SUCCESS.result, extra: true } },
        { index: 0, error: 'CAPABILITY_DENIED' },
        { index: 0, error: 'WORKSPACE_PATH_DENIED', path: '' },
      ].map((item) => ({ items: [item] })),
    ],
    note: 'one to four closed and exclusive directory result variants',
  },
  SessionWorkspaceEntry: {
    valid: { name: 'a.ts', kind: 'file', git: 'modified' },
    invalid: [
      { kind: 'file' },
      { name: '', kind: 'file' },
      { name: rep(256), kind: 'file' },
      { name: 'a.ts', kind: 'link' },
      { name: 'a.ts', kind: 'file', git: 'copied' },
      { name: 'a.ts', kind: 'file', target: '../secret' },
    ],
    note: 'one directory entry; git is optional and closed',
  },
  SessionWorkspaceListResult: {
    valid: {
      revision: 'synthetic-revision',
      observedAt: '2026-10-08T00:00:00Z',
      gitStatus: 'available',
      path: '',
      truncated: false,
      entries: [{ name: 'a.ts', kind: 'file' }],
    },
    invalid: [
      { path: '', truncated: false },
      { path: rep(4097), truncated: false, entries: [] },
      { path: '', truncated: 'no', entries: [] },
      {
        path: '',
        truncated: false,
        entries: Array.from({ length: 501 }, (_, index) => ({ name: `f${index}.txt`, kind: 'file' })),
      },
    ].map((invalid) => ({
      revision: 'synthetic-revision',
      observedAt: '2026-10-08T00:00:00Z',
      gitStatus: 'available',
      ...invalid,
    })),
    note: 'listing is capped at 500 entries',
  },
  SessionWorkspaceReadParams: {
    valid: { sessionId: 's', path: 'a.ts' },
    invalid: [{ sessionId: 's' }, { sessionId: 's', path: '' }, { sessionId: 's', path: rep(4097) }],
    note: 'read requires one relative path',
  },
  SessionWorkspaceReadResult: {
    valid: {
      revision: 'synthetic-revision',
      observedAt: '2026-10-08T00:00:00Z',
      path: 'a.ts',
      size: 1,
      binary: false,
      truncated: false,
      text: 'a',
    },
    invalid: [
      { path: 'a.ts', size: 0, binary: false },
      { path: 'a.ts', size: -1, binary: false, truncated: false },
      { path: 'a.ts', size: 1, binary: false, truncated: false, text: rep(1_048_577) },
      { path: 'a.ts', size: 1, binary: false, truncated: false, outside: true },
    ].map((invalid) => ({ revision: 'synthetic-revision', observedAt: '2026-10-08T00:00:00Z', ...invalid })),
    note: 'text is omitted for binary or oversized files and is capped at 1 MiB',
  },
  SessionWorkspaceReadIfChangedParams: {
    valid: { sessionId: rep(512), path: rep(4096), revision: rep64 },
    invalid: [
      { sessionId: 's', path: 'a.ts' },
      { sessionId: 's', revision: rep64 },
      { path: 'a.ts', revision: rep64 },
      ...['', rep(513)].map((sessionId) => ({ sessionId, path: 'a.ts', revision: rep64 })),
      ...['', rep(4097)].map((path) => ({ sessionId: 's', path, revision: rep64 })),
      ...['weak', rep(63), rep(65), 'A'.repeat(64), 'g'.repeat(64), `${rep64}\n`, null].map((revision) => ({
        sessionId: 's',
        path: 'a.ts',
        revision,
      })),
      { sessionId: 's', path: 'a.ts', revision: rep64, extra: true },
    ],
    note: 'conditional reads require a lowercase SHA-256 revision and the ordinary session and path limits',
  },
  SessionWorkspaceReadIfChangedResult: {
    valid: { unchanged: true, path: 'a.ts', revision: rep64 },
    invalid: [
      { path: 'a.ts', revision: rep64 },
      { unchanged: true, path: 'a.ts' },
      { unchanged: true, revision: rep64 },
      { unchanged: false },
      { unchanged: false, file: { path: 'a.ts' } },
      ...['weak', 'A'.repeat(64), `${rep64}\n`].map((revision) => ({
        unchanged: true,
        path: 'a.ts',
        revision,
      })),
    ],
    note: 'unchanged requires a strong revision and path; changed requires an ordinary file result',
  },
  ApprovalGrantListParams: {
    valid: { sessionId: 's', toolId: 'computer_use', scope: 'cua:click:background', policyVersion: 'v1' },
    invalid: [
      { sessionId: 's', toolId: 'computer_use', scope: 'cua:click:background', policyVersion: '' },
      {
        sessionId: 's',
        toolId: 'computer_use',
        scope: 'cua:click:background',
        policyVersion: 'v1',
        actorId: 'attacker',
      },
    ],
    note: 'grant list derives actor and profile server-side; callers provide only the exact policy binding',
  },
  ApprovalGrantRecord: {
    valid: {
      grantId: 'grant-1',
      policyDigest: `sha256-${rep64}`,
      actorId: 'local',
      actorOrg: 'local',
      toolId: 'computer_use',
      scope: 'cua:click:background',
      policyVersion: 'v1',
      sourceDecisionId: 'decision-fixture',
      issuer: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
      definitionFingerprint: 'd'.repeat(64),
      policyBinding: 'e'.repeat(64),
      createdAt: '2026-09-19T00:00:00Z',
    },
    invalid: [
      {
        grantId: 'grant-1',
        policyDigest: rep64,
        actorId: 'local',
        actorOrg: 'local',
        toolId: 'computer_use',
        scope: 'cua:click:background',
        policyVersion: 'v1',
        sourceDecisionId: 'decision-fixture',
        issuer: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
        definitionFingerprint: 'd'.repeat(64),
        policyBinding: 'e'.repeat(64),
        createdAt: '2026-09-19T00:00:00Z',
      },
      {
        grantId: 'grant-1',
        policyDigest: `sha256-${rep64}`,
        actorId: 'local',
        actorOrg: 'local',
        toolId: 'computer_use',
        scope: 'cua:click:background',
        policyVersion: 'v1',
        sourceDecisionId: 'decision-fixture',
        issuer: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
        definitionFingerprint: 'd'.repeat(64),
        policyBinding: 'e'.repeat(64),
        createdAt: '2026-02-30T00:00:00Z',
      },
    ],
    note: 'public grant record preserves the durable full binding and strict timestamps',
  },
  ApprovalGrantRevokeParams: {
    valid: {
      sessionId: 's',
      toolId: 'computer_use',
      scope: 'cua:click:background',
      policyVersion: 'v1',
      grantId: 'grant-1',
    },
    invalid: [
      { sessionId: 's', toolId: 'computer_use', scope: 'cua:click:background', policyVersion: 'v1' },
      {
        sessionId: 's',
        toolId: 'computer_use',
        scope: 'cua:click:background',
        policyVersion: 'v1',
        grantId: '',
      },
    ],
    note: 'revoke adds only a bounded grant id to the server-derived list binding',
  },
  ApprovalGrantListResult: {
    valid: { grants: [] },
    invalid: [{}, { grants: [{}] }],
    note: 'grant listing is a closed array of fully bound durable records',
  },
  SessionApprovalGrant: {
    valid: {
      grantId: 'grant-1',
      lifetime: 'always',
      toolId: 'shell',
      scope: 'tool:shell:execute',
      policyVersion: 'v1',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    invalid: [
      {
        grantId: 'grant-1',
        lifetime: 'forever',
        toolId: 'shell',
        scope: 's',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      { grantId: 'grant-1', lifetime: 'session', toolId: 'shell', createdAt: '2026-01-01T00:00:00.000Z' },
      { grantId: 'grant-1', lifetime: 'session', toolId: 'shell', scope: 's', createdAt: 'yesterday' },
    ],
    note: 'a grant in force for a session names its lifetime, tool and scope',
  },
  ApprovalGrantSessionParams: {
    valid: { sessionId: 's' },
    invalid: [{}, { sessionId: '' }, { sessionId: 's', toolId: 'shell' }],
    note: 'the session alone selects its grants; no tool is named',
  },
  ApprovalGrantSessionResult: {
    valid: {
      grants: [
        {
          grantId: 'decision-1',
          lifetime: 'session',
          toolId: 'shell',
          scope: 'tool:shell:execute',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    },
    invalid: [{}, { grants: [{}] }],
    note: 'session and always grants share one closed listing',
  },
  ApprovalGrantSessionRevokeParams: {
    valid: { sessionId: 's', grantId: 'grant-1' },
    invalid: [{ sessionId: 's' }, { grantId: 'grant-1' }, { sessionId: 's', grantId: '' }],
    note: 'revoking needs only the session and the listed grant id',
  },
  Empty: {
    valid: {},
    invalid: [
      detachResultNotEmpty,
      [], // an array is not the closed object this schema describes
    ],
    note:
      'the empty object is the only value this schema admits, so the negatives are the two ways to ' +
      'leave it; the first reuses the session-detach-result-not-empty fixture',
  },
  ComputerUseLockedPackageMutationStatus: {
    valid: {
      activationReady: false,
      recoveryReady: true,
      blockers: ['trusted-directory-handle-unavailable'],
    },
    invalid: [{ activationReady: true, recoveryReady: true, blockers: ['unknown'] }],
    note: 'locked package readiness is a closed read-only status projection',
  },
  ComputerUseStatusResult: {
    valid: {
      ...(byId(methodFixtures, 'computer-use-status-result-blocked') as Json),
      lockedPackageMutations: {
        activationReady: false,
        recoveryReady: true,
        blockers: ['trusted-directory-handle-unavailable'],
      },
    },
    invalid: [
      byId(methodFixtures, 'computer-use-status-result-running'),
      {
        schemaVersion: 1,
        status: 'blocked',
        admission: { state: 'blocked', reason: 'p0-evidence-incomplete' },
        runtime: { state: 'not-started', startAttempted: false },
        blockers: ['release-provenance-incomplete'],
        platform: 'darwin',
      },
      {
        schemaVersion: 1,
        status: 'blocked',
        admission: { state: 'blocked', reason: 'p0-evidence-incomplete' },
        runtime: { state: 'not-started', startAttempted: false },
        blockers: ['release-provenance-incomplete'],
        lockedPackageMutations: {
          activationReady: false,
          recoveryReady: true,
          blockers: ['untrusted-pathname-admitted'],
        },
      },
    ],
    note: 'closed P0-blocked status; fixtures pin that no driver or platform probe state is admitted',
  },
  ComputerUsePermissionsStatusResult: {
    valid: byId(methodFixtures, 'computer-use-permissions-result-blocked'),
    invalid: [
      {
        schemaVersion: 1,
        status: 'unavailable',
        admission: { state: 'blocked', reason: 'p0-evidence-incomplete' },
        probe: { state: 'ready', reason: 'production-driver-admission-disabled' },
      },
      {
        schemaVersion: 1,
        status: 'granted',
        admission: { state: 'ready', reason: 'macos-verified-driver' },
        probe: {
          state: 'passed',
          reason: 'macos-tcc-permissions-granted',
          accessibility: true,
          screenRecording: false,
        },
      },
      {
        schemaVersion: 1,
        status: 'required',
        admission: { state: 'ready', reason: 'macos-verified-driver' },
        probe: {
          state: 'passed',
          reason: 'macos-tcc-permissions-missing',
          accessibility: true,
          screenRecording: true,
        },
      },
    ],
    note: 'permission states fail closed and cannot contradict their macOS grant booleans',
  },
  ComputerUseDoctorParams: {
    valid: byId(methodFixtures, 'computer-use-doctor-params'),
    invalid: [byId(methodFixtures, 'computer-use-doctor-params-secret'), { include: [] }],
    note: 'bounded check selectors reject values that could carry option-attached credentials',
  },
  ComputerUseDoctorResult: {
    valid: {
      ...(byId(methodFixtures, 'computer-use-doctor-result-blocked') as Json),
      lockedPackageMutations: {
        activationReady: false,
        recoveryReady: true,
        blockers: ['trusted-directory-handle-unavailable'],
      },
    },
    invalid: [
      {
        schemaVersion: 1,
        status: 'blocked',
        admission: { state: 'blocked', reason: 'p0-evidence-incomplete' },
        checks: { state: 'pass', reason: 'production-driver-admission-disabled' },
      },
      {
        schemaVersion: 1,
        status: 'blocked',
        admission: { state: 'blocked', reason: 'p0-evidence-incomplete' },
        checks: { state: 'not-run', reason: 'production-driver-admission-disabled' },
        lockedPackageMutations: {
          activationReady: false,
          recoveryReady: true,
          blockers: ['trusted-directory-handle-unavailable'],
          mutationEnabled: true,
        },
      },
    ],
    note: 'P0-blocked doctor reports checks not-run rather than fixture or platform evidence',
  },
  ComputerUseOperationStartParams: {
    valid: { kind: 'update' },
    invalid: [{ kind: 'repair' }, { kind: 'install', force: true }],
    note: 'operation kinds are closed and cannot carry unreviewed force flags',
  },
  ComputerUseOperationStatusParams: {
    valid: { operationId: 'cu-123' },
    invalid: [{ operationId: '../bad' }],
    note: 'status accepts an optional opaque operation id only',
  },
  ComputerUseOperationIdParams: {
    valid: { operationId: 'cu-123' },
    invalid: [{}, { operationId: 'op-123' }],
    note: 'cancellation requires a namespaced operation id',
  },
  ComputerUseOperationResult: {
    valid: {
      schemaVersion: 1,
      status: 'found',
      operationId: 'cu-123',
      kind: 'update',
      state: 'running',
      phase: 'installing',
      startedAtMs: 1,
      updatedAtMs: 2,
    },
    invalid: [{ schemaVersion: 1, status: 'not-found', operationId: 'cu-123' }],
    note: 'operation results expose bounded progress without local errors or paths',
  },
  AuthClaimParams: {
    valid: authClaimOnce,
    invalid: [
      authClaimMixed,
      { kind: rep(65), value: 'u1' }, // boundary: maxLength:64
      { kind: 'send', value: rep(513) }, // boundary: maxLength:512
      { kind: 'send', value: 'u1', expiresAtMs: -1 }, // boundary: one below minimum:0
      { kind: 'send', value: 'u1', limit: 0, windowMs: 1000 }, // boundary: one below minimum:1
      { kind: 'send', value: 'u1', limit: 2, windowMs: 0 }, // boundary: one below minimum:1
      { value: 'u1' }, // neither branch is satisfied without kind
    ],
    note:
      'valid and the first invalid reuse fixtures/methods/i1.jsonl (auth-claim-params-once / ' +
      'auth-claim-params-mixed-shapes). The valid here is the once-only branch; the windowed branch ' +
      'is the valid sample of the METHODS entry below, so both branches are accepted somewhere',
  },
  AuthClaimResult: {
    valid: authClaimResultOk,
    invalid: [
      authClaimResultMissing,
      { granted: true, slot: -1 }, // boundary: one below minimum:0
      { granted: 'yes' }, // wrong type
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (auth-claim-result-ok / auth-claim-result-missing-granted)',
  },
  SessionEventParams: {
    valid: sessionEventOk,
    invalid: [
      sessionEventNoActor,
      { ...sessionEventOk, sessionId: rep(513) }, // boundary: maxLength:512
      { sessionId: 's1' }, // missing required event
      { ...sessionEventOk, _meta: {} }, // _meta declares ai.agnes.harness required
      // through the HarnessMeta $ref: an enum the side channel does not offer
      { ...sessionEventOk, _meta: { 'ai.agnes.harness': { ...harnessMetaOk, phase: 'bogus' } } },
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (session-event-params-ok / session-event-params-row-missing-actor)',
  },
  SessionLoadingParams: {
    note: 'bounded verification and replay progress',
    valid: { sessionId: 's', phase: 'verifying', verifiedSeq: 5, lastSeq: 10 },
    invalid: [
      { sessionId: 's', phase: 'ready', verifiedSeq: 5, lastSeq: 10 },
      { sessionId: 's', phase: 'verifying', verifiedSeq: -1, lastSeq: 10 },
    ],
  },
  SessionPreviewParams: {
    valid: { sessionId: 's1', lane: 'main', effectId: 'e1', stream: 'text', offset: 0, delta: 'hi' },
    invalid: [
      { sessionId: 's1', lane: 'main', effectId: 'e1', stream: 'text', offset: -1, delta: 'hi' }, // boundary: minimum:0
      { sessionId: 's1', lane: 'main', effectId: 'e1', stream: 'audio', offset: 0, delta: 'hi' }, // enum
      { sessionId: 's1', lane: '', effectId: 'e1', stream: 'text', offset: 0, delta: 'hi' }, // boundary: minLength:1
      { sessionId: 's1', lane: 'main', effectId: 'e1', stream: 'text', offset: 0 }, // missing required delta
      { sessionId: 's1', lane: 'main', effectId: 'e1', stream: 'text', offset: 0, delta: 'hi', seq: 1 }, // additionalProperties:false
    ],
    note: 'hand-written; a preview carries no seq because it is never a ledger row',
  },
  DaemonNotice: {
    valid: daemonNoticeOk,
    invalid: [
      daemonNoticeBadKind,
      { ...daemonNoticeOk, sessionId: rep(513) }, // boundary: maxLength:512
      { kind: 'resumed', at: '2026-09-07T00:00:00Z' }, // missing required detail
      { kind: 'resumed', detail: {} }, // missing required at
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (daemon-notice-params-ok / daemon-notice-params-unknown-kind)',
  },
  // The four methods daemon's Task 10 needed and could not reach: session.fork/list/setPreset/
  // setModel had no entry anywhere in METHODS until now. Hand-written samples, same as
  // SessionProjectUIParams above — no fixture file is consulted for these four either.
  SlotName: {
    valid: 'primary',
    invalid: ['primary2', 'PRIMARY', ''],
    note: "model.json's closed seven-value SlotName enum, reused rather than retyped a second time",
  },
  SessionForkParams: {
    valid: { sessionId: 's', at: 12, additionalDirectories: ['/a'] },
    invalid: [
      { sessionId: 's' }, // missing required at
      { sessionId: 's', at: 0 }, // boundary: one below minimum:1
      { sessionId: 's', at: 12, childKey: rep(513) }, // boundary: maxLength:512
      {
        sessionId: 's',
        at: 12,
        additionalDirectories: rep(9)
          .split('')
          .map(() => '/a'),
      }, // boundary: maxItems:8
      { sessionId: 's', at: 12, additionalDirectories: [''] }, // boundary: item minLength:1
    ],
    note: 'fork params: sessionId + the seq to fork from, with an optional childKey and extra directories',
  },
  SessionBtwParams: {
    valid: { sessionId: 's', question: 'what did we decide?' },
    invalid: [
      { sessionId: 's' }, // missing required question
      { sessionId: 's', question: '' }, // boundary: one below minLength:1
      { sessionId: 's', question: rep(4001) }, // boundary: one above maxLength:4000
    ],
    note: 'side question params: sessionId + a bounded question',
  },
  SessionBtwResult: {
    valid: { text: 'a', model: 'm', credits: 0.1 },
    invalid: [
      { text: 'a' }, // missing required model
      { text: 'a', model: 'm', credits: -1 }, // boundary: one below minimum:0
    ],
    note: 'side answer: text, the model that wrote it and the optional credits it cost',
  },
  SessionRefineParams: {
    valid: { sessionId: 's', focus: 'flaky tests', saveTo: 'workspace' },
    invalid: [
      { focus: 'x' }, // missing required sessionId
      { sessionId: 's', focus: '' }, // boundary: one below minLength:1
      { sessionId: 's', focus: rep(513) }, // boundary: one above maxLength:512
      { sessionId: 's', target: 'workspace' }, // additionalProperties:false
      { sessionId: 's', saveTo: 'global' }, // outside the closed set of save targets
    ],
    note: 'manual refinement request: sessionId, an optional focus and an optional workspace save',
  },
  SessionRefineResult: {
    valid: { runId: '01J6ZM2Q3R4S5T6V7W8X9Y0Z01' },
    invalid: [
      {}, // missing required runId
      { runId: '' }, // boundary: one below minLength:1
      { runId: 'r', state: 'queued' }, // additionalProperties:false
    ],
    note: 'manual refinement request result: the queued run',
  },
  SessionRefineSaveParams: {
    valid: { sessionId: 's', kind: 'memory', id: 'build-rules' },
    invalid: [
      { kind: 'memory', id: 'x' }, // missing required sessionId
      { sessionId: 's', id: 'x' }, // missing required kind
      { sessionId: 's', kind: 'memory' }, // missing required id
      { sessionId: 's', kind: 'workflow', id: 'x' }, // outside the closed enum
      { sessionId: 's', kind: 'memory', id: '' }, // boundary: one below minLength:1
      { sessionId: 's', kind: 'memory', id: rep(129) }, // boundary: one above maxLength:128
      { sessionId: 's', kind: 'memory', id: 'x', initiator: 'auto' }, // additionalProperties:false
      { sessionId: 's', kind: 'memory', id: 'x', target: 'workspace' }, // only user memory is a named target
    ],
    note: "the owner's save of one entry to the workspace: sessionId, the entry kind and id",
  },
  RefinementSaveReceipt: {
    valid: {
      receiptId: 'rc-1',
      commandId: 'auto:memory/build:h',
      initiator: 'auto',
      source: {
        sessionKey: 'k',
        kind: 'memory',
        entryId: 'build',
        contentHash: 'h',
        runId: 'run-1',
        initiator: 'auto',
      },
      outcome: 'refused',
      reason: 'user-revoked',
      steps: [
        { step: 'switch', verdict: 'pass' },
        { step: 'revocation', verdict: 'fail' },
      ],
      at: 1,
    },
    invalid: [
      { receiptId: 'rc-1' }, // missing required fields
      {
        receiptId: 'rc-1',
        commandId: 'c',
        initiator: 'owner',
        source: { sessionKey: 'k', kind: 'memory', entryId: 'e', contentHash: 'h', initiator: 'user' },
        outcome: 'saved',
        steps: [],
        at: 1,
      }, // initiator outside the closed enum
      {
        receiptId: 'rc-1',
        commandId: 'c',
        initiator: 'user',
        source: {
          sessionKey: 'k',
          kind: 'memory',
          entryId: 'e',
          contentHash: 'h',
          initiator: 'user',
          title: 't',
        },
        outcome: 'saved',
        steps: [],
        at: 1,
      }, // additionalProperties:false on the source: no text rides along
      {
        receiptId: 'rc-1',
        commandId: 'c',
        initiator: 'user',
        source: { sessionKey: 'k', kind: 'memory', entryId: 'e', contentHash: 'h', initiator: 'user' },
        outcome: 'refused',
        reason: '',
        steps: [],
        at: 1,
      }, // boundary: an empty reason, one below minLength:1
    ],
    note: 'save receipt: who asked, the source entry by hash, the outcome and each step of the fixed order',
  },
  SessionRefineSaveResult: {
    // The reason is open: one this client does not know yet (here `approval-expired`) still validates.
    valid: {
      receipt: {
        receiptId: 'rc-1',
        commandId: 'cmd-1',
        initiator: 'user',
        source: {
          sessionKey: 'k',
          kind: 'memory',
          entryId: 'build-rules',
          contentHash: 'h',
          initiator: 'user',
        },
        outcome: 'refused',
        reason: 'approval-expired',
        steps: [{ step: 'switch', verdict: 'pass' }],
        target: { kind: 'memory-paragraph', paragraphId: 'r0123456789', fileHash: 'f' },
        at: 1,
      },
    },
    invalid: [
      {}, // missing required receipt
      { receipt: { receiptId: 'rc-1' } }, // receipt missing required fields
      {
        receipt: {
          receiptId: 'rc-1',
          commandId: 'cmd-1',
          initiator: 'user',
          source: { sessionKey: 'k', kind: 'memory', entryId: 'e', contentHash: 'h', initiator: 'user' },
          outcome: 'saved',
          steps: [],
          at: 1,
          content: 'entry text',
        },
      }, // additionalProperties:false: a receipt never carries text
      {
        receipt: {
          receiptId: 'rc-1',
          commandId: 'cmd-1',
          initiator: 'user',
          source: { sessionKey: 'k', kind: 'memory', entryId: 'e', contentHash: 'h', initiator: 'user' },
          outcome: 'refused',
          reason: 7,
          steps: [],
          at: 1,
        },
      }, // reason is a string
    ],
    note: 'save result: the receipt, structure and hashes only',
  },
  SessionRefineRollbackParams: {
    valid: { sessionId: 's', appliedSeq: 42 },
    invalid: [
      { appliedSeq: 42 }, // missing required sessionId
      { sessionId: 's' }, // missing required appliedSeq
      { sessionId: 's', appliedSeq: 0 }, // boundary: one below minimum:1
      { sessionId: 's', appliedSeq: 1.5 }, // not an integer
      { sessionId: 's', appliedSeq: 42, runId: 'r' }, // additionalProperties:false
    ],
    note: 'withdrawal of an applied refinement: sessionId and the applied seq',
  },
  SessionRefineRollbackResult: {
    valid: { seq: 57 },
    invalid: [
      {}, // missing required seq
      { seq: 0 }, // boundary: one below minimum:1
      { seq: 57, outcome: 'applied' }, // additionalProperties:false
    ],
    note: 'withdrawal result: the row that records it',
  },
  RefinementCredentialRef: {
    valid: 'secret://generic/review-service',
    invalid: [
      'secret://generic/',
      'secret://generic/.review',
      'secret://chat/review',
      'secret://generic/a/b',
      `secret://generic/${'a'.repeat(129)}`,
    ],
    note: 'refinement service keys must refer to a generic credential by name',
  },
  RefinementModelId: {
    valid: 'company/review-v2',
    invalid: ['', 'two models', 'with\nnewline', 'bad\u0085id', 'bad\u2000id', rep(257), '🙂'.repeat(257)],
    note: 'review model IDs disallow whitespace, control characters and IDs over 256 characters',
  },
  RefinementModelOption: {
    valid: REFINEMENT_MODEL,
    invalid: [
      { ...REFINEMENT_MODEL, contextWindow: 0 },
      { ...REFINEMENT_MODEL, maxTokens: 1.5 },
      { ...REFINEMENT_MODEL, name: '' },
      { ...REFINEMENT_MODEL, apiKey: 'fixture' },
    ],
    note: 'review model options carry only an ID, display name and token limits',
  },
  RefinementModelsResult: {
    valid: { models: [REFINEMENT_MODEL] },
    invalid: [{}, { models: [{ id: 'review' }] }, { models: [], credentials: [] }],
    note: 'the private model catalogue can be empty',
  },
  RefinementBaseUrl: {
    valid: 'https://review.example/v1',
    invalid: [
      'https://',
      'ftp://review.example/v1',
      'https://review.example/v1?query',
      'https://review.example/v1#fragment',
      'https://review.example/contains space',
      'https://review.example/contains\u0085control',
      'https://review.example/contains\u2003separator',
      `https://${rep(251)}`,
    ],
    note: 'the gateway address has a bounded URL shape while the allowlist is runtime-owned',
  },
  RefinementSettings: {
    valid: REFINEMENT_SETTINGS,
    invalid: [
      { enabled: true, mode: 'auto' }, // enabled without either binding
      { enabled: true, mode: 'auto', credentialRef: REFINEMENT_SETTINGS.credentialRef },
      { enabled: true, mode: 'auto', model: REFINEMENT_SETTINGS.model },
      { ...REFINEMENT_SETTINGS, model: '' },
      { ...REFINEMENT_SETTINGS, credentialRef: 'secret://chat/model' },
      { ...REFINEMENT_SETTINGS, baseUrl: 'review.example' },
      { enabled: true }, // missing required mode
      { mode: 'auto' }, // missing required enabled
      { ...REFINEMENT_SETTINGS, enabled: 'yes' }, // wrong type
      { ...REFINEMENT_SETTINGS, mode: 'always' }, // outside the closed enum
      { ...REFINEMENT_SETTINGS, extra: true }, // additionalProperties:false
    ],
    note: 'refinement settings: the on/off switch and whether planning is manual or automatic',
  },
  RefinementSettingsSnapshot: {
    valid: {
      revision: rep64,
      settings: { ...REFINEMENT_SETTINGS, baseUrl: 'https://review.example/v1' },
      endpoints: ['https://review.example/v1'],
    },
    invalid: [
      { settings: REFINEMENT_SETTINGS }, // missing required revision
      { revision: rep64, settings: REFINEMENT_SETTINGS, credentialMissing: false },
      { revision: rep64, settings: REFINEMENT_SETTINGS, endpoints: [] },
      {
        revision: rep64,
        settings: REFINEMENT_SETTINGS,
        endpoints: ['https://api.example', 'https://api.example'],
      },
      { revision: 'A'.repeat(64), settings: REFINEMENT_SETTINGS }, // pattern: lowercase hex only
      { revision: 'a'.repeat(63), settings: REFINEMENT_SETTINGS }, // pattern: one short of 64
    ],
    note: 'refinement settings snapshot: sha256-hex revision plus the settings',
  },
  RefinementSettingsSaveParams: {
    valid: { expectedRevision: rep64, settings: REFINEMENT_SETTINGS },
    invalid: [
      { settings: REFINEMENT_SETTINGS }, // missing required expectedRevision
      { expectedRevision: rep64 }, // missing required settings
      { expectedRevision: 'g'.repeat(64), settings: REFINEMENT_SETTINGS }, // pattern: not hex
    ],
    note: 'refinement settings save: compare-and-swap on the revision of the snapshot the editor read',
  },
  RefinementSettingsSaveResult: {
    valid: { revision: rep64 },
    invalid: [
      {}, // missing required revision
      { revision: 'a'.repeat(63) }, // pattern: one short of 64
      { revision: rep64, extra: true }, // additionalProperties:false
    ],
    note: 'refinement settings save result: the new revision',
  },
  RefinementSkillsParams: {
    valid: { cwd: '/w', action: 'rollback', name: 'lint-fixer', toRevision: rep64 },
    invalid: [
      {}, // missing required cwd
      { cwd: '' }, // boundary: one below minLength:1
      { cwd: '/w', action: 'install' }, // outside the closed enum
      { cwd: '/w', name: 'Lint' }, // pattern: upper case is not a saved skill name
      { cwd: '/w', toRevision: 'a'.repeat(63) }, // pattern: one short of 64
      { cwd: '/w', workspaceId: rep64 }, // additionalProperties:false
    ],
    note: "the owner's list, uninstall or rollback of the skills refinement saved in a workspace",
  },
  RefinementSavedSkill: {
    valid: {
      name: 'lint-fixer',
      resourceId: 'skill/workspace/workspace-agnes/x',
      revision: rep64,
      state: 'review-disabled',
      reviewAfter: 1,
      initiator: 'auto',
      previous: [rep64],
    },
    invalid: [
      {
        name: 'lint-fixer',
        resourceId: 'r',
        revision: rep64,
        state: 'active',
        reviewAfter: 1,
        initiator: 'auto',
      }, // missing required previous
      {
        name: 'lint-fixer',
        resourceId: 'r',
        revision: rep64,
        state: 'uninstalled',
        reviewAfter: 1,
        initiator: 'auto',
        previous: [],
      }, // outside the closed enum
      {
        name: 'lint-fixer',
        resourceId: 'r',
        revision: rep64,
        state: 'active',
        reviewAfter: -1,
        initiator: 'auto',
        previous: [],
      }, // boundary: one below minimum:0
    ],
    note: 'a skill refinement installed: its state, review date, who asked and the revisions it can go back to',
  },
  RefinementSkillDraft: {
    valid: { id: rep(32), name: 'lint-fixer', reason: 'changed-since', diff: '--- a\n+++ b\n', at: 1 },
    invalid: [
      { name: 'lint-fixer', reason: 'changed-since', diff: '', at: 1 }, // missing required id
      { id: rep(32), name: 'lint-fixer', reason: '', diff: '', at: 1 }, // boundary: one below minLength:1
      { id: rep(64), name: 'lint-fixer', reason: 'x', diff: '', at: 1 }, // pattern: a draft id is 32 hex digits
      { id: rep(32), name: 'lint-fixer', reason: 'x', diff: '', at: 1, proposed: 'y' }, // additionalProperties:false
    ],
    note: 'a change kept for a person: the skill, why, and a whole-file diff',
  },
  RefinementSkillsResult: {
    valid: { skills: [], drafts: [] },
    invalid: [
      { skills: [] }, // missing required drafts
      { skills: [], drafts: [], more: true }, // additionalProperties:false
    ],
    note: 'the saved skills of a workspace and the drafts kept for a person',
  },
  VoiceSettings: {
    valid: VOICE_SETTINGS,
    invalid: [
      { ...VOICE_SETTINGS, account: undefined }, // missing required account
      { ...VOICE_SETTINGS, account: rep(65) }, // boundary: one above maxLength:64
      { ...VOICE_SETTINGS, extra: true }, // additionalProperties:false
      { ...VOICE_SETTINGS, input: { ...VOICE_SETTINGS.input, maxSeconds: 4 } }, // boundary: one below minimum:5
      { ...VOICE_SETTINGS, input: { ...VOICE_SETTINGS.input, maxSeconds: 121 } }, // boundary: one above maximum:120
      { ...VOICE_SETTINGS, input: { ...VOICE_SETTINGS.input, maxSeconds: 5.5 } }, // integer only
      { ...VOICE_SETTINGS, input: { ...VOICE_SETTINGS.input, language: 'en_US' } }, // pattern: BCP 47 tag
      { ...VOICE_SETTINGS, input: { ...VOICE_SETTINGS.input, language: 'a'.repeat(17) } }, // boundary: maxLength:16
      { ...VOICE_SETTINGS, input: { ...VOICE_SETTINGS.input, language: 'de-ab-cd-ef-gh' } }, // boundary: four subtags, one above {0,3}
      { ...VOICE_SETTINGS, reading: { ...VOICE_SETTINGS.reading, speed: 0.2 } }, // boundary: below minimum:0.25
      { ...VOICE_SETTINGS, reading: { ...VOICE_SETTINGS.reading, speed: 4.1 } }, // boundary: above maximum:4
      { ...VOICE_SETTINGS, reading: { ...VOICE_SETTINGS.reading, voice: rep(129) } }, // boundary: maxLength:128
      { ...VOICE_SETTINGS, conversation: { pauseSeconds: 0.4 } }, // boundary: below minimum:0.5
      { ...VOICE_SETTINGS, conversation: { pauseSeconds: 5.1 } }, // boundary: above maximum:5
      { ...VOICE_SETTINGS, conversation: { pauseSeconds: 1, extra: 1 } }, // nested additionalProperties:false
    ],
    note: 'voice settings: account route, dictation, reading and conversation options, each range-bounded',
  },
  VoiceSettingsSnapshot: {
    valid: { revision: rep64, settings: VOICE_SETTINGS },
    invalid: [
      { settings: VOICE_SETTINGS }, // missing required revision
      { revision: 'A'.repeat(64), settings: VOICE_SETTINGS }, // pattern: lowercase hex only
      { revision: 'a'.repeat(63), settings: VOICE_SETTINGS }, // pattern: one short of 64
    ],
    note: 'voice settings snapshot: sha256-hex revision plus the settings',
  },
  VoiceSettingsSaveParams: {
    valid: { expectedRevision: rep64, settings: VOICE_SETTINGS },
    invalid: [
      { settings: VOICE_SETTINGS }, // missing required expectedRevision
      { expectedRevision: rep64 }, // missing required settings
      { expectedRevision: 'g'.repeat(64), settings: VOICE_SETTINGS }, // pattern: not hex
    ],
    note: 'voice settings save: compare-and-swap on the revision of the snapshot the editor read',
  },
  VoiceFeatureState: {
    valid: 'no-model',
    invalid: ['off', '', 1], // outside the closed enum
    note: 'voice feature state: one closed enum shared by dictation and reading',
  },
  VoiceStatusResult: {
    valid: {
      transcribe: 'available',
      speech: 'no-model',
      account: { route: 'account-a', label: 'A' },
      settings: VOICE_SETTINGS,
    },
    invalid: [
      { transcribe: 'available', speech: 'available' }, // missing required settings
      { transcribe: 'off', speech: 'available', settings: VOICE_SETTINGS }, // enum
      { transcribe: 'available', speech: 'available', reason: 'no-model', settings: VOICE_SETTINGS }, // reason enum
      {
        transcribe: 'available',
        speech: 'available',
        account: { route: '', label: 'A' },
        settings: VOICE_SETTINGS,
      }, // boundary: route minLength:1
      {
        transcribe: 'available',
        speech: 'available',
        account: { route: rep(65), label: 'A' },
        settings: VOICE_SETTINGS,
      }, // boundary: route maxLength:64
      {
        transcribe: 'available',
        speech: 'available',
        account: { route: 'r', label: rep(129) },
        settings: VOICE_SETTINGS,
      }, // boundary: label maxLength:128
    ],
    note: 'voice status: per-feature state, the chosen account when there is one, and the settings',
  },
  SessionVoiceTranscribeParams: {
    valid: { sessionId: 's', audio: 'A'.repeat(64), language: 'de-ab-cd-ef' }, // boundary: three subtags, the {0,3} cap
    invalid: [
      { sessionId: 's' }, // missing required audio
      { sessionId: 's', audio: 'A'.repeat(63) }, // boundary: one below minLength:64
      { sessionId: 's', audio: 'A'.repeat(900001) }, // boundary: one above maxLength:900000
      { sessionId: 's', audio: `${'A'.repeat(64)}!` }, // pattern: base64 alphabet only
      { sessionId: 's', audio: 'A'.repeat(64), language: 'zh_CN' }, // pattern: BCP 47 tag
      { sessionId: 's', audio: 'A'.repeat(64), language: 'de-ab-cd-ef-gh' }, // boundary: four subtags, one above {0,3}
    ],
    note: 'dictation params: session and a base64 WAV of at most 20 s, with an optional language',
  },
  SessionVoiceTranscribeResult: {
    valid: { text: 'hello' },
    invalid: [
      {}, // missing required text
      { text: 'a'.repeat(16385) }, // boundary: one above maxLength:16384
    ],
    note: 'dictation result: the recognised text',
  },
  SessionVoiceSpeakParams: {
    valid: { sessionId: 's', text: 'hi', voice: 'alloy', speed: 1.5 },
    invalid: [
      { sessionId: 's' }, // missing required text
      { sessionId: 's', text: '' }, // boundary: one below minLength:1
      { sessionId: 's', text: rep(121) }, // boundary: one above maxLength:120
      { sessionId: 's', text: 'hi', speed: 0.2 }, // boundary: below minimum:0.25
      { sessionId: 's', text: 'hi', speed: 4.5 }, // boundary: above maximum:4
      { sessionId: 's', text: 'hi', voice: rep(129) }, // boundary: one above maxLength:128
    ],
    note: 'read-aloud params: session and at most 120 characters, with an optional voice and speed',
  },
  SessionVoiceSpeakResult: {
    valid: { audio: 'AAAA', mimeType: 'audio/mpeg' },
    invalid: [
      { audio: 'AAAA' }, // missing required mimeType
      { audio: '', mimeType: 'audio/mpeg' }, // boundary: one below minLength:1
      { audio: 'A'.repeat(1024001), mimeType: 'audio/mpeg' }, // boundary: one above maxLength:1024000
      { audio: 'AAAA', mimeType: 'audio/wav' }, // const
      { audio: 'AA*A', mimeType: 'audio/mpeg' }, // pattern: base64 alphabet only
    ],
    note: 'read-aloud result: base64 mp3 and its fixed mime type',
  },
  MediaKind: {
    valid: 'image',
    invalid: ['audio', ''],
    note: 'media generation kind enum',
  },
  MediaWire: {
    valid: 'openrouter-images',
    invalid: ['unknown'],
    note: 'media wire protocol enum',
  },
  MediaCandidateSource: {
    valid: 'existing-auto',
    invalid: ['other'],
    note: 'media candidate origin enum',
  },
  MediaCandidate: {
    valid: {
      route: 'account-or',
      model: 'google/gemini-2.5-flash-image',
      label: 'Gemini Image',
      accountId: 'or',
      accountLabel: 'OpenRouter',
      source: 'existing-auto',
      mediaKind: 'image',
      wire: 'openrouter-images',
      supportsReferenceImage: true,
    },
    invalid: [{ route: 'r' }],
    note: 'resolved media candidate entry',
  },
  MediaSlotSelection: {
    valid: { route: 'account-or', model: 'google/gemini-2.5-flash-image', automatic: true },
    invalid: [{ route: '' }],
    note: 'selected default media slot target',
  },
  MediaCatalogResult: {
    valid: { candidates: [], imageReason: 'unconfigured' },
    invalid: [{}],
    note: 'media catalog response',
  },
  MediaReferenceImage: {
    valid: { data: 'AAAA', mimeType: 'image/png' },
    invalid: [{ data: '', mimeType: 'image/gif' }],
    note: 'reference image for image-to-image',
  },
  WorkspaceEntry: {
    valid: {
      path: '/workspace/project',
      name: 'project',
      lastUsedAt: '2026-09-13T00:00:00.000Z',
      sessionCount: 2,
      available: true,
      kind: 'chats',
      managedRole: 'current',
    },
    invalid: [
      {
        path: '/project',
        name: 'project',
        lastUsedAt: null,
        sessionCount: 0,
        available: true,
        managedRole: 'legacy',
      },
      { path: '', name: 'project', lastUsedAt: null, sessionCount: 0, available: true },
      {
        path: '/workspace/project',
        name: 'project',
        lastUsedAt: null,
        sessionCount: 0,
        available: true,
        kind: 'repo',
      },
      {
        path: '/workspace/project',
        name: 'project',
        lastUsedAt: null,
        sessionCount: 0,
        available: true,
        workspaceId: 'not-hex',
      },
    ],
    note: 'workspace rows expose canonical path availability and backend session counts',
  },
  WorkspaceListParams: {
    valid: {},
    invalid: [{ extra: true }],
    note: 'workspace list has no caller-controlled filter',
  },
  WorkspaceListResult: {
    valid: { items: [] },
    invalid: [{}],
    note: 'workspace list always returns an item array',
  },
  WorkspaceRevealParams: {
    valid: { path: '/workspace/project' },
    invalid: [{}, { path: '' }, { workspaceId: 'invalid' }, { path: '/a', workspaceId: 'a'.repeat(64) }],
    note: 'workspace reveal accepts exactly one bounded path or registry id',
  },
  WorkspaceRevealResult: {
    valid: { opened: true },
    invalid: [{ opened: false }],
    note: 'workspace reveal reports a successful opener',
  },
  WorkspaceRemoveParams: {
    valid: { workspaceId: 'a'.repeat(64), expectedRevision: 1 },
    invalid: [{}, { workspaceId: 'invalid' }, { workspaceId: 'a'.repeat(64), expectedRevision: 0 }],
    note: 'workspace removal uses a registry id and optional positive revision',
  },
  WorkspaceRemoveResult: {
    valid: { removed: false, archivedSessionCount: 0 },
    invalid: [{ removed: true }, { removed: true, archivedSessionCount: -1 }],
    note: 'workspace removal reports listing and archive outcomes',
  },
  WorkspaceEnsureParams: {
    valid: { name: 'Team-project' },
    invalid: [{ name: '../escape' }, { name: 'a/b' }, { name: 'x', path: '/outside' }, { name: '' }],
    note: 'bounded managed project name, never a caller path',
  },
  WorkspaceAddParams: {
    valid: { path: '/workspace/project' },
    invalid: [{ path: '' }],
    note: 'workspace add requires one non-empty path for host validation',
  },
  PluginRuntimeStatusParams: {
    valid: { packageId: '@example/runtime' },
    invalid: [{}, { packageId: '' }],
    note: 'private runtime status selects an installed package',
  },
  PluginRuntimeStatusResult: {
    valid: { resources: [{ id: 'server', state: 'ready' }] },
    invalid: [{ resources: [{ id: 'server', state: 'invented' }] }],
    note: 'runtime status is a safe lifecycle projection',
  },
  PluginStreamsEndpointParams: {
    valid: { origin: 'http://127.0.0.1:49999' },
    invalid: [{}, { origin: '' }],
    note: 'launcher supplies its exact public origin',
  },
  PluginStreamsEndpointResult: {
    valid: { host: '127.0.0.1', port: 12345, proof: 'a'.repeat(64) },
    invalid: [{ host: 'public.example', port: 12345, proof: 'a'.repeat(64) }],
    note: 'private stream capability remains on loopback',
  },
  SurfacesMountsParams: {
    valid: {},
    invalid: [{ extra: true }],
    note: 'surfaces mounts query has no caller-controlled filter',
  },
  SurfacesMountsResult: {
    valid: {
      mounts: [
        {
          package: 'agnes/demo-surface',
          surfaceId: 'demo',
          mount: '/demo',
          host: '127.0.0.1',
          port: 51234,
        },
      ],
    },
    invalid: [
      {
        mounts: [
          { package: 'agnes/demo-surface', surfaceId: 'demo', mount: '', host: '127.0.0.1', port: 51234 },
        ],
      }, // boundary: minLength:1
      {
        mounts: [
          { package: 'agnes/demo-surface', surfaceId: 'demo', mount: '/demo', host: '0.0.0.0', port: 51234 },
        ],
      }, // host is a closed loopback const
      {
        mounts: [
          { package: 'agnes/demo-surface', surfaceId: 'demo', mount: '/demo', host: '127.0.0.1', port: 0 },
        ],
      }, // boundary: minimum:1
      {
        mounts: [
          {
            package: 'agnes/demo-surface',
            surfaceId: 'demo',
            mount: '/demo',
            host: '127.0.0.1',
            port: 65536,
          },
        ],
      }, // boundary: maximum:65535
    ],
    note: 'Surface mount->endpoint rows for the CLI/Web mount-proxy bridge; host is always loopback',
  },
  WorkspaceAddResult: {
    valid: {
      workspace: {
        path: '/workspace/project',
        name: 'project',
        lastUsedAt: null,
        sessionCount: 0,
        available: true,
      },
    },
    invalid: [{ workspace: { path: '/workspace/project' } }],
    note: 'workspace add returns the canonical registered row',
  },
  SessionPreferences: {
    note: 'presentation preference',
    valid: {
      archived: false,
      title: '我的名称',
      pinnedAt: '2026-10-20T08:00:00.000Z',
      bookmarks: ['01JABCDEFGHJKMNPQRSTVWXYZ0'],
    },
    invalid: [
      { archived: 'false' },
      { archived: false, pinnedAt: 'yesterday' },
      { archived: false, title: '' },
      { archived: false, bookmarks: ['a', 'a'] },
      { archived: false, bookmarks: [''] },
    ],
  },
  SessionRenameParams: {
    note: 'manual title input',
    valid: { sessionId: 's', title: '名称' },
    invalid: [
      { sessionId: '', title: 'a' },
      { sessionId: 's', title: '' },
    ],
  },
  SessionBookmarksSetParams: {
    note: 'whole-list replacement; the daemon removes repeats',
    valid: { sessionId: 's', bookmarks: ['a', 'a'] },
    invalid: [
      { sessionId: 's' },
      { sessionId: 's', bookmarks: ['x'.repeat(129)] },
      { sessionId: 's', bookmarks: Array.from({ length: 201 }, (_, i) => String(i)) },
      { sessionId: 's', bookmarks: ['a\nb'] },
    ],
  },
  SessionArchiveParams: {
    note: 'archive input',
    valid: { sessionId: 's', archived: true },
    invalid: [{ sessionId: 's' }, { sessionId: 's', archived: 'yes' }],
  },
  SessionPinParams: {
    note: 'pin to the top of the sidebar',
    valid: { sessionId: 's', pinned: true },
    invalid: [{ sessionId: 's' }, { sessionId: '', pinned: true }, { sessionId: 's', pinned: 'yes' }],
  },
  DiagnosticsExportParams: {
    note: 'bounded redacted bundle',
    valid: {},
    invalid: [{ limit: 501 }, { diagnosticId: 'invalid' }],
  },
  DiagnosticRecord: {
    note: 'safe diagnostic identity',
    valid: {
      diagnosticId: '00000000-0000-0000-0000-000000000001',
      at: '2026-01-01T00:00:00Z',
      code: -32603,
      name: 'INTERNAL_ERROR',
    },
    invalid: [{}],
  },
  DiagnosticsExportResult: {
    note: 'metadata only',
    valid: {
      schemaVersion: 1,
      collectedAt: '2026-01-01T00:00:00Z',
      agh: { version: 'dev' },
      runtime: { platform: 'test', arch: 'test', osRelease: 'test', node: '24', pid: 1, uptimeMs: 0 },
      profile: { hash: 'a'.repeat(64) },
      generations: { available: false, current: null, items: [] },
      doctor: [],
      errors: [],
      audit: [],
      limits: { audit: 100, errors: 4096 },
    },
    invalid: [{}],
  },
  DiagnosticsCollectParams: { note: 'collect takes no input', valid: {}, invalid: [{ extra: 1 }] },
  DiagnosticsCollectResult: {
    note: 'runtime info plus bounded audit tails',
    valid: {
      collectedAt: '2026-09-24T00:00:00.000Z',
      agh: { version: 'dev' },
      runtime: {
        platform: 'darwin',
        arch: 'arm64',
        osRelease: '25.0.0',
        node: '24.10.0',
        pid: 1,
        uptimeMs: 0,
      },
      logs: [{ name: 'daemon.jsonl', size: 0, text: '', truncated: false, missing: true }],
    },
    invalid: [{ collectedAt: 'x', agh: {}, runtime: {}, logs: [] }],
  },
  ShareCreateParams: { note: 'required properties are enforced', valid: { sessionId: 's' }, invalid: [{}] },
  ShareSnapshot: {
    note: 'required properties are enforced',
    valid: {
      shareId: 'synthetic1',
      contentSha256: '0000000000000000000000000000000000000000000000000000000000000000',
      expiresAt: 1,
      events: [],
    },
    invalid: [{}],
  },
  ShareCreateResult: {
    note: 'required properties are enforced',
    valid: {
      token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      snapshot: {
        shareId: 'synthetic1',
        contentSha256: '0000000000000000000000000000000000000000000000000000000000000000',
        expiresAt: 1,
        events: [],
      },
    },
    invalid: [{}],
  },
  ShareOpenParams: {
    note: 'required properties are enforced',
    valid: { shareId: 'synthetic1', token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    invalid: [{}],
  },
  ShareRevokeParams: {
    note: 'required properties are enforced',
    valid: { sessionId: 's', shareId: 'synthetic1' },
    invalid: [{}],
  },
  ShareAuditEntry: {
    note: 'required properties are enforced',
    valid: { shareId: 'synthetic1', at: 1, action: 'create' },
    invalid: [{}],
  },
  ShareAuditResult: { note: 'required properties are enforced', valid: { entries: [] }, invalid: [{}] },
  TreeUsageTokens: {
    note: 'required properties are enforced',
    valid: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    invalid: [{}],
  },
  TreeUsageChild: {
    note: 'required properties are enforced',
    valid: {
      childKey: 'c',
      originSessionKey: 'c',
      settlementRevision: 1,
      forkBoundarySeq: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      billingComplete: false,
      treeTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      treeBillingComplete: false,
    },
    invalid: [{}],
  },
  PermissionAdmission: {
    note: 'an admission binds one prompt',
    valid: { receipt: '0'.repeat(36) },
    invalid: [{}],
  },
  ResumePermissionParams: {
    note: 'permission is required',
    valid: { sessionId: 's', permission: 'read-only' },
    invalid: [{}],
  },
  TreeUsageResult: {
    note: 'required properties are enforced',
    valid: {
      treeTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      treeBillingComplete: false,
      byChild: {},
    },
    invalid: [{}],
  },
  DiagnosticsEventsParams: {
    note: 'one bounded ledger page',
    valid: { sessionId: 's', afterSeq: 0, limit: 500, maxBytes: 1048576 },
    invalid: [
      { sessionId: 's', afterSeq: 0, limit: 501, maxBytes: 1 }, // boundary: one over limit maximum:500
      { sessionId: 's', afterSeq: -1, limit: 1, maxBytes: 1 }, // boundary: one below afterSeq minimum:0
    ],
  },
  DiagnosticsEventsResult: {
    note: 'items reuse the cross-file EventEnvelope; the empty page is the diagnostics.events result sample',
    valid: { events: [envOk], lastSeq: 5, nextAfterSeq: null },
    invalid: [{ events: [], lastSeq: 0 }],
  },
  SessionMeta: {
    valid: {
      sessionId: 's',
      createdAt: '2026-09-10T00:00:00Z',
      lastSeq: 3,
      generation: 1,
      preset: 'code',
      permission: 'full-access',
      pinnedAt: '2026-10-20T08:00:00.000Z',
      parent: 'p',
      forkAt: 1,
    },
    invalid: [
      { createdAt: '2026-09-10T00:00:00Z', lastSeq: 3, generation: 1, preset: 'code' }, // missing sessionId
      {
        sessionId: 's',
        createdAt: '2026-09-10T00:00:00Z',
        lastSeq: 3,
        generation: 1,
        preset: 'code',
        forkAt: 0,
      }, // boundary: one below minimum:1
      { sessionId: 's', createdAt: '', lastSeq: 3, generation: 1, preset: 'code', pinnedAt: 'never' },
      {
        sessionId: 's',
        createdAt: '2026-09-10T00:00:00Z',
        lastSeq: -1, // boundary: one below minimum:0
        generation: 1,
        preset: 'code',
      },
      {
        sessionId: 's',
        createdAt: '2026-09-10T00:00:00Z',
        lastSeq: 3,
        generation: -1, // unopened sessions may have generation zero
        preset: 'code',
      },
      {
        sessionId: 's',
        createdAt: '2026-09-10T00:00:00Z',
        lastSeq: 3,
        generation: 1,
        preset: 'code',
        permission: rep(17), // boundary: maxLength:16
      },
    ],
    note: 'one page row of session.list; lastSeq/generation boundaries and the five required fields',
  },
  SessionListParams: {
    valid: { q: { exactSessionId: rep(512) }, limit: 500, includePromptTitles: true },
    invalid: [
      { limit: 0 }, // boundary: one below minimum:1
      { limit: 501 }, // boundary: one above maximum:500
      { cursor: rep(4097) }, // boundary: maxLength:4096
      { q: { exactSessionId: '' } },
      { q: { exactSessionId: rep(513) } },
      { q: { exactSessionId: null } },
      { q: { exactSessionId: 's' }, cursor: '' },
      { q: { exactSessionId: 's' }, cursor: 'c1' },
      { q: { exactSessionId: 's', cwd: '/work' } },
      { q: { exactSessionId: 's', prefix: 'x' } },
      { q: { exactSessionId: 's', text: 'hello' } },
      { q: { exactSessionId: 's', unknown: true } },
      { q: { exactSessionId: 's', archivedOnly: true } },
      { q: { archivedOnly: true }, cursor: rep(4097) },
      { q: { archivedOnly: false } },
      { q: { archivedOnly: 'true' } },
      { q: { archivedOnly: null } },
      { sidebar: { groupId: 'unassigned' }, q: { archivedOnly: true } },
      { sidebar: { groupId: 'unassigned' }, q: { exactSessionId: 's' } },
      { sidebar: { groupId: 'unassigned' }, q: {} },
      { sidebar: { groupId: 'unassigned' }, limit: 6 },
      { includePromptTitles: 'true' },
      { sidebar: { groupId: 'unassigned' }, includePromptTitles: true },
    ],
    note: 'exact lookup accepts a bounded ID without a cursor, other filters or sidebar',
  },
  PageSessionMeta: {
    valid: {
      items: [
        { sessionId: 's', createdAt: '2026-09-10T00:00:00Z', lastSeq: 3, generation: 1, preset: 'code' },
      ],
      next: 'c2',
    },
    invalid: [
      {}, // missing required items
      { items: [{ sessionId: 's' }] }, // a row failing SessionMeta's own required fields
      { items: [], next: rep(4097) }, // sidebar cursors include scope and revision
    ],
    note: 'the $ref to SessionMeta propagates its required fields into each row',
  },
  SessionSetPresetParams: {
    valid: { sessionId: 's', preset: 'code' },
    invalid: [
      { sessionId: 's' }, // missing required preset
      { sessionId: 's', preset: rep(129) }, // boundary: maxLength:128
    ],
    note: 'setPreset params: sessionId + the preset name to switch to',
  },
  ModelSwitchRef: {
    valid: { seq: 1, id: '01JABCDEFGHJKMNPQRSTVWXYZ0' },
    invalid: [{ seq: 0, id: 'id' }, { seq: 1, id: '' }, { seq: 1 }, { seq: 1, id: 'id', slot: 'primary' }],
    note: 'A positive ledger sequence and its event id identify a switch.',
  },
  SessionSetModelResult: {
    valid: { effectiveFromSeq: 1, modelSwitch: { seq: 1, id: '01JABCDEFGHJKMNPQRSTVWXYZ0' } },
    invalid: [
      { effectiveFromSeq: 0 },
      { effectiveFromSeq: 1, modelSwitch: null },
      { effectiveFromSeq: 1, modelSwitch: { seq: 1 } },
    ],
    note: 'Only conditional switches include a non-null event reference.',
  },
  SessionSetModelParams: {
    valid: {
      sessionId: 's',
      slot: 'primary',
      route: 'r1',
      model: 'claude-sonnet-5',
      thinking: 'high',
      ifModelSwitch: null,
    },
    invalid: [
      { sessionId: 's', slot: 'primary', route: 'r1', model: 'm', ifModelSwitch: { seq: 1 } },
      { sessionId: 's', slot: 'primary2', route: 'r1', model: 'claude-sonnet-5' }, // not in SlotName
      { sessionId: 's', slot: 'primary', model: 'claude-sonnet-5' }, // missing required route
      { sessionId: 's', slot: 'primary', route: 'r1', model: 'claude-sonnet-5', thinking: 'extreme' }, // not in ThinkingLevel
    ],
    note: 'setModel params: slot is the closed SlotName $ref, not retyped here; thinking is optional and $refs ThinkingLevel',
  },
  SessionSetYoloParams: {
    valid: { sessionId: 's', enabled: true },
    invalid: [
      { sessionId: 's' }, // missing required enabled
      { sessionId: 's', enabled: 'true' }, // not a boolean
    ],
    note: 'setYolo params: sessionId + the bypass flag to switch to',
  },
  SessionToolFilterName: {
    valid: 'read_file',
    invalid: ['', '1bad', 'rm*', 'a b', 'x'.repeat(65), 7],
    note: 'an exact tool name: the extension tool-name pattern, no wildcards',
  },
  SessionToolFilterNames: {
    valid: ['read_file', 'bash'],
    invalid: [[], ['bash*'], Array.from({ length: 129 }, (_, n) => `tool_${n}`)],
    note: 'a request list: 1..128 exact names',
  },
  SessionToolFilterRequest: {
    valid: { deny: ['bash'] },
    invalid: [{ allow: [] }, { deny: ['bash'], extra: 1 }, { allow: 'bash' }],
    note: 'one narrowing request; a list that is present must name at least one tool',
  },
  SessionToolFilter: {
    valid: { allow: [], deny: ['bash'] },
    invalid: [{ allow: ['bad name'] }, { deny: 'bash' }, { allow: [], widen: true }],
    note: 'the merged filter; an empty allow list means nothing is allowed',
  },
  SessionSetToolFilterParams: {
    valid: { sessionId: 's', commandId: 'c1', allow: ['read_file', 'grep'], deny: ['bash'] },
    invalid: [
      { sessionId: 's', allow: ['read_file'] }, // missing required commandId
      { sessionId: 's', commandId: 'c1', allow: [] }, // an empty list names nothing
      { sessionId: 's', commandId: 'c1', deny: ['bash*'] }, // no wildcards: exact tool names only
      { sessionId: 's', commandId: 'c1', deny: ['bash '] }, // not a tool name
      { sessionId: 's', commandId: 'c1', deny: Array.from({ length: 129 }, (_, n) => `tool_${n}`) }, // one past the 128 cap
      { sessionId: 's', commandId: 'c1', deny: ['bash'], widen: true }, // closed object
    ],
    note: 'setToolFilter params: a narrowing request; at least one list is enforced by core, each list by the schema',
  },
  SessionSetToolFilterResult: {
    valid: { effectiveFromSeq: 9, filter: { allow: ['read_file'], deny: ['bash'] } },
    invalid: [
      { effectiveFromSeq: 9 }, // missing the merged filter
      { effectiveFromSeq: 0, filter: {} }, // boundary: one below minimum:1
      { effectiveFromSeq: 9, filter: { deny: ['rm *'] } }, // not a tool name
    ],
    note: 'setToolFilter result: the merged filter, whose allow list may be empty (nothing allowed)',
  },
  EffectiveFromResult: {
    valid: { effectiveFromSeq: 9 },
    invalid: [
      {}, // missing required effectiveFromSeq
      { effectiveFromSeq: 0 }, // boundary: one below minimum:1
    ],
    note: 'the common result of setPreset/setYolo: the seq the switch takes effect from',
  },
  SeqResult: {
    valid: { seq: 1 },
    invalid: [{}, { seq: 0 }],
    note: 'common append result; seq is required and starts at one',
  },
  PermissionWithdrawParams: {
    valid: { sessionId: 's', requestId: 'r', reason: 'stopped' },
    invalid: [
      { sessionId: 's', reason: 'stopped' },
      { sessionId: 's', requestId: 'r', reason: 'user-rejected' },
    ],
    note: 'backend withdraws an offer without fabricating a human answer',
  },
  DecisionListResult: {
    valid: { decisions: [] },
    invalid: [{ decisions: [{}] }],
    note: 'session durable pending authority',
  },
  DecisionCommandReceipt: SESSION_SAMPLES.DecisionCommandReceipt!,
  DecisionResponse: SESSION_SAMPLES.DecisionResponse!,
  DecisionSnapshot: SESSION_SAMPLES.DecisionSnapshot!,
  ApprovalDecideParams: {
    valid: {
      sessionId: 's',
      id: 'd',
      revision: 1,
      commandId: 'c',
      response: { option: 'allowed-once', value: null },
    },
    invalid: [
      { ticket: 'old', verdict: 'allowed-once' },
      {
        sessionId: 's',
        id: 'd',
        revision: 1,
        commandId: 'c',
        response: { option: 'allowed-once', value: null },
        actor: parityActor,
      },
      {
        sessionId: 's',
        id: 'd',
        revision: 1,
        commandId: 'c',
        response: { option: 'allowed-once', value: null },
        sourceCredential: { kind: 'local' },
      },
    ],
    note: 'connection-derived human identity, canonical command only',
  },
  ParticipantParams: {
    valid: { sessionId: 's', credential: { kind: 'local' } },
    invalid: [{ sessionId: 's' }, { sessionId: 's', credential: { kind: 'sso' } }],
    note: 'join and leave both derive the actor from a wire credential',
  },
  ParticipantListResult: {
    valid: { participants: [{ actor: parityActor, joinedAt: '2026-09-11T00:00:00Z', surface: 'channel' }] },
    invalid: [{ participants: [{ actor: parityActor }] }, { participants: 'not-an-array' }],
    note: 'participant list rows carry the resolved actor and a valid join timestamp',
  },
  DirectoryUpsertParams: {
    valid: { entries: [{ kind: 'user', id: 'u', name: 'Alice', syncedAt: '2026-09-11T00:00:00Z' }] },
    invalid: [
      { entries: [{ kind: 'user', id: 'u', name: 'Alice' }] },
      {
        entries: Array.from({ length: 5001 }, () => ({
          kind: 'user',
          id: 'u',
          name: 'A',
          syncedAt: '2026-09-11T00:00:00Z',
        })),
      },
    ],
    note: 'directory rows retain channel validation and batches are capped at 5000',
  },
  DirectoryUpsertResult: {
    valid: { upserted: 1, deleted: 0 },
    invalid: [{ upserted: -1, deleted: 0 }, { upserted: 1 }],
    note: 'both non-negative counters are required',
  },
  JobIdParams: {
    valid: { jobId: 'job-1' },
    invalid: [{}, { jobId: rep(129) }],
    note: 'bounded job lookup key',
  },
  JobIdResult: {
    valid: { jobId: 'job-1' },
    invalid: [{}, { jobId: rep(129) }],
    note: 'bounded enqueue result key',
  },
  ExtUiResponseParams: {
    valid: { sessionId: 's', requestSeq: 1, action: 'accept', data: { id: 'export' } },
    invalid: [
      { sessionId: 's', requestSeq: 0, action: 'accept' },
      { sessionId: 's', requestSeq: 1, action: 'ok' },
    ],
    note: 'request sequence starts at one and action is a closed set',
  },
}

// ── model.json samples ───────────────────────────────────────────────────────────────────
// No fixture file produces these shapes (they are the model-layer request/response shapes, not events
// or method payloads), so every sample here is hand-written. The invalid list per entry follows the
// same discipline as the two documents above: one case sitting exactly one step outside each
// maxLength / minLength / pattern / minimum boundary the node declares, plus a closed-object and a
// discriminated-union miss where those apply.
const modelToolCall = { toolUseId: 't1', name: 'read', args: { path: 'a' }, ordinal: 0 }
const modelRequestBody = {
  kind: 'inference',
  sessionKey: 'agnes:t:a:cli:dm:x',
  slot: 'primary',
  route: 'agnes-gateway',
  model: 'agnes-flash',
  contractId: null,
  derivedHash: rep64,
  system: 'You are helpful.',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  tools: [],
}
const modelRecordOk = {
  id: 'agnes-flash',
  name: 'Agnes Flash',
  api: 'openai-completions',
  route: 'agnes-gateway',
  baseUrl: 'https://gw.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
}
const contractStampOk = {
  prompt_prefix_hash: null,
  tool_schema_hash: 'b'.repeat(64),
  parser_version: '1',
  contract_id: null,
  model: { route: 'agnes-gateway', id: 'agnes-flash' },
  derived_hash: rep64,
  sent_hash: rep64,
  transforms: [],
}
const probeReportOk = {
  route: 'agnes-gateway',
  ok: true,
  latencyMs: 12,
  checks: [{ name: 'auth', ok: true }],
}

const contractManifestOk: Json = {
  version: '1',
  model_family: 'deepseek-v4',
  parser_version: '1',
  released_at: '2026-09-09T00:00:00Z',
  sha256: { prefix: rep64, tools: rep64, syntax: rep64 },
}

const MODEL_SAMPLES: Record<string, Sample> = {
  ContractManifest: {
    valid: contractManifestOk,
    invalid: [
      { ...contractManifestOk, sha256: { ...(contractManifestOk.sha256 as Json), tools: 'short' } }, // the nested Sha256 pattern
      { ...contractManifestOk, released_at: 'yesterday' }, // format: date-time
      { ...contractManifestOk, version: rep(33) }, // boundary: one over maxLength:32
      { ...contractManifestOk, sha256: { prefix: rep64, tools: rep64 } }, // the hash triple is missing syntax
    ],
    note: 'the three hashes are shape-checked here and compared elsewhere; this package neither computes nor verifies them',
  },
  // The three cross-file aliases reuse session-v1's samples: one source of truth per definition.
  JsonValue: SESSION_SAMPLES.JsonValue as Sample,
  ContentBlock: SESSION_SAMPLES.ContentBlock as Sample,
  ToolCall: SESSION_SAMPLES.ToolCall as Sample,
  Billing: SESSION_SAMPLES.Billing as Sample,
  ResponseMeta: SESSION_SAMPLES.ResponseMeta as Sample,
  SlotName: {
    valid: 'primary',
    invalid: ['Primary', 'nope', 1],
    note: 'the seven slot names are a closed enum; the negatives are a case variant, a non-member and a non-string',
  },
  ThinkingLevel: {
    valid: 'max',
    invalid: ['extreme', 'High', 1],
    note: 'thinking levels are the closed off/minimal/low/medium/high/xhigh/max set exposed by onboarding and presets',
  },
  ModelSettings: {
    valid: { thinking: 'high', contextWindow: 32000 },
    invalid: [
      { thinking: 'unknown' },
      { contextWindow: 0 },
      { contextWindow: 1.5 },
      { contextWindow: Number.MAX_SAFE_INTEGER + 1 },
      { maxTokens: 8192 },
    ],
    note: 'optional settings accept supported enum values and a positive safe window; extra keys are rejected',
  },
  AiErrorCode: {
    valid: 'RATE_LIMIT',
    invalid: ['rate_limit', 'NOPE', null],
    note: 'the eleven error codes are a closed enum',
  },
  DecodeRule: {
    valid: 'think_tag',
    // 'native' is deliberately a negative: it is a sibling of DecodeRule wherever the two appear
    // together (an anyOf), never a member of DecodeRule itself.
    invalid: ['native', 'nope'],
    note: "the seven decode rules are a closed enum; 'native' belongs beside it, not in it",
  },
  Sha256: {
    valid: rep64,
    invalid: [
      'a'.repeat(63), // boundary: the pattern demands exactly 64 hex digits
      'a'.repeat(65), // boundary: one over
      'A'.repeat(64), // pattern: uppercase hex is not accepted
      `${'a'.repeat(63)}g`, // pattern: g is not a hex digit
    ],
    note: 'every hash field in this document funnels through Sha256, so its boundaries are pinned here once',
  },
  ToolSchema: {
    valid: { name: 'read_file', description: 'reads a file', parameters: { type: 'object' } },
    invalid: [
      { name: 'read_file', description: 'd' }, // missing required parameters
      { name: rep(65), description: 'd', parameters: {} }, // boundary: the pattern allows 1+63=64 chars
      { name: '1bad', description: 'd', parameters: {} }, // pattern: must not start with a digit
      { name: 'ok', description: rep(8193), parameters: {} }, // boundary: maxLength:8192
      { name: 'ok', description: 'd', parameters: {}, extra: 1 }, // additionalProperties:false
    ],
    note: 'hand-written; the name pattern is the same one session-v1 puts on ToolCall.name',
  },
  RequestMessage: {
    valid: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    invalid: [
      { role: 'system', content: [] }, // no branch of the discriminated union has this role
      { role: 'user' }, // missing required content
      // an assistant message carries only text/thinking blocks, never the full ContentBlock union
      { role: 'assistant', content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] },
      { role: 'tool_result', toolUseId: 't1', content: [] }, // missing required isError
      { role: 'tool_result', toolUseId: rep(129), content: [], isError: false }, // boundary: maxLength:128
    ],
    note: 'hand-written; the three branches are discriminated by role',
  },
  RequestBody: {
    valid: modelRequestBody,
    invalid: [
      { ...modelRequestBody, seams: {} }, // additionalProperties:false
      { ...modelRequestBody, kind: 'nope' }, // enum
      { ...modelRequestBody, sessionKey: rep(513) }, // boundary: maxLength:512
      { ...modelRequestBody, route: rep(129) }, // boundary: maxLength:128
      { ...modelRequestBody, model: rep(257) }, // boundary: maxLength:256
      { ...modelRequestBody, contractId: rep(129) }, // boundary: maxLength:128 on the string branch
      { ...modelRequestBody, derivedHash: 'a'.repeat(63) }, // boundary: Sha256 demands 64 digits
      { ...modelRequestBody, sampling: { temperature: 2.5 } }, // boundary: maximum:2
      { ...modelRequestBody, sampling: { maxTokens: 0 } }, // boundary: minimum:1
      { ...modelRequestBody, sampling: { thinking: 'extreme' } }, // enum
      { ...modelRequestBody, timeoutMs: { firstToken: 99, total: 60000 } }, // boundary: minimum:100
      { ...modelRequestBody, timeoutMs: { firstToken: 30000, total: 99 } }, // boundary: minimum:100 on total
      { ...modelRequestBody, timeoutMs: { firstToken: 30000 } }, // missing required total
    ],
    note: 'hand-written; sampling and timeoutMs are optional closed objects, so both are exercised through the optional path',
  },
  ModelInputLimits: {
    valid: {
      maxRequestBytes: 2048,
      images: {
        maxPerMessage: 2,
        maxPerRequest: 4,
        resize: { maxWidth: 100, maxHeight: 200, maxBytes: 1024, jpegQuality: 80 },
      },
    },
    invalid: [
      { maxRequestBytes: 0 },
      { images: { maxPerMessage: -1 } },
      { images: { maxPerRequest: 1.5 } },
      { images: { resize: { maxWidth: 0 } } },
      { images: { resize: { jpegQuality: 101 } } },
      { images: { unknown: 1 } },
    ],
    note: 'Provider image limits are optional; declared limits must be positive and recognized.',
  },
  ModelCost: {
    valid: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    invalid: [
      { input: 3, output: 15, cacheRead: 0.3 }, // missing required cacheWrite
      { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, perImage: 1 }, // additionalProperties:false
    ],
    note: 'hand-written; the four price components are all required so a partial price table cannot be half-filled',
  },
  ModelRecord: {
    valid: { ...modelRecordOk, audioRole: 'speech' },
    invalid: [
      { ...modelRecordOk, audioRole: 'music' }, // enum
      { ...modelRecordOk, contract_id: undefined }, // missing required contract_id
      { ...modelRecordOk, id: rep(257) }, // boundary: maxLength:256
      { ...modelRecordOk, name: rep(257) }, // boundary: maxLength:256
      { ...modelRecordOk, api: rep(65) }, // boundary: maxLength:64
      { ...modelRecordOk, route: rep(129) }, // boundary: maxLength:128
      { ...modelRecordOk, baseUrl: rep(2049) }, // boundary: maxLength:2048
      { ...modelRecordOk, contextWindow: 0 }, // boundary: minimum:1
      { ...modelRecordOk, maxTokens: 0 }, // boundary: minimum:1
      { ...modelRecordOk, input: ['audio'] }, // items enum
      { ...modelRecordOk, thinkingReplay: 'nope' }, // enum
      { ...modelRecordOk, toolCallFormats: ['nope'] }, // items: native plus the decode rules only
      { ...modelRecordOk, headers: { 'X-Agnes': 1 } }, // dict values are typed as strings
      { ...modelRecordOk, slot: 'nope' }, // enum via SlotName
    ],
    note: 'hand-written; toolCallFormats is the anyOf of a const and a $ref, so a non-member is the negative that matters',
  },
  ContractStamp: {
    valid: contractStampOk,
    invalid: [
      { ...contractStampOk, sent_hash: undefined }, // missing required sent_hash
      { ...contractStampOk, prompt_prefix_hash: 'a'.repeat(63) }, // boundary: Sha256 branch of the union
      { ...contractStampOk, parser_version: rep(33) }, // boundary: maxLength:32
      { ...contractStampOk, contract_id: rep(129) }, // boundary: maxLength:128 on the string branch
      { ...contractStampOk, model: { route: rep(129), id: 'm' } }, // boundary: maxLength:128
      { ...contractStampOk, model: { route: 'r', id: rep(257) } }, // boundary: maxLength:256
      { ...contractStampOk, model: { route: 'r', id: 'm', responseModel: rep(257) } }, // boundary: maxLength:256
      { ...contractStampOk, transforms: [{ event: rep(65), ext: 'e' }] }, // boundary: maxLength:64
      { ...contractStampOk, transforms: [{ event: 'e', ext: rep(129) }] }, // boundary: maxLength:128
      { ...contractStampOk, transforms: [{ event: 'e' }] }, // missing required ext
    ],
    note: 'hand-written; every hash field is a Sha256 $ref, so one boundary case per union position is enough',
  },
  TokenCounts: {
    valid: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 5 },
    invalid: [
      { input: 10, output: 20, cacheRead: 0 }, // missing required cacheWrite
      { input: -1, output: 20, cacheRead: 0, cacheWrite: 0 }, // boundary: minimum:0
      { input: 1.5, output: 20, cacheRead: 0, cacheWrite: 0 }, // integer, not number
      { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: -1 }, // boundary: minimum:0
    ],
    note: 'hand-written; the four counts are required and reasoning is the one optional fifth',
  },
  Timing: {
    valid: { ttftMs: 120, durationMs: 3400 },
    invalid: [
      { ttftMs: -1 }, // boundary: minimum:0
      { durationMs: -1 }, // boundary: minimum:0
      { ttftMs: 1.5 }, // integer, not number
      { ttftMs: 1, totalMs: 2 }, // additionalProperties:false
    ],
    note: 'hand-written; both fields are optional, so {} is legal and only the bounds and closure are testable',
  },
  CountResult: {
    valid: { tokens: 1200, source: 'provider', boundHash: rep64 },
    invalid: [
      { source: 'nope' }, // neither branch
      { tokens: 1200, source: 'provider' }, // missing required boundHash
      { tokens: -1, source: 'provider', boundHash: rep64 }, // boundary: minimum:0
      { tokens: 1200, source: 'unsupported', boundHash: rep64 }, // the unsupported branch carries no counts
      { tokens: 1200, source: 'provider', boundHash: 'a'.repeat(63) }, // boundary: Sha256
      { tokens: 1200, source: 'provider', boundHash: rep64, modelSnapshot: rep(257) }, // boundary: maxLength:256
    ],
    note: 'hand-written; the two branches are disjoint on source, so oneOf cannot match twice',
  },
  InferenceEvent: {
    valid: { type: 'sent', stamp: contractStampOk },
    invalid: [
      { type: 'nope' }, // no branch of the discriminated union
      { type: 'text_delta' }, // missing required delta
      { type: 'text_delta', delta: 'x', index: 0 }, // additionalProperties:false
      { type: 'toolcall_end', call: modelToolCall }, // missing required via
      { type: 'toolcall_end', call: modelToolCall, via: 'made_up' }, // via is native plus the decode rules
      { type: 'deviation', rule: 'other', sampleHash: 'c'.repeat(64) }, // const: unparsed
      { type: 'deviation', rule: 'unparsed', sampleHash: 'c'.repeat(63) }, // boundary: Sha256
      { type: 'usage', tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, creditSource: 'nope' }, // enum
      {
        type: 'usage',
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        creditSource: 'gateway',
        billing: { usdMicros: -1, source: 'gateway', subscription: true },
      },
      {
        type: 'usage',
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        creditSource: 'gateway',
        credits: -1,
      }, // boundary: minimum:0
      { type: 'done', reason: 'nope' }, // enum
      { type: 'error', reason: 'error', code: 'NOPE', message: 'x', retryable: true }, // AiErrorCode enum
      { type: 'error', reason: 'nope', code: 'AUTH', message: 'x', retryable: true }, // enum
      { type: 'error', reason: 'error', code: 'AUTH', message: rep(4097), retryable: true }, // boundary: maxLength:4096
      {
        type: 'error',
        reason: 'error',
        code: 'AUTH',
        message: 'x',
        retryable: true,
        retryAfterMs: -1,
      }, // boundary: minimum:0
      {
        type: 'error',
        reason: 'error',
        code: 'AUTH',
        message: 'x',
        retryable: true,
        requestId: rep(129),
      }, // boundary: maxLength:128
    ],
    note: 'hand-written; the seven branches are discriminated by type, and every branch is closed',
  },
  RouteDecl: {
    valid: {
      route: 'agnes-gateway',
      api: 'openai-completions',
      baseUrl: 'https://gw.invalid',
      keyless: true,
    },
    invalid: [
      { route: 'r', api: 'a', baseUrl: 'b', keyless: 'true' },
      { route: 'agnes-gateway', api: 'openai-completions' }, // missing required baseUrl
      { route: 'Agnes-Gateway', api: 'a', baseUrl: 'b' }, // pattern: lowercase slug only
      { route: '-leading', api: 'a', baseUrl: 'b' }, // pattern: must start alphanumeric
      { route: `a${'b'.repeat(64)}`, api: 'a', baseUrl: 'b' }, // boundary: the pattern allows 1+63=64 chars
      { route: 'r', api: rep(65), baseUrl: 'b' }, // boundary: maxLength:64
      { route: 'r', api: 'a', baseUrl: rep(2049) }, // boundary: maxLength:2048
      { route: 'r', api: 'a', baseUrl: 'b', displayName: rep(129) }, // boundary: maxLength:128
      { route: 'r', api: 'a', baseUrl: 'b', credentialRef: 'env://AGNES_KEY' }, // pattern: secret:// only
      { route: 'r', api: 'a', baseUrl: 'b', apiKey: 'sk-x' }, // additionalProperties:false
    ],
    note: 'hand-written; credentialRef is a reference, never a value, which the secret:// pattern enforces',
  },
  RouteTarget: {
    valid: { route: 'agnes-gateway', model: 'agnes-flash', fallbacks: [{ route: 'r2', model: 'm2' }] },
    invalid: [
      { route: 'r' }, // missing required model
      { route: rep(129), model: 'm' }, // boundary: maxLength:128
      { route: 'r', model: rep(257) }, // boundary: maxLength:256
      { route: 'r', model: 'm', fallbacks: [{ route: 'r2' }] }, // fallback entries need both fields
      { route: 'r', model: 'm', fallbacks: [{ route: rep(129), model: 'm2' }] }, // boundary: maxLength:128
      { route: 'r', model: 'm', fallbacks: [{ route: 'r2', model: rep(257) }] }, // boundary: maxLength:256
      { route: 'r', model: 'm', fallbacks: [{ route: 'r2', model: 'm2', weight: 1 }] }, // additionalProperties:false
    ],
    note: 'hand-written; a fallback is the same pair as the target itself, but may not nest further fallbacks',
  },
  RouteTable: {
    valid: { primary: { route: 'agnes-gateway', model: 'agnes-flash' } },
    invalid: [
      {}, // missing required primary
      { escalation: { route: 'r', model: 'm' } }, // every other slot is optional, but primary is not
      { primary: { route: 'r', model: 'm' }, planner: { route: 'r', model: 'm' } }, // additionalProperties:false
      { primary: { route: 'r' } }, // the target itself must be complete
    ],
    note: 'hand-written; primary is the one slot a table may not omit, and the key set is the seven slot names',
  },
  ProbeReport: {
    valid: probeReportOk,
    invalid: [
      { route: 'r', ok: true, checks: [] }, // missing required latencyMs
      { ...probeReportOk, latencyMs: -1 }, // boundary: minimum:0
      { ...probeReportOk, route: rep(129) }, // boundary: maxLength:128
      { ...probeReportOk, checks: [{ name: 'auth' }] }, // a check must report its verdict
      { ...probeReportOk, checks: [{ name: rep(65), ok: true }] }, // boundary: maxLength:64
      { ...probeReportOk, checks: [{ name: 'auth', ok: true, detail: rep(1025) }] }, // boundary: maxLength:1024
    ],
    note: 'hand-written; a probe report is what doctor prints, so every string it carries is bounded',
  },
}

const initP = byId(methodFixtures, 'initialize-params-ok') as Json
const initPBad = byId(methodFixtures, 'initialize-params-missing-protocolversion')
const initR = byId(methodFixtures, 'initialize-result-ok') as Json
const snewP = byId(methodFixtures, 'session-new-params-ok')
const snewPBad = byId(methodFixtures, 'session-new-params-missing-mcpservers')
const snewR = byId(methodFixtures, 'session-new-result-ok')
const promptP = byId(methodFixtures, 'session-prompt-params-ok')
const promptPBad = byId(methodFixtures, 'session-prompt-params-missing-prompt')
const promptR = byId(methodFixtures, 'session-prompt-result-ok')
const promptRBad = byId(methodFixtures, 'session-prompt-result-bad-stopreason')
const cancelP = byId(methodFixtures, 'session-cancel-params-ok')
const cancelPBad = byId(methodFixtures, 'session-cancel-params-missing-sessionid')
const updateP = byId(methodFixtures, 'session-update-params-ok')
const updatePBad = byId(methodFixtures, 'session-update-params-missing-update')
const reqPermP = byId(methodFixtures, 'session-request-permission-params-ok')
const reqPermPBad = byId(methodFixtures, 'session-request-permission-params-missing-options')
const reqPermR = byId(methodFixtures, 'session-request-permission-result-ok')
const reqPermRBad = byId(methodFixtures, 'session-request-permission-result-missing-outcome')

// The ACP schema is a vendored upstream file this repo does not modify, and it carries few numeric
// constraints of its own. `ProtocolVersion` (allOf → minimum:0 / maximum:65535) is the only one of the
// 10 referenced definitions from which a boundary negative can be constructed directly — conveniently,
// it also checks that the generator carried the numeric bounds across when it merged allOf into an
// Intersect.
const ACP_SAMPLES: Record<string, Sample> = {
  InitializeRequest: {
    valid: initP,
    invalid: [
      initPBad,
      { ...initP, protocolVersion: 65536 }, // boundary: maximum:65535
      { ...initP, protocolVersion: -1 }, // boundary: minimum:0
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl; the rest are ProtocolVersion boundary negatives',
  },
  InitializeResponse: {
    valid: initR,
    invalid: [
      {}, // missing required protocolVersion
      { ...initR, protocolVersion: 65536 }, // boundary: maximum:65535
      { ...initR, protocolVersion: -1 }, // boundary: minimum:0
    ],
    note: 'valid reuses the initialize-result-ok fixture; invalid are hand-written (no separate negative fixture)',
  },
  NewSessionRequest: {
    valid: snewP,
    invalid: [snewPBad],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl',
  },
  NewSessionResponse: {
    valid: snewR,
    invalid: [{}],
    note: 'valid reuses the session-new-result-ok fixture; invalid is hand-written (missing required sessionId)',
  },
  PromptRequest: {
    valid: promptP,
    invalid: [promptPBad],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl',
  },
  PromptResponse: {
    valid: promptR,
    invalid: [promptRBad],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl',
  },
  CancelNotification: {
    valid: cancelP,
    invalid: [cancelPBad],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl',
  },
  SessionNotification: {
    valid: updateP,
    invalid: [updatePBad],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl',
  },
  RequestPermissionRequest: {
    valid: reqPermP,
    invalid: [reqPermPBad],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl',
  },
  RequestPermissionResponse: {
    valid: reqPermR,
    invalid: [reqPermRBad],
    note: 'the whole entry reuses fixtures/methods/i1.jsonl',
  },
  AuthenticateRequest: {
    valid: authenticateOk,
    invalid: [authenticateNoMethodId, { methodId: 5 }],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (authenticate-params-ok / authenticate-params-missing-methodid)',
  },
  // The three responses declare no required property, so "missing a required field" is not available
  // as a negative. What is left is the two ways the shape itself can be wrong: an optional property
  // given a type it does not admit, and a value that is not an object at all.
  AuthenticateResponse: {
    valid: {},
    invalid: [
      { _meta: 5 }, // _meta is object|null upstream
      'not-an-object',
    ],
    note: 'no fixture records an illegal ACP response body, so both negatives are hand-written',
  },
  LoadSessionRequest: {
    valid: loadParamsOk,
    invalid: [loadParamsNoMcpServers, { ...loadParamsOk, cwd: 5 }],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (session-load-params-ok / session-load-params-missing-mcpservers)',
  },
  LoadSessionResponse: {
    valid: {},
    invalid: [
      { modes: 5 }, // modes is SessionModeState|null upstream
      'not-an-object',
    ],
    note: 'no fixture records an illegal ACP response body, so both negatives are hand-written',
  },
  SetSessionModeRequest: {
    valid: setModeOk,
    invalid: [setModeNoModeId, { ...setModeOk, modeId: 5 }],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (session-set-mode-params-ok / session-set-mode-params-missing-modeid)',
  },
  SetSessionModeResponse: {
    valid: {},
    invalid: [
      { _meta: 5 }, // _meta is object|null upstream
      'not-an-object',
    ],
    note: 'no fixture records an illegal ACP response body, so both negatives are hand-written',
  },
}
const toolMetaOk: Json = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  costHint: null,
  deferLoading: false,
  requiresApproval: 'never',
}
const parametersOk: Json = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
  additionalProperties: false,
}
const toolDefOk: Json = {
  name: 'read',
  description: 'Read a file',
  parameters: parametersOk,
  meta: toolMetaOk,
}

const TOOLDEF_SAMPLES: Record<string, Sample> = {
  JsonValue: SESSION_SAMPLES.JsonValue as Sample,
  ToolMeta: {
    valid: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
      paths: [{ arg: 'path', access: 'read', default: '.', nonWorkspaceSchemes: ['artifact'] }],
    },
    invalid: [
      { ...toolMetaOk, isReadOnly: undefined }, // required safety declarations cannot be omitted
      { ...toolMetaOk, replay: 'retry' }, // enum
      { ...toolMetaOk, requiresApproval: 'sometimes' }, // enum
      { ...toolMetaOk, costHint: { credits: -1 } }, // boundary: one below minimum:0
      { ...toolMetaOk, paths: [{ arg: 'path', access: 'execute' }] },
      { ...toolMetaOk, paths: [{ arg: 'path', access: 'read', extra: true }] },
      { ...toolMetaOk, extra: 1 }, // additionalProperties:false
    ],
    note: 'safety booleans and replay are required; estimate, discovery and approval fields use defaults',
  },
  ParametersSchema: {
    valid: parametersOk,
    invalid: [
      { ...parametersOk, additionalProperties: true }, // const:false - a tool's arguments are a closed object
      { ...parametersOk, type: 'array' }, // const:'object'
      { properties: {}, additionalProperties: false }, // missing required type
      { ...parametersOk, description: rep(2049) }, // boundary: one over maxLength:2048
    ],
    note: 'the JSON Schema subset a tool may publish for its arguments, closed on both counts',
  },
  ToolDef: {
    valid: toolDefOk,
    invalid: [
      { ...toolDefOk, execute: 'fn' }, // additionalProperties:false - execute is code, not schema
      { ...toolDefOk, name: 'sales-analysis' }, // pattern: no hyphens
      { ...toolDefOk, name: `a${rep(64)}` }, // boundary: the pattern allows 1+63 characters
      { ...toolDefOk, description: '' }, // boundary: one below minLength:1
    ],
    note: 'the three model-visible fields plus meta; execute lives in code and must not appear here',
  },
}

// hooks.json samples. The seven aliases reuse the sample of the definition they point at, so each
// shape is described once. Every own definition carries a negative sitting one step outside a named
// constraint rather than merely dropping a required key.
const promptSectionOk: Json = { id: 's1', order: 0, text: 'hi' }
const resourceEntryOk: Json = { id: 'r1', kind: 'skill', name: 'n', description: 'd' }
const hookApprovalRequestOk: Json = {
  tool: 'shell',
  argvHash: rep64,
  risk: 'destructive',
  actor: parityActor,
  context: 'rm -rf',
}
const compactionPlanOk: Json = {
  keepFromSeq: 3,
  summarizeRange: [1, 2],
  prompts: { system: 's', history: 'h' },
  maxTokens: 1000,
  details: { readFiles: [], modifiedFiles: [] },
}
const hookToolResultOk: Json = {
  toolUseId: 't1',
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
  enforcement: { level: 'full', scope: ['file'] },
  authz: { decisionId: 'd1' },
}
// The seven observe hooks return nothing, and `null` is the one value that says so. Their $defs are
// separate names on purpose, because the extension-api type maps are generated from the pair names.
const nullReturn: Sample = {
  valid: null,
  invalid: [{}, 'ok', 0],
  note: 'an observe hook returns nothing; anything else is a value the runner would have to discard in silence',
}

const HOOKS_SAMPLES: Record<string, Sample> = {
  TurnEndPayload: {
    note: 'committed turn outcome with nonnegative turn and positive ledger sequence',
    valid: { turn: 0, reason: 'completed', endSeq: 1 },
    invalid: [
      { turn: -1, reason: 'completed', endSeq: 1 },
      { turn: 0, reason: 'unknown', endSeq: 1 },
      { turn: 0, reason: 'error', endSeq: 0 },
      { turn: 0, reason: 'completed', endSeq: 1, extra: true },
    ],
  },
  TurnEndReturn: { note: 'the observational hook returns only null', valid: null, invalid: [{}, true, 0] },
  JsonValue: SESSION_SAMPLES.JsonValue as Sample,
  Actor: SESSION_SAMPLES.Actor as Sample,
  ContentBlock: SESSION_SAMPLES.ContentBlock as Sample,
  ToolResult: SESSION_SAMPLES.ToolResult as Sample,
  PlanItems: SESSION_SAMPLES.PlanItems as Sample,
  Verdict: SESSION_SAMPLES.Verdict as Sample,
  ToolMeta: TOOLDEF_SAMPLES.ToolMeta as Sample,
  ResolvedToolCallPolicy: SESSION_SAMPLES.ResolvedToolCallPolicy as Sample,
  ExecutionDomain: SESSION_SAMPLES.ExecutionDomain as Sample,
  HookEvent: {
    valid: 'tool_call',
    invalid: ['toolCall', 'registerCommand', 1],
    note: 'the sixteen event names are a closed enum; the negatives are a case variant, a non-member and a non-string',
  },
  PromptSection: {
    valid: promptSectionOk,
    invalid: [
      { ...promptSectionOk, order: -1 }, // boundary: one below minimum:0
      { ...promptSectionOk, id: rep(65) }, // boundary: one over maxLength:64
      { id: 's1', order: 0 }, // missing required text
    ],
    note: 'one ordered chunk of the system prompt, which the context hook rewrites as a whole list',
  },
  ResourceEntry: {
    valid: resourceEntryOk,
    invalid: [
      { ...resourceEntryOk, kind: 'plugin' }, // enum
      { ...resourceEntryOk, description: rep(2049) }, // boundary: one over maxLength:2048
      { id: 'r1', kind: 'skill', name: 'n' }, // missing required description
    ],
    note: 'what resources_discover advertises; `schema` is free-form JSON because each kind describes itself differently',
  },
  SurfaceDigest: {
    valid: { nodes: 3, tokensEstimate: 40 },
    invalid: [
      { nodes: -1, tokensEstimate: 40 }, // boundary: one below minimum:0
      { nodes: 3 }, // missing required tokensEstimate
    ],
    note: 'a size summary rather than the surface itself: the surface is fetched lazily and is not serialisable into a payload',
  },
  ApprovalRequest: {
    valid: hookApprovalRequestOk,
    invalid: [
      { ...hookApprovalRequestOk, argvHash: rep(63) }, // boundary: the pattern demands exactly 64 hex digits
      { ...hookApprovalRequestOk, risk: 'mild' }, // enum
      { ...hookApprovalRequestOk, context: rep(4097) }, // boundary: one over maxLength:4096
    ],
    note: 'the hook-side view of an ask, narrower than the approval/asked ledger row',
  },
  CompactionPlan: {
    valid: compactionPlanOk,
    invalid: [
      { ...compactionPlanOk, summarizeRange: [1] }, // boundary: one below minItems:2
      { ...compactionPlanOk, summarizeRange: [1, 2, 3] }, // boundary: one over maxItems:2
      { ...compactionPlanOk, maxTokens: 0 }, // boundary: one below minimum:1
      { ...compactionPlanOk, prompts: { system: 's' } }, // missing required history
    ],
    note: 'what before_compact may hand back instead of null; the range is a pair, pinned on both ends',
  },

  SessionStartPayload: {
    valid: { reason: 'new', preset: 'standard', cwd: '/w' },
    invalid: [
      { reason: 'restart', preset: 'standard', cwd: '/w' }, // enum
      { reason: 'new', preset: 'standard' }, // missing required cwd
    ],
    note: 'hand-written',
  },
  SessionStartReturn: nullReturn,
  ResourcesDiscoverPayload: {
    valid: { actor: parityActor, cwd: '/w', registered: [resourceEntryOk] },
    invalid: [
      { actor: parityActor, cwd: '/w' }, // missing required registered
      { actor: parityActor, cwd: '/w', registered: [{ ...resourceEntryOk, kind: 'plugin' }] }, // the nested enum
    ],
    note: 'hand-written; `registered` is what the host already knows about, so a hook can avoid duplicating it',
  },
  ResourcesDiscoverReturn: {
    valid: { resources: [resourceEntryOk], additionalContext: 'x' },
    invalid: [
      { resources: [{ ...resourceEntryOk, kind: 'plugin' }] }, // the nested enum
      { additionalContext: rep(8193) }, // boundary: one over maxLength:8192
      { resources: [], extra: 1 }, // additionalProperties:false
    ],
    note: 'every field is optional: a transform hook that changes nothing returns an empty object',
  },
  BeforeStepPayload: {
    valid: { turn: 1, step: 2, depth: 0, budget: { remaining: 5, cap: null } },
    invalid: [
      { turn: 1, step: 2, depth: -1, budget: { remaining: 5, cap: null } }, // boundary: one below minimum:0
      { turn: 1, step: 2, depth: 0, budget: { remaining: 5 } }, // missing required cap
      { turn: 1, step: 2, depth: 0 }, // missing required budget
    ],
    note: 'hand-written; remaining and cap are nullable because an uncapped session has neither',
  },
  BeforeStepReturn: {
    valid: { block: true, reason: 'not now' },
    invalid: [
      { block: 'yes' }, // type
      { reason: rep(1025) }, // boundary: one over maxLength:1024
      { block: true, halt: true }, // additionalProperties:false
    ],
    note: 'a directive hook: the only thing it may say is stop, and why',
  },
  ContextPayload: {
    valid: { sections: [promptSectionOk], surfaceDigest: { nodes: 3, tokensEstimate: 40 } },
    invalid: [
      { sections: [promptSectionOk] }, // missing required surfaceDigest
      { sections: [{ ...promptSectionOk, order: -1 }], surfaceDigest: { nodes: 0, tokensEstimate: 0 } }, // the nested boundary
    ],
    note: 'carries the digest rather than the surface, which is fetched through a runtime call and cannot be serialised here',
  },
  ContextReturn: {
    valid: { sections: [promptSectionOk] },
    invalid: [
      { sections: [{ id: 's1', order: 0 }] }, // the nested section is missing text
      { additionalContext: rep(8193) }, // boundary: one over maxLength:8192
    ],
    note: 'hand-written',
  },
  BeforeRequestPayload: {
    valid: { request: { messages: [] }, slot: 'primary', model: 'm', attempt: 1 },
    invalid: [
      { request: {}, slot: 'primary', model: 'm', attempt: 0 }, // boundary: one below minimum:1
      { request: {}, slot: 'primary', model: 'm' }, // missing required attempt
    ],
    note: 'hand-written; the request is JsonValue because its shape belongs to the provider api, not to this document',
  },
  BeforeRequestReturn: {
    valid: { patch: { maxTokens: 100, samplingParams: { temperature: 0.2 } } },
    invalid: [
      { patch: { maxTokens: 0 } }, // boundary: one below minimum:1
      { patch: { model: 'other' } }, // additionalProperties:false - a hook may not reroute the request
      { maxTokens: 100 }, // additionalProperties:false - the patch is a named envelope
    ],
    note: 'the patch is a closed set of fields, so a hook cannot silently repoint the request at another model',
  },
  RequestErrorPayload: {
    valid: { code: 'RATE_LIMIT', message: 'slow down', attempt: 2, retryable: true },
    invalid: [
      { code: 'RATE_LIMIT', message: 'slow down', attempt: 2 }, // missing required retryable
      { code: 'RATE_LIMIT', message: 'slow down', attempt: 2, retryable: 'yes' }, // type
    ],
    note: 'hand-written',
  },
  RequestErrorReturn: nullReturn,
  ToolCallPayload: {
    valid: {
      toolUseId: 't1',
      name: 'read',
      args: { path: 'a' },
      meta: toolMetaOk,
      actor: parityActor,
      taint: false,
      resolvedPolicy: resolvedToolCallPolicyOk,
      executionDomain: 'workspace',
      definitionFingerprint: rep64,
      policyHash: 'b'.repeat(64),
    },
    invalid: [
      { toolUseId: 't1', name: 'read', args: {}, meta: toolMetaOk, actor: parityActor }, // missing required taint
      {
        toolUseId: 't1',
        name: 'read',
        args: {},
        meta: { ...toolMetaOk, replay: 'retry' },
        actor: parityActor,
        taint: false,
      }, // the nested ToolMeta enum
      {
        toolUseId: 't1',
        name: 'read',
        args: {},
        meta: toolMetaOk,
        actor: parityActor,
        taint: false,
        resolvedPolicy: { ...resolvedToolCallPolicyOk, executionDomain: 'host-computer-use' },
      }, // the policy is closed; domain attestation is a sibling owned by Host
      {
        toolUseId: 't1',
        name: 'read',
        args: {},
        meta: toolMetaOk,
        actor: parityActor,
        taint: false,
        executionDomain: 'ordinary-sandbox',
      },
      {
        toolUseId: 't1',
        name: 'read',
        args: {},
        meta: toolMetaOk,
        actor: parityActor,
        taint: false,
        definitionFingerprint: rep(63),
      },
    ],
    note: 'carries the full ToolMeta so a directive hook can decide on the same facts the kernel used',
  },
  ToolCallReturn: {
    valid: { allow: true },
    invalid: [
      { allow: 'ask' }, // neither branch of the union
      { allow: false }, // the deny branch requires a reason
      { allow: true, reason: 'why' }, // the allow branch is closed, so an allow cannot carry one
    ],
    note: 'a deny must say why, and an allow must not: the two branches are closed in opposite directions',
  },
  ToolResultPayload: {
    valid: {
      toolUseId: 't1',
      name: 'read',
      args: { path: 'a' },
      result: hookToolResultOk,
      enforcement: { level: 'full', scope: ['file', 'network'] },
    },
    invalid: [
      {
        toolUseId: 't1',
        name: 'read',
        args: {},
        result: hookToolResultOk,
        enforcement: { level: 'full', scope: ['disk'] },
      }, // enum
      { toolUseId: 't1', name: 'read', args: {}, result: hookToolResultOk }, // missing required enforcement
    ],
    note: 'hand-written; enforcement travels with the result so a hook can tell a sandboxed result from an unsandboxed one',
  },
  ToolResultReturn: {
    valid: { result: hookToolResultOk },
    invalid: [
      { result: { toolUseId: 't1', content: [] } }, // the nested ToolResult is missing required fields
      { result: hookToolResultOk, extra: 1 }, // additionalProperties:false
    ],
    note: 'hand-written; the only thing a transform hook may replace is the result itself',
  },
  TurnStoppingPayload: {
    valid: { turn: 1, step: 2, proposedReason: 'completed', verifier: { outcome: 'pass', reasons: [] } },
    invalid: [
      { turn: 1, step: 2, proposedReason: 'finished' }, // enum
      { turn: 1, step: 2 }, // missing required proposedReason
      { turn: 1, step: 2, proposedReason: 'completed', verifier: { outcome: 'pass' } }, // the nested Verdict is missing reasons
    ],
    note: 'hand-written; the reason vocabulary is the turn-end one, so a hook reads the same names the ledger writes',
  },
  TurnStoppingReturn: {
    valid: { action: 'stop' },
    invalid: [
      { action: 'continue' }, // the continue branch requires a note
      { action: 'retry' }, // neither branch
      { action: 'stop', note: 'why' }, // the stop branch is closed
    ],
    note: 'continuing a turn the kernel wanted to end has to be explained; stopping does not',
  },
  ApprovalRequestPayload: {
    valid: { request: hookApprovalRequestOk },
    invalid: [
      { request: { ...hookApprovalRequestOk, argvHash: 'short' } }, // the nested pattern
      {}, // missing required request
    ],
    note: 'hand-written',
  },
  ApprovalRequestReturn: {
    valid: { request: { risk: 'always', context: 'raised by policy' } },
    invalid: [
      { request: { risk: 'mild' } }, // enum
      { request: { tool: 'shell' } }, // additionalProperties:false - a hook may raise the risk, not retarget the ask
      { request: { context: rep(4097) } }, // boundary: one over maxLength:4096
    ],
    note: 'deliberately narrower than the payload: only risk and context may be rewritten',
  },
  BeforeCompactPayload: {
    valid: { contextTokens: 90000, contextWindow: 128000, reserveTokens: 16384, reason: 'threshold' },
    invalid: [
      { contextTokens: 90000, contextWindow: 0, reserveTokens: 16384, reason: 'threshold' }, // boundary: one below minimum:1
      { contextTokens: 90000, contextWindow: 128000, reserveTokens: 16384, reason: 'full' }, // enum
      { contextTokens: -1, contextWindow: 128000, reserveTokens: 16384, reason: 'threshold' }, // boundary: one below minimum:0
      { contextTokens: 90000, contextWindow: 128000, reserveTokens: 0, reason: 'threshold' }, // boundary: one below minimum:1
      { contextTokens: 90000, contextWindow: 128000, reason: 'threshold' }, // missing required reserveTokens
    ],
    note: 'hand-written',
  },
  BeforeCompactReturn: {
    valid: null,
    invalid: [
      { ...compactionPlanOk, maxTokens: 0 }, // the plan branch, one below minimum:1
      {}, // neither null nor a complete plan
    ],
    note: 'null means "use the default plan"; anything else has to be a complete plan',
  },
  CompactPayload: {
    valid: { replaceSeq: 12, range: [1, 11], tokensBefore: 90000, tokensAfter: 4000 },
    invalid: [
      { replaceSeq: 0, range: [1, 11], tokensBefore: 1, tokensAfter: 1 }, // boundary: one below minimum:1
      { replaceSeq: 12, range: [1], tokensBefore: 1, tokensAfter: 1 }, // boundary: one below minItems:2
      { replaceSeq: 12, range: [1, 11], tokensBefore: 1 }, // missing required tokensAfter
    ],
    note: 'hand-written; observed after the fact, so it reports what was replaced rather than proposing it',
  },
  CompactReturn: nullReturn,
  SubagentStartPayload: {
    valid: { childKey: 'c1', kind: 'fork', budget: null },
    invalid: [
      { childKey: 'c1', kind: 'detach', budget: null }, // enum
      { childKey: 'c1', kind: 'fork' }, // missing required budget - an unbudgeted child says so with null
    ],
    note: 'budget is required and nullable: "no budget" has to be stated, not left out',
  },
  SubagentStartReturn: nullReturn,
  SubagentEndPayload: {
    valid: { childKey: 'c1', outcome: 'completed', credits: 1.5 },
    invalid: [
      { childKey: 'c1', outcome: 'finished', credits: 1.5 }, // enum
      { childKey: 'c1', outcome: 'completed', credits: -1 }, // boundary: one below minimum:0
    ],
    note: 'hand-written',
  },
  SubagentEndReturn: nullReturn,
  FormatDeviationPayload: {
    valid: { rule: 'unparsed', model: 'm', sampleHash: rep64 },
    invalid: [
      { rule: 'unparsed', model: 'm', sampleHash: 'xyz' }, // pattern: 64 hex digits
      { rule: 'unparsed', model: 'm' }, // missing required sampleHash
    ],
    note: 'the hash rather than the sample: the sample is model output and must not travel into a hook payload',
  },
  FormatDeviationReturn: nullReturn,
  ShutdownPayload: {
    valid: { reason: 'close' },
    invalid: [
      { reason: 'crash' }, // enum
      {}, // missing required reason
    ],
    note: 'hand-written',
  },
  ShutdownReturn: nullReturn,
}

const toolCardOk: Json = {
  title: 'monthly sales',
  actions: [{ id: 'export', label: 'Export' }],
}

const goalOk = {
  id: 'goal-1',
  revision: 1,
  objective: 'Deliver a patch',
  phase: 'active',
  rounds: 0,
  maxRounds: 2,
  creditsUsed: 0,
  budgetCredits: 10,
}
const SLOTS_SAMPLES: Record<string, Sample> = {
  GoalSnapshot: {
    valid: goalOk,
    invalid: [
      { ...goalOk, phase: 'done' },
      { ...goalOk, maxRounds: 0 },
      { ...goalOk, maxRounds: 101 },
      { ...goalOk, budgetCredits: -1 },
      { ...goalOk, creditsUsed: -1 },
      { ...goalOk, revision: 0 },
      { ...goalOk, rounds: -1 },
      { ...goalOk, objective: '' },
    ],
    note: 'persistent goals have closed lifecycle states and bounded continuation limits',
  },
  UiSlotName: {
    valid: 'status.line',
    invalid: ['statusline', 'primary', 1],
    note: "the four UI slot names are a closed enum; 'primary' is a model slot and belongs to a different set entirely",
  },
  ToolCardInlinePayload: {
    valid: toolCardOk,
    invalid: [
      { ...toolCardOk, chart: { kind: 'pie', series: [] } }, // enum: bar and line only
      { ...toolCardOk, actions: [{ id: 'Bad Id', label: 'y' }] }, // pattern: lower-case, no spaces
      { title: rep(257) }, // boundary: one over maxLength:256
      { ...toolCardOk, actions: Array.from({ length: 9 }, () => ({ id: 'a', label: 'b' })) }, // boundary: one over maxItems:8
    ],
    note: 'the richest of the four payloads, and the only one that can carry a chart',
  },
  SidebarActionPayload: {
    valid: { id: 'rerun', label: 'Re-run', icon: 'arrow', disabled: false },
    invalid: [
      { id: 'Re Run', label: 'Re-run' }, // pattern
      { id: 'rerun' }, // missing required label
      { id: 'rerun', label: rep(65) }, // boundary: one over maxLength:64
    ],
    note: 'hand-written; the id pattern is the same one the card actions use, so both are addressable the same way',
  },
  StatusLinePayload: {
    valid: { text: 'Goal active', level: 'info', goal: goalOk },
    invalid: [
      { text: 'x', level: 'debug' }, // enum
      { text: 'x' }, // missing required level
      { text: rep(513), level: 'info' }, // boundary: one over maxLength:512
      { text: 'x', level: 'info', onClick: 'fn' }, // additionalProperties:false - a slot carries data, never behaviour
      { text: 'x', level: 'info', goal: { ...goalOk, phase: 'done' } },
    ],
    note: 'the closed-object negative matters here: a slot payload crosses a process boundary, so a function-shaped key must be refused rather than dropped',
  },
  NotificationPayload: {
    valid: { title: 'done', body: 'the turn finished', link: 'https://example.invalid/x' },
    invalid: [
      { title: 'done' }, // missing required body
      { title: 'done', body: rep(4097) }, // boundary: one over maxLength:4096
      { title: 'done', body: 'x', link: rep(2049) }, // boundary: one over maxLength:2048
    ],
    note: 'hand-written',
  },
}

const FORMAT_SAMPLES: Record<string, Sample> = {
  UriFormat: {
    valid: 'https://example.com/a?b=c#d',
    invalid: [
      'not a uri', // no scheme
      'http://', // library-level difference, see KNOWN_DIFFS (delete the entry → falls back to "both must reject" → goes red)
    ],
    note: "comparing the format checkers themselves: ajv-formats' uri regex vs the new URL() checker the generated module registers",
  },
  DateTimeFormat: {
    valid: '2026-09-07T00:00:00Z',
    invalid: [
      'not-a-date',
      '',
      '2026-09-07',
      '2026-02-30T00:00:00Z',
      '1900-02-29T00:00:00Z',
      '2026-09-07T24:00:00Z',
    ],
    note: "comparing the format checkers themselves: ajv-formats' date-time vs the generated module's calendar-aware check",
  },
}

// ---------------------------------------------------------------------------
// The generic loop: every comparison entry runs 1 valid sample and N invalid ones, and every sample
// is looked up in KNOWN_DIFFS first.

type ParityTarget = { check: (x: unknown) => boolean; schema: TSchema }

function preview(x: unknown): string {
  if (x === undefined) return 'undefined'
  if (typeof x === 'number' && Number.isNaN(x)) return 'NaN'
  const s = JSON.stringify(x) ?? String(x)
  return s.length > 72 ? `${s.slice(0, 72)}…(${s.length} chars)` : s
}

function assertParity(target: ParityTarget, scope: string, name: string, x: unknown, expected: boolean) {
  const diff = matchDiff(scope, name, x)
  const actual = { ajv: target.check(x), typebox: Value.Check(target.schema, x) }
  if (diff) {
    // A registered library-level difference: assert the specific pair of verdicts from the table.
    // Delete the entry and this sample takes the generic assertion below instead, and goes red.
    expect(actual, diff.reason).toEqual({ ajv: diff.ajv, typebox: diff.typebox })
    return
  }
  expect(actual).toEqual({ ajv: expected, typebox: expected })
}

describe('persisted tool policy envelope ajv ↔ TypeBox parity', () => {
  const keys = ['resolvedPolicy', 'executionDomain', 'definitionFingerprint', 'policyHash'] as const
  const withoutEnvelope = (value: Json): Json => {
    const copy = clone(value)
    for (const key of keys) delete copy[key]
    return copy
  }
  const eachPartial = (value: Json): Json[] =>
    keys.map((missing) => {
      const copy = clone(value)
      delete copy[missing]
      return copy
    })
  const hookFull: Json = {
    toolUseId: 't1',
    name: 'read',
    args: {},
    meta: toolMetaOk,
    actor: parityActor,
    taint: false,
    resolvedPolicy: resolvedToolCallPolicyOk,
    executionDomain: 'workspace',
    definitionFingerprint: rep64,
    policyHash: 'b'.repeat(64),
  }
  const cases: Array<[string, string, TSchema, Json]> = [
    [SESSION_ID, 'ToolCall', SessionGen.ToolCall, toolCallOk],
    [SESSION_ID, 'ToolCallState', SessionGen.ToolCallState, toolCallStateOk],
    [HOOKS_ID, 'ToolCallPayload', HooksGen.ToolCallPayload, hookFull],
  ]

  it.each(cases)(
    '%s#/$defs/%s accepts absent/full and rejects every partial envelope',
    (scope, name, schema, full) => {
      const target = { check: ajvDef(scope, name), schema }
      assertParity(target, scope, name, withoutEnvelope(full), true)
      assertParity(target, scope, name, full, true)
      for (const partial of eachPartial(full)) assertParity(target, scope, name, partial, false)
    },
  )

  it('keeps the persisted-policy envelope all-or-none across every ToolCallState branch', () => {
    const target = {
      check: ajvDef(SESSION_ID, 'ToolCallState'),
      schema: SessionGen.ToolCallState,
    }
    const legacyCompatible = [
      { ...toolCallStateOk, status: 'planned' },
      { ...toolCallStateOk, status: 'awaiting_approval' },
      { ...toolCallStateOk, status: 'effect_pending', effectId: 'effect-1' },
      { ...toolCallStateOk, status: 'completed' },
      { ...toolCallStateOk, status: 'completed', effectId: 'effect-1' },
    ]
    const requiresEnvelope = [
      { ...toolCallStateOk, status: 'approved' },
      {
        ...toolCallStateOk,
        status: 'dispatch_pending',
        effectId: 'effect-1',
        dispatchAttempt: 1,
      },
      {
        ...toolCallStateOk,
        status: 'dispatched',
        effectId: 'effect-1',
        dispatchAttempt: 1,
        dispatchPhase: 'may_have_sent',
      },
      {
        ...toolCallStateOk,
        status: 'responded',
        effectId: 'effect-1',
        dispatchAttempt: 1,
        dispatchPhase: 'responded',
      },
      {
        ...toolCallStateOk,
        status: 'completed',
        effectId: 'effect-1',
        dispatchAttempt: 1,
        dispatchPhase: 'responded',
      },
    ]
    for (const full of legacyCompatible) {
      assertParity(target, SESSION_ID, 'ToolCallState', full, true)
      assertParity(target, SESSION_ID, 'ToolCallState', withoutEnvelope(full), true)
      for (const partial of eachPartial(full))
        assertParity(target, SESSION_ID, 'ToolCallState', partial, false)
    }
    for (const full of requiresEnvelope) {
      assertParity(target, SESSION_ID, 'ToolCallState', full, true)
      assertParity(target, SESSION_ID, 'ToolCallState', withoutEnvelope(full), false)
      for (const partial of eachPartial(full))
        assertParity(target, SESSION_ID, 'ToolCallState', partial, false)
    }
  })
})

describe('tool-call dispatch state ajv ↔ TypeBox parity', () => {
  const target = {
    check: ajvDef(SESSION_ID, 'ToolCallState'),
    schema: SessionGen.ToolCallState,
  }
  const state = (status: string, patch: Json = {}): Json => ({
    ...toolCallStateOk,
    status,
    ...patch,
  })
  const legacyState = (status: string, patch: Json = {}): Json => {
    const value = state(status, patch)
    for (const key of ['resolvedPolicy', 'executionDomain', 'definitionFingerprint', 'policyHash'])
      delete value[key]
    return value
  }

  const valid = [
    state('planned'),
    state('awaiting_approval'),
    state('approved'),
    state('dispatch_pending', { effectId: 'effect-1', dispatchAttempt: 1 }),
    state('dispatch_pending', {
      effectId: 'effect-1',
      dispatchAttempt: 2,
      dispatchPhase: 'not_sent',
      executionDomain: 'host-computer-use',
    }),
    state('effect_pending', { effectId: 'effect-1' }),
    state('dispatched', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'may_have_sent',
    }),
    state('responded', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'responded',
    }),
    state('completed'),
    state('completed', { effectId: 'effect-1' }),
    state('completed', {
      effectId: 'effect-1',
      dispatchAttempt: 2,
      dispatchPhase: 'responded',
    }),
  ]
  const invalid = [
    legacyState('approved'),
    legacyState('dispatch_pending', { effectId: 'effect-1', dispatchAttempt: 1 }),
    legacyState('dispatched', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'may_have_sent',
    }),
    legacyState('responded', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'responded',
    }),
    legacyState('completed', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'responded',
    }),
    state('planned', { effectId: 'effect-1' }),
    state('awaiting_approval', { dispatchPhase: 'not_sent' }),
    state('approved', { dispatchAttempt: 1 }),
    state('dispatch_pending', { dispatchAttempt: 1 }),
    state('dispatch_pending', { effectId: 'effect-1' }),
    state('dispatch_pending', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'may_have_sent',
    }),
    state('dispatch_pending', {
      effectId: 'effect-1',
      dispatchAttempt: 2,
      dispatchPhase: 'not_sent',
      executionDomain: 'workspace',
    }),
    state('effect_pending'),
    state('effect_pending', { effectId: 'effect-1', dispatchAttempt: 1 }),
    state('effect_pending', { effectId: 'effect-1', dispatchPhase: 'may_have_sent' }),
    state('effect_pending', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'responded',
    }),
    state('dispatched', { dispatchAttempt: 1, dispatchPhase: 'may_have_sent' }),
    state('dispatched', { effectId: 'effect-1', dispatchPhase: 'may_have_sent' }),
    state('dispatched', { effectId: 'effect-1', dispatchAttempt: 1 }),
    state('dispatched', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'not_sent',
    }),
    state('responded', { dispatchAttempt: 1, dispatchPhase: 'responded' }),
    state('responded', { effectId: 'effect-1', dispatchPhase: 'responded' }),
    state('responded', { effectId: 'effect-1', dispatchAttempt: 1 }),
    state('responded', {
      effectId: 'effect-1',
      dispatchAttempt: 1,
      dispatchPhase: 'may_have_sent',
    }),
    state('completed', { dispatchPhase: 'responded' }),
    state('completed', { effectId: 'effect-1', dispatchPhase: 'may_have_sent' }),
    state('completed', { dispatchAttempt: 1, dispatchPhase: 'responded' }),
    state('completed', { effectId: 'effect-1', dispatchAttempt: 1 }),
    state('completed', {
      effectId: 'effect-1',
      dispatchAttempt: 0,
      dispatchPhase: 'not_sent',
    }),
    state('completed', {
      effectId: 'effect-1',
      dispatchAttempt: 3,
      dispatchPhase: 'responded',
    }),
  ]

  it('accepts every valid state combination in both validators', () => {
    for (const sample of valid) assertParity(target, SESSION_ID, 'ToolCallState', sample, true)
  })

  it('rejects every impossible combination in both validators', () => {
    for (const sample of invalid) assertParity(target, SESSION_ID, 'ToolCallState', sample, false)
  })
})

function runParity(
  label: string,
  scope: string,
  targets: Record<string, ParityTarget>,
  samples: Record<string, Sample>,
) {
  describe(`${label}: ajv ↔ TypeBox parity per $def`, () => {
    for (const [name, target] of Object.entries(targets)) {
      const sample = samples[name]
      it(`${name} has a registered sample`, () => {
        expect(sample, `${label}#/$defs/${name} has no registered comparison sample`).toBeDefined()
      })
      if (!sample) continue
      // A sample whose `invalid` list is empty satisfies every coverage guard in this file while
      // pinning nothing at all: a valid-only sample agrees with both validators for any schema down
      // to `true`, so an entry could be fully registered, fully compared, and still assert nothing
      // about the constraints the generator is supposed to preserve. One negative is the floor.
      it(`${name} has at least one negative sample`, () => {
        expect(
          sample.invalid.length,
          `${label}#/$defs/${name} registers no invalid sample, so nothing about it is pinned`,
        ).toBeGreaterThan(0)
      })
      // KNOWN_DIFFS is resolved at collection time — matchDiff is called once here — so whether an
      // entry is consumed is settled before any it runs, and the zombie-entry guard at the end does
      // not depend on test execution order.
      matchDiff(scope, name, sample.valid)
      for (const bad of sample.invalid) matchDiff(scope, name, bad)

      it(`${name}: valid sample — ajv and TypeBox agree (${sample.note})`, () => {
        assertParity(target, scope, name, sample.valid, true)
      })
      sample.invalid.forEach((bad, i) => {
        it(`${name}: invalid[${i}] ${preview(bad)} — ajv and TypeBox agree`, () => {
          assertParity(target, scope, name, bad, false)
        })
      })
    }
  })
}

function fromSchemaDefs(fileId: string, defs: Record<string, TSchema>): Record<string, ParityTarget> {
  const out: Record<string, ParityTarget> = {}
  for (const [name, schema] of Object.entries(defs)) out[name] = { check: ajvDef(fileId, name), schema }
  return out
}

function fromFormatDefs(): Record<string, ParityTarget> {
  const out: Record<string, ParityTarget> = {}
  for (const [name, schema] of Object.entries(FORMAT_DEFS)) {
    const check = FORMAT_AJV[name]
    if (!check) throw new Error(`no ajv checker registered for format target ${name}`)
    out[name] = { check, schema }
  }
  return out
}

// The self-owned schema documents, as (file name, parsed document, ajv $id, sample table) tuples.
// The sample table is part of the tuple rather than looked up by $id so that a document physically
// cannot be registered without one; the $defs table is reached through DEFS_BY_FILE, and the drift
// guards at the end of the file compare all of it in both directions and check that this list itself
// matches what is on disk.
const presetFixtures = loadJsonl(`${pkgRoot}fixtures/configs/preset.jsonl`) as Array<
  FixtureRow & { kind: string }
>
describe('preset consumer spellings: positive fixture parity', () => {
  it.each(presetFixtures.filter((row) => row.kind === 'valid'))('$id', (row) => {
    expect(ajvDef(PRESET_ID, 'PresetDoc')(row.payload)).toBe(true)
    expect(Value.Check(PresetGen.PresetDoc, row.payload)).toBe(true)
  })
})
const PRESET_DEFS: Record<string, TSchema> = {
  CompositionPatch: PresetGen.CompositionPatch,
  PresetDoc: PresetGen.PresetDoc,
  RouteTable: PresetGen.RouteTable,
  RouteTarget: PresetGen.RouteTarget,
  HookEvent: PresetGen.HookEvent,
}
const PRESET_SAMPLES: Record<string, Sample> = {
  CompositionPatch: {
    valid: {
      providers: { loop: { provider: 'default', version: '1.0.0' } },
      tools: ['read'],
      toolPolicy: { readOnly: true },
    },
    invalid: [
      { unknown: true },
      { loop: { provider: 'default', version: '1.0.0' } },
      { providers: { loop: { provider: 'default' } } },
      { tools: ['read', 'read'] },
    ],
    note: 'Preset composition selects closed plugin identities and unique tool names',
  },
  PresetDoc: {
    valid: byId(presetFixtures, 'preset-full'),
    invalid: presetFixtures.filter((r) => r.kind === 'invalid').map((r) => r.payload),
    note: 'language-neutral config fixtures, including every protected operation',
  },
  RouteTable: MODEL_SAMPLES.RouteTable as Sample,
  RouteTarget: MODEL_SAMPLES.RouteTarget as Sample,
  HookEvent: HOOKS_SAMPLES.HookEvent as Sample,
}

const task20Fixtures = loadJsonl(`${pkgRoot}fixtures/configs/task20.jsonl`) as Array<
  FixtureRow & { kind: string; name: string }
>
AGNES_SAMPLES.SessionLegacyListParams = {
  valid: {
    q: { cwd: '/work', prefix: 'x', text: 'hello' },
    cursor: 'c1',
    limit: 20,
    includePromptTitles: true,
  },
  invalid: (AGNES_SAMPLES.SessionListParams as Sample).invalid,
  note: 'ordinary filters can be combined with a cursor, limit and prompt titles',
}
AGNES_SAMPLES.SessionSidebarListParams = {
  valid: { sidebar: { groupId: 'unassigned' }, cursor: rep(4096), limit: 5 },
  invalid: [
    { sidebar: { groupId: 'unknown' } },
    { sidebar: { groupId: 'unassigned' }, cursor: rep(4097) },
    { sidebar: { groupId: 'unassigned' }, q: {} },
  ],
  note: 'sidebars use scoped cursors and cannot mix legacy filters',
}
AGNES_SAMPLES.SessionActivityParams = {
  valid: {},
  invalid: [{ principalId: 'another' }],
  note: 'principal comes only from authenticated context',
}
AGNES_SAMPLES.SessionActivity = {
  valid: { sessionId: 'session-1', state: 'waiting', waiting: 'approval', reason: 'parked' },
  invalid: [
    { sessionId: 'session-1', state: 'done' },
    { sessionId: '', state: 'idle' },
    { sessionId: 'session-1', state: 'idle', reason: 'finished' },
  ],
  note: 'waiting names what the owner must do; reason is how the last turn ended',
}
AGNES_SAMPLES.SessionActivityResult = {
  valid: { items: [AGNES_SAMPLES.SessionActivity.valid, { sessionId: 'session-2', state: 'running' }] },
  invalid: [{}, { items: [{ state: 'running' }] }],
  note: 'idle sessions are not listed',
}
AGNES_SAMPLES.SessionGroupsParams = {
  valid: {},
  invalid: [{ principalId: 'another' }],
  note: 'principal comes only from authenticated context',
}
AGNES_SAMPLES.SessionGroup = {
  valid: { groupId: 'pinned', total: 0, revision: 'instance:1', ready: true, lastMessageAt: null },
  invalid: [{ groupId: 'unassigned' }],
  note: 'summary contains no session bodies',
}
AGNES_SAMPLES.SessionGroupsResult = {
  valid: { items: [AGNES_SAMPLES.SessionGroup.valid], ready: true },
  invalid: [{ items: [] }, { items: [], ready: 'yes' }],
  note: 'global readiness controls initial selection',
}

// Extend the existing diagnostics parity contract: legacy bundles remain valid,
// while collector URLs or credential fields never become part of the public DTO.
AGNES_SAMPLES.DiagnosticsExportResult!.invalid.push(
  ...[
    {
      enabled: false,
      includeContent: false,
      endpointHosts: ['https://collector.example/private?token=fixture'],
    },
    {
      enabled: false,
      includeContent: false,
      endpointHosts: ['collector.example'],
      headers: { authorization: 'fixture' },
    },
  ].map((telemetry) => ({ ...(AGNES_SAMPLES.DiagnosticsExportResult!.valid as object), telemetry })),
)
AGNES_SAMPLES.DiagnosticsExportResult!.valid = {
  ...(AGNES_SAMPLES.DiagnosticsExportResult!.valid as object),
  telemetry: {
    enabled: false,
    includeContent: false,
    endpointHosts: ['collector.example:4318', '[::1]:4318'],
  },
}

const task20Helpers = JSON.parse(readFileSync(`${pkgRoot}test/task20-samples.json`, 'utf8')) as Record<
  string,
  unknown
>
function configSample(name: string): Sample {
  return {
    valid: byId(task20Fixtures, `${name}-full`),
    invalid: task20Fixtures.filter((r) => r.name === name && r.kind === 'invalid').map((r) => r.payload),
    note: 'Task20 language-neutral configuration boundaries',
  }
}
function helperSample(name: string, invalid: unknown[]): Sample {
  return {
    valid: task20Helpers[name],
    invalid,
    note: 'Task20 helper-specific lower, upper, and closed-object boundaries',
  }
}
const PROFILE_SAMPLES: Record<string, Sample> = {
  CompositionPatch: PRESET_SAMPLES.CompositionPatch as Sample,
  CompositionSource: {
    valid: { layer: 'profile', name: 'local-dev' },
    invalid: [{ layer: 'unknown', name: 'local-dev' }, { layer: 'profile' }],
    note: 'Composition provenance is a closed source identity',
  },
  ApprovalMode: {
    valid: 'manual',
    invalid: ['automatic', '', null],
    note: 'approval mode is the closed manual/off/auto-review policy vocabulary',
  },
  ApprovalProfile: {
    valid: { mode: 'auto-review' },
    invalid: [{}, { mode: 'automatic' }, { mode: 'manual', extra: true }],
    note: 'the resolved approval policy is explicit and closed',
  },
  ComputerUseAppIdentity: {
    valid: {
      platform: 'win32',
      executablePath: 'C:\\Program Files\\Acme\\Acme.exe',
      publisherSha256: 'a'.repeat(64),
    },
    invalid: [
      { platform: 'win32', executablePath: 'C:\\Acme.exe', publisherSha256: 'A'.repeat(64) },
      { platform: 'darwin', bundleId: 'com.acme.app', teamId: 'ACME', signatureSha256: 'short' },
      { platform: 'linux', desktopId: 'acme.desktop', executablePath: '/usr/bin/acme' },
    ],
    note: 'application authority uses one closed platform-specific stable identity',
  },
  ComputerUseCapturePolicy: {
    valid: { maxImageDimension: 1456, maxBytesPerImage: 4 * 1024 * 1024 },
    invalid: [{ maxImageDimension: 1457 }, { maxCapturesPerHour: 0 }, { extra: true }],
    note: 'capture policy is closed and cannot exceed the reviewed hard maxima',
  },
  ComputerUseRetentionPolicy: {
    valid: { maxRecentPerSession: 100, ttlMs: 86_400_000 },
    invalid: [{ maxRecentPerSession: 101 }, { globalMaxBytes: 1024 }, { extra: true }],
    note: 'retention policy is closed and bounded by the reviewed maxima',
  },
  ComputerUseProfile: {
    valid: { enabled: false, appAccess: 'all', appAllowlist: [], capture: {}, retention: {} },
    invalid: [{ enabled: 'yes' }, { appAccess: 'some' }, { appAllowlist: [{}] }, { extra: true }],
    note: 'trusted profiles may declare the closed Computer Use policy',
  },
  ComputerUseRestriction: {
    valid: { enabled: false, appAccess: 'allowlist', appAllowlist: [], capture: { maxImageDimension: 1024 } },
    invalid: [
      { enabled: true },
      { appAccess: 'all' },
      { capture: { maxImageDimension: 1457 } },
      { extra: true },
    ],
    note: 'workspace Computer Use fragments can only express schema-level restrictions',
  },
  ResolvedComputerUseProfile: {
    valid: {
      enabled: false,
      appAccess: 'allowlist',
      appAllowlist: [],
      capture: {
        allowFullDesktop: false,
        maxImageDimension: 1456,
        maxBytesPerImage: 4 * 1024 * 1024,
        maxImagesPerResult: 1,
        maxImagesPerMutationResult: 2,
        maxImagesPerModelRequest: 4,
        maxCapturesPerHour: 120,
      },
      retention: {
        maxRecentPerSession: 100,
        ttlMs: 86_400_000,
        gcIntervalMs: 3_600_000,
        maxExtendedTtlMs: 604_800_000,
        globalMaxBytes: 1024 * 1024 * 1024,
      },
    },
    invalid: [{}, { enabled: false, appAccess: 'allowlist', appAllowlist: [], capture: {}, retention: {} }],
    note: 'resolved profiles materialize every Computer Use default',
  },
  CommandHookGrant: {
    valid: { source: 'workspace', configDigest: `sha256-${'a'.repeat(64)}`, workspaceRoot: 'C:/工作区' },
    invalid: [
      {},
      { source: 'other', configDigest: `sha256-${'a'.repeat(64)}`, workspaceRoot: '/work' },
      { source: 'data', configDigest: 'sha256-invalid', workspaceRoot: '/work' },
      { source: 'workspace', configDigest: `sha256-${'a'.repeat(64)}`, workspaceRoot: 'relative' },
      { source: 'workspace', configDigest: `sha256-${'a'.repeat(64)}`, workspaceRoot: 'C:relative' },
      { source: 'data', configDigest: `sha256-${'a'.repeat(64)}`, workspaceRoot: '/work', extra: true },
    ],
    note: 'Explicit trusted Hook grant requires source, digest and an absolute workspace',
  },
  CommandHooksPolicy: {
    valid: {
      trustedUnconfined: [
        { source: 'data', configDigest: `sha256-${'b'.repeat(64)}`, workspaceRoot: '/work' },
      ],
    },
    invalid: [
      {},
      { trustedUnconfined: true },
      { trustedUnconfined: [{}] },
      { trustedUnconfined: [], extra: true },
      {
        trustedUnconfined: Array.from({ length: 2 }, () => ({
          source: 'data',
          configDigest: `sha256-${'b'.repeat(64)}`,
          workspaceRoot: '/work',
        })),
      },
      {
        trustedUnconfined: Array.from({ length: 129 }, (_, i) => ({
          source: 'data',
          configDigest: `sha256-${'b'.repeat(64)}`,
          workspaceRoot: `/work/${i}`,
        })),
      },
    ],
    note: 'Trusted Hook policy is a closed object with at most 128 distinct grants',
  },
  ExtensionIsolationPolicy: {
    valid: { backend: 'seatbelt', extensions: { 'acme/plugin': 'required' } },
    invalid: [
      { extensions: { '*': 'required' } },
      { backend: 'other', extensions: {} },
      { extensions: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`acme/p${i}`, 'required'])) },
    ],
    note: 'R0 exact IDs, backend and bounded map',
  },
  ExtensionIsolationRequest: {
    valid: { extensions: { 'acme/plugin': 'preferred' } },
    invalid: [
      { backend: 'auto', extensions: {} },
      { extensions: { 'acme/plugin': 'off' } },
      { extensions: { 'acme/*': 'required' } },
    ],
    note: 'R0 workspace request cannot weaken or select backend',
  },
  Capability: helperSample('Capability', ['', 'A', 'a'.repeat(65), 'tools/invoke']),
  SeamName: helperSample('SeamName', ['provider', 'unknown']),
  SeamSelection: helperSample('SeamSelection', [{}, { provider: 'Bad Id' }, { provider: 'a', extra: 1 }]),
  ProviderSelection: helperSample('ProviderSelection', [
    {},
    { provider: 'bad id' },
    { provider: 'a', extra: 1 },
  ]),
  PackageRef: helperSample('PackageRef', [
    { id: '@agnes/base' },
    { id: 'x', source: 'builtin', tombstone: 'true' },
    { id: 'x', source: 'builtin', extra: true },
  ]),
  SecretRef: helperSample('SecretRef', ['RAW_FIXTURE', 'secret://ns/a/b', 'secret://../name']),
  Transport: helperSample('Transport', [
    { kind: 'tcp' },
    { kind: 'unix', auth: { sourceAuthSecrets: ['secret://a/b', 'secret://a/c', 'secret://a/d'] } },
    { kind: 'stdio', auth: { rotationGraceMs: -1 } },
    { kind: 'ws-tls', tls: { key: 'RAW_FIXTURE' } },
  ]),
  Policy: helperSample('Policy', [
    { workspacePackages: 'allow' },
    { capabilityCeiling: ['INVALID'] },
    { extra: true },
  ]),
  ReconcilePoint: {
    valid: 'immediate',
    invalid: ['later', '', null],
    note: 'Task 7 reconcile point is a closed immediate/turn/step vocabulary',
  },
  ReconcilePolicy: {
    valid: { point: 'turn', maxWaitMs: 250 },
    invalid: [
      { point: 'immediate', maxWaitMs: 1 },
      { point: 'turn', maxWaitMs: -1 },
      { point: 'step', maxWaitMs: 1.5 },
      { point: 'later' },
      { point: 'turn', extra: true },
    ],
    note: 'Task 7 maxWaitMs is optional and only applies to turn or step',
  },
  RuntimeProfileManifest: configSample('RuntimeProfileManifest'),
  ProfileFragment: configSample('ProfileFragment'),
  ResolvedProfile: configSample('ResolvedProfile'),
  ManagedPolicy: configSample('ManagedPolicy'),
  RouteDecl: MODEL_SAMPLES.RouteDecl as Sample,
  ModelRecord: MODEL_SAMPLES.ModelRecord as Sample,
  ModelCost: MODEL_SAMPLES.ModelCost as Sample,
  DecodeRule: MODEL_SAMPLES.DecodeRule as Sample,
  SlotName: MODEL_SAMPLES.SlotName as Sample,
  JsonValue: SESSION_SAMPLES.JsonValue as Sample,
}
const handoffDeclaration = {
  id: 'assist',
  workspace: 'Work',
  agent: 'acme/panel#assistant',
  prepare: 'panel.assist.prepare',
  start: 'panel.assist.start',
}
const EXTENSION_SAMPLES: Record<string, Sample> = {
  ClientHandoffActionId: { valid: 'assist', invalid: ['Assist', ''], note: 'Exact action selector' },
  ClientHandoffDeclaration: {
    valid: handoffDeclaration,
    invalid: [
      { ...handoffDeclaration, agent: 'ordinary-session' },
      { ...handoffDeclaration, sessionId: 'other' },
    ],
    note: 'Static action has no caller-selected target',
  },
  ClientHandoffDeclarations: {
    valid: [handoffDeclaration],
    invalid: [[], Array.from({ length: 17 }, () => handoffDeclaration)],
    note: 'Bounded action inventory',
  },
  UiComponentDeclaration: {
    valid: {
      kind: 'finance/diff@1',
      propsSchema: true,
      maxPropsBytes: 1024,
      fallback: 'Preset table',
      accessibility: { label: 'Differences', keyboard: true },
    },
    invalid: [
      {
        kind: 'finance/diff@1',
        propsSchema: true,
        maxPropsBytes: 0,
        fallback: 'Preset table',
        accessibility: { label: 'Differences', keyboard: true },
      },
      {
        kind: 'finance/diff@1',
        propsSchema: true,
        maxPropsBytes: 16385,
        fallback: 'Preset table',
        accessibility: { label: 'Differences', keyboard: true },
      },
      {
        kind: 'finance/diff@1',
        propsSchema: true,
        maxPropsBytes: 1024,
        fallback: 'Preset table',
        accessibility: { label: 'Differences', keyboard: false },
      },
    ],
    note: 'Reviewed custom UI declarations bound props bytes and require keyboard accessibility',
  },
  PluginProvide: {
    valid: 'channel',
    invalid: ['unknown', '', 1],
    note: 'Declared capabilities are labels, not authority',
  },
  PluginLocalizedText: {
    valid: { en: 'Hello' },
    invalid: [{}, { en: '' }, { en: 'Hello', fr: 'Salut' }],
    note: 'English fallback text',
  },
  AgentRef: {
    valid: '@acme/agent#work',
    invalid: ['work', '#work', '@acme/agent#'],
    note: 'Full Bundle reference',
  },
  BundleLaunch: {
    valid: { title: { en: 'Work' }, description: { en: 'Work' }, preset: 'safe' },
    invalid: [{}, { title: { en: 'Work' }, description: { en: 'Work' } }],
    note: 'Complete explicit launch block',
  },
  DeclaredAgent: {
    valid: {
      ref: 'acme/kit#work',
      launch: { title: { en: 'Work' }, description: { en: 'Work' }, preset: 'safe' },
    },
    invalid: [{}, { ref: 'work', launch: {} }],
    note: 'Static Bundle launch projection',
  },
  ApplicationTemplate: {
    valid: {
      id: 'acme',
      brand: { name: { en: 'Acme' } },
      agents: Array.from({ length: 64 }, (_, index) => `acme/kit#role${index}`),
      delegableAgents: Array.from({ length: 64 }, (_, index) => `acme/kit#role${index}`),
      delegatedFullAccess: true,
    },
    invalid: [
      {},
      { id: 'acme', delegatedFullAccess: false },
      { id: 'acme', brand: { unknown: true } },
      { id: 'acme', delegableAgents: Array.from({ length: 65 }, (_, index) => `acme/kit#role${index}`) },
    ],
    note: 'Application identity and presentation contract',
  },
  ApplicationWorkbench: {
    valid: { includes: ['pages', 'tools'], scenarios: [{ en: 'Investigate and sign' }] },
    invalid: [{ unknown: true }, { includes: ['unknown'] }, { tabs: Array(9).fill({}) }],
    note: 'Bounded application workbench contributions',
  },
  ApplicationWorkbenchText: {
    valid: { en: 'Review', 'zh-CN': '审阅' },
    invalid: [{ 'zh-CN': '审阅' }, { en: 'x'.repeat(2049) }],
    note: 'Localized workbench text requires bounded English fallback',
  },
  ApplicationPanelTab: {
    valid: {
      id: 'object',
      title: { en: 'Object' },
      order: -30,
      slot: 'workbench.panel',
      view: 'page',
      page: 'acme/kit#dossier',
    },
    invalid: [{}, { id: 'object', title: { en: 'Object' }, order: 0, slot: 'unknown', view: 'signatures' }],
    note: 'Only the declared workbench panel slot is admitted',
  },
  ApplicationWorkAction: {
    valid: {
      id: 'review',
      title: { en: 'Review' },
      prompt: { en: 'Review evidence' },
      agent: 'acme/kit#work',
      focusTab: 'object',
    },
    invalid: [{}, { id: 'review', title: { en: 'Review' }, prompt: { en: 'Review' }, agent: 'bare-agent' }],
    note: 'Work actions request an existing agent and editable prompt',
  },
  ApplicationWorkObject: {
    valid: { type: 'ncr', id: 'NCR-018' },
    invalid: [{}, { type: 'ncr', id: 'x'.repeat(129) }, { type: '../path', id: 'x' }],
    note: 'Object request context carries bounded type and identifier',
  },
  ApplicationAsset: {
    valid: {
      path: 'assets/mark.png',
      size: 8,
      mime: 'image/png',
      sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    invalid: [{ unknown: true }],
    note: 'Application static presentation contract',
  },
  ApplicationBrand: {
    valid: { name: { en: 'Acme' } },
    invalid: [{ unknown: true }],
    note: 'Application static presentation contract',
  },
  ApplicationPageRef: {
    valid: 'acme/kit#overview.details',
    invalid: ['home', 'acme/kit#'],
    note: 'Package-qualified presentation page',
  },
  ApplicationPresentation: {
    valid: { roles: { navigation: { packageId: 'acme/kit', clientId: 'ui' } } },
    invalid: [{ unknown: true }],
    note: 'Application static presentation contract',
  },
  ApplicationRoleTarget: {
    valid: { packageId: 'acme/kit', clientId: 'ui' },
    invalid: [{ unknown: true }],
    note: 'Application static presentation contract',
  },
  PresentationRole: {
    valid: 'navigation',
    invalid: ['unknown'],
    note: 'Application static presentation contract',
  },
  PluginMetadata: {
    valid: {
      displayName: 'Reports',
      summary: 'Find reports.',
      description: 'Search project reports.',
      docsUrl: 'https://example.org/docs',
      samplePrompt: { en: 'Find the March report.', 'zh-CN': '找出三月的报告。' },
      experimental: true,
    },
    invalid: [
      {
        displayName: 'Reports',
        summary: 'Find reports.',
        description: 'Search project reports.',
        samplePrompt: { 'zh-CN': '找出三月的报告。' },
      },
      {
        displayName: 'Reports',
        summary: 'Find reports.',
        description: 'Search project reports.',
        experimental: 'yes',
      },
      {
        displayName: '',
        summary: 'Find reports.',
        description: 'Search project reports.',
      },
      {
        displayName: 'Reports',
        summary: 'Find reports.',
        description: 'Search project reports.',
        category: 'unknown',
      },
      {
        displayName: 'Reports',
        summary: 'Find reports.',
        description: 'Search project reports.',
        docsUrl: 'http://example.org/docs',
      },
      {
        displayName: 'Reports',
        summary: 'Find reports.',
        description: 'Search project reports.',
        docsUrl: 'https://user:password@example.org/docs',
      },
    ],
    note: 'Author metadata remains bounded display data with credential-free documentation links',
  },
  PluginMetadataLocale: {
    valid: { summary: 'Find reports.', docsUrl: 'https://example.org/docs' },
    invalid: [
      { summary: '' },
      { summary: ' trailing ' },
      { docsUrl: 'http://example.org/docs' },
      { category: 'tools' },
    ],
    note: 'Locale overrides allow only public presentation fields',
  },
  Capabilities: helperSample('Capabilities', [
    { events: ['x'] },
    { tools: { prefix: 'BAD' } },
    { hooks: ['invalid'] },
    { slots: ['invalid'] },
    { resources: ['exec'] },
    { network: ['https://x'] },
    { artifacts: 'yes' },
    { subagent: 'yes' },
    { extra: true },
  ]),
  SkinTokenValue: {
    valid: '#fdfeff',
    invalid: ['', 'url(http://x)', '#fff;color:red', '#fff}', 'a'.repeat(257), '@import x'],
    note: 'Skin token value: non-empty, bounded, no url()/@/brace/semicolon',
  },
  SkinContribution: {
    valid: { id: 'midnight', name: '午夜', css: './skins/midnight/skin.css' },
    invalid: [
      {},
      { id: 'light', name: 'x', css: './a.css' },
      { id: 'a', name: '', css: './a.css' },
      { id: 'a', name: 'x', css: 'a.css' },
      { id: 'a', name: 'x', css: './a.css', extra: true },
      { id: 'a', name: 'x', css: './a.css', tokens: { '--t': { light: '#fff' } } },
      { id: 'a', name: 'x', css: './a.css', tokens: { '--t': { light: '#fff', dark: '#000', extra: 1 } } },
      { id: 'a', name: 'x', css: './a.css', tokens: { '--t': { light: 'url(http://x)', dark: '#000' } } },
      { id: 'a', name: 'x', css: './a.css', tokens: { '--t': { light: '#fff;color:red', dark: '#000' } } },
    ],
    note: 'Skin contribution: reserved id, closed object, both palette modes, and value charset',
  },
  ClientContribution: {
    valid: {
      entry: 'dist/client/index.js',
      styles: ['dist/client/index.css'],
      slots: ['workbench.panel'],
      requiresBackendRows: ['ext:community/feature'],
    },
    invalid: [
      {},
      { entry: '' },
      { entry: 'client.js', requiresBackendRows: ['ext:feature', 'ext:feature'] },
      { entry: 'client.js', requiresBackendRows: ['bad\0row'] },
      { entry: 'client.js', requiresBackendRows: Array.from({ length: 33 }, (_, i) => `row-${i}`) },
      { entry: 'dist/client/index.js', extra: true },
      { entry: 'dist/client/index.js', styles: ['x'], services: 'not-an-array' },
    ],
    note: 'Client contribution: entry required, closed object, reserved fields stay arrays (P1a)',
  },
  HomeContributionDeclaration: {
    valid: { id: 'reports', placement: 'primary' },
    invalid: [{ id: 'reports', placement: 'unknown' }, { placement: 'primary' }],
    note: 'Navigation contribution has an explicit bounded identity and placement',
  },
  ExtensionManifest: configSample('ExtensionManifest'),
  HookEvent: HOOKS_SAMPLES.HookEvent as Sample,
  UiSlotName: SLOTS_SAMPLES.UiSlotName as Sample,
  SeamName: PROFILE_SAMPLES.SeamName as Sample,
}
const LOCK_SAMPLES: Record<string, Sample> = {
  PackageLock: helperSample('PackageLock', [
    {},
    { ...(task20Helpers.PackageLock as Json), trust: 'untrusted' },
    { ...(task20Helpers.PackageLock as Json), integrity: 'md5-bad' },
  ]),
  Lockfile: configSample('Lockfile'),
  Capabilities: EXTENSION_SAMPLES.Capabilities as Sample,
  HookEvent: HOOKS_SAMPLES.HookEvent as Sample,
  UiSlotName: SLOTS_SAMPLES.UiSlotName as Sample,
  SeamName: PROFILE_SAMPLES.SeamName as Sample,
  SeamSelection: PROFILE_SAMPLES.SeamSelection as Sample,
  Capability: PROFILE_SAMPLES.Capability as Sample,
}
const DEPLOY_SAMPLES: Record<string, Sample> = { DeployManifest: configSample('DeployManifest') }
const JOBS_SAMPLES: Record<string, Sample> = {
  JsonValue: SESSION_SAMPLES.JsonValue as Sample,
  ContentBlock: SESSION_SAMPLES.ContentBlock as Sample,
  Schedule: helperSample('Schedule', [
    { kind: 'every', everyMs: 999 },
    { kind: 'at', at: -1 },
    { kind: 'at', at: '2026-09-09T00:00:00Z' },
    { kind: 'cron', expr: 'x'.repeat(129) },
    { kind: 'once', extra: true },
  ]),
  JobSpec: configSample('JobSpec'),
  JobStatus: configSample('JobStatus'),
}
const ProfileDefs: Record<string, TSchema> = {
  CompositionPatch: ProfileGen.CompositionPatch,
  CompositionSource: ProfileGen.CompositionSource,
  ApprovalMode: ProfileGen.ApprovalMode,
  ApprovalProfile: ProfileGen.ApprovalProfile,
  CommandHookGrant: ProfileGen.CommandHookGrant,
  CommandHooksPolicy: ProfileGen.CommandHooksPolicy,
  ComputerUseAppIdentity: ProfileGen.ComputerUseAppIdentity,
  ComputerUseCapturePolicy: ProfileGen.ComputerUseCapturePolicy,
  ComputerUseRetentionPolicy: ProfileGen.ComputerUseRetentionPolicy,
  ComputerUseProfile: ProfileGen.ComputerUseProfile,
  ComputerUseRestriction: ProfileGen.ComputerUseRestriction,
  ResolvedComputerUseProfile: ProfileGen.ResolvedComputerUseProfile,
  ExtensionIsolationPolicy: ProfileGen.ExtensionIsolationPolicy,
  ExtensionIsolationRequest: ProfileGen.ExtensionIsolationRequest,
  Capability: ProfileGen.Capability,
  SeamName: ProfileGen.SeamName,
  SeamSelection: ProfileGen.SeamSelection,
  ProviderSelection: ProfileGen.ProviderSelection,
  PackageRef: ProfileGen.PackageRef,
  SecretRef: ProfileGen.SecretRef,
  Transport: ProfileGen.Transport,
  Policy: ProfileGen.Policy,
  ReconcilePoint: ProfileGen.ReconcilePoint,
  ReconcilePolicy: ProfileGen.ReconcilePolicy,
  RuntimeProfileManifest: ProfileGen.RuntimeProfileManifest,
  ProfileFragment: ProfileGen.ProfileFragment,
  ManagedPolicy: ProfileGen.ManagedPolicy,
  ResolvedProfile: ProfileGen.ResolvedProfile,
  RouteDecl: ProfileGen.RouteDecl,
  DecodeRule: ProfileGen.DecodeRule,
  JsonValue: ProfileGen.JsonValue,
  ModelCost: ProfileGen.ModelCost,
  ModelRecord: ProfileGen.ModelRecord,
  SlotName: ProfileGen.SlotName,
}
const LockfileDefs: Record<string, TSchema> = {
  PackageLock: LockfileGen.PackageLock,
  Lockfile: LockfileGen.Lockfile,
  Capabilities: LockfileGen.Capabilities,
  HookEvent: LockfileGen.HookEvent,
  UiSlotName: LockfileGen.UiSlotName,
  SeamName: LockfileGen.SeamName,
  SeamSelection: LockfileGen.SeamSelection,
  Capability: LockfileGen.Capability,
}
const ExtensionManifestDefs: Record<string, TSchema> = {
  HomeContributionDeclaration: ExtensionManifestGen.HomeContributionDeclaration,
  ClientHandoffActionId: ExtensionManifestGen.ClientHandoffActionId,
  ClientHandoffDeclaration: ExtensionManifestGen.ClientHandoffDeclaration,
  ClientHandoffDeclarations: ExtensionManifestGen.ClientHandoffDeclarations,
  UiComponentDeclaration: ExtensionManifestGen.UiComponentDeclaration,
  PluginProvide: ExtensionManifestGen.PluginProvide,
  PluginLocalizedText: ExtensionManifestGen.PluginLocalizedText,
  AgentRef: ExtensionManifestGen.AgentRef,
  BundleLaunch: ExtensionManifestGen.BundleLaunch,
  DeclaredAgent: ExtensionManifestGen.DeclaredAgent,
  ApplicationTemplate: ExtensionManifestGen.ApplicationTemplate,
  ApplicationWorkbench: ExtensionManifestGen.ApplicationWorkbench,
  ApplicationWorkbenchText: ExtensionManifestGen.ApplicationWorkbenchText,
  ApplicationPanelTab: ExtensionManifestGen.ApplicationPanelTab,
  ApplicationWorkAction: ExtensionManifestGen.ApplicationWorkAction,
  ApplicationWorkObject: ExtensionManifestGen.ApplicationWorkObject,
  ApplicationAsset: ExtensionManifestGen.ApplicationAsset,
  ApplicationBrand: ExtensionManifestGen.ApplicationBrand,
  ApplicationPresentation: ExtensionManifestGen.ApplicationPresentation,
  ApplicationPageRef: ExtensionManifestGen.ApplicationPageRef,
  ApplicationRoleTarget: ExtensionManifestGen.ApplicationRoleTarget,
  PresentationRole: ExtensionManifestGen.PresentationRole,

  PluginMetadata: ExtensionManifestGen.PluginMetadata,
  PluginMetadataLocale: ExtensionManifestGen.PluginMetadataLocale,
  Capabilities: ExtensionManifestGen.Capabilities,
  ClientContribution: ExtensionManifestGen.ClientContribution,
  SkinContribution: ExtensionManifestGen.SkinContribution,
  SkinTokenValue: ExtensionManifestGen.SkinTokenValue,
  ExtensionManifest: ExtensionManifestGen.ExtensionManifest,
  HookEvent: ExtensionManifestGen.HookEvent,
  UiSlotName: ExtensionManifestGen.UiSlotName,
  SeamName: ExtensionManifestGen.SeamName,
}
const DeployManifestDefs: Record<string, TSchema> = { DeployManifest: DeployManifestGen.DeployManifest }
const JobsDefs: Record<string, TSchema> = {
  JsonValue: JobsGen.JsonValue,
  Schedule: JobsGen.Schedule,
  JobSpec: JobsGen.JobSpec,
  JobStatus: JobsGen.JobStatus,
  ContentBlock: JobsGen.ContentBlock,
}

const task21Samples = JSON.parse(readFileSync(`${pkgRoot}test/task21-samples.json`, 'utf8')) as Record<
  string,
  Record<string, Sample>
>
function task21Group(name: string): Record<string, Sample> {
  const group = task21Samples[name]
  if (!group || typeof group !== 'object' || Array.isArray(group))
    throw new Error(`missing Task21 sample group: ${name}`)
  return group
}
const TASK21_SAMPLES = {
  authz: task21Group('authz'),
  channel: task21Group('channel'),
  bridge: task21Group('bridge'),
}
const AuthzDefs: Record<string, TSchema> = {
  Actor: AuthzGen.Actor,
  Target: AuthzGen.Target,
  Action: AuthzGen.Action,
  RowScope: AuthzGen.RowScope,
  Decision: AuthzGen.Decision,
}
const ChannelDefs: Record<string, TSchema> = {
  Credential: ChannelGen.Credential,
  ApprovalAction: ChannelGen.ApprovalAction,
  DirectoryEntry: ChannelGen.DirectoryEntry,
  ChannelCapabilities: ChannelGen.ChannelCapabilities,
  ChannelManifest: ChannelGen.ChannelManifest,
  JwtCredential: ChannelGen.JwtCredential,
  SourceAuthCredential: ChannelGen.SourceAuthCredential,
  PortalIdentityCredential: ChannelGen.PortalIdentityCredential,
  LocalCredential: ChannelGen.LocalCredential,
  SurfaceAuthCredential: ChannelGen.SurfaceAuthCredential,
  Auth: ChannelGen.Auth,
  ChannelCredential: ChannelGen.ChannelCredential,
}
const BridgeDefs: Record<string, TSchema> = {
  JsonValue: BridgeGen.JsonValue,
  BridgeMethod: BridgeGen.BridgeMethod,
  BridgeRequest: BridgeGen.BridgeRequest,
  BridgeResponse: BridgeGen.BridgeResponse,
  ToolsInvokeParams: BridgeGen.ToolsInvokeParams,
}
const workerIdentity = {
  treeHash: 'a'.repeat(64),
  resourceRevision: 'b'.repeat(64),
  compositeRevision: 'c'.repeat(64),
}
const workerArtifact = {
  encoding: 'base64',
  canonicalBase64: 'e30=',
  digest: `sha256-${'d'.repeat(64)}`,
  identity: workerIdentity,
}
const WorkerDefs: Record<string, TSchema> = {
  WorkerGeneration: WorkerGen.WorkerGeneration,
  RuntimeTargetIdentity: WorkerGen.RuntimeTargetIdentity,
  RuntimeTargetArtifact: WorkerGen.RuntimeTargetArtifact,
  RuntimeStaleFrame: WorkerGen.RuntimeStaleFrame,
  RuntimeConvergenceRow: WorkerGen.RuntimeConvergenceRow,
  RuntimeConvergenceReport: WorkerGen.RuntimeConvergenceReport,
  RuntimeBootReadyFrame: WorkerGen.RuntimeBootReadyFrame,
  RuntimeConvergedFrame: WorkerGen.RuntimeConvergedFrame,
  RuntimeApplyFailedFrame: WorkerGen.RuntimeApplyFailedFrame,
}
const WorkerSamples: Record<string, Sample> = {
  WorkerGeneration: {
    valid: 1,
    invalid: [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, '1'],
    note: 'hand-written safe-integer boundaries for the daemon-to-worker process generation',
  },
  RuntimeTargetIdentity: {
    valid: workerIdentity,
    invalid: [
      { ...workerIdentity, treeHash: rep(63) },
      { ...workerIdentity, resourceRevision: rep(65) },
      { treeHash: workerIdentity.treeHash, resourceRevision: workerIdentity.resourceRevision },
      { ...workerIdentity, extra: true },
    ],
    note: 'all three complete target identities are required lower-case SHA-256 values',
  },
  RuntimeTargetArtifact: {
    valid: workerArtifact,
    invalid: [
      { ...workerArtifact, encoding: 'utf8' },
      { ...workerArtifact, canonicalBase64: '' },
      { ...workerArtifact, canonicalBase64: 'e30' },
      // 16,777,216 is divisible by four; the next representable canonical base64 length is four over.
      { ...workerArtifact, canonicalBase64: 'A'.repeat(16_777_220) },
      { ...workerArtifact, digest: `sha256-${rep(63)}` },
      { ...workerArtifact, digest: rep64 },
      { ...workerArtifact, identity: { ...workerIdentity, compositeRevision: rep(63) } },
      { ...workerArtifact, extra: true },
    ],
    note: 'bounded canonical standard base64, prefixed SHA-256 digest and complete identity',
  },
  RuntimeStaleFrame: {
    valid: { type: 'runtime.stale', artifact: workerArtifact },
    invalid: [
      { type: 'runtime.stale' },
      { type: 'runtime.stale', target: workerArtifact },
      { type: 'runtime.stale', tree: {}, resource: {} },
      { type: 'runtime.stale', resourceRevision: workerIdentity.resourceRevision },
      { type: 'runtime.other', artifact: workerArtifact },
      { type: 'runtime.stale', artifact: workerArtifact, extra: true },
    ],
    note: 'runtime.stale carries exactly one complete artifact and no split or lookup payload',
  },
  RuntimeConvergenceRow: {
    valid: { id: 'ext:demo', state: 'active' },
    invalid: [{ id: '', state: 'active' }, { id: 'ext:demo', state: 'unknown' }, { state: 'active' }],
    note: 'one complete row id with a closed six-state report value',
  },
  RuntimeConvergenceReport: {
    valid: { hash: rep64, ok: true, rows: [{ id: 'ext:demo', state: 'active' }] },
    invalid: [
      { hash: rep(63), ok: true, rows: [] },
      { hash: rep64, rows: [] },
      { hash: rep64, ok: true, rows: [{ id: 'ext:demo' }] },
    ],
    note: 'qualified report is hash plus closed row states',
  },
  RuntimeBootReadyFrame: {
    valid: {
      type: 'runtime.boot_ready',
      workerKind: 'session',
      workerKey: '@shared',
      generation: 1,
      digest: workerArtifact.digest,
      identity: workerIdentity,
      source: 'lastGood',
    },
    invalid: [
      {
        type: 'runtime.boot_ready',
        workerKind: 'session',
        workerKey: '@shared',
        generation: 1,
        digest: workerArtifact.digest,
        identity: workerIdentity,
        source: 'probe',
      },
      {
        type: 'runtime.boot_ready',
        workerKind: 'probe',
        workerKey: '@shared',
        generation: 1,
        digest: workerArtifact.digest,
        identity: workerIdentity,
        source: 'bootstrap',
      },
    ],
    note: 'boot_ready is session/@shared plus lastGood or bootstrap of the applied artifact',
  },
  RuntimeConvergedFrame: {
    valid: {
      type: 'runtime.converged',
      workerKind: 'session',
      workerKey: '@shared',
      generation: 1,
      digest: workerArtifact.digest,
      identity: workerIdentity,
      report: { hash: workerIdentity.treeHash, ok: true, rows: [] },
    },
    invalid: [
      {
        type: 'runtime.converged',
        workerKind: 'session',
        workerKey: '@shared',
        generation: 1,
        digest: workerArtifact.digest,
        identity: workerIdentity,
      },
    ],
    note: 'converged carries the qualified complete report for the current desired digest',
  },
  RuntimeApplyFailedFrame: {
    valid: {
      type: 'runtime.apply_failed',
      workerKind: 'session',
      workerKey: '@shared',
      generation: 1,
      digest: workerArtifact.digest,
      identity: workerIdentity,
      phase: 'health',
      message: 'unhealthy',
    },
    invalid: [
      {
        type: 'runtime.apply_failed',
        workerKind: 'session',
        workerKey: '@shared',
        generation: 1,
        digest: workerArtifact.digest,
        identity: workerIdentity,
        phase: 'health',
      },
    ],
    note: 'apply_failed is qualified by generation/digest/identity and does not carry lastGood',
  },
}
const bridgeJsonSample = TASK21_SAMPLES.bridge.JsonValue
if (!bridgeJsonSample) throw new Error('missing bridge JsonValue sample')
bridgeJsonSample.invalid = [undefined, () => 1, Symbol('invalid-json')]
AGNES_SAMPLES.JwtCredential = TASK21_SAMPLES.channel.JwtCredential as Sample
AGNES_SAMPLES.SourceAuthCredential = TASK21_SAMPLES.channel.SourceAuthCredential as Sample
AGNES_SAMPLES.PortalIdentityCredential = TASK21_SAMPLES.channel.PortalIdentityCredential as Sample
AGNES_SAMPLES.LocalCredential = TASK21_SAMPLES.channel.LocalCredential as Sample
AGNES_SAMPLES.SurfaceAuthCredential = TASK21_SAMPLES.channel.SurfaceAuthCredential as Sample

const projectionRows = loadJsonl(`${pkgRoot}fixtures/projection/projection.jsonl`) as (FixtureRow & {
  name: string
  kind: string
})[]
const ProjectionSamples: Record<string, Sample> = Object.fromEntries(
  ['ProjectionCapability', 'ProjectionReadResult'].map((name) => [
    name,
    {
      valid: projectionRows.find((row) => row.name === name && row.kind === 'valid')?.payload,
      invalid: projectionRows
        .filter((row) => row.name === name && row.kind === 'invalid')
        .map((row) => row.payload),
      note: 'P1 checked-in boundary fixtures',
    },
  ]),
)

const serviceRows = loadJsonl(`${pkgRoot}fixtures/extension-service/service.jsonl`) as (FixtureRow & {
  name: string
  definition?: string
  kind: string
})[]
const ServiceSamples: Record<string, Sample> = Object.fromEntries(
  [
    'ServiceCapability',
    'ExtensionCallParams',
    'ExtensionCallResult',
    'ExtensionAckParams',
    'ExtensionCallError',
  ].map((name) => [
    name,
    {
      valid: serviceRows.find((row) => (row.definition ?? row.name) === name && row.kind === 'valid')
        ?.payload,
      invalid: serviceRows
        .filter((row) => (row.definition ?? row.name) === name && row.kind === 'invalid')
        .map((row) => row.payload),
      note: 'S1 boundary fixtures',
    },
  ]),
)
Object.assign(ServiceSamples, {
  ProfileDecisionAnswerResult: SESSION_SAMPLES.DecisionCommandReceipt,
  BoundWakeEnqueueParams: {
    valid: {
      target: { bindingId: 'binding' },
      idempotencyKey: 'one',
      event: { name: 'report.done', summary: 'Done' },
    },
    invalid: [{ sessionId: 'forged' }],
    note: 'Bound target',
  },
  BoundWakeReadParams: { valid: { wakeId: 'wake' }, invalid: [{}], note: 'Owned wake receipt' },
  BoundWakeReceipt: { valid: { wakeId: 'wake', state: 'queued' }, invalid: [{}], note: 'Durable wake' },
  ServiceEffectPolicy: {
    valid: {
      isDestructive: true,
      isOpenWorld: true,
      replay: 'never',
      requiresApproval: 'always',
      approvalScopes: [],
    },
    invalid: [{}],
    note: 'Reviewed policy',
  },
  ProfileServiceClientModuleBinding: {
    valid: { rowId: 'web:acme/panel', bindingDigest: 'a'.repeat(64) },
    invalid: [{ rowId: 'web:acme/panel' }, { rowId: 'ext:acme/panel', bindingDigest: 'a'.repeat(64) }],
    note: 'The private relay requires both row and freshness digest',
  },
  ProfileServiceCallParams: {
    valid: {
      extension: 'acme/dashboard',
      service: 'report.query',
      input: {},
      sessionReads: ['owned-session'],
    },
    invalid: [
      { actor: 'forged' },
      ...[
        [''],
        ['x'.repeat(513)],
        ['duplicate', 'duplicate'],
        Array.from({ length: 17 }, (_, n) => String(n)),
      ].map((sessionReads) => ({
        extension: 'acme/dashboard',
        service: 'report.query',
        input: {},
        sessionReads,
      })),
    ],
    note: 'Profile query requests bounded session read access; the authenticated ingress grants it',
  },
  ProfileServiceOperationParams: {
    valid: { extension: 'acme/dashboard', service: 'report.query', operationId: 'one' },
    invalid: [{}],
    note: 'Owned receipt',
  },
  ProfileServiceReceipt: {
    valid: { operationId: 'one', state: 'unknown' },
    invalid: [{}],
    note: 'Effect receipt',
  },
  ProfileServiceCallResult: { valid: { output: {} }, invalid: [{}], note: 'Profile query or effect result' },
  ProfileDecisionsListParams: { valid: {}, invalid: [{ actor: 'forged' }], note: 'Profile decisions' },
  ProfileDecisionsListResult: { valid: { decisions: [] }, invalid: [{}], note: 'Profile decisions' },
  ProfileDecisionAnswerParams: {
    valid: {
      handle: { id: 'one', sessionId: null, profileId: 'default' },
      revision: 1,
      commandId: 'answer',
      response: { option: 'allowed-once', value: null },
    },
    invalid: [{}],
    note: 'Authenticated answer',
  },
})
for (const name of ['ExtensionCallParams', 'ExtensionCallResult', 'ExtensionAckParams', 'ExtensionCallError'])
  AGNES_SAMPLES[name] = ServiceSamples[name] as Sample

function surfaceSamples(): Record<string, Sample> {
  const rows = loadJsonl(`${pkgRoot}fixtures/surface/surface.jsonl`) as (FixtureRow & {
    name: string
    kind: string
  })[]
  return Object.fromEntries(
    Object.keys(SurfaceDoc.$defs as Json).map((name) => [
      name,
      {
        valid: rows.find((row) => row.name === name && row.kind === 'valid')?.payload,
        invalid: rows.filter((row) => row.name === name && row.kind === 'invalid').map((row) => row.payload),
        note: 'F1 checked-in artifact and instance boundary fixtures',
      },
    ]),
  )
}

const PackageAdminRows = loadJsonl(`${pkgRoot}fixtures/package-admin/package-admin.jsonl`) as (FixtureRow & {
  name: string
  kind: string
  target: string
  side?: 'params' | 'result'
})[]
const PackageAdminSamples: Record<string, Sample> = Object.fromEntries(
  Object.keys(PackageAdminDoc.$defs as Json).map((name) => [
    name,
    {
      valid: PackageAdminRows.find(
        (row) => row.target === 'config' && row.name === name && row.kind === 'valid',
      )?.payload,
      invalid: PackageAdminRows.filter(
        (row) => row.target === 'config' && row.name === name && row.kind === 'invalid',
      ).map((row) => row.payload),
      note: 'PM4 checked-in management and supply-chain boundary fixtures',
    },
  ]),
)

const additiveScope = { profile: 'default', clientId: 'browser', commandId: 'request-1' }
const additiveApproval = {
  approvalId: 'approval-1',
  packageId: 'acme/panel',
  moduleClientId: 'panel',
  rowId: 'web:acme/panel',
  approvedAt: '2026-12-08T00:00:00Z',
}
const additiveReview = {
  id: 'review-1',
  packageId: additiveApproval.packageId,
  version: '1.0.0',
  source: { type: 'file', ref: 'file:./candidate.tgz' },
  rowId: additiveApproval.rowId,
  moduleClientId: additiveApproval.moduleClientId,
  integrity: 'sha256-' + 'a'.repeat(64),
  pages: ['workbench'],
  hasStyles: false,
}
const additiveConfirm = {
  valid: { ...additiveScope, reviewId: additiveReview.id },
  invalid: [{ ...additiveScope }, { ...additiveScope, reviewId: additiveReview.id, pages: ['workbench'] }],
  note: 'Confirmation supplies an opaque review ID, not a declared grant',
}
const bareAdditiveRoster = {
  revision: 'roster-1',
  serverTime: additiveApproval.approvedAt,
  modules: [],
  statuses: [],
}
const additiveRow = {
  rowId: additiveApproval.rowId,
  moduleName: 'panel',
  enabled: true,
  phase: 'ready',
  documentAdmission: {
    kind: 'approved-additive',
    bindingDigest: 'b'.repeat(64),
    approvedAt: additiveApproval.approvedAt,
  },
}
Object.assign(PackageAdminSamples, {
  ClientModuleHandoffParams: {
    valid: PackageAdminRows.find((row) => row.id === 'cm-handoff-valid-start')?.payload,
    invalid: [PackageAdminRows.find((row) => row.id === 'cm-handoff-invalid-target')?.payload],
    note: 'Browser selector cannot name a target session',
  },
  ClientModuleHandoffResult: {
    valid: PackageAdminRows.find((row) => row.id === 'cm-handoff-valid-result')?.payload,
    invalid: [{ state: 'running' }, { state: 'queued', cwd: '/somewhere' }],
    note: 'Only stable receipt data',
  },
  AdditiveUiIntentId: { valid: 'an-id', invalid: ['', 'a'.repeat(129)], note: 'Bounded opaque ID' },
  AdditiveUiApprovedAt: { valid: additiveApproval.approvedAt, invalid: ['now'], note: 'Approval time' },
  AdditiveUiPackageId: { valid: '@acme/panel', invalid: ['../panel'], note: 'Package identity' },
  AdditiveUiRowId: {
    valid: additiveApproval.rowId,
    invalid: ['ext:acme/panel'],
    note: 'Browser row identity',
  },
  AdditiveUiPreviewParams: {
    valid: { ...additiveScope, packageId: additiveApproval.packageId, inspectOperationId: 'inspect-1' },
    invalid: [{ ...additiveScope }, { ...additiveScope, packageId: additiveApproval.packageId, assets: [] }],
    note: 'Preview names one verified package or inspect operation',
  },
  AdditiveUiReview: {
    valid: additiveReview,
    invalid: [
      { ...additiveReview, pages: [] },
      { ...additiveReview, pages: ['workbench', 'workbench'] },
    ],
    note: 'Review binds one native client and a unique page list',
  },
  AdditiveUiPreviewResult: {
    valid: { review: additiveReview },
    invalid: [{ review: null }, { review: { ...additiveReview, capabilityHash: 'a'.repeat(64) } }],
    note: 'Optional review with a closed public projection',
  },
  AdditiveUiConfirmParams: additiveConfirm,
  AdditiveUiConfirmResult: {
    valid: { reviewId: additiveReview.id },
    invalid: [{}, { reviewId: additiveReview.id, approved: true }],
    note: 'Confirmed intent does not imply approval',
  },
  AdditiveUiApproveParams: additiveConfirm,
  AdditiveUiApproval: {
    valid: additiveApproval,
    invalid: [
      { ...additiveApproval, approvedAt: 'now' },
      { ...additiveApproval, source: additiveReview.source },
    ],
    note: 'Approval receipt identifies one instance',
  },
  AdditiveUiListResult: {
    valid: { approvals: [additiveApproval] },
    invalid: [{}, { approvals: Array(257).fill(additiveApproval) }],
    note: 'Bounded approval list',
  },
  AdditiveUiRevokeParams: {
    valid: { ...additiveScope, approvalId: additiveApproval.approvalId },
    invalid: [{ ...additiveScope, packageId: additiveApproval.packageId }],
    note: 'Revocation addresses an approval instance',
  },
  AdditiveUiRevokeResult: { valid: { revoked: true }, invalid: [{}], note: 'Revocation result' },
  AdditiveUiOperationOutcome: {
    valid: { status: 'approved', approval: additiveApproval },
    invalid: [{ status: 'approved' }, { status: 'unapproved', reason: '', approval: additiveApproval }],
    note: 'Approval and refusal are distinct outcomes',
  },
  ClientModuleRowAliases: {
    valid: { 'web:acme/legacy': additiveApproval.rowId },
    invalid: [{ 'web:acme/legacy': 'ext:acme/panel' }],
    note: 'Legacy row aliases target browser rows',
  },
  ClientModuleLegacyModules: {
    valid: [],
    invalid: [[additiveRow]],
    note: 'Legacy modules grant no additive authority',
  },
  ClientModuleStatuses: { valid: [], invalid: [[{ packageId: 'acme/panel' }]], note: 'Legacy roster status' },
  ClientModuleListAdditiveResult: {
    valid: { ...bareAdditiveRoster, rows: [additiveRow] },
    invalid: [
      bareAdditiveRoster,
      { ...bareAdditiveRoster, rows: [], additiveAuthority: 'available' },
      { ...bareAdditiveRoster, rows: [additiveRow], modules: [additiveRow] },
    ],
    note: 'Opt-in roster requires rows and leaves its legacy asset projection unchanged',
  },
} satisfies Record<string, Sample>)
PackageAdminSamples.ContributionBinding = {
  valid: {
    lifetime: 'profile',
    owner: 'plugin/0123456789abcdef',
    packageId: '@acme/reports',
    integrity: 'reviewed',
    profileId: 'default',
    activationId: 'current',
    availability: 'active',
  },
  invalid: [{ lifetime: 'profile', availability: 'active' }],
  note: 'Current roster authority binding',
}
Object.assign(PackageAdminSamples, {
  PackageMcpId: {
    valid: 'career-map',
    invalid: ['Career Map', 'mcp/career-map', ''],
    note: 'MCP connection id',
  },
  PackageRequiredMcp: {
    valid: { id: 'career-map', bundles: ['@fixture/career#workflow'] },
    invalid: [{ id: 'career-map', bundles: [] }, { id: 'career-map' }],
    note: 'Required MCP connection and the bundles that need it',
  },
  PackageMcpRequirement: {
    valid: { id: 'career-map', bundles: ['@fixture/career#workflow'], configured: false },
    invalid: [
      { id: 'career-map', bundles: ['@fixture/career#workflow'] },
      { id: 'career-map', configured: true },
    ],
    note: 'Required MCP connection and whether it is configured, enabled and trusted',
  },
})
const communityRelease = {
  version: '1.0.0',
  source: { type: 'git', ref: `git:https://github.com/acme/reports.git#${'a'.repeat(40)}` },
}
Object.assign(PackageAdminSamples, {
  PackageCommunityVersionV2: {
    valid: communityRelease,
    invalid: [
      { ...communityRelease, version: '' },
      { ...communityRelease, version: 'a'.repeat(129) },
      { ...communityRelease, compatibility: { kind: 'undeclared' } },
    ],
    note: 'Legacy releases are closed to v3 metadata',
  },
  PackageCommunityVersionV3: {
    valid: {
      ...communityRelease,
      provides: ['tool', 'skills'],
      publishTimestamp: 1,
      compatibility: { kind: 'undeclared' },
    },
    invalid: [communityRelease, { ...communityRelease, compatibility: { kind: 'incompatible' } }],
    note: 'V3 releases require daemon compatibility',
  },
  PackageCommunityProvides: {
    valid: ['tool', 'skills'],
    invalid: [[], ['tool', 'tool'], ['unknown']],
    note: 'Provided capabilities must be known and unique',
  },
  PackageCommunityPublishTimestamp: {
    valid: 1,
    invalid: [0, 1.5, 253402300800],
    note: 'Git committer time is bounded integer Unix seconds',
  },
  PackageCommunityCompatibility: {
    valid: { kind: 'declared-compatible', range: '^1.0.0' },
    invalid: [
      { kind: 'incompatible' },
      { kind: 'declared-compatible', range: '' },
      { kind: 'unknown', range: 'a'.repeat(501) },
      { kind: 'undeclared', range: '*' },
    ],
    note: 'Compatibility branches enforce their range requirements',
  },
  PackageCollectionSummary: {
    valid: {
      id: 'channel-suite',
      name: 'Messaging Channels',
      description: 'Independent messaging channel connectors.',
      provides: ['channel'],
      memberIds: ['@acme/channel-feishu', '@acme/channel-dingtalk'],
      curated: true,
    },
    invalid: [
      { id: '', name: 'Messaging Channels', provides: ['channel'], memberIds: ['@acme/channel-feishu'] },
      {
        id: 'Invalid ID',
        name: 'Messaging Channels',
        provides: ['channel'],
        memberIds: ['@acme/channel-feishu'],
      },
      { id: 'channel-suite', name: '', provides: ['channel'], memberIds: ['@acme/channel-feishu'] },
      {
        id: 'channel-suite',
        name: 'a'.repeat(257),
        provides: ['channel'],
        memberIds: ['@acme/channel-feishu'],
      },
      {
        id: 'channel-suite',
        name: 'Messaging Channels',
        description: 'a'.repeat(2049),
        provides: ['channel'],
        memberIds: ['@acme/channel-feishu'],
      },
      { id: 'channel-suite', name: 'Messaging Channels', provides: [], memberIds: ['@acme/channel-feishu'] },
      { id: 'channel-suite', name: 'Messaging Channels', provides: ['channel'], memberIds: [] },
      {
        id: 'channel-suite',
        name: 'Messaging Channels',
        provides: ['channel'],
        memberIds: ['@acme/channel-feishu', '@acme/channel-feishu'],
      },
      {
        id: 'channel-suite',
        name: 'Messaging Channels',
        provides: ['channel'],
        memberIds: ['@acme/channel-feishu'],
        extra: true,
      },
    ],
    note: 'Logical catalog collections are closed, bounded and list unique member IDs',
  },
} satisfies Record<string, Sample>)
AGNES_SAMPLES.AuthoringFile = PackageAdminSamples.AuthoringFile as Sample
AGNES_SAMPLES.AuthoringOrigin = PackageAdminSamples.AuthoringOrigin as Sample
AGNES_SAMPLES.AuthoringTests = PackageAdminSamples.AuthoringTests as Sample
AGNES_SAMPLES.AuthoringCandidate = PackageAdminSamples.AuthoringCandidate as Sample
AGNES_SAMPLES.AuthoringCandidateList = PackageAdminSamples.AuthoringCandidateList as Sample
AGNES_SAMPLES.AuthoringCandidateSummary = PackageAdminSamples.AuthoringCandidateSummary as Sample
AGNES_SAMPLES.AuthoringCreateParams = PackageAdminSamples.AuthoringCreateParams as Sample
AGNES_SAMPLES.AuthoringWriteParams = PackageAdminSamples.AuthoringWriteParams as Sample
AGNES_SAMPLES.AuthoringTestParams = PackageAdminSamples.AuthoringTestParams as Sample
AGNES_SAMPLES.AuthoringSubmitParams = PackageAdminSamples.AuthoringSubmitParams as Sample
AGNES_SAMPLES.AuthoringApproveParams = PackageAdminSamples.AuthoringApproveParams as Sample
AGNES_SAMPLES.AuthoringRejectParams = PackageAdminSamples.AuthoringRejectParams as Sample
AGNES_SAMPLES.AuthoringShowParams = PackageAdminSamples.AuthoringShowParams as Sample
AGNES_SAMPLES.AuthoringProvenance = PackageAdminSamples.AuthoringProvenance as Sample
AGNES_SAMPLES.PluginGenerationStatus = PackageAdminSamples.PluginGenerationStatus as Sample
AGNES_SAMPLES.PluginPublicationReport = PackageAdminSamples.PluginPublicationReport as Sample
AGNES_SAMPLES.PluginPublicationStatusResult = PackageAdminSamples.PluginPublicationStatusResult as Sample
AGNES_SAMPLES.SessionGenerationMigrationParams =
  PackageAdminSamples.SessionGenerationMigrationParams as Sample
AGNES_SAMPLES.SessionGenerationMigrationResult =
  PackageAdminSamples.SessionGenerationMigrationResult as Sample

AGNES_SAMPLES.PackageActivationTrust = PackageAdminSamples.PackageActivationTrust as Sample
AGNES_SAMPLES.PackageActivationRequest = PackageAdminSamples.PackageActivationRequest as Sample
AGNES_SAMPLES.PackageRollbackTarget = PackageAdminSamples.PackageRollbackTarget as Sample
AGNES_SAMPLES.PackageAdminContext = PackageAdminSamples.PackageAdminContext as Sample
AGNES_SAMPLES.PackageCatalogDescriptor = PackageAdminSamples.PackageCatalogDescriptor as Sample
AGNES_SAMPLES.PackageCatalogGetParams = PackageAdminSamples.PackageCatalogGetParams as Sample
AGNES_SAMPLES.PackageCatalogListParams = PackageAdminSamples.PackageCatalogListParams as Sample
AGNES_SAMPLES.PackageCatalogRefreshParams = PackageAdminSamples.PackageCatalogRefreshParams as Sample
AGNES_SAMPLES.PackageCatalogPage = PackageAdminSamples.PackageCatalogPage as Sample
AGNES_SAMPLES.PackageDisableParams = PackageAdminSamples.PackageDisableParams as Sample
AGNES_SAMPLES.PackageEnableParams = PackageAdminSamples.PackageEnableParams as Sample
AGNES_SAMPLES.PackageInspectParams = PackageAdminSamples.PackageInspectParams as Sample
AGNES_SAMPLES.PackageInstallParams = PackageAdminSamples.PackageInstallParams as Sample
AGNES_SAMPLES.PackageListParams = PackageAdminSamples.PackageListParams as Sample
AGNES_SAMPLES.PackageListResult = PackageAdminSamples.PackageListResult as Sample
AGNES_SAMPLES.SkinReadParams = PackageAdminSamples.SkinReadParams as Sample
AGNES_SAMPLES.ClientModuleReadParams = PackageAdminSamples.ClientModuleReadParams as Sample
AGNES_SAMPLES.PackageOperation = PackageAdminSamples.PackageOperation as Sample
AGNES_SAMPLES.PackageOperationCancelParams = PackageAdminSamples.PackageOperationCancelParams as Sample
AGNES_SAMPLES.PackageOperationGetParams = PackageAdminSamples.PackageOperationGetParams as Sample
AGNES_SAMPLES.PackageOperationReceipt = PackageAdminSamples.PackageOperationReceipt as Sample
AGNES_SAMPLES.PackagePinsInspectParams = PackageAdminSamples.PackagePinsInspectParams as Sample
AGNES_SAMPLES.PackagePinsInspectResult = PackageAdminSamples.PackagePinsInspectResult as Sample
AGNES_SAMPLES.PackagePinsReleaseParams = PackageAdminSamples.PackagePinsReleaseParams as Sample
AGNES_SAMPLES.PackagePinsReleaseResult = PackageAdminSamples.PackagePinsReleaseResult as Sample
AGNES_SAMPLES.PackageRemoveParams = PackageAdminSamples.PackageRemoveParams as Sample
AGNES_SAMPLES.PackageRollbackParams = PackageAdminSamples.PackageRollbackParams as Sample
AGNES_SAMPLES.PackageTrustParams = PackageAdminSamples.PackageTrustParams as Sample
AGNES_SAMPLES.PackageUntrustParams = PackageAdminSamples.PackageUntrustParams as Sample
AGNES_SAMPLES.PackageTrustWorkspaceParams = PackageAdminSamples.PackageTrustWorkspaceParams as Sample
AGNES_SAMPLES.PackageTrustWorkspaceResult = PackageAdminSamples.PackageTrustWorkspaceResult as Sample
AGNES_SAMPLES.PackageUpdateParams = PackageAdminSamples.PackageUpdateParams as Sample
AGNES_SAMPLES.PluginTreeApplyParams = PackageAdminSamples.PluginTreeApplyParams as Sample
AGNES_SAMPLES.PluginTreeRollbackParams = PackageAdminSamples.PluginTreeRollbackParams as Sample
AGNES_SAMPLES.PluginTreeView = PackageAdminSamples.PluginTreeView as Sample
AGNES_SAMPLES.PluginTreeApplyResult = PackageAdminSamples.PluginTreeApplyResult as Sample
AGNES_SAMPLES.PluginTreeRollbackResult = PackageAdminSamples.PluginTreeRollbackResult as Sample

type ResourceControlSampleName = Exclude<
  keyof typeof ResourceControlGen,
  'ResourceControlSchema' | 'SecretRef' | 'JsonValue'
>
function resourceControlSamples(): Record<ResourceControlSampleName, Sample> {
  const ok = (valid: unknown, invalid: unknown[] = [null]): Sample => ({
    valid,
    invalid,
    note: 'resource-control strict schema',
  })
  const rev = 'a'.repeat(64)
  const profile = 'local'
  const command = { clientId: 'cli-1', commandId: 'cmd-1' }
  const skillId = `skill/workspace-agnes/${'b'.repeat(64)}`
  const sourceIdentity = { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 'b'.repeat(64) }
  const safeError = { code: 'CONNECTION_FAILED', message: 'Connection failed' }
  const receipt = { operationId: 'op-1', state: 'received' }
  const stdio = { kind: 'stdio', executable: 'npx', args: ['-y', '@example/mcp'] }
  const http = { kind: 'http', url: 'https://mcp.example.test/api' }
  const sse = { kind: 'sse', url: 'https://mcp.example.test/sse' }
  const reference = ['secret:', '/mcp/key'].join('/')
  const stdioBinding = { kind: 'stdio-env', env: { API_KEY: reference } }
  const httpBinding = { kind: 'http-header', headerName: 'x-api-key', credentialRef: reference }
  const oauthBinding = { kind: 'oauth', staticClientId: 'test-oauth-client' }
  const definition = {
    serverId: 'example',
    displayName: 'Example',
    transport: stdio,
    secretBinding: stdioBinding,
    toolPolicy: { allow: ['search'] },
  }
  const definitionSseValid = {
    serverId: 'example',
    displayName: 'Example',
    transport: sse,
    secretBinding: httpBinding,
    toolPolicy: { allow: ['search'] },
  }
  const definitionSseInvalid = {
    serverId: 'example',
    displayName: 'Example',
    transport: { kind: 'sse', url: 'ftp://mcp.example.test/sse' },
    secretBinding: httpBinding,
    toolPolicy: { allow: ['search'] },
  }
  // Composed check for the new 'oauth' secretBinding kind — pins that McpServerDefinitionInput's
  // http/sse-transport branch actually reaches the new McpOAuthSecretBinding $def through the oneOf
  // it was appended to, not just the standalone leaf def (see the mcp-sse-transport plan's Task 1
  // lesson: a new oneOf branch can validate in isolation yet still be dropped once composed).
  const definitionOAuthValid = {
    serverId: 'example',
    displayName: 'Example',
    transport: http,
    secretBinding: oauthBinding,
    toolPolicy: { allow: ['search'] },
  }
  const skill = {
    kind: 'skill',
    resourceId: skillId,
    name: 'example',
    description: 'Example skill',
    revision: rev,
    sourceIdentity,
    priority: 500,
    resolution: { winner: true, shadowed: [] },
    trust: 'trusted',
    desired: 'enabled',
    actual: 'ready',
    stale: false,
  }
  const mcp = {
    kind: 'mcp',
    resourceId: 'mcp/example',
    serverId: 'example',
    displayName: 'Example',
    revision: rev,
    definition,
    transportKind: 'stdio',
    secretBindingKind: 'stdio-env',
    trust: 'trusted',
    desired: 'enabled',
    actual: 'ready',
    source: 'managed',
  }
  const status = {
    serverId: 'example',
    connectionState: 'ready',
    observedRevision: rev,
    catalogRevision: rev,
    toolCount: 1,
    observedAt: '2026-09-14T00:00:00Z',
  }
  const tool = {
    name: 'search',
    description: 'Search',
    inputSchema: {
      type: 'object',
      title: 'Fetch',
      description: 'Parameters for fetching a URL.',
      properties: {
        marker: { type: 'string', format: 'uri', title: 'Marker' },
        nested: { type: 'array', items: { enum: [null, true, 2, 'text'] } },
      },
      required: ['marker'],
    },
  }
  const operation = {
    operationId: 'op-1',
    kind: 'mcp.test',
    state: 'succeeded',
    profile,
    target: 'mcp/example',
    revision: rev,
    createdAt: '2026-09-14T00:00:00Z',
    updatedAt: '2026-09-14T00:00:01Z',
    progress: 100,
    result: { toolCount: 1, catalogRevision: rev },
  }
  const serverAction = { profile, serverId: 'example', expectedRevision: rev, ...command }
  return {
    ResourcePermission: ok('mcp.manage'),
    ProfileId: ok(profile),
    ResourceId: ok(skillId),
    ServerId: ok('example'),
    Revision: ok(rev),
    CommandId: ok('cmd-1'),
    ClientId: ok('cli-1'),
    SourceScope: ok('workspace'),
    SkillRootKey: ok('workspace-agnes'),
    SkillRootStatus: ok({ rootKey: 'workspace-agnes', scope: 'workspace', state: 'empty' }, [
      { rootKey: 'workspace-agnes', scope: 'workspace', state: 'missing' },
    ]),
    SkillScanIssue: ok({ code: 'permission-denied', stage: 'list', osCode: 'EPERM' }, [
      { code: 'permission-denied', stage: 'list', message: 'private' },
    ]),
    SkillDirectoryScan: ok({
      directoryId: rev,
      rootKey: 'user-agnes',
      state: 'empty',
      complete: true,
      foundCount: 0,
      skippedCount: 0,
      unreadable: false,
      truncated: false,
      issues: [],
    }),
    SkillScanObservation: ok({
      configurationRevision: rev,
      complete: true,
      foundCount: 0,
      skippedCount: 0,
      unreadableDirectoryCount: 0,
      truncated: false,
      directories: [],
    }),
    SkillScanReport: ok({
      operationId: 'op-1',
      generation: 1,
      observedAt: '2026-10-29T00:00:00Z',
      configurationRevision: rev,
      complete: true,
      foundCount: 0,
      skippedCount: 0,
      unreadableDirectoryCount: 0,
      truncated: false,
      directories: [],
    }),
    SkillRootDiagnostic: ok({ code: 'invalid-frontmatter' }, [
      { code: 'ROOT_SCAN_FAILED' },
      { code: 'invalid-frontmatter', detail: 'extra' },
    ]),
    WorkspaceId: ok(rev, ['not-a-workspace-id']),
    SkillSourceIdentity: ok(sourceIdentity),
    SkillResolution: ok({ winner: true, shadowed: [] }),
    TrustState: ok('trusted'),
    DesiredState: ok('enabled'),
    ActualState: ok('ready'),
    SafeError: ok(safeError),
    SkillDescriptor: ok(skill),
    McpEnvName: ok('API_KEY', ['PATH']),
    McpStdioTransport: ok(stdio, [{ kind: 'stdio', executable: '/bin/sh', args: ['-c'] }]),
    McpHttpTransport: ok(http, [
      { kind: 'http', url: 'https://mcp.example.test/?token=plaintext' },
      { kind: 'http', url: 'ftp://127.0.0.1/mcp' },
    ]),
    McpSseTransport: ok(sse, [
      { kind: 'sse', url: 'https://mcp.example.test/?token=plaintext' },
      { kind: 'sse', url: 'ftp://127.0.0.1/sse' },
    ]),
    McpSecretBinding: ok(stdioBinding, [
      { kind: 'http-header', headerName: 'cookie', credentialRef: 'secret://mcp/key' },
    ]),
    McpStdioSecretBinding: ok(stdioBinding, [httpBinding]),
    McpHttpSecretBinding: ok(httpBinding, [stdioBinding]),
    McpOAuthSecretBinding: ok(oauthBinding, [
      { kind: 'oauth', staticClientId: 'test-oauth-client', extraField: 'nope' },
      { kind: 'oauth', staticClientId: 'test-oauth-client', clientSecretRef: 'plain-secret' },
    ]),
    McpToolPolicy: ok({ allow: ['search'] }),
    McpToolDisclosure: ok('on-demand', ['lazy']),
    McpToolReviewDigest: ok(rev, ['wrong']),
    McpToolReviewRecord: ok(
      { digest: rev, decision: 'approved', reason: 'Reviewed documentation', readOnly: true },
      [{ digest: rev, decision: 'approved', reason: '   ' }],
    ),
    McpToolReviews: ok([{ digest: rev, decision: 'rejected', reason: 'Unexpected capability' }]),
    McpToolReview: ok({ digest: rev, state: 'pending', annotations: { readOnlyHint: true } }),
    McpServerDefinitionInput: ok(definitionSseValid, [
      { ...definition, secretBinding: httpBinding },
      definitionSseInvalid,
      { ...definitionOAuthValid, secretBinding: { ...oauthBinding, extraField: 'nope' } },
    ]),
    McpServerDescriptor: ok(mcp, [{ ...mcp, authorizationStatus: 'bogus-status' }]),
    McpStatus: ok(status),
    McpInputSchema: ok(tool.inputSchema, [
      { type: 'array', properties: {} },
      { type: 'object', properties: [] },
      { ...tool.inputSchema, title: () => undefined },
    ]),
    McpTool: ok(tool),
    McpToolCatalogPage: ok({ serverId: 'example', catalogRevision: rev, items: [tool] }),
    ResourceOperationReceipt: ok(receipt),
    ResourceOperation: ok(operation),
    ResourceDescriptor: ok(skill),
    ResourceListParams: ok({ profile, kind: 'skill' }, [
      { profile, kind: 'skill', path: '/tmp/evil' },
      { profile, kind: 'skill', cwd: '/tmp/evil' },
    ]),
    ResourceListResult: ok({ items: [skill, mcp] }),
    ResourceGetParams: ok({ profile, resourceId: skillId }),
    ResourceDesiredSetParams: ok({
      profile,
      resourceId: skillId,
      state: 'enabled',
      config: { kind: 'none' },
      ...command,
    }),
    ResourceOperationGetParams: ok({ profile, operationId: 'op-1' }),
    ResourceOperationCancelParams: ok({ profile, operationId: 'op-1', ...command }),
    SkillRefreshParams: ok({ profile, rootKey: 'workspace-agnes', ...command }, [
      { profile, ...command, path: '/tmp/evil' },
      { profile, ...command, cwd: '/tmp/evil' },
      { profile, ...command, workspaceId: 'not-hex' },
    ]),
    SkillRemoveParams: ok({ profile, resourceId: skillId, expectedRevision: rev, ...command }, [
      { profile, resourceId: skillId, expectedRevision: rev, ...command, path: '/tmp/evil' },
    ]),
    SkillPrioritySetParams: ok(
      {
        profile,
        resourceId: skillId,
        expectedRevision: rev,
        expectedPriority: 400,
        priority: 500,
        ...command,
      },
      [
        {
          profile,
          resourceId: skillId,
          expectedRevision: rev,
          expectedPriority: 400,
          priority: 501,
          ...command,
        },
      ],
    ),
    SkillTrustSetParams: ok(
      { profile, resourceId: skillId, expectedRevision: rev, trust: 'trusted', ...command },
      [{ profile, resourceId: 'mcp/example', expectedRevision: rev, trust: 'trusted', ...command }],
    ),
    McpServerListParams: ok({ profile, cursor: 'page-1' }),
    McpServerListResult: ok({ items: [mcp] }, [{ items: [skill] }]),
    McpServerGetParams: ok({ profile, serverId: 'example' }),
    McpServerCreateParams: ok({ profile, definition, ...command }),
    McpServerUpdateParams: ok({
      profile,
      serverId: 'example',
      expectedRevision: rev,
      definition,
      ...command,
    }),
    McpServerRemoveParams: ok(serverAction),
    McpTrustSetParams: ok({ ...serverAction, trust: 'trusted' }),
    McpServerTestParams: ok(serverAction),
    McpServerEnableParams: ok(serverAction),
    McpServerDisableParams: ok(serverAction),
    McpServerReconnectParams: ok(serverAction),
    McpToolsListParams: ok({ profile, serverId: 'example' }),
    McpOAuthStatusSetParams: ok({ profile, serverId: 'example', status: 'authorized' }, [
      { profile, serverId: 'example', status: 'pending' },
    ]),
    McpOAuthStatusResult: ok({ authorizationStatus: 'authorized' }, [
      { authorizationStatus: 'bogus-status' },
    ]),
  }
}

const ResourceControlSamples = resourceControlSamples()
const webhookRuleSample = {
  id: 'issues',
  enabled: true,
  provider: 'github',
  auth: 'hmac',
  secretRef: 'secret://webhooks/sample',
  event: 'issues',
  filters: {},
  workspace: '/synthetic',
  agent: 'default',
  bundles: [],
  template: '{{$.issue.title}}',
  timestampPath: '$.issue.updated_at',
  windowSeconds: 300,
  ratePerMinute: 10,
}
const webhookConfigSample = { enabled: false, path: '/hooks/events', maxPayloadBytes: 262144 }
const historyInput = {
  query: 'term',
  title: '',
  workspace: '/work',
  workspaceMatch: 'exact',
  cursor: 'page-2',
}
const historyRequestId = '550e8400-e29b-41d4-a716-446655440000'
const invalidHistoryIds = ['', 'a'.repeat(129), 'a b', 'a/b', '请求', 'id\n', 1, null]
const AppSamples = {
  RuntimeVersionEmpty: {
    valid: {},
    invalid: [null, { extra: true }],
    note: 'Read-only runtime version boundary',
  },
  RuntimeBuildInfo: {
    valid: {
      schemaVersion: 1,
      version: '0.1.0',
      buildId: null,
      commit: null,
      builtAt: null,
      distribution: 'unknown',
    },
    invalid: [null, { extra: true }],
    note: 'Read-only runtime version boundary',
  },
  RuntimeUpdateCheck: {
    valid: {
      checkId: 'fixture',
      checkedAt: '2026-12-01T00:00:00Z',
      runningSha: null,
      targetSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      status: 'unknown',
    },
    invalid: [
      null,
      { extra: true },
      {
        checkId: 'fixture',
        checkedAt: '2026-12-01T00:00:00Z',
        runningSha: null,
        targetSha: 'short',
        status: 'unknown',
      },
    ],
    note: 'Read-only runtime version boundary',
  },
  RuntimeVersionSnapshot: {
    valid: {
      build: {
        schemaVersion: 1,
        version: '0.1.0',
        buildId: null,
        commit: null,
        builtAt: null,
        distribution: 'unknown',
      },
      node: 'v24.20.0',
      platform: 'darwin',
      arch: 'arm64',
      canCheck: true,
      canInstall: false,
      lastCheck: null,
      lastError: null,
    },
    invalid: [
      null,
      { extra: true },
      {
        build: {
          schemaVersion: 1,
          version: '0.1.0',
          buildId: null,
          commit: null,
          builtAt: null,
          distribution: 'unknown',
        },
        node: 'v24.20.0',
        platform: 'darwin',
        arch: 'arm64',
        canCheck: true,
        canInstall: 'invalid',
        lastCheck: null,
        lastError: null,
      },
    ],
    note: 'Read-only runtime version boundary',
  },

  ManagedWorkspaceGrantsListParams: {
    note: 'Owner workspace grants, optionally for one package.',
    valid: { packageId: '@example/companion' },
    invalid: [{ packageId: '' }, { owner: 'plugin/0123456789abcdef' }],
  },
  ManagedWorkspaceGrantParams: {
    note: 'Owner workspace grant names a package and a workspace path.',
    valid: { packageId: '@example/companion', workspace: '/work/repo' },
    invalid: [
      { packageId: '@example/companion' },
      { packageId: '', workspace: '/work/repo' },
      { packageId: 'p', workspace: '/w', owner: 'plugin/0123456789abcdef' },
    ],
  },
  ManagedWorkspaceGrant: {
    note: 'A grant by package name and canonical root.',
    valid: { packageId: '@example/companion', workspace: '/work/repo' },
    invalid: [{ owner: 'plugin/0123456789abcdef', workspace: '/work/repo' }],
  },
  ManagedWorkspaceGrantsList: {
    note: 'Grants by package name, never by plugin row.',
    valid: { items: [{ packageId: '@example/companion', workspace: '/work/repo' }] },
    invalid: [{ items: [{ owner: 'plugin/0123456789abcdef', workspace: '/work/repo' }] }],
  },
  ManagedWorkspaceGrantChange: {
    note: 'Grant change by package name and canonical root.',
    valid: { packageId: '@example/companion', workspace: '/work/repo', changed: true },
    invalid: [{ packageId: '@example/companion', workspace: '/work/repo' }],
  },
  AdminCredentialDelete: {
    valid: { id: 'secret://generic/11111111-1111-4111-8111-111111111111', force: true, confirm: true },
    invalid: [{ id: 'secret://generic/11111111-1111-4111-8111-111111111111', actor: 'forged' }],
    note: 'Closed write-only credential contract',
  },
  AdminCredentialRename: {
    valid: { id: 'secret://generic/11111111-1111-4111-8111-111111111111', label: 'New label' },
    invalid: [{ id: 'secret://generic/11111111-1111-4111-8111-111111111111', label: '' }],
    note: 'Closed write-only credential contract',
  },
  AdminCredentialSet: {
    valid: { id: 'secret://generic/11111111-1111-4111-8111-111111111111', value: 'canary' },
    invalid: [
      { id: 'secret://generic/11111111-1111-4111-8111-111111111111' },
      { id: 'secret://other/default', value: 'canary' },
    ],
    note: 'Closed write-only credential contract',
  },
  AdminCloudAuthorize: {
    valid: {
      origin: 'http://cloud.fixture:8443',
      credentialRef: 'secret://generic/11111111-1111-1111-1111-111111111111',
    },
    invalid: [
      {},
      { origin: 'http://cloud.fixture:8443', key: 'raw-value' },
      { origin: 'http://cloud.fixture', credentialRef: 'env:CLOUD_KEY' },
    ],
    note: 'Resolve only managed credential references',
  },
  AdminCloudAuthorization: {
    valid: { token: `zzzzzzzz.${'A'.repeat(22)}.${'B'.repeat(43)}`, expiresAt: 1000 },
    invalid: [
      { token: 'invalid', expiresAt: 1000 },
      { token: `zzzzzzzz.${'A'.repeat(22)}.${'B'.repeat(43)}`, expiresAt: 1000, key: 'must-not-return' },
    ],
    note: 'Return a temporary capability, never the original credential',
  },
  AdminCredentialCreate: {
    valid: { label: 'Work key', value: 'canary' },
    invalid: [{ label: 'Work key' }, { label: 'Work key', value: 'x\ncanary' }],
    note: 'Closed write-only credential contract',
  },
  AdminCredentialsList: {
    valid: {
      items: [
        {
          id: 'secret://generic/11111111-1111-4111-8111-111111111111',
          label: 'Work key',
          kind: 'api-key',
          createdAt: '2026-10-11T00:00:00.000Z',
          references: [],
        },
      ],
    },
    invalid: [
      {
        items: [
          {
            id: 'secret://generic/11111111-1111-4111-8111-111111111111',
            label: 'Work key',
            kind: 'api-key',
            createdAt: '2026-10-11T00:00:00.000Z',
            references: [],
            value: 'canary',
          },
        ],
      },
    ],
    note: 'Closed write-only credential contract',
  },
  AdminCredentialMetadata: {
    valid: {
      id: 'secret://generic/11111111-1111-4111-8111-111111111111',
      label: 'Work key',
      kind: 'api-key',
      createdAt: '2026-10-11T00:00:00.000Z',
      references: [],
    },
    invalid: [
      {
        id: 'secret://generic/11111111-1111-4111-8111-111111111111',
        label: 'Work key',
        kind: 'api-key',
        createdAt: '2026-10-11T00:00:00.000Z',
        references: [],
        value: 'canary',
      },
      {
        id: 'secret://generic/11111111-1111-4111-8111-111111111111',
        label: 'Work key',
        kind: 'api-key',
        createdAt: 'not-a-date',
        references: [],
      },
      {
        id: 'secret://generic/11111111-1111-4111-8111-111111111111',
        label:
          'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        kind: 'api-key',
        createdAt: '2026-10-11T00:00:00.000Z',
        references: [],
      },
    ],
    note: 'Closed write-only credential contract',
  },
  AdminCredentialReference: {
    valid: { kind: 'mcp', profile: 'local-dev', configId: 'example' },
    invalid: [{ kind: 'mcp', profile: 'local-dev', configId: 'example', value: 'canary' }],
    note: 'Closed write-only credential contract',
  },
  FeedbackTarget: {
    valid: { messageSeq: 1, turn: 1 },
    invalid: [{ messageSeq: 0, turn: 1 }],
    note: 'Feedback event locator',
  },
  FeedbackItem: {
    valid: {
      id: 'f',
      sessionId: 's',
      target: { messageSeq: 1, turn: 1 },
      rating: 'up',
      category: '',
      note: '',
      actor: 'human',
      createdAt: 'now',
      updatedAt: 'now',
      revision: 1,
      withdrawn: false,
      candidateId: null,
      candidateHash: null,
    },
    invalid: [{ id: 'f' }],
    note: 'Bounded feedback receipt',
  },
  FeedbackGrowth: {
    valid: {
      feedbackId: 'f',
      feedbackRevision: 1,
      messageSeq: 1,
      candidateId: 'c',
      candidateHash: 'hash',
      reviewHash: null,
      state: 'draft',
      reviewer: null,
      packageId: '@author/skill',
      version: null,
    },
    invalid: [{ feedbackId: 'f', feedbackRevision: 0 }],
    note: 'Feedback candidate lineage',
  },
  AdminFeedbackParams: {
    valid: { action: 'list' },
    invalid: [{ action: 'other' }],
    note: 'Closed feedback administration',
  },
  AdminFeedbackResult: {
    valid: {
      items: [],
      growth: [],
      counts: { up: 0, down: 0, withdrawn: 0, withCandidate: 0 },
      truncated: false,
    },
    invalid: [
      {
        items: [],
        growth: [],
        counts: { up: -1, down: 0, withdrawn: 0, withCandidate: 0 },
        truncated: false,
      },
    ],
    note: 'Bounded feedback results',
  },
  WebhookRule: {
    valid: webhookRuleSample,
    invalid: [{ ...webhookRuleSample, secretRef: 'plaintext' }],
    note: 'Secrets are references only',
  },
  WebhookConfig: {
    valid: webhookConfigSample,
    invalid: [{ ...webhookConfigSample, path: '/api/admin' }],
    note: 'Explicit isolated opt-in path',
  },
  WebhookDelivery: {
    valid: { id: 'delivery', at: 1, status: 'accepted' },
    invalid: [{ id: 'delivery', at: 1, status: 'ok', payload: {} }],
    note: 'Metadata only',
  },
  WebhookSnapshot: {
    valid: { config: webhookConfigSample, rules: [], deliveries: [], secretRefs: [] },
    invalid: [{ config: webhookConfigSample, rules: [], deliveries: [], secretRefs: ['plaintext'] }],
    note: 'No secret values',
  },
  WebhookRequest: { valid: { action: 'list' }, invalid: [{ action: 'other' }], note: 'Closed action table' },
  WebhookResult: { valid: {}, invalid: [{ secret: 'plaintext' }], note: 'Closed result' },
  DoctorParams: {
    valid: {},
    invalid: [{ probeAccounts: 'yes' }, { home: '/untrusted' }],
    note: 'model probing is explicit',
  },
  DoctorCheck: {
    valid: { id: 'accounts', status: 'warn', fixHintKey: 'doctor.fix.accounts', count: 0, probed: false },
    invalid: [
      { id: 'secret', status: 'ok', fixHintKey: 'raw.key' },
      { id: 'node', status: 'ready', fixHintKey: 'doctor.fix.node' },
    ],
    note: 'closed non-sensitive check shape',
  },
  DoctorResult: {
    valid: { checks: [], status: 'ok' },
    invalid: [
      { checks: [], status: 'ready' },
      { checks: [], status: 'ok', secret: 'forbidden' },
    ],
    note: 'safe aggregate with no paths or secrets',
  },
  AdminMcpOAuthGet: {
    valid: { profile: 'local-dev', serverId: 'github' },
    invalid: [
      { profile: 'local-dev', serverId: '../other' },
      { profile: 'local-dev', serverId: 'github', extra: 1 },
    ],
    note: 'sign-in summary lookup',
  },
  AdminMcpOAuthSummary: {
    valid: {
      epoch: 0,
      signedIn: true,
      refreshable: true,
      expiresAt: 1,
      scope: ['read'],
      requiredScope: [],
      client: { clientId: 'client-1', redirectUri: 'http://127.0.0.1:4177/oauth/github/callback' },
    },
    invalid: [
      { epoch: 0, signedIn: true, refreshable: true, scope: [], requiredScope: [], accessToken: 'leak' },
      { epoch: -1, signedIn: false, refreshable: false, scope: [], requiredScope: [] },
      { epoch: 0, signedIn: false, refreshable: false, scope: ['a b'], requiredScope: [] },
      {
        epoch: 0,
        signedIn: false,
        refreshable: false,
        scope: [],
        requiredScope: [],
        client: { clientId: 'c', redirectUri: 'r', clientSecret: 'leak' },
      },
    ],
    note: 'sign-in summary never carries tokens or secrets',
  },
  AdminMcpOAuthComplete: {
    valid: {
      profile: 'local-dev',
      serverId: 'github',
      expectedEpoch: 0,
      code: 'code-1',
      codeVerifier: 'v'.repeat(43),
      redirectUri: 'http://127.0.0.1:4177/oauth/github/callback',
      client: {
        clientId: 'client-1',
        clientSecret: 'dcr-secret',
        tokenEndpointAuthMethod: 'client_secret_post',
      },
      requestedScope: ['read', 'offline_access'],
      authorization: {
        tokenEndpoint: 'https://as.example/token',
        issuer: 'https://as.example',
        resource: 'https://mcp.example/mcp',
      },
    },
    invalid: [
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
        extra: 1,
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(42),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: -1,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1', accessToken: 'x' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          resource: 'https://mcp.example/mcp',
          clientSecret: 'x',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: { tokenEndpoint: '', resource: 'https://mcp.example/mcp' },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: `https://as.example/${'t'.repeat(2030)}`,
          resource: 'https://mcp.example/mcp',
        },
      },
    ],
    note: 'daemon exchanges the authorization code',
  },
  AdminMcpOAuthRefreshResult: {
    valid: { signedIn: false },
    invalid: [{}, { signedIn: 'yes' }, { signedIn: true, accessToken: 'leak' }],
    note: 'refresh answers only whether a browser sign-in is still needed',
  },
  AdminMcpOAuthLogoutResult: {
    valid: { epoch: 0 },
    invalid: [{}, { epoch: -1 }, { epoch: 1.5 }, { epoch: 1, extra: 1 }],
    note: 'sign-out returns the new epoch only',
  },
  JsonValue: { valid: { nested: [null, false, 3] }, invalid: [undefined], note: 'App Server boundary shape' },
  AppServerErrorCause: {
    valid: { code: 'CONFIG_CREDENTIAL_REQUIRED' },
    invalid: [
      { code: 'SECRET', message: 'unsafe' },
      { code: 'CONFIG_CREDENTIAL_REQUIRED', message: 'secret' },
    ],
    note: 'App Server boundary shape',
  },
  AppServerError: {
    valid: {
      code: -32011,
      message: 'SEMANTIC_REJECTED',
      data: {
        code: 'SEMANTIC_REJECTED',
        messageKey: 'appServer.errors.credentialRequired',
        diagnosticId: '00000000-0000-0000-0000-000000000001',
        cause: { code: 'CONFIG_CREDENTIAL_REQUIRED' },
      },
    },
    invalid: [
      {
        code: -32011,
        message: 'SEMANTIC_REJECTED',
        data: { code: 'SEMANTIC_REJECTED', messageKey: 'raw.secret', diagnosticId: 'bad' },
      },
    ],
    note: 'App Server boundary shape',
  },
  AdminEmpty: { valid: {}, invalid: [{ extra: 1 }], note: 'App Server boundary shape' },
  InstalledChannelSummary: {
    valid: { packageId: '@acme/feishu', state: 'disabled', displayName: 'Feishu' },
    invalid: [
      {},
      { packageId: '', state: 'active' },
      { packageId: '@acme/feishu', state: 'unknown' },
      { packageId: '@acme/feishu', state: 'active', extra: true },
    ],
    note: 'Installed channel package state summary',
  },
  ChannelCatalogResult: {
    valid: {
      providers: [],
      installedChannels: [{ packageId: '@acme/feishu', state: 'active', displayName: 'Feishu' }],
    },
    invalid: [
      {},
      { providers: 'invalid' },
      { providers: [], installedChannels: [{ packageId: '@acme/feishu', state: 'unknown' }] },
    ],
    note: 'Read-only active channel descriptors and installed channel states',
  },
  ChannelPairingParams: {
    valid: { action: 'revoke', pairingId: 'a'.repeat(32) },
    invalid: [{ action: 'unknown' }, { action: 'revoke', pairingId: 'A'.repeat(32) }],
    note: 'Channel pairing administration',
  },
  ChannelPairingResult: {
    valid: { targets: [] },
    invalid: [[], 'invalid'],
    note: 'Channel pairing result',
  },
  ChannelAuthSessionBinding: {
    valid: { sessionId: 'existing-session' },
    invalid: [
      { sessionId: '' },
      { kind: 'new-session' },
      { kind: 'new-session', operationId: '', sessionId: 'existing-session' },
    ],
    note: 'Existing session bindings and new-session operations are separate scopes',
  },
  ChannelAuthStartParams: {
    valid: { extension: 'plugin/0a1b', mode: 'qr', config: { region: 'cn' } },
    invalid: [{}, { extension: 'plugin/0a1b', mode: 'credentials' }, { extension: '', mode: 'qr' }],
    note: 'Channel interactive auth start params',
  },
  ChannelAuthPollParams: {
    valid: { attemptId: 'a'.repeat(32), bind: { kind: 'new-session', operationId: 'bind-bot-1' } },
    invalid: [
      {},
      { attemptId: 'short' },
      { attemptId: 'a'.repeat(32), extra: true },
      {
        attemptId: 'a'.repeat(32),
        bind: { kind: 'new-session', operationId: 'bind-bot-1', sessionId: 'existing-session' },
      },
    ],
    note: 'Channel interactive auth poll params',
  },
  ChannelAuthSubmitCodeParams: {
    valid: { attemptId: 'a'.repeat(32), code: '123456' },
    invalid: [{}, { attemptId: 'a'.repeat(32), code: '' }, { attemptId: 'bad', code: '123456' }],
    note: 'Channel interactive auth submitCode params',
  },
  ChannelAuthCancelParams: {
    valid: { attemptId: 'a'.repeat(32) },
    invalid: [{}, { attemptId: 'INVALID' }],
    note: 'Channel interactive auth cancel params',
  },
  ChannelAuthCancelResult: {
    valid: { cancelled: true },
    invalid: [{}, { cancelled: 'yes' }, { cancelled: true, extra: 1 }],
    note: 'Channel interactive auth cancel result',
  },
  ChannelAuthAccountMeta: {
    valid: { accountId: 'acct-1', displayName: 'Alice' },
    invalid: [{ accountId: '' }, { displayName: 'Alice', extra: true }],
    note: 'Channel interactive auth non-sensitive account metadata',
  },
  ChannelAuthStepResult: {
    valid: {
      attemptId: 'a'.repeat(32),
      state: 'completed',
      credentialRefs: { botToken: 'secret://wechat/ch-wechat-0123-bottoken' },
      accountMeta: { accountId: 'acct-1', displayName: 'Alice' },
    },
    invalid: [
      {},
      { attemptId: 'a'.repeat(32), state: 'completed', credentials: { botToken: 'raw' } },
      {
        attemptId: 'a'.repeat(32),
        state: 'completed',
        credentialRefs: { botToken: 'raw-not-secret-ref' },
      },
      { attemptId: 'a'.repeat(32), state: 'qr', qrPayload: '', expiresAt: '2026-12-03T15:00:00Z' },
    ],
    note: 'Channel interactive auth sanitized public step result',
  },
  SessionChannelsListParams: {
    valid: { sessionId: 'session-1' },
    invalid: [{}, { sessionId: '' }, { sessionId: 's', extra: true }],
    note: 'Session channels list params',
  },
  SessionChannelsListResult: {
    valid: { channels: [{ extension: 'plugin/0a1b', providerId: 'feishu', instances: [] }] },
    invalid: [{}, { channels: [{ extension: 'plugin/0a1b' }] }, { channels: 'invalid' }],
    note: 'Session channels list result',
  },
  SessionChannelBindingCapabilities: {
    valid: { readHistory: true, postMessage: false },
    invalid: [
      { readHistory: 'yes' },
      { postMessage: 1 },
      { readHistory: true, unknownFlag: true },
      'invalid',
    ],
    note: 'Session channel binding capabilities',
  },
  SessionChannelsBindParams: {
    valid: {
      sessionId: 'session-1',
      extension: 'plugin/0a1b',
      instanceId: 'bot-feishu-a1b2c3',
      targetId: 'a'.repeat(32),
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 0,
      commandId: 'cmd-1',
    },
    invalid: [
      {},
      {
        sessionId: 's',
        extension: 'e',
        instanceId: 'INVALID',
        targetId: 'a'.repeat(32),
        expectedVersion: 0,
        commandId: 'c',
      },
      {
        sessionId: 's',
        extension: 'e',
        instanceId: 'bot-1',
        targetId: 'bad',
        expectedVersion: 0,
        commandId: 'c',
      },
      {
        sessionId: 's',
        extension: 'e',
        instanceId: 'bot-1',
        targetId: 'a'.repeat(32),
        mode: 'other',
        expectedVersion: 0,
        commandId: 'c',
      },
    ],
    note: 'Session channel bind params',
  },
  SessionChannelsUpdateParams: {
    valid: {
      sessionId: 'session-1',
      extension: 'plugin/0a1b',
      instanceId: 'bot-feishu-a1b2c3',
      targetId: 'a'.repeat(32),
      mode: 'notify-approve',
      verbosity: 'verbose',
      expectedVersion: 1,
      commandId: 'cmd-2',
    },
    invalid: [
      {},
      { sessionId: 's', extension: 'e', instanceId: 'bot-1', expectedVersion: -1, commandId: 'c' },
      {
        sessionId: 's',
        extension: 'e',
        instanceId: 'bot-1',
        verbosity: 'loud',
        expectedVersion: 0,
        commandId: 'c',
      },
    ],
    note: 'Session channel update params',
  },
  SessionChannelsUnbindParams: {
    valid: {
      sessionId: 'session-1',
      extension: 'plugin/0a1b',
      instanceId: 'bot-feishu-a1b2c3',
      targetId: 'a'.repeat(32),
      expectedVersion: 2,
      commandId: 'cmd-3',
    },
    invalid: [
      {},
      { sessionId: 's', extension: 'e', instanceId: 'bot-1', expectedVersion: 0 },
      {
        sessionId: 's',
        extension: 'e',
        instanceId: 'bot-1',
        mode: 'sync',
        expectedVersion: 0,
        commandId: 'c',
      },
    ],
    note: 'Session channel unbind params',
  },
  AdminBundlesSave: {
    valid: { revision: 0, bundles: [] },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  AdminBundlesResult: {
    valid: { revision: 0, bundles: [], effect: 'restart-required' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  AdminCompositionParams: { valid: {}, invalid: [{ preset: 'INVALID' }], note: 'App Server boundary shape' },
  AdminCompositionResult: {
    valid: { status: 'live', validation: 'static', selection: {}, rows: [], sessions: [] },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  AdminSearchSave: { valid: { provider: { id: 'p' } }, invalid: [null], note: 'App Server boundary shape' },
  AdminSearchTest: {
    valid: { provider: 'p', query: 'q' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  AdminSearchResult: { valid: {}, invalid: [null], note: 'App Server boundary shape' },
  MemorySettings: {
    valid: {
      mode: 'off',
      indexMaxBytes: 16384,
      indexMaxLines: 200,
      topicMaxBytes: 32768,
      totalMaxBytes: 262144,
      tokenBudget: 2048,
      userTokenBudget: 512,
      userEnabled: false,
    },
    invalid: [null],
    note: 'File memory boundary shape',
  },
  MemorySettingsPatch: { valid: { mode: 'ask' }, invalid: [null], note: 'File memory boundary shape' },
  MemorySource: {
    valid: { sessionKey: 'synthetic-session', turn: 1 },
    invalid: [
      null,
      { sessionKey: 'synthetic-session', turn: 1, maintenance: '' },
      { sessionKey: 'synthetic-session', turn: 1, maintenance: 'r'.repeat(129) },
      { sessionKey: 'synthetic-session', maintenance: 'run-1' },
    ],
    note: 'File memory boundary shape',
  },
  MemoryFileInfo: {
    valid: { path: 'MEMORY.md', hash: 'a'.repeat(64), bytes: 0, lines: 0 },
    invalid: [null],
    note: 'File memory boundary shape',
  },
  MemoryFile: {
    valid: { ...{ path: 'MEMORY.md', hash: 'a'.repeat(64), bytes: 0, lines: 0 }, content: '' },
    invalid: [null],
    note: 'File memory boundary shape',
  },
  MemoryInspection: {
    valid: {
      root: '/tmp/memory',
      settings: {
        mode: 'off',
        indexMaxBytes: 16384,
        indexMaxLines: 200,
        topicMaxBytes: 32768,
        totalMaxBytes: 262144,
        tokenBudget: 2048,
        userTokenBudget: 512,
        userEnabled: false,
      },
      files: [],
      bytes: 0,
    },
    invalid: [null],
    note: 'File memory boundary shape',
  },
  ObservabilitySettings: {
    valid: { enabled: false, headers: { authorization: { secretRef: 'env:OTLP_AUTH' } } },
    invalid: [null, { enabled: true, headers: { authorization: 'plaintext' } }],
    note: 'Secret refs only',
  },
  ObservabilityHealth: {
    valid: { status: 'disabled', queued: 0, dropped: 0, failures: 0 },
    invalid: [null, { status: 'ok', queued: -1, dropped: 0, failures: 0 }],
    note: 'Bounded exporter health',
  },
  TelemetrySettings: {
    valid: { analyticsEnabled: true, traceUploadEnabled: false },
    invalid: [
      { traceUploadEnabled: false },
      { analyticsEnabled: true },
      { analyticsEnabled: true, traceUploadEnabled: true, other: true },
    ],
    note: 'Both settings are required in a snapshot',
  },
  AdminTelemetryParams: {
    valid: { settings: { traceUploadEnabled: false } },
    invalid: [{ settings: { traceUploadEnabled: 0 } }, { settings: { other: false } }, { other: false }],
    note: 'Read or write a strict partial settings object',
  },
  AdminTelemetryResult: {
    valid: {
      settings: { analyticsEnabled: true, traceUploadEnabled: false },
      status: { disabledByEnv: false, endpointConfigured: true },
    },
    invalid: [
      { settings: { analyticsEnabled: true, traceUploadEnabled: false }, status: { disabledByEnv: false } },
      {
        settings: { analyticsEnabled: true, traceUploadEnabled: false },
        status: { disabledByEnv: false, endpointConfigured: true, endpoint: 'https://collector.invalid' },
      },
    ],
    note: 'Settings and reporting gates without exposing the destination',
  },
  AdminObservabilityParams: {
    valid: {},
    invalid: [null, { settings: { enabled: true, redaction: 'raw' } }],
    note: 'Exporter administration',
  },
  AdminObservabilityResult: {
    valid: {
      settings: { enabled: false },
      health: { status: 'disabled', queued: 0, dropped: 0, failures: 0 },
    },
    invalid: [null],
    note: 'Exporter settings and health',
  },
  AdminMemoryParams: {
    valid: { cwd: '/tmp', deleteFile: { path: 'prefs.md', baseHash: 'e'.repeat(64) } },
    invalid: [
      null,
      ...['settings', 'saved', 'file', 'content', 'baseHash'].map((field) => ({
        cwd: '/tmp',
        deleteFile: { path: 'prefs.md', baseHash: 'e'.repeat(64) },
        [field]: (
          {
            settings: {},
            saved: { action: 'list' },
            file: 'prefs.md',
            content: '',
            baseHash: 'e'.repeat(64),
          } as Record<string, unknown>
        )[field],
      })),
      ...[
        { path: '../prefs.md', baseHash: 'e'.repeat(64) },
        { path: 'prefs.md', baseHash: 'invalid' },
        { path: 'prefs.md', baseHash: 'e'.repeat(64), cascade: true },
      ].map((deleteFile) => ({ cwd: '/tmp', deleteFile })),
    ],
    note: 'Deletion requires one flat topic and one exact revision, exclusively.',
  },
  AdminMemoryResult: {
    valid: {
      workspaces: [],
      inspection: {
        root: '/tmp/memory',
        settings: {
          mode: 'off',
          indexMaxBytes: 16384,
          indexMaxLines: 200,
          topicMaxBytes: 32768,
          totalMaxBytes: 262144,
          tokenBudget: 2048,
          userTokenBudget: 512,
          userEnabled: false,
        },
        files: [],
        bytes: 0,
      },
    },
    invalid: [null],
    note: 'File memory boundary shape',
  },
  SavedParagraphRequest: {
    valid: { action: 'withdraw', paragraphId: 'r0a1b2c3d4e' },
    invalid: [{ action: 'delete' }, { action: 'renew', paragraphId: 'x' }, { action: 'list', text: 'x' }],
    note: 'Saved task experience paragraphs on the memory page',
  },
  SavedParagraph: {
    valid: { id: 'r0a1b2c3d4e', text: 'Lint first', validity: 'valid', reviewAfter: 1, initiator: 'auto' },
    invalid: [
      { id: 'r0a1b2c3d4e', text: 'x', validity: 'stale' },
      { id: 'r0a1b2c3d4e', validity: 'valid' },
    ],
    note: 'Saved task experience paragraphs on the memory page',
  },
  AdminContextConfig: {
    valid: {
      rulesEnabled: true,
      instructionFiles: [],
      localInstructionFiles: [],
      maxBytes: 0,
      maxSourceBytes: 0,
      timeEnabled: true,
      timeZone: 'UTC',
      refreshIntervalMs: 0,
      customSkillRoots: [],
    },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  AdminContextParams: {
    valid: {},
    invalid: [{ config: { maxBytes: 60001 } }],
    note: 'App Server boundary shape',
  },
  AdminContextResult: {
    valid: {
      config: {
        rulesEnabled: true,
        instructionFiles: [],
        localInstructionFiles: [],
        maxBytes: 0,
        maxSourceBytes: 0,
        timeEnabled: true,
        timeZone: 'UTC',
        refreshIntervalMs: 0,
        customSkillRoots: [],
      },
      workspaces: [],
    },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  AdminHistoryParams: {
    valid: { query: '', title: '', workspace: '' },
    invalid: [null, { ...historyInput, requestId: historyRequestId }],
    note: 'Legacy history search does not accept cancellation identity',
  },
  AdminHistoryRequestId: {
    valid: 'A0._-'.padEnd(128, 'x'),
    invalid: invalidHistoryIds,
    note: 'Bounded ASCII history request identity',
  },
  AdminHistorySearchCancelableParams: {
    valid: { requestId: historyRequestId, input: historyInput },
    invalid: [
      ...invalidHistoryIds.map((requestId) => ({ requestId, input: historyInput })),
      { input: historyInput },
      { requestId: 'r' },
      { requestId: 'r', ...historyInput },
      { requestId: 'r', input: { query: 'term' } },
      { requestId: 'r', input: { ...historyInput, cursor: 1 } },
      { requestId: 'r', input: { ...historyInput, query: 'a'.repeat(257) } },
      { requestId: 'r', input: { ...historyInput, readHistory: true } },
      { requestId: 'r', input: historyInput, principal: 'admin' },
      { requestId: 'r', input: historyInput, extra: true },
    ],
    note: 'Cancelable history search wraps the original query without accepting authority',
  },
  AdminHistoryCancelParams: {
    valid: { requestId: 'r' },
    invalid: [
      ...invalidHistoryIds.map((requestId) => ({ requestId })),
      {},
      { requestId: 'r', input: historyInput },
      { requestId: 'r', principal: 'admin' },
    ],
    note: 'Cancellation takes only a history request identity',
  },
  AdminHistoryResult: {
    valid: { items: [], truncated: false },
    invalid: [null, {}, { items: [], truncated: false, requestId: historyRequestId }],
    note: 'Both history searches return the same page without a request identity',
  },
  AdminPlanParams: {
    valid: { cwd: '/tmp', line: '/plan on' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  AdminPlanResult: {
    valid: { active: true, text: 'Plan mode is on' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
} satisfies Record<string, Sample>
const TransportSamples = JSON.parse(readFileSync(`${pkgRoot}test/transport-samples.json`, 'utf8')) as {
  pluginStream: Record<string, Sample>
  managedService: Record<string, Sample>
}
const navigationCardSurface = {
  id: 'card-1',
  revision: 1,
  title: 'Build summary',
  placement: { inline: true, workbench: false, preferred: 'inline' },
  components: [
    {
      id: 'detail',
      kind: 'detail-card',
      dataKey: 'item',
      fields: [{ key: 'status', label: 'Status' }],
    },
  ],
  data: { item: { status: 'ready' } },
  actions: [],
}
const navigationCardTarget = {
  label: 'Open board',
  pageId: 'acme.board-1',
  selection: { itemId: 'item-1' },
}
const navigationCardPayload = {
  surface: navigationCardSurface,
  navigation: navigationCardTarget,
}
const navigationCardToolItem = {
  seq: 3,
  completedSeq: 5,
  turnId: 'turn:1',
  packageId: 'acme/board',
  source: { kind: 'tool', toolUseId: 'call-1', callSeq: 3 },
  surface: navigationCardSurface,
  navigation: navigationCardTarget,
}
const NavigationCardSamples: Record<string, Sample> = {
  NavigationCardTarget: {
    valid: navigationCardTarget,
    invalid: [
      { label: '', pageId: 'acme.board' },
      { label: rep(129), pageId: 'acme.board' },
      { label: 'Open', pageId: 'Acme.Board' },
      { label: 'Open', pageId: 'acme.board', extra: true },
    ],
    note: 'navigation target label, pageId pattern, and optional JsonValue selection',
  },
  NavigationCardPayload: {
    valid: navigationCardPayload,
    invalid: [
      { surface: navigationCardSurface },
      { navigation: navigationCardTarget },
      { ...navigationCardPayload, extra: true },
    ],
    note: 'navigation card payload pairs UiSurface and NavigationCardTarget',
  },
  NavigationCardSource: {
    valid: { kind: 'tool', toolUseId: 'call-1', callSeq: 1 },
    invalid: [
      { kind: 'tool', toolUseId: '', callSeq: 1 },
      { kind: 'tool', toolUseId: 'call-1', callSeq: 0 },
      { kind: 'wake', commandId: '', messageId: 'msg-1' },
      { kind: 'wake', commandId: 'cmd-1', messageId: 'msg-1', extra: true },
      { kind: 'other', toolUseId: 'call-1', callSeq: 1 },
    ],
    note: 'discriminated tool or wake navigation card source',
  },
  SessionNavigationCard: {
    valid: navigationCardToolItem,
    invalid: [
      { ...navigationCardToolItem, seq: 0 },
      { ...navigationCardToolItem, completedSeq: 0 },
      { ...navigationCardToolItem, turnId: '' },
      { ...navigationCardToolItem, packageId: '' },
      { ...navigationCardToolItem, extra: true },
    ],
    note: 'recorded session navigation card item',
  },
  SessionNavigationCardsParams: AGNES_SAMPLES.SessionNavigationCardsParams as Sample,
  SessionNavigationCardsResult: {
    valid: {
      sessionId: 's',
      upto: 5,
      items: [navigationCardToolItem],
      nextAfterSeq: 5,
    },
    invalid: [
      { sessionId: '', upto: 0, items: [] },
      { sessionId: 's', upto: -1, items: [] },
      { sessionId: 's', upto: 0, items: [], nextAfterSeq: -1 },
      { sessionId: 's', upto: 0, items: [], extra: true },
    ],
    note: 'paged session navigation cards result',
  },
}
const SELF_OWNED_DOCS: Array<[string, Json, string, Record<string, Sample>]> = [
  [
    'intelligent-ui.json',
    IntelligentUiDoc,
    'https://agnes.ai/schema/intelligent-ui.json',
    intelligentUiSamples,
  ],
  ['navigation-card.json', NavigationCardDoc, NAVIGATION_CARD_ID, NavigationCardSamples],
  [
    'resource-control.json',
    ResourceControlDoc,
    'https://agnes.ai/schema/resource-control.json',
    ResourceControlSamples,
  ],
  ['app-server.json', AppDoc, 'https://agnes.ai/schema/app-server-v1', AppSamples],
  ['package-admin.json', PackageAdminDoc, 'https://agnes.ai/schema/package-admin.json', PackageAdminSamples],
  ['surface.json', SurfaceDoc, 'https://agnes.ai/schema/surface.json', surfaceSamples()],
  ['extension-service.json', ServiceDoc, 'https://agnes.ai/schema/extension-service.json', ServiceSamples],
  ['projection.json', ProjectionDoc, 'https://agnes.ai/schema/projection.json', ProjectionSamples],
  [
    'context-pipeline.json',
    contextPipelineDoc,
    'https://agnes.ai/schema/context-pipeline.json',
    contextPipelineSamples,
  ],
  ['session-v1.json', sessionSchemaDoc, SESSION_ID, SESSION_SAMPLES],
  ['agnes-v1.json', agnesSchemaDoc, AGNES_ID, AGNES_SAMPLES],
  ['model.json', modelSchemaDoc, MODEL_ID, MODEL_SAMPLES],
  ['tooldef.json', toolDefSchemaDoc, TOOLDEF_ID, TOOLDEF_SAMPLES],
  ['hooks.json', hooksSchemaDoc, HOOKS_ID, HOOKS_SAMPLES],
  ['slots.json', slotsSchemaDoc, SLOTS_ID, SLOTS_SAMPLES],
  ['preset.json', presetSchemaDoc, PRESET_ID, PRESET_SAMPLES],
  ['profile.json', ProfileDoc, 'https://agnes.ai/schema/profile.json', PROFILE_SAMPLES],
  ['lockfile.json', LockfileDoc, 'https://agnes.ai/schema/lockfile.json', LOCK_SAMPLES],
  [
    'extension-manifest.json',
    ExtensionManifestDoc,
    'https://agnes.ai/schema/extension-manifest.json',
    EXTENSION_SAMPLES,
  ],
  ['deploy-manifest.json', DeployManifestDoc, 'https://agnes.ai/schema/deploy-manifest.json', DEPLOY_SAMPLES],
  ['jobs.json', JobsDoc, 'https://agnes.ai/schema/jobs.json', JOBS_SAMPLES],
  [
    'plugin-stream.json',
    PluginStreamDoc,
    'https://agnes.ai/schema/plugin-stream.json',
    TransportSamples.pluginStream,
  ],
  [
    'managed-service.json',
    ManagedServiceDoc,
    'https://agnes.ai/schema/managed-service.json',
    TransportSamples.managedService,
  ],
  ['authz.json', AuthzDoc, 'https://agnes.ai/schema/authz.json', TASK21_SAMPLES.authz],
  ['channel.json', ChannelDoc, 'https://agnes.ai/schema/channel.json', TASK21_SAMPLES.channel],
  ['bridge.json', BridgeDoc, 'https://agnes.ai/schema/bridge.json', TASK21_SAMPLES.bridge],
  ['worker.json', WorkerDoc, 'https://agnes.ai/schema/worker.json', WorkerSamples],
]

const DEFS_BY_FILE: Record<string, Record<string, TSchema>> = {
  'https://agnes.ai/schema/context-pipeline.json': Object.fromEntries(
    Object.keys(contextPipelineSamples).map((key) => [
      key,
      (ContextPipelineGen as unknown as Record<string, TSchema>)[key]!,
    ]),
  ),
  'https://agnes.ai/schema/intelligent-ui.json': Object.fromEntries(
    Object.keys(intelligentUiSamples).map((key) => [
      key,
      (IntelligentUiGen as unknown as Record<string, TSchema>)[key]!,
    ]),
  ),
  [NAVIGATION_CARD_ID]: {
    NavigationCardTarget: NavigationCardGen.NavigationCardTarget,
    NavigationCardPayload: NavigationCardGen.NavigationCardPayload,
    NavigationCardSource: NavigationCardGen.NavigationCardSource,
    SessionNavigationCard: NavigationCardGen.SessionNavigationCard,
    SessionNavigationCardsParams: NavigationCardGen.SessionNavigationCardsParams,
    SessionNavigationCardsResult: NavigationCardGen.SessionNavigationCardsResult,
  },
  'https://agnes.ai/schema/app-server-v1': Object.fromEntries(
    Object.keys(AppSamples).map((key) => [key, (AppGen as unknown as Record<string, TSchema>)[key]!]),
  ),
  [RUNTIME_ADMIN_ID]: {
    ChildEnginesSaveParams,
    ChildEnginesState,
    ModelSlotsSnapshot,
    RuntimeAdminEmpty,
    RuntimeAdminSnapshot,
  },
  [SCHEDULES_ID]: {
    ScheduleRun,
    ScheduleSelector,
    ScheduleTarget,
    ScheduleView,
    SchedulesArchiveParams,
    SchedulesArchiveResult,
    SchedulesControlParams,
    SchedulesControlResult,
    SchedulesHistoryParams,
    SchedulesHistoryResult,
    SchedulesReceiptParams,
    SchedulesReceiptResult,
    SchedulesListParams,
    SchedulesListResult,
    SchedulesUpsertParams,
    SchedulesUpsertResult,
  },
  [SESSION_INTEGRITY_ID]: { SessionIntegrityParams, SessionIntegrityStatus },
  [SUPERAGENT_ID]: { SuperagentSessionUpgradeParams, SuperagentSessionUpgradeResult },
  [SESSION_TOOLS_ID]: { SessionToolsParams, SessionToolsResult },
  [AGENTS_ID]: { AgentResolveParams, AgentPlan },
  [SESSION_RUNTIME_ID]: { SessionRuntimeParams, SessionRuntimeDescriptor },
  'https://agnes.ai/schema/worker.json': WorkerDefs,
  'https://agnes.ai/schema/resource-control.json': {
    ActualState: ResourceControlGen.ActualState,
    ClientId: ResourceControlGen.ClientId,
    CommandId: ResourceControlGen.CommandId,
    DesiredState: ResourceControlGen.DesiredState,
    McpEnvName: ResourceControlGen.McpEnvName,
    McpHttpTransport: ResourceControlGen.McpHttpTransport,
    McpSseTransport: ResourceControlGen.McpSseTransport,
    McpHttpSecretBinding: ResourceControlGen.McpHttpSecretBinding,
    McpOAuthSecretBinding: ResourceControlGen.McpOAuthSecretBinding,
    McpSecretBinding: ResourceControlGen.McpSecretBinding,
    McpServerCreateParams: ResourceControlGen.McpServerCreateParams,
    McpServerDefinitionInput: ResourceControlGen.McpServerDefinitionInput,
    McpServerDescriptor: ResourceControlGen.McpServerDescriptor,
    McpServerListResult: ResourceControlGen.McpServerListResult,
    McpServerDisableParams: ResourceControlGen.McpServerDisableParams,
    McpServerEnableParams: ResourceControlGen.McpServerEnableParams,
    McpServerGetParams: ResourceControlGen.McpServerGetParams,
    McpServerListParams: ResourceControlGen.McpServerListParams,
    McpServerReconnectParams: ResourceControlGen.McpServerReconnectParams,
    McpServerRemoveParams: ResourceControlGen.McpServerRemoveParams,
    McpServerTestParams: ResourceControlGen.McpServerTestParams,
    McpServerUpdateParams: ResourceControlGen.McpServerUpdateParams,
    McpStatus: ResourceControlGen.McpStatus,
    McpStdioTransport: ResourceControlGen.McpStdioTransport,
    McpStdioSecretBinding: ResourceControlGen.McpStdioSecretBinding,
    McpInputSchema: ResourceControlGen.McpInputSchema,
    McpTool: ResourceControlGen.McpTool,
    McpToolCatalogPage: ResourceControlGen.McpToolCatalogPage,
    McpToolPolicy: ResourceControlGen.McpToolPolicy,
    McpToolDisclosure: ResourceControlGen.McpToolDisclosure,
    McpToolReviewDigest: ResourceControlGen.McpToolReviewDigest,
    McpToolReviewRecord: ResourceControlGen.McpToolReviewRecord,
    McpToolReviews: ResourceControlGen.McpToolReviews,
    McpToolReview: ResourceControlGen.McpToolReview,
    McpToolsListParams: ResourceControlGen.McpToolsListParams,
    McpTrustSetParams: ResourceControlGen.McpTrustSetParams,
    McpOAuthStatusSetParams: ResourceControlGen.McpOAuthStatusSetParams,
    McpOAuthStatusResult: ResourceControlGen.McpOAuthStatusResult,
    ProfileId: ResourceControlGen.ProfileId,
    ResourceDescriptor: ResourceControlGen.ResourceDescriptor,
    ResourceDesiredSetParams: ResourceControlGen.ResourceDesiredSetParams,
    ResourceGetParams: ResourceControlGen.ResourceGetParams,
    ResourceId: ResourceControlGen.ResourceId,
    ResourceListParams: ResourceControlGen.ResourceListParams,
    ResourceListResult: ResourceControlGen.ResourceListResult,
    ResourceOperation: ResourceControlGen.ResourceOperation,
    ResourceOperationCancelParams: ResourceControlGen.ResourceOperationCancelParams,
    ResourceOperationGetParams: ResourceControlGen.ResourceOperationGetParams,
    ResourceOperationReceipt: ResourceControlGen.ResourceOperationReceipt,
    ResourcePermission: ResourceControlGen.ResourcePermission,
    Revision: ResourceControlGen.Revision,
    SafeError: ResourceControlGen.SafeError,
    ServerId: ResourceControlGen.ServerId,
    SkillDescriptor: ResourceControlGen.SkillDescriptor,
    SkillRefreshParams: ResourceControlGen.SkillRefreshParams,
    SkillResolution: ResourceControlGen.SkillResolution,
    SkillRootDiagnostic: ResourceControlGen.SkillRootDiagnostic,
    SkillRootKey: ResourceControlGen.SkillRootKey,
    SkillRootStatus: ResourceControlGen.SkillRootStatus,
    SkillScanIssue: ResourceControlGen.SkillScanIssue,
    SkillDirectoryScan: ResourceControlGen.SkillDirectoryScan,
    SkillScanObservation: ResourceControlGen.SkillScanObservation,
    SkillScanReport: ResourceControlGen.SkillScanReport,
    SkillSourceIdentity: ResourceControlGen.SkillSourceIdentity,
    SkillTrustSetParams: ResourceControlGen.SkillTrustSetParams,
    SkillRemoveParams: ResourceControlGen.SkillRemoveParams,
    SkillPrioritySetParams: ResourceControlGen.SkillPrioritySetParams,
    SourceScope: ResourceControlGen.SourceScope,
    TrustState: ResourceControlGen.TrustState,
    WorkspaceId: ResourceControlGen.WorkspaceId,
  },
  'https://agnes.ai/schema/package-admin.json': {
    ApplicationSelection: PackageAdminGen.ApplicationSelection,
    ApplicationConfigSnapshot: PackageAdminGen.ApplicationConfigSnapshot,
    ApplicationPreviewParams: PackageAdminGen.ApplicationPreviewParams,
    ApplicationPreview: PackageAdminGen.ApplicationPreview,
    ApplicationState: PackageAdminGen.ApplicationState,
    ApplicationAdoptParams: PackageAdminGen.ApplicationAdoptParams,
    ApplicationClearParams: PackageAdminGen.ApplicationClearParams,
    PresentationRoleSelection: PackageAdminGen.PresentationRoleSelection,
    PresentationRoleSelections: PackageAdminGen.PresentationRoleSelections,
    PresentationRoleState: PackageAdminGen.PresentationRoleState,
    AdditiveUiIntentId: PackageAdminGen.AdditiveUiIntentId,
    AdditiveUiApprovedAt: PackageAdminGen.AdditiveUiApprovedAt,
    AdditiveUiPackageId: PackageAdminGen.AdditiveUiPackageId,
    AdditiveUiRowId: PackageAdminGen.AdditiveUiRowId,
    AdditiveUiPreviewParams: PackageAdminGen.AdditiveUiPreviewParams,
    AdditiveUiReview: PackageAdminGen.AdditiveUiReview,
    AdditiveUiPreviewResult: PackageAdminGen.AdditiveUiPreviewResult,
    AdditiveUiConfirmParams: PackageAdminGen.AdditiveUiConfirmParams,
    AdditiveUiConfirmResult: PackageAdminGen.AdditiveUiConfirmResult,
    AdditiveUiApproveParams: PackageAdminGen.AdditiveUiApproveParams,
    AdditiveUiApproval: PackageAdminGen.AdditiveUiApproval,
    AdditiveUiListResult: PackageAdminGen.AdditiveUiListResult,
    AdditiveUiRevokeParams: PackageAdminGen.AdditiveUiRevokeParams,
    AdditiveUiRevokeResult: PackageAdminGen.AdditiveUiRevokeResult,
    AdditiveUiOperationOutcome: PackageAdminGen.AdditiveUiOperationOutcome,
    ClientModuleRowAliases: PackageAdminGen.ClientModuleRowAliases,
    ClientModuleLegacyModules: PackageAdminGen.ClientModuleLegacyModules,
    ClientModuleStatuses: PackageAdminGen.ClientModuleStatuses,
    ClientModuleListAdditiveResult: PackageAdminGen.ClientModuleListAdditiveResult,

    PackageMcpId: PackageAdminGen.PackageMcpId,
    PackageMcpRequirement: PackageAdminGen.PackageMcpRequirement,
    PackageRequiredMcp: PackageAdminGen.PackageRequiredMcp,
    PackagePresentation: PackageAdminGen.PackagePresentation,
    PluginConfigAudit: PackageAdminGen.PluginConfigAudit,
    PluginConfigEntry: PackageAdminGen.PluginConfigEntry,
    PluginConfigGetParams: PackageAdminGen.PluginConfigGetParams,
    PluginConfigSaveParams: PackageAdminGen.PluginConfigSaveParams,
    PluginConfigSaveResult: PackageAdminGen.PluginConfigSaveResult,
    PluginConfigSnapshot: PackageAdminGen.PluginConfigSnapshot,
    PluginConfigValidateParams: PackageAdminGen.PluginConfigValidateParams,
    PluginConfigValidation: PackageAdminGen.PluginConfigValidation,
    AuthoringFile: PackageAdminGen.AuthoringFile,
    AuthoringOrigin: PackageAdminGen.AuthoringOrigin,
    AuthoringTests: PackageAdminGen.AuthoringTests,
    AuthoringCandidate: PackageAdminGen.AuthoringCandidate,
    AuthoringCandidateList: PackageAdminGen.AuthoringCandidateList,
    AuthoringCandidateSummary: PackageAdminGen.AuthoringCandidateSummary,
    AuthoringCreateParams: PackageAdminGen.AuthoringCreateParams,
    AuthoringWriteParams: PackageAdminGen.AuthoringWriteParams,
    AuthoringTestParams: PackageAdminGen.AuthoringTestParams,
    AuthoringSubmitParams: PackageAdminGen.AuthoringSubmitParams,
    AuthoringApproveParams: PackageAdminGen.AuthoringApproveParams,
    AuthoringRejectParams: PackageAdminGen.AuthoringRejectParams,
    AuthoringShowParams: PackageAdminGen.AuthoringShowParams,
    AuthoringProvenance: PackageAdminGen.AuthoringProvenance,

    SkinListResult: PackageAdminGen.SkinListResult,
    SkinChoice: PackageAdminGen.SkinChoice,
    SkinConfigSnapshot: PackageAdminGen.SkinConfigSnapshot,
    SkinIdentity: PackageAdminGen.SkinIdentity,
    SkinSelectParams: PackageAdminGen.SkinSelectParams,
    SkinStoredSnapshot: PackageAdminGen.SkinStoredSnapshot,
    SkinReadParams: PackageAdminGen.SkinReadParams,
    SkinReadResult: PackageAdminGen.SkinReadResult,
    ClientModuleListResult: PackageAdminGen.ClientModuleListResult,
    PluginUiEntryDeclaration: PackageAdminGen.PluginUiEntryDeclaration,
    PluginUiEntry: PackageAdminGen.PluginUiEntry,
    PluginUiEntriesResult: PackageAdminGen.PluginUiEntriesResult,
    ClientModuleRosterRow: PackageAdminGen.ClientModuleRosterRow,
    ContributionBinding: PackageAdminGen.ContributionBinding,
    ClientModuleReadParams: PackageAdminGen.ClientModuleReadParams,
    ClientModuleReadResult: PackageAdminGen.ClientModuleReadResult,
    ClientModuleServiceCallParams: PackageAdminGen.ClientModuleServiceCallParams,
    ClientModuleEffectCallParams: PackageAdminGen.ClientModuleEffectCallParams,
    ClientModuleEffectCallResult: PackageAdminGen.ClientModuleEffectCallResult,
    ClientModuleHandoffParams: PackageAdminGen.ClientModuleHandoffParams,
    ClientModuleHandoffResult: PackageAdminGen.ClientModuleHandoffResult,
    FrontendPublicationOwnerResult: PackageAdminGen.FrontendPublicationOwnerResult,
    PackageDocsGetParams: PackageAdminGen.PackageDocsGetParams,
    PackageDocsGetResult: PackageAdminGen.PackageDocsGetResult,
    PackageModelUsageResult: PackageAdminGen.PackageModelUsageResult,
    ClientModuleServiceCallResult: PackageAdminGen.ClientModuleServiceCallResult,
    PackageAdminPermission: PackageAdminGen.PackageAdminPermission,
    PackageActivationTrust: PackageAdminGen.PackageActivationTrust,
    PackageActivationRequest: PackageAdminGen.PackageActivationRequest,
    PackageRollbackTarget: PackageAdminGen.PackageRollbackTarget,
    PackageAdminContext: PackageAdminGen.PackageAdminContext,
    SkillImportParams: PackageAdminGen.SkillImportParams,
    SkillImportResult: PackageAdminGen.SkillImportResult,
    McpImportPreview: PackageAdminGen.McpImportPreview,
    ExternalPackageDescriptor: PackageAdminGen.ExternalPackageDescriptor,
    SkillEnvironmentRequirement: PackageAdminGen.SkillEnvironmentRequirement,
    PackageSource: PackageAdminGen.PackageSource,
    PluginCapabilities: PackageAdminGen.PluginCapabilities,
    ClientModuleListParams: PackageAdminGen.ClientModuleListParams,
    PackageContributionSummary: PackageAdminGen.PackageContributionSummary,
    PackageCapabilityDiff: PackageAdminGen.PackageCapabilityDiff,
    PackageBlocker: PackageAdminGen.PackageBlocker,
    PackageBundledOrigin: PackageAdminGen.PackageBundledOrigin,
    PackageWarning: PackageAdminGen.PackageWarning,
    PackageProvenance: PackageAdminGen.PackageProvenance,
    PackageProvenanceParams: PackageAdminGen.PackageProvenanceParams,
    PackageSourcePolicy: PackageAdminGen.PackageSourcePolicy,
    PackagePreview: PackageAdminGen.PackagePreview,
    PackageTrustDecision: PackageAdminGen.PackageTrustDecision,
    PackageInstalledDescriptor: PackageAdminGen.PackageInstalledDescriptor,
    PackageCatalogDescriptor: PackageAdminGen.PackageCatalogDescriptor,
    PackageAdminError: PackageAdminGen.PackageAdminError,
    PackageOperationReceipt: PackageAdminGen.PackageOperationReceipt,
    PackageOperation: PackageAdminGen.PackageOperation,
    PackageCatalogPage: PackageAdminGen.PackageCatalogPage,
    PackageCollectionSummary: PackageAdminGen.PackageCollectionSummary,
    PackageCommunityCompatibility: PackageAdminGen.PackageCommunityCompatibility,
    PackageCommunityProvides: PackageAdminGen.PackageCommunityProvides,
    PackageCommunityPublishTimestamp: PackageAdminGen.PackageCommunityPublishTimestamp,
    PackageCommunityVersionV2: PackageAdminGen.PackageCommunityVersionV2,
    PackageCommunityVersionV3: PackageAdminGen.PackageCommunityVersionV3,
    PluginGenerationStatus: PackageAdminGen.PluginGenerationStatus,
    PackageListResult: PackageAdminGen.PackageListResult,
    PluginPublicationReport: PackageAdminGen.PluginPublicationReport,
    PluginPublicationStatusResult: PackageAdminGen.PluginPublicationStatusResult,
    SessionGenerationMigrationParams: PackageAdminGen.SessionGenerationMigrationParams,
    SessionGenerationMigrationResult: PackageAdminGen.SessionGenerationMigrationResult,

    PackageCatalogListParams: PackageAdminGen.PackageCatalogListParams,
    PackageCatalogRefreshParams: PackageAdminGen.PackageCatalogRefreshParams,
    PackageCatalogGetParams: PackageAdminGen.PackageCatalogGetParams,
    PackageListParams: PackageAdminGen.PackageListParams,
    PackageInspectParams: PackageAdminGen.PackageInspectParams,
    PackageInstallParams: PackageAdminGen.PackageInstallParams,
    PackageTrustParams: PackageAdminGen.PackageTrustParams,
    PackageUntrustParams: PackageAdminGen.PackageUntrustParams,
    PackageEnableParams: PackageAdminGen.PackageEnableParams,
    PackageDisableParams: PackageAdminGen.PackageDisableParams,
    PackageRollbackParams: PackageAdminGen.PackageRollbackParams,
    PackageRemoveParams: PackageAdminGen.PackageRemoveParams,
    PackageUpdateParams: PackageAdminGen.PackageUpdateParams,
    PackageOperationGetParams: PackageAdminGen.PackageOperationGetParams,
    PackageOperationCancelParams: PackageAdminGen.PackageOperationCancelParams,
    RuntimePinDescriptor: PackageAdminGen.RuntimePinDescriptor,
    RuntimePinReleaseResult: PackageAdminGen.RuntimePinReleaseResult,
    PackagePinsInspectParams: PackageAdminGen.PackagePinsInspectParams,
    PackagePinsInspectResult: PackageAdminGen.PackagePinsInspectResult,
    PackagePinsReleaseParams: PackageAdminGen.PackagePinsReleaseParams,
    PackagePinsReleaseResult: PackageAdminGen.PackagePinsReleaseResult,
    PackageTrustWorkspaceParams: PackageAdminGen.PackageTrustWorkspaceParams,
    PackageTrustWorkspaceResult: PackageAdminGen.PackageTrustWorkspaceResult,
    PluginTreeArtifact: PackageAdminGen.PluginTreeArtifact,
    PluginTreeGetParams: PackageAdminGen.PluginTreeGetParams,
    PluginTreeListParams: PackageAdminGen.PluginTreeListParams,
    PluginTreeApplyParams: PackageAdminGen.PluginTreeApplyParams,
    PluginTreeRollbackParams: PackageAdminGen.PluginTreeRollbackParams,
    PluginTreeView: PackageAdminGen.PluginTreeView,
    PluginTreeApplyResult: PackageAdminGen.PluginTreeApplyResult,
    PluginTreeRollbackResult: PackageAdminGen.PluginTreeRollbackResult,
  },
  'https://agnes.ai/schema/surface.json': {
    SurfaceArtifact: SurfaceGen.SurfaceArtifact,
    SurfaceConfigValue: SurfaceGen.SurfaceConfigValue,
    SurfaceDescriptor: SurfaceGen.SurfaceDescriptor,
    SurfaceInstance: SurfaceGen.SurfaceInstance,
    SurfacePackageMetadata: SurfaceGen.SurfacePackageMetadata,
    SurfaceServiceGrant: SurfaceGen.SurfaceServiceGrant,
  },
  'https://agnes.ai/schema/extension-service.json': {
    ServiceCapability: ServiceGen.ServiceCapability,
    ExtensionCallParams: ServiceGen.ExtensionCallParams,
    ExtensionCallResult: ServiceGen.ExtensionCallResult,
    ExtensionAckParams: ServiceGen.ExtensionAckParams,
    ExtensionCallError: ServiceGen.ExtensionCallError,
    ServiceEffectPolicy: ServiceGen.ServiceEffectPolicy,
    ProfileServiceClientModuleBinding: ServiceGen.ProfileServiceClientModuleBinding,
    ProfileServiceCallParams: ServiceGen.ProfileServiceCallParams,
    ProfileServiceOperationParams: ServiceGen.ProfileServiceOperationParams,
    ProfileServiceReceipt: ServiceGen.ProfileServiceReceipt,
    ProfileServiceCallResult: ServiceGen.ProfileServiceCallResult,
    ProfileDecisionsListParams: ServiceGen.ProfileDecisionsListParams,
    ProfileDecisionsListResult: ServiceGen.ProfileDecisionsListResult,
    ProfileDecisionAnswerParams: ServiceGen.ProfileDecisionAnswerParams,
    ProfileDecisionAnswerResult: ServiceGen.ProfileDecisionAnswerResult,
    BoundWakeEnqueueParams: ServiceGen.BoundWakeEnqueueParams,
    BoundWakeReadParams: ServiceGen.BoundWakeReadParams,
    BoundWakeReceipt: ServiceGen.BoundWakeReceipt,
  },
  'https://agnes.ai/schema/projection.json': {
    ProjectionCapability: ProjectionGen.ProjectionCapability,
    ProjectionReadResult: ProjectionGen.ProjectionReadResult,
  },
  [SESSION_ID]: SESSION_DEFS,
  [AGNES_ID]: AGNES_DEFS,
  [MODEL_ID]: MODEL_DEFS,
  [TOOLDEF_ID]: TOOLDEF_DEFS,
  [HOOKS_ID]: HOOKS_DEFS,
  [SLOTS_ID]: SLOTS_DEFS,
  [PRESET_ID]: PRESET_DEFS,
  'https://agnes.ai/schema/profile.json': ProfileDefs,
  'https://agnes.ai/schema/lockfile.json': LockfileDefs,
  'https://agnes.ai/schema/extension-manifest.json': ExtensionManifestDefs,
  'https://agnes.ai/schema/deploy-manifest.json': DeployManifestDefs,
  'https://agnes.ai/schema/jobs.json': JobsDefs,
  'https://agnes.ai/schema/plugin-stream.json': {
    StreamScope: PluginStreamGen.StreamScope,
    StreamDeclaration: PluginStreamGen.StreamDeclaration,
    PluginStreamOpen: PluginStreamGen.PluginStreamOpen,
    PluginStreamGrant: PluginStreamGen.PluginStreamGrant,
    PluginStreamClose: PluginStreamGen.PluginStreamClose,
    PluginStreamHello: PluginStreamGen.PluginStreamHello,
    PluginStreamJsonFrame: PluginStreamGen.PluginStreamJsonFrame,
  },
  'https://agnes.ai/schema/managed-service.json': {
    ManagedServiceDescriptor: ManagedServiceGen.ManagedServiceDescriptor,
    ManagedServiceReady: ManagedServiceGen.ManagedServiceReady,
    ManagedServiceStatus: ManagedServiceGen.ManagedServiceStatus,
  },

  'https://agnes.ai/schema/authz.json': AuthzDefs,
  'https://agnes.ai/schema/channel.json': ChannelDefs,
  'https://agnes.ai/schema/bridge.json': BridgeDefs,
  [ACP_ID]: ACP_DEFS,
  [SCOPED_PROMPT_ID]: { ScopedPromptRequest, PromptResponse: AcpGen.PromptResponse },
}

// Registration has to *be* the comparison, not a precondition for one. These calls used to be five
// hand-written lines, so listing a document above and never passing it to runParity left the suite
// green with zero parity tests generated for it — the same failure model.json shipped with, one step
// further out. Driving the loop from SELF_OWNED_DOCS makes that unreachable: whatever is registered
// is compared, and the only way to add a document without comparing it is to delete it from a list
// the on-disk guard then rejects. A missing $defs table degrades to {} here so the drift guard below
// reports it by name instead of this line throwing during collection.
for (const [file, , id, samples] of SELF_OWNED_DOCS)
  runParity(file.replace(/\.json$/, ''), id, fromSchemaDefs(id, DEFS_BY_FILE[id] ?? {}), samples)

// acp is a vendored upstream asset covered by the 10 referenced definitions rather than all 170, and
// the format checkers are not a schema document at all, so neither belongs in SELF_OWNED_DOCS.
runParity('acp', ACP_ID, fromSchemaDefs(ACP_ID, ACP_DEFS), ACP_SAMPLES)
runParity('format-checkers', FORMATS_ID, fromFormatDefs(), FORMAT_SAMPLES)

// The 'oauth' secretBinding kind is a branch of McpHttpSecretBinding's oneOf. These pin the exact
// shape the McpOAuthSecretBinding $def accepts — staticClientId is optional, and
// additionalProperties:false still rejects unknown fields.
describe('McpHttpSecretBinding: oauth secretBinding kind', () => {
  const check = ajvDef('https://agnes.ai/schema/resource-control.json', 'McpHttpSecretBinding')
  it('accepts kind "oauth" with staticClientId', () => {
    const sample = { kind: 'oauth', staticClientId: 'test-oauth-client' }
    expect(check(sample)).toBe(true)
    expect(Value.Check(ResourceControlGen.McpHttpSecretBinding, sample)).toBe(true)
  })
  it('accepts kind "oauth" without staticClientId (optional field)', () => {
    const sample = { kind: 'oauth' }
    expect(check(sample)).toBe(true)
    expect(Value.Check(ResourceControlGen.McpHttpSecretBinding, sample)).toBe(true)
  })
  it('rejects kind "oauth" with an unknown extra field', () => {
    const sample = { kind: 'oauth', staticClientId: 'test-oauth-client', extraField: 'nope' }
    expect(check(sample)).toBe(false)
    expect(Value.Check(ResourceControlGen.McpHttpSecretBinding, sample)).toBe(false)
  })
  it('accepts a client secret only as a secret reference', () => {
    const reference = {
      kind: 'oauth',
      staticClientId: 'test-oauth-client',
      clientSecretRef: 'secret://mcp/x',
    }
    expect(check(reference)).toBe(true)
    expect(Value.Check(ResourceControlGen.McpHttpSecretBinding, reference)).toBe(true)
    const raw = { kind: 'oauth', staticClientId: 'test-oauth-client', clientSecretRef: 'raw-value' }
    expect(check(raw)).toBe(false)
    expect(Value.Check(ResourceControlGen.McpHttpSecretBinding, raw)).toBe(false)
  })
  it('accepts a sign-in callback port only as a whole number from 1024 to 65535', () => {
    for (const callbackPort of [1024, 8765, 65535]) {
      const sample = { kind: 'oauth', staticClientId: 'test-oauth-client', callbackPort }
      expect(check(sample)).toBe(true)
      expect(Value.Check(ResourceControlGen.McpHttpSecretBinding, sample)).toBe(true)
    }
    for (const callbackPort of [80, 1023, 65536, 8765.5, '8765']) {
      const sample = { kind: 'oauth', callbackPort }
      expect(check(sample)).toBe(false)
      expect(Value.Check(ResourceControlGen.McpHttpSecretBinding, sample)).toBe(false)
    }
  })
})

// McpServerDescriptor.authorizationStatus is optional (a
// non-oauth binding omits it or sets it null) and, when present, constrained to the four states.
// Exercised on a fully composed oauth-bound http descriptor rather than just the bare field, for the
// same reason as the McpServerDefinitionInput composed check above.
describe('McpServerDescriptor: authorizationStatus field', () => {
  const check = ajvDef('https://agnes.ai/schema/resource-control.json', 'McpServerDescriptor')
  const descriptor = {
    kind: 'mcp',
    resourceId: 'mcp/example-oauth',
    serverId: 'example-oauth',
    displayName: 'Example OAuth',
    revision: 'a'.repeat(64),
    definition: {
      serverId: 'example-oauth',
      displayName: 'Example OAuth',
      transport: { kind: 'http', url: 'https://mcp.example.test/api' },
      secretBinding: { kind: 'oauth', staticClientId: 'test-oauth-client' },
      toolPolicy: { allow: ['search'] },
    },
    transportKind: 'http',
    secretBindingKind: 'oauth',
    trust: 'trusted',
    desired: 'enabled',
    actual: 'ready',
    source: 'managed',
  }
  it('accepts an oauth-bound descriptor with authorizationStatus set', () => {
    const sample = { ...descriptor, authorizationStatus: 'authorized' }
    expect(check(sample)).toBe(true)
    expect(Value.Check(ResourceControlGen.McpServerDescriptor, sample)).toBe(true)
  })
  it('accepts authorizationStatus: null', () => {
    const sample = { ...descriptor, authorizationStatus: null }
    expect(check(sample)).toBe(true)
    expect(Value.Check(ResourceControlGen.McpServerDescriptor, sample)).toBe(true)
  })
  it('accepts a descriptor that omits authorizationStatus (optional field)', () => {
    expect(check(descriptor)).toBe(true)
    expect(Value.Check(ResourceControlGen.McpServerDescriptor, descriptor)).toBe(true)
  })
  it('rejects an unknown authorizationStatus value', () => {
    const sample = { ...descriptor, authorizationStatus: 'bogus-status' }
    expect(check(sample)).toBe(false)
    expect(Value.Check(ResourceControlGen.McpServerDescriptor, sample)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Every method in the METHODS table, exercised through the public validateMethod rather than by
// reaching for the TSchema directly, with ajv's verdict confirmed to agree separately.

type MethodDefRef = { fileId: string; params: string; result?: string }

const METHOD_DEF: Record<MethodName, MethodDefRef> = {
  '_agnes/v1/additiveUi.preview': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AdditiveUiPreviewParams',
    result: 'AdditiveUiPreviewResult',
  },
  '_agnes/v1/additiveUi.confirm': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AdditiveUiConfirmParams',
    result: 'AdditiveUiConfirmResult',
  },
  '_agnes/v1/additiveUi.approve': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AdditiveUiApproveParams',
    result: 'AdditiveUiApproval',
  },
  '_agnes/v1/additiveUi.list': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'AdditiveUiListResult',
  },
  '_agnes/v1/additiveUi.revoke': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AdditiveUiRevokeParams',
    result: 'AdditiveUiRevokeResult',
  },
  '_agnes/v1/runtime.version.get': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'RuntimeVersionEmpty',
    result: 'RuntimeVersionSnapshot',
  },
  '_agnes/v1/runtime.update.check': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'RuntimeVersionEmpty',
    result: 'RuntimeUpdateCheck',
  },

  '_agnes/v1/admin.cloud.authorize': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminCloudAuthorize',
    result: 'AdminCloudAuthorization',
  },
  '_agnes/v1/channels.catalog': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminEmpty',
    result: 'ChannelCatalogResult',
  },
  '_agnes/v1/channels.pairing': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ChannelPairingParams',
    result: 'ChannelPairingResult',
  },
  '_agnes/v1/channels.auth.start': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ChannelAuthStartParams',
    result: 'ChannelAuthStepResult',
  },
  '_agnes/v1/channels.auth.poll': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ChannelAuthPollParams',
    result: 'ChannelAuthStepResult',
  },
  '_agnes/v1/channels.auth.submitCode': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ChannelAuthSubmitCodeParams',
    result: 'ChannelAuthStepResult',
  },
  '_agnes/v1/channels.auth.cancel': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ChannelAuthCancelParams',
    result: 'ChannelAuthCancelResult',
  },
  '_agnes/v1/session.channels.list': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'SessionChannelsListParams',
    result: 'SessionChannelsListResult',
  },
  '_agnes/v1/session.channels.bind': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'SessionChannelsBindParams',
    result: 'JsonValue',
  },
  '_agnes/v1/session.channels.update': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'SessionChannelsUpdateParams',
    result: 'JsonValue',
  },
  '_agnes/v1/session.channels.unbind': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'SessionChannelsUnbindParams',
    result: 'JsonValue',
  },
  '_agnes/v1/packages.skillImport': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'SkillImportParams',
    result: 'SkillImportResult',
  },
  '_agnes/v1/agents.resolve': { fileId: AGENTS_ID, params: 'AgentResolveParams', result: 'AgentPlan' },
  '_agnes/v1/applications.get': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'ApplicationState',
  },
  '_agnes/v1/applications.preview': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ApplicationPreviewParams',
    result: 'ApplicationPreview',
  },
  '_agnes/v1/applications.adopt': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ApplicationAdoptParams',
    result: 'ApplicationState',
  },
  '_agnes/v1/applications.clear': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ApplicationClearParams',
    result: 'ApplicationState',
  },

  '_agnes/v1/extension.wakes.enqueue': {
    fileId: 'https://agnes.ai/schema/extension-service.json',
    params: 'BoundWakeEnqueueParams',
    result: 'BoundWakeReceipt',
  },
  '_agnes/v1/extension.wakes.read': {
    fileId: 'https://agnes.ai/schema/extension-service.json',
    params: 'BoundWakeReadParams',
    result: 'BoundWakeReceipt',
  },
  '_agnes/v1/extension.callScoped': {
    fileId: 'https://agnes.ai/schema/extension-service.json',
    params: 'ProfileServiceCallParams',
    result: 'ProfileServiceCallResult',
  },
  '_agnes/v1/extension.readOperation': {
    fileId: 'https://agnes.ai/schema/extension-service.json',
    params: 'ProfileServiceOperationParams',
    result: 'ProfileServiceReceipt',
  },
  '_agnes/v1/profile.decisions.list': {
    fileId: 'https://agnes.ai/schema/extension-service.json',
    params: 'ProfileDecisionsListParams',
    result: 'ProfileDecisionsListResult',
  },
  '_agnes/v1/profile.decisions.answer': {
    fileId: 'https://agnes.ai/schema/extension-service.json',
    params: 'ProfileDecisionAnswerParams',
    result: 'ProfileDecisionAnswerResult',
  },

  '_agnes/v1/session.revealWorkspace': {
    fileId: AGNES_ID,
    params: 'SessionRevealWorkspaceParams',
    result: 'SessionRevealWorkspaceResult',
  },
  '_agnes/v1/admin.credentials.delete': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminCredentialDelete',
    result: 'AdminEmpty',
  },
  '_agnes/v1/admin.credentials.rename': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminCredentialRename',
    result: 'AdminCredentialMetadata',
  },
  '_agnes/v1/admin.credentials.set': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminCredentialSet',
    result: 'AdminCredentialMetadata',
  },
  '_agnes/v1/admin.credentials.create': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminCredentialCreate',
    result: 'AdminCredentialMetadata',
  },
  '_agnes/v1/admin.credentials.list': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminEmpty',
    result: 'AdminCredentialsList',
  },
  '_agnes/v1/ui.action': {
    fileId: 'https://agnes.ai/schema/intelligent-ui.json',
    params: 'UiActionParams',
    result: 'UiActionReceipt',
  },
  '_agnes/v1/ui.read': {
    fileId: 'https://agnes.ai/schema/intelligent-ui.json',
    params: 'UiReadParams',
    result: 'UiReadResult',
  },
  '_agnes/v1/ui.refresh': {
    fileId: 'https://agnes.ai/schema/intelligent-ui.json',
    params: 'UiRefreshParams',
    result: 'UiSurfaceRecord',
  },
  '_agnes/v1/admin.feedback': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminFeedbackParams',
    result: 'AdminFeedbackResult',
  },
  '_agnes/v1/session.control': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionControlParams',
    result: 'SessionSteerResult',
  },
  '_agnes/v1/session.controls': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionControlsParams',
    result: 'SessionControlStateResult',
  },
  '_agnes/v1/admin.triggers': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'WebhookRequest',
    result: 'WebhookResult',
  },
  '_agnes/v1/admin.managedWorkspaces.list': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ManagedWorkspaceGrantsListParams',
    result: 'ManagedWorkspaceGrantsList',
  },
  '_agnes/v1/admin.managedWorkspaces.grant': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ManagedWorkspaceGrantParams',
    result: 'ManagedWorkspaceGrantChange',
  },
  '_agnes/v1/admin.managedWorkspaces.revoke': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'ManagedWorkspaceGrantParams',
    result: 'ManagedWorkspaceGrantChange',
  },
  '_agnes/v1/session.fileUpload': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'FileUploadParams',
    result: 'FileUploadResultSchema',
  },
  '_agnes/v1/session.references.search': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionReferenceSearchParams',
    result: 'SessionReferenceSearchResult',
  },
  '_agnes/v1/session.references.searchCancelable': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionReferenceSearchCancelableParams',
    result: 'SessionReferenceSearchResult',
  },
  '_agnes/v1/session.read.cancel': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionReadCancelParams',
    result: 'Empty',
  },
  '_agnes/v1/session.references.cancel': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionReferenceCancelParams',
    result: 'Empty',
  },
  '_agnes/v1/plugins.config.get': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PluginConfigGetParams',
    result: 'PluginConfigSnapshot',
  },
  '_agnes/v1/plugins.config.validate': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PluginConfigValidateParams',
    result: 'PluginConfigValidation',
  },
  '_agnes/v1/plugins.config.save': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PluginConfigSaveParams',
    result: 'PluginConfigSaveResult',
  },

  '_agnes/v1/managedInput.list': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ManagedInputListParams',
    result: 'ManagedInputListResult',
  },
  '_agnes/v1/managedInput.count': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ManagedInputCountParams',
    result: 'ManagedInputCountResult',
  },
  '_agnes/v1/managedInput.get': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ManagedInputGetParams',
    result: 'ManagedInputGetResult',
  },
  '_agnes/v1/managedInput.decide': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ManagedInputDecideParams',
    result: 'ManagedInputDecideResult',
  },
  '_agnes/v1/session.share.create': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ShareCreateParams',
    result: 'ShareCreateResult',
  },
  '_agnes/v1/session.share.open': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ShareOpenParams',
    result: 'ShareSnapshot',
  },
  '_agnes/v1/session.share.revoke': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ShareRevokeParams',
    result: 'Empty',
  },
  '_agnes/v1/session.share.audit': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionIdParams',
    result: 'ShareAuditResult',
  },
  '_agnes/v1/session.resumePermission': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'ResumePermissionParams',
    result: 'PermissionAdmission',
  },
  '_agnes/v1/session.promptWithPermission': {
    fileId: SCOPED_PROMPT_ID,
    params: 'ScopedPromptRequest',
    result: 'PromptResponse',
  },
  '_agnes/v1/session.treeUsage': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionIdParams',
    result: 'TreeUsageResult',
  },
  '_agnes/v1/session.factChain': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'FactChainParams',
    result: 'FactChainResult',
  },
  '_agnes/v1/doctor.run': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'DoctorParams',
    result: 'DoctorResult',
  },
  '_agnes/v1/plugins.candidates.list': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'AuthoringCandidateList',
  },
  '_agnes/v1/plugins.candidates.show': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AuthoringShowParams',
    result: 'AuthoringCandidate',
  },
  '_agnes/v1/plugins.candidates.create': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AuthoringCreateParams',
    result: 'AuthoringCandidate',
  },
  '_agnes/v1/plugins.candidates.write': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AuthoringWriteParams',
    result: 'AuthoringCandidate',
  },
  '_agnes/v1/plugins.candidates.test': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AuthoringTestParams',
    result: 'AuthoringCandidate',
  },
  '_agnes/v1/plugins.candidates.submit': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AuthoringSubmitParams',
    result: 'AuthoringCandidate',
  },
  '_agnes/v1/plugins.candidates.approve': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AuthoringApproveParams',
    result: 'AuthoringCandidate',
  },
  '_agnes/v1/plugins.candidates.reject': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'AuthoringRejectParams',
    result: 'AuthoringCandidate',
  },

  '_agnes/v1/packages.provenance': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageProvenanceParams',
    result: 'PackageProvenance',
  },
  '_agnes/v1/packages.sourcePolicy': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'PackageSourcePolicy',
  },
  '_agnes/v1/admin.mcp.oauth.get': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminMcpOAuthGet',
    result: 'AdminMcpOAuthSummary',
  },
  '_agnes/v1/admin.mcp.oauth.complete': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminMcpOAuthComplete',
    result: 'AdminEmpty',
  },
  '_agnes/v1/admin.mcp.oauth.refresh': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminMcpOAuthGet',
    result: 'AdminMcpOAuthRefreshResult',
  },
  '_agnes/v1/admin.mcp.oauth.logout': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminMcpOAuthGet',
    result: 'AdminMcpOAuthLogoutResult',
  },
  '_agnes/v1/admin.bundles.get': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminEmpty',
    result: 'AdminBundlesResult',
  },
  '_agnes/v1/admin.bundles.save': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminBundlesSave',
    result: 'AdminBundlesResult',
  },
  '_agnes/v1/admin.composition.get': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminCompositionParams',
    result: 'AdminCompositionResult',
  },
  '_agnes/v1/admin.search.get': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminEmpty',
    result: 'AdminSearchResult',
  },
  '_agnes/v1/admin.search.save': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminSearchSave',
    result: 'AdminSearchResult',
  },
  '_agnes/v1/admin.search.test': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminSearchTest',
    result: 'AdminSearchResult',
  },
  '_agnes/v1/admin.telemetry': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminTelemetryParams',
    result: 'AdminTelemetryResult',
  },
  '_agnes/v1/admin.observability': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminObservabilityParams',
    result: 'AdminObservabilityResult',
  },
  '_agnes/v1/admin.memory': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminMemoryParams',
    result: 'AdminMemoryResult',
  },
  '_agnes/v1/admin.context': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminContextParams',
    result: 'AdminContextResult',
  },
  '_agnes/v1/admin.history.search': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminHistoryParams',
    result: 'AdminHistoryResult',
  },
  '_agnes/v1/admin.history.searchCancelable': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminHistorySearchCancelableParams',
    result: 'AdminHistoryResult',
  },
  '_agnes/v1/admin.history.cancel': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminHistoryCancelParams',
    result: 'AdminEmpty',
  },
  '_agnes/v1/admin.plan': {
    fileId: 'https://agnes.ai/schema/app-server-v1',
    params: 'AdminPlanParams',
    result: 'AdminPlanResult',
  },
  '_agnes/v1/sessionSelection.runtime': {
    fileId: RUNTIME_ADMIN_ID,
    params: 'RuntimeAdminEmpty',
    result: 'RuntimeAdminSnapshot',
  },
  '_agnes/v1/sessionSelection.reloadLocal': {
    fileId: RUNTIME_ADMIN_ID,
    params: 'RuntimeAdminEmpty',
    result: 'RuntimeAdminEmpty',
  },
  '_agnes/v1/session.runtime': {
    fileId: SESSION_RUNTIME_ID,
    params: 'SessionRuntimeParams',
    result: 'SessionRuntimeDescriptor',
  },
  '_agnes/v1/session.integrity': {
    fileId: SESSION_INTEGRITY_ID,
    params: 'SessionIntegrityParams',
    result: 'SessionIntegrityStatus',
  },
  '_agnes/v1/session.tools': {
    fileId: SESSION_TOOLS_ID,
    params: 'SessionToolsParams',
    result: 'SessionToolsResult',
  },
  '_agnes/v1/session.jobs.read': {
    fileId: AGNES_ID,
    params: 'SessionJobsReadParams',
    result: 'SessionJobsReadResult',
  },
  '_agnes/v1/session.jobs.readIfChanged': {
    fileId: AGNES_ID,
    params: 'SessionJobsReadIfChangedParams',
    result: 'SessionJobsReadIfChangedResult',
  },
  '_agnes/v1/session.jobs.control': {
    fileId: AGNES_ID,
    params: 'SessionJobsControlParams',
    result: 'SessionJobsControlResult',
  },
  '_agnes/v1/session.undo.preview': {
    fileId: AGNES_ID,
    params: 'SessionUndoPreviewParams',
    result: 'SessionUndoPreviewResult',
  },
  '_agnes/v1/session.undo': {
    fileId: AGNES_ID,
    params: 'SessionUndoParams',
    result: 'SessionUndoResult',
  },
  '_agnes/v1/session.workspace.changes': {
    fileId: AGNES_ID,
    params: 'SessionWorkspaceChangesParams',
    result: 'SessionWorkspaceChangesResult',
  },
  '_agnes/v1/session.workspace.changeSummary': {
    fileId: AGNES_ID,
    params: 'SessionWorkspaceChangeSummaryParams',
    result: 'SessionWorkspaceChangeSummaryResult',
  },
  '_agnes/v1/session.workspace.list': {
    fileId: AGNES_ID,
    params: 'SessionWorkspaceListParams',
    result: 'SessionWorkspaceListResult',
  },
  '_agnes/v1/session.workspace.listBatch': {
    fileId: AGNES_ID,
    params: 'SessionWorkspaceListBatchParams',
    result: 'SessionWorkspaceListBatchResult',
  },
  '_agnes/v1/session.workspace.browse': {
    fileId: AGNES_ID,
    params: 'SessionWorkspaceListParams',
    result: 'SessionWorkspaceListResult',
  },
  '_agnes/v1/session.workspace.read': {
    fileId: AGNES_ID,
    params: 'SessionWorkspaceReadParams',
    result: 'SessionWorkspaceReadResult',
  },
  '_agnes/v1/session.workspace.readIfChanged': {
    fileId: AGNES_ID,
    params: 'SessionWorkspaceReadIfChangedParams',
    result: 'SessionWorkspaceReadIfChangedResult',
  },
  '_agnes/v1/sessionSelection.loops': {
    fileId: AGNES_ID,
    params: 'ConfigEmptyParams',
    result: 'SessionLoopCatalogResult',
  },
  '_agnes/v1/sessionSelection.modelAdapters': {
    fileId: AGNES_ID,
    params: 'ConfigEmptyParams',
    result: 'SessionAdapterCatalogResult',
  },
  '_agnes/v1/sessionSelection.defaults.get': {
    fileId: AGNES_ID,
    params: 'ConfigEmptyParams',
    result: 'SessionDefaultsState',
  },
  '_agnes/v1/sessionSelection.defaults.save': {
    fileId: AGNES_ID,
    params: 'SessionDefaultsState',
    result: 'SessionDefaultsState',
  },
  '_agnes/v1/resources.list': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'ResourceListParams',
    result: 'ResourceListResult',
  },
  '_agnes/v1/resources.get': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'ResourceGetParams',
    result: 'ResourceDescriptor',
  },
  '_agnes/v1/resources.desired.set': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'ResourceDesiredSetParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/resources.operation.get': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'ResourceOperationGetParams',
    result: 'ResourceOperation',
  },
  '_agnes/v1/resources.operation.cancel': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'ResourceOperationCancelParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/skills.refresh': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'SkillRefreshParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/skills.remove': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'SkillRemoveParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/skills.priority.set': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'SkillPrioritySetParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/skills.trust.set': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'SkillTrustSetParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.list': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerListParams',
    result: 'McpServerListResult',
  },
  '_agnes/v1/mcp.servers.get': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerGetParams',
    result: 'McpServerDescriptor',
  },
  '_agnes/v1/mcp.servers.status': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerGetParams',
    result: 'McpStatus',
  },
  '_agnes/v1/mcp.servers.tools.list': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpToolsListParams',
    result: 'McpToolCatalogPage',
  },
  '_agnes/v1/mcp.servers.create': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerCreateParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.update': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerUpdateParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.remove': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerRemoveParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.trust.set': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpTrustSetParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.test': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerTestParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.enable': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerEnableParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.disable': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerDisableParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.reconnect': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerReconnectParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.oauth.signOut': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerReconnectParams',
    result: 'ResourceOperationReceipt',
  },
  '_agnes/v1/mcp.servers.oauth.status': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpServerGetParams',
    result: 'McpOAuthStatusResult',
  },
  '_agnes/v1/mcp.servers.oauth.status.set': {
    fileId: 'https://agnes.ai/schema/resource-control.json',
    params: 'McpOAuthStatusSetParams',
    result: 'McpOAuthStatusResult',
  },
  '_agnes/v1/packages.catalog.list': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageCatalogListParams',
    result: 'PackageCatalogPage',
  },
  '_agnes/v1/packages.catalog.refresh': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageCatalogRefreshParams',
    result: 'PackageCatalogPage',
  },
  '_agnes/v1/packages.catalog.get': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageCatalogGetParams',
    result: 'PackageCatalogDescriptor',
  },
  '_agnes/v1/plugins.publicationStatus': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'PluginPublicationStatusResult',
  },
  '_agnes/v1/sessions.migrate': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'SessionGenerationMigrationParams',
    result: 'SessionGenerationMigrationResult',
  },
  '_agnes/v1/plugins.generations': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'PluginGenerationStatus',
  },
  '_agnes/v1/packages.list': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'PackageListResult',
  },
  '_agnes/v1/packages.modelUsage': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageProvenanceParams',
    result: 'PackageModelUsageResult',
  },
  '_agnes/v1/packages.docs.get': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageDocsGetParams',
    result: 'PackageDocsGetResult',
  },
  '_agnes/v1/skins.list': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'SkinListResult',
  },
  '_agnes/v1/skins.read': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'SkinReadParams',
    result: 'SkinReadResult',
  },
  '_agnes/v1/skins.select': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'SkinSelectParams',
    result: 'SkinConfigSnapshot',
  },
  '_agnes/v1/clientModules.list': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ClientModuleListParams',
    result: 'ClientModuleListResult',
  },
  '_agnes/v1/clientModules.listAdditive': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ClientModuleListParams',
    result: 'ClientModuleListAdditiveResult',
  },
  '_agnes/v1/clientModules.uiEntries': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'PluginUiEntriesResult',
  },
  '_agnes/v1/clientModules.read': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ClientModuleReadParams',
    result: 'ClientModuleReadResult',
  },
  '_agnes/v1/clientModules.frontendPublication': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'FrontendPublicationOwnerResult',
  },
  '_agnes/v1/clientModules.callService': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ClientModuleServiceCallParams',
    result: 'ClientModuleServiceCallResult',
  },
  '_agnes/v1/clientModules.callEffect': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ClientModuleEffectCallParams',
    result: 'ClientModuleEffectCallResult',
  },
  '_agnes/v1/clientModules.handoff': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'ClientModuleHandoffParams',
    result: 'ClientModuleHandoffResult',
  },
  '_agnes/v1/packages.inspect': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageInspectParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.install': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageInstallParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.trust': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageTrustParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.untrust': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageUntrustParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.enable': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageEnableParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.disable': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageDisableParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.update': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageUpdateParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.rollback': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageRollbackParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.remove': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageRemoveParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.operation.get': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageOperationGetParams',
    result: 'PackageOperation',
  },
  '_agnes/v1/packages.operation.cancel': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageOperationCancelParams',
    result: 'PackageOperationReceipt',
  },
  '_agnes/v1/packages.pins.inspect': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackagePinsInspectParams',
    result: 'PackagePinsInspectResult',
  },
  '_agnes/v1/packages.pins.release': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackagePinsReleaseParams',
    result: 'PackagePinsReleaseResult',
  },
  '_agnes/v1/packages.trustWorkspace': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageTrustWorkspaceParams',
    result: 'PackageTrustWorkspaceResult',
  },
  '_agnes/v1/plugins.tree.get': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'PluginTreeView',
  },
  '_agnes/v1/plugins.tree.list': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PackageListParams',
    result: 'PluginTreeView',
  },
  '_agnes/v1/plugins.tree.apply': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PluginTreeApplyParams',
    result: 'PluginTreeApplyResult',
  },
  '_agnes/v1/plugins.tree.rollback': {
    fileId: 'https://agnes.ai/schema/package-admin.json',
    params: 'PluginTreeRollbackParams',
    result: 'PluginTreeRollbackResult',
  },

  '_agnes/v1/extension.ack': {
    fileId: AGNES_ID,
    params: 'ExtensionAckParams',
    result: 'Empty',
  },
  '_agnes/v1/extension.call': {
    fileId: AGNES_ID,
    params: 'ExtensionCallParams',
    result: 'ExtensionCallResult',
  },
  '_agnes/v1/autoReview.get': { fileId: AGNES_ID, params: 'ConfigEmptyParams', result: 'AutoReviewConfig' },
  '_agnes/v1/autoReview.save': { fileId: AGNES_ID, params: 'AutoReviewConfig', result: 'AutoReviewConfig' },
  '_agnes/v1/systemPrompt.get': {
    fileId: AGNES_ID,
    params: 'SystemPromptGetParams',
    result: 'SystemPromptSnapshot',
  },
  '_agnes/v1/systemPrompt.save': {
    fileId: AGNES_ID,
    params: 'SystemPromptSaveParams',
    result: 'SystemPromptSnapshot',
  },
  '_agnes/v1/trace.clear': {
    fileId: AGNES_ID,
    params: 'ModelRequestClearParams',
    result: 'ModelRequestClearResult',
  },
  '_agnes/v1/trace.request': { fileId: AGNES_ID, params: 'ModelRequestParams', result: 'ModelRequestResult' },
  '_agnes/v1/config.get': { fileId: AGNES_ID, params: 'ConfigEmptyParams', result: 'ConfigSnapshot' },
  '_agnes/v1/config.oauth': { fileId: AGNES_ID, params: 'ConfigOAuthInput', result: 'ConfigOAuthResult' },
  '_agnes/v1/config.providers': {
    fileId: AGNES_ID,
    params: 'ConfigProvidersParams',
    result: 'ConfigProvidersResult',
  },
  '_agnes/v1/config.test': { fileId: AGNES_ID, params: 'ConfigTestInput', result: 'ConfigTestResult' },
  '_agnes/v1/config.account': { fileId: AGNES_ID, params: 'ConfigAccountInput', result: 'ConfigSnapshot' },
  '_agnes/v1/config.childEngines.get': {
    fileId: RUNTIME_ADMIN_ID,
    params: 'RuntimeAdminEmpty',
    result: 'ChildEnginesState',
  },
  '_agnes/v1/config.childEngines.save': {
    fileId: RUNTIME_ADMIN_ID,
    params: 'ChildEnginesSaveParams',
    result: 'ChildEnginesState',
  },
  '_agnes/v1/config.modelSlots.get': {
    fileId: RUNTIME_ADMIN_ID,
    params: 'RuntimeAdminEmpty',
    result: 'ModelSlotsSnapshot',
  },
  '_agnes/v1/config.modelSlots.save': {
    fileId: RUNTIME_ADMIN_ID,
    params: 'ModelSlotsSnapshot',
    result: 'ModelSlotsSnapshot',
  },
  '_agnes/v1/config.save': { fileId: AGNES_ID, params: 'ConfigSaveInput', result: 'ConfigSnapshot' },
  '_agnes/v1/computerUse.status': {
    fileId: AGNES_ID,
    params: 'Empty',
    result: 'ComputerUseStatusResult',
  },
  '_agnes/v1/computerUse.permissions.status': {
    fileId: AGNES_ID,
    params: 'Empty',
    result: 'ComputerUsePermissionsStatusResult',
  },
  '_agnes/v1/computerUse.permissions.grant': {
    fileId: AGNES_ID,
    params: 'Empty',
    result: 'ComputerUsePermissionsStatusResult',
  },
  '_agnes/v1/computerUse.doctor': {
    fileId: AGNES_ID,
    params: 'ComputerUseDoctorParams',
    result: 'ComputerUseDoctorResult',
  },
  '_agnes/v1/computerUse.operation.start': {
    fileId: AGNES_ID,
    params: 'ComputerUseOperationStartParams',
    result: 'ComputerUseOperationResult',
  },
  '_agnes/v1/computerUse.operation.status': {
    fileId: AGNES_ID,
    params: 'ComputerUseOperationStatusParams',
    result: 'ComputerUseOperationResult',
  },
  '_agnes/v1/computerUse.operation.cancel': {
    fileId: AGNES_ID,
    params: 'ComputerUseOperationIdParams',
    result: 'ComputerUseOperationResult',
  },
  '_agnes/v1/approvalGrants.list': {
    fileId: AGNES_ID,
    params: 'ApprovalGrantListParams',
    result: 'ApprovalGrantListResult',
  },
  '_agnes/v1/approvalGrants.revoke': {
    fileId: AGNES_ID,
    params: 'ApprovalGrantRevokeParams',
    result: 'ApprovalGrantRecord',
  },
  '_agnes/v1/approvalGrants.forSession': {
    fileId: AGNES_ID,
    params: 'ApprovalGrantSessionParams',
    result: 'ApprovalGrantSessionResult',
  },
  '_agnes/v1/approvalGrants.revokeForSession': {
    fileId: AGNES_ID,
    params: 'ApprovalGrantSessionRevokeParams',
    result: 'SessionApprovalGrant',
  },

  '_agnes/v1/session.budget': { fileId: AGNES_ID, params: 'SessionIdParams', result: 'SessionBudgetResult' },
  '_agnes/v1/session.projectUI': { fileId: AGNES_ID, params: 'SessionProjectUIParams', result: 'UITimeline' },
  '_agnes/v1/session.projectUIPatch': {
    fileId: AGNES_ID,
    params: 'SessionProjectUIPatchParams',
    result: 'UIProjectionUpdate',
  },
  '_agnes/v1/session.view': {
    fileId: AGNES_ID,
    params: 'SessionViewParams',
    result: 'SessionViewResult',
  },
  '_agnes/v1/session.projectUIOpening': {
    fileId: AGNES_ID,
    params: 'SessionProjectUIOpeningParams',
    result: 'UIOpeningResult',
  },
  '_agnes/v1/session.projectUIHistory': {
    fileId: AGNES_ID,
    params: 'SessionProjectUIHistoryParams',
    result: 'UIHistoryPage',
  },
  '_agnes/v1/session.readToolDetail': {
    fileId: AGNES_ID,
    params: 'SessionReadToolDetailParams',
    result: 'SessionReadToolDetailResult',
  },
  '_agnes/v1/session.deliverables': {
    fileId: AGNES_ID,
    params: 'SessionDeliverablesParams',
    result: 'SessionDeliverablesResult',
  },
  '_agnes/v1/session.navigationCards': {
    fileId: AGNES_ID,
    params: 'SessionNavigationCardsParams',
    result: 'SessionNavigationCardsResult',
  },
  initialize: { fileId: ACP_ID, params: 'InitializeRequest', result: 'InitializeResponse' },
  'session/new': { fileId: ACP_ID, params: 'NewSessionRequest', result: 'NewSessionResponse' },
  'session/prompt': { fileId: ACP_ID, params: 'PromptRequest', result: 'PromptResponse' },
  'session/cancel': { fileId: ACP_ID, params: 'CancelNotification' },
  'session/update': { fileId: ACP_ID, params: 'SessionNotification' },
  'session/request_permission': {
    fileId: ACP_ID,
    params: 'RequestPermissionRequest',
    result: 'RequestPermissionResponse',
  },
  '_agnes/v1/session.attach': {
    fileId: AGNES_ID,
    params: 'SessionAttachParams',
    result: 'SessionAttachResult',
  },
  '_agnes/v1/apis.list': { fileId: AGNES_ID, params: 'ApisListParams', result: 'ApisListResult' },
  '_agnes/v1/submit': { fileId: AGNES_ID, params: 'SubmitParams', result: 'Ack' },
  '_agnes/v1/submit.ack': { fileId: AGNES_ID, params: 'CommandAckParams', result: 'Empty' },
  authenticate: { fileId: ACP_ID, params: 'AuthenticateRequest', result: 'AuthenticateResponse' },
  'session/load': { fileId: ACP_ID, params: 'LoadSessionRequest', result: 'LoadSessionResponse' },
  '_agnes/v1/session.open': { fileId: AGNES_ID, params: 'SessionOpenParams', result: 'Empty' },
  'session/set_mode': { fileId: ACP_ID, params: 'SetSessionModeRequest', result: 'SetSessionModeResponse' },
  '_agnes/v1/session.detach': { fileId: AGNES_ID, params: 'SessionIdParams', result: 'Empty' },
  '_agnes/v1/auth.claim': { fileId: AGNES_ID, params: 'AuthClaimParams', result: 'AuthClaimResult' },
  '_agnes/v1/session.event': { fileId: AGNES_ID, params: 'SessionEventParams' },
  '_agnes/v1/session.loading': { fileId: AGNES_ID, params: 'SessionLoadingParams' },
  '_agnes/v1/session.loadingCancel': { fileId: AGNES_ID, params: 'SessionLoadingCancelParams' },
  '_agnes/v1/session.preview': { fileId: AGNES_ID, params: 'SessionPreviewParams' },
  '_agnes/v1/daemon.notice': { fileId: AGNES_ID, params: 'DaemonNotice' },
  '_agnes/v1/session.fork': { fileId: AGNES_ID, params: 'SessionForkParams', result: 'SessionIdParams' },
  '_agnes/session/btw': { fileId: AGNES_ID, params: 'SessionBtwParams', result: 'SessionBtwResult' },
  '_agnes/v1/session.btw': { fileId: AGNES_ID, params: 'SessionBtwParams', result: 'SessionBtwResult' },
  '_agnes/v1/session.refine': {
    fileId: AGNES_ID,
    params: 'SessionRefineParams',
    result: 'SessionRefineResult',
  },
  '_agnes/v1/session.refine.rollback': {
    fileId: AGNES_ID,
    params: 'SessionRefineRollbackParams',
    result: 'SessionRefineRollbackResult',
  },
  '_agnes/v1/session.refine.save': {
    fileId: AGNES_ID,
    params: 'SessionRefineSaveParams',
    result: 'SessionRefineSaveResult',
  },
  '_agnes/v1/session.voice.transcribe': {
    fileId: AGNES_ID,
    params: 'SessionVoiceTranscribeParams',
    result: 'SessionVoiceTranscribeResult',
  },
  '_agnes/v1/session.voice.speak': {
    fileId: AGNES_ID,
    params: 'SessionVoiceSpeakParams',
    result: 'SessionVoiceSpeakResult',
  },
  '_agnes/v1/voice.status': { fileId: AGNES_ID, params: 'ConfigEmptyParams', result: 'VoiceStatusResult' },
  '_agnes/v1/refinement.get': {
    fileId: AGNES_ID,
    params: 'ConfigEmptyParams',
    result: 'RefinementSettingsSnapshot',
  },
  '_agnes/v1/refinement.models': {
    fileId: AGNES_ID,
    params: 'ConfigEmptyParams',
    result: 'RefinementModelsResult',
  },
  '_agnes/v1/refinement.save': {
    fileId: AGNES_ID,
    params: 'RefinementSettingsSaveParams',
    result: 'RefinementSettingsSaveResult',
  },
  '_agnes/v1/refinement.skills': {
    fileId: AGNES_ID,
    params: 'RefinementSkillsParams',
    result: 'RefinementSkillsResult',
  },
  '_agnes/v1/voice.settings.get': {
    fileId: AGNES_ID,
    params: 'ConfigEmptyParams',
    result: 'VoiceSettingsSnapshot',
  },
  '_agnes/v1/voice.settings.save': {
    fileId: AGNES_ID,
    params: 'VoiceSettingsSaveParams',
    result: 'VoiceSettingsSnapshot',
  },
  '_agnes/v1/session.rename': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionRenameParams',
    result: 'SessionPreferences',
  },
  '_agnes/v1/session.archive': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'SessionArchiveParams',
    result: 'SessionPreferences',
  },
  '_agnes/v1/session.pin': {
    fileId: AGNES_ID,
    params: 'SessionPinParams',
    result: 'SessionPreferences',
  },
  '_agnes/v1/session.bookmarks.set': {
    fileId: AGNES_ID,
    params: 'SessionBookmarksSetParams',
    result: 'SessionPreferences',
  },
  '_agnes/v1/diagnostics.export': {
    fileId: AGNES_ID,
    params: 'DiagnosticsExportParams',
    result: 'DiagnosticsExportResult',
  },
  '_agnes/v1/diagnostics.collect': {
    fileId: AGNES_ID,
    params: 'DiagnosticsCollectParams',
    result: 'DiagnosticsCollectResult',
  },
  '_agnes/v1/diagnostics.events': {
    fileId: AGNES_ID,
    params: 'DiagnosticsEventsParams',
    result: 'DiagnosticsEventsResult',
  },
  '_agnes/v1/session.list': { fileId: AGNES_ID, params: 'SessionListParams', result: 'PageSessionMeta' },
  '_agnes/v1/session.activity': {
    fileId: AGNES_ID,
    params: 'SessionActivityParams',
    result: 'SessionActivityResult',
  },
  '_agnes/v1/session.groups': {
    fileId: AGNES_ID,
    params: 'SessionGroupsParams',
    result: 'SessionGroupsResult',
  },
  '_agnes/v1/workspace.list': {
    fileId: AGNES_ID,
    params: 'WorkspaceListParams',
    result: 'WorkspaceListResult',
  },
  '_agnes/v1/workspace.reveal': {
    fileId: AGNES_ID,
    params: 'WorkspaceRevealParams',
    result: 'WorkspaceRevealResult',
  },
  '_agnes/v1/workspace.remove': {
    fileId: AGNES_ID,
    params: 'WorkspaceRemoveParams',
    result: 'WorkspaceRemoveResult',
  },
  '_agnes/v1/workspace.ensure': {
    fileId: 'https://agnes.ai/schema/agnes-v1.json',
    params: 'WorkspaceEnsureParams',
    result: 'WorkspaceAddResult',
  },
  '_agnes/v1/workspace.add': {
    fileId: AGNES_ID,
    params: 'WorkspaceAddParams',
    result: 'WorkspaceAddResult',
  },
  '_agnes/v1/pluginRuntime.status': {
    fileId: AGNES_ID,
    params: 'PluginRuntimeStatusParams',
    result: 'PluginRuntimeStatusResult',
  },
  '_agnes/v1/superagent.sessions.upgrade': {
    fileId: SUPERAGENT_ID,
    params: 'SuperagentSessionUpgradeParams',
    result: 'SuperagentSessionUpgradeResult',
  },
  '_agnes/v1/pluginStreams.endpoint': {
    fileId: AGNES_ID,
    params: 'PluginStreamsEndpointParams',
    result: 'PluginStreamsEndpointResult',
  },
  '_agnes/v1/surfaces.mounts': {
    fileId: AGNES_ID,
    params: 'SurfacesMountsParams',
    result: 'SurfacesMountsResult',
  },
  '_agnes/v1/session.setPreset': {
    fileId: AGNES_ID,
    params: 'SessionSetPresetParams',
    result: 'EffectiveFromResult',
  },
  '_agnes/v1/session.setModel': {
    fileId: AGNES_ID,
    params: 'SessionSetModelParams',
    result: 'SessionSetModelResult',
  },
  '_agnes/v1/session.setYolo': {
    fileId: AGNES_ID,
    params: 'SessionSetYoloParams',
    result: 'EffectiveFromResult',
  },
  '_agnes/v1/session.setToolFilter': {
    fileId: AGNES_ID,
    params: 'SessionSetToolFilterParams',
    result: 'SessionSetToolFilterResult',
  },
  '_agnes/v1/approval.withdraw': { fileId: AGNES_ID, params: 'PermissionWithdrawParams' },
  '_agnes/v1/approval.decide': {
    fileId: AGNES_ID,
    params: 'ApprovalDecideParams',
    result: 'DecisionCommandReceipt',
  },
  '_agnes/v1/decision.list': { fileId: AGNES_ID, params: 'SessionIdParams', result: 'DecisionListResult' },
  '_agnes/v1/participant.join': { fileId: AGNES_ID, params: 'ParticipantParams', result: 'SeqResult' },
  '_agnes/v1/participant.leave': { fileId: AGNES_ID, params: 'ParticipantParams', result: 'SeqResult' },
  '_agnes/v1/participant.list': {
    fileId: AGNES_ID,
    params: 'SessionIdParams',
    result: 'ParticipantListResult',
  },
  '_agnes/v1/jobs.enqueue': { fileId: AGNES_ID, params: 'JobSpec', result: 'JobIdResult' },
  '_agnes/v1/jobs.poll': { fileId: AGNES_ID, params: 'JobIdParams', result: 'JobStatus' },
  '_agnes/v1/jobs.cancel': { fileId: AGNES_ID, params: 'JobIdParams', result: 'Empty' },
  '_agnes/v1/schedules.history': {
    fileId: SCHEDULES_ID,
    params: 'SchedulesHistoryParams',
    result: 'SchedulesHistoryResult',
  },
  '_agnes/v1/schedules.receipt': {
    fileId: SCHEDULES_ID,
    params: 'SchedulesReceiptParams',
    result: 'SchedulesReceiptResult',
  },
  '_agnes/v1/schedules.list': {
    fileId: SCHEDULES_ID,
    params: 'SchedulesListParams',
    result: 'SchedulesListResult',
  },
  '_agnes/v1/schedules.upsert': {
    fileId: SCHEDULES_ID,
    params: 'SchedulesUpsertParams',
    result: 'SchedulesUpsertResult',
  },
  '_agnes/v1/schedules.archive': {
    fileId: SCHEDULES_ID,
    params: 'SchedulesArchiveParams',
    result: 'SchedulesArchiveResult',
  },
  '_agnes/v1/schedules.control': {
    fileId: SCHEDULES_ID,
    params: 'SchedulesControlParams',
    result: 'SchedulesControlResult',
  },
  '_agnes/v1/artifact.job.status': { fileId: AGNES_ID, params: 'JobIdParams', result: 'ArtifactJob' },
  '_agnes/v1/artifact.read': {
    fileId: AGNES_ID,
    params: 'ArtifactReadParams',
    result: 'ArtifactReadResult',
  },
  '_agnes/v1/ext.ui.response': { fileId: AGNES_ID, params: 'ExtUiResponseParams', result: 'SeqResult' },
  '_agnes/v1/directory.upsert': {
    fileId: AGNES_ID,
    params: 'DirectoryUpsertParams',
    result: 'DirectoryUpsertResult',
  },
}

const METHOD_PARAMS_SAMPLE: Record<MethodName, Sample> = {
  '_agnes/v1/additiveUi.preview': PackageAdminSamples.AdditiveUiPreviewParams!,
  '_agnes/v1/additiveUi.confirm': PackageAdminSamples.AdditiveUiConfirmParams!,
  '_agnes/v1/additiveUi.approve': PackageAdminSamples.AdditiveUiApproveParams!,
  '_agnes/v1/additiveUi.list': PackageAdminSamples.PackageListParams!,
  '_agnes/v1/additiveUi.revoke': PackageAdminSamples.AdditiveUiRevokeParams!,
  '_agnes/v1/runtime.version.get': {
    valid: {},
    invalid: [{ repository: 'elsewhere' }],
    note: 'Local runtime facts only',
  },
  '_agnes/v1/runtime.update.check': {
    valid: {},
    invalid: [
      { ref: 'develop' },
      { token: 'secret' },
      { credentialRef: 'secret://generic/11111111-1111-1111-1111-111111111111' },
    ],
    note: 'Anonymous fixed official main only; no credentials or arbitrary targets',
  },
  '_agnes/v1/admin.cloud.authorize': {
    valid: {
      origin: 'http://cloud.fixture:8443',
      credentialRef: 'secret://generic/11111111-1111-1111-1111-111111111111',
    },
    invalid: [
      {},
      { origin: 'http://cloud.fixture:8443', key: 'raw-value' },
      { origin: 'http://cloud.fixture', credentialRef: 'env:CLOUD_KEY' },
    ],
    note: 'The daemon exchanges an A-owned credential reference; no raw Key crosses this interface',
  },
  '_agnes/v1/channels.catalog': {
    valid: {},
    invalid: [{ unexpected: true }],
    note: 'Local channel metadata catalog',
  },
  '_agnes/v1/channels.pairing': {
    valid: {
      action: 'mint',
      extension: 'plugin/0a1b',
      instanceId: 'desk',
      target: { owner: '@acme/desk#plugin/0a1b', service: 'desk' },
      operationId: 'op-1',
    },
    invalid: [{ action: 'mint' }, { action: 'revoke', pairingId: 'x' }, { action: 'targets', extra: true }],
    note: 'Channel pairing administration',
  },
  '_agnes/v1/session.channels.list': AppSamples.SessionChannelsListParams!,
  '_agnes/v1/channels.auth.start': AppSamples.ChannelAuthStartParams!,
  '_agnes/v1/channels.auth.poll': AppSamples.ChannelAuthPollParams!,
  '_agnes/v1/channels.auth.submitCode': AppSamples.ChannelAuthSubmitCodeParams!,
  '_agnes/v1/channels.auth.cancel': AppSamples.ChannelAuthCancelParams!,
  '_agnes/v1/session.channels.bind': AppSamples.SessionChannelsBindParams!,
  '_agnes/v1/session.channels.update': AppSamples.SessionChannelsUpdateParams!,
  '_agnes/v1/session.channels.unbind': AppSamples.SessionChannelsUnbindParams!,
  '_agnes/v1/packages.skillImport': {
    valid: {
      profile: 'local-dev',
      clientId: 'cli',
      commandId: 'prepare-1',
      action: 'prepare',
      source: { type: 'path', ref: 'path:./fixture' },
    },
    invalid: [{}, { profile: 'local-dev', action: 'execute' }],
    note: 'Explicit managed Skill import',
  },
  '_agnes/v1/agents.resolve': {
    valid: { ref: 'acme/kit#work' },
    invalid: [{}, { ref: 1 }, { ref: 'x', actor: 'forged' }],
    note: 'Host resolves explicit refs',
  },
  '_agnes/v1/applications.get': {
    valid: { profile: 'local-dev' },
    invalid: [{}, { profile: 'local-dev', actor: 'forged' }],
    note: 'Application presentation configuration',
  },
  '_agnes/v1/applications.preview': {
    valid: { profile: 'local-dev', packageId: 'acme' },
    invalid: [{}, { profile: 'local-dev', actor: 'forged' }],
    note: 'Application presentation configuration',
  },
  '_agnes/v1/applications.adopt': {
    valid: {
      profile: 'local-dev',
      packageId: 'acme',
      expectedRevision: 0,
      consentDigest: 'a'.repeat(64),
      clientId: 'test',
      commandId: 'adopt',
    },
    invalid: [{}, { profile: 'local-dev', actor: 'forged' }],
    note: 'Application presentation configuration',
  },
  '_agnes/v1/applications.clear': {
    valid: { profile: 'local-dev', expectedRevision: 0, clientId: 'test', commandId: 'clear' },
    invalid: [{}, { profile: 'local-dev', actor: 'forged' }],
    note: 'Application presentation configuration',
  },

  '_agnes/v1/extension.wakes.enqueue': ServiceSamples.BoundWakeEnqueueParams as Sample,
  '_agnes/v1/extension.wakes.read': ServiceSamples.BoundWakeReadParams as Sample,
  '_agnes/v1/extension.callScoped': {
    valid: { extension: 'acme/dashboard', service: 'report.query', input: {} },
    invalid: [{ actor: 'forged' }],
    note: 'Profile authority boundary',
  },
  '_agnes/v1/extension.readOperation': {
    valid: { extension: 'acme/dashboard', service: 'report.query', operationId: 'one' },
    invalid: [{ actor: 'forged' }],
    note: 'Profile authority boundary',
  },
  '_agnes/v1/profile.decisions.list': {
    valid: {},
    invalid: [{ actor: 'forged' }],
    note: 'Profile authority boundary',
  },
  '_agnes/v1/profile.decisions.answer': {
    valid: {
      handle: { id: 'one', sessionId: null, profileId: 'default' },
      revision: 1,
      commandId: 'answer',
      response: { option: 'allowed-once', value: null },
    },
    invalid: [{ actor: 'forged' }],
    note: 'Profile authority boundary',
  },

  '_agnes/v1/admin.credentials.delete': {
    note: 'Write-only generic credential contract',
    valid: { id: 'secret://generic/11111111-1111-4111-8111-111111111111', force: true, confirm: true },
    invalid: [{ id: 'secret://generic/11111111-1111-4111-8111-111111111111', actor: 'forged' }],
  },
  '_agnes/v1/admin.credentials.rename': {
    note: 'Write-only generic credential contract',
    valid: { id: 'secret://generic/11111111-1111-4111-8111-111111111111', label: 'New label' },
    invalid: [{ id: 'secret://generic/11111111-1111-4111-8111-111111111111', label: '' }],
  },
  '_agnes/v1/admin.credentials.set': {
    note: 'Write-only generic credential contract',
    valid: { id: 'secret://generic/11111111-1111-4111-8111-111111111111', value: 'replacement' },
    invalid: [
      { id: 'secret://generic/11111111-1111-4111-8111-111111111111' },
      { id: '../../bad', value: 'replacement' },
    ],
  },
  '_agnes/v1/admin.credentials.create': {
    note: 'Write-only generic credential contract',
    valid: { label: 'Work key', value: 'canary-value' },
    invalid: [{ label: 'Work key' }, { label: 'Work key', value: 'canary-value', actor: 'forged' }],
  },
  '_agnes/v1/admin.credentials.list': {
    note: 'Write-only generic credential contract',
    valid: {},
    invalid: [{ actor: 'forged' }],
  },
  '_agnes/v1/ui.action': {
    note: 'Durable UI command with bounded input and unique selection',
    valid: {
      sessionId: 's',
      surfaceId: 'view',
      revision: 1,
      actionId: 'submit',
      commandId: 'c',
      input: {},
      selection: {},
      sources: { rows: 'a'.repeat(64) },
    },
    invalid: [
      {
        sessionId: 's',
        surfaceId: 'view',
        revision: 0,
        actionId: 'submit',
        commandId: 'c',
        input: {},
        selection: {},
      },
      {
        sessionId: 's',
        surfaceId: 'view',
        revision: 1,
        actionId: 'submit',
        commandId: 'c',
        input: {},
        selection: { rows: ['a', 'a'] },
      },
      { sessionId: 's', surfaceId: 'view', revision: 1, actionId: 'submit', commandId: 'c', input: {} },
      {
        sessionId: 's',
        surfaceId: 'view',
        revision: 1,
        actionId: 'submit',
        commandId: 'c',
        input: {},
        selection: {},
        sources: { rows: 'zz' },
      },
    ],
  },
  '_agnes/v1/ui.read': {
    note: 'Filtered bounded snapshot page',
    valid: { sessionId: 's', limit: 16 },
    invalid: [
      { sessionId: 's', limit: 17 },
      { sessionId: 's', cursor: '' },
      { sessionId: 's', extra: true },
    ],
  },
  '_agnes/v1/ui.refresh': {
    note: 'Authenticated refresh of one open surface',
    valid: { sessionId: 's', surfaceId: 'view' },
    invalid: [
      { sessionId: 's' },
      { sessionId: 's', surfaceId: '' },
      { sessionId: 's', surfaceId: 'view', extra: true },
    ],
  },
  '_agnes/v1/admin.feedback': {
    valid: { action: 'list' },
    invalid: [{ action: 'send' }, { action: 'put', rating: 'bad' }],
    note: 'Feedback administration uses explicit supported actions',
  },
  '_agnes/v1/session.control': {
    valid: { sessionId: 'owned', action: 'pause', commandId: 'c' },
    invalid: [
      { sessionId: 'owned', action: 'stop', commandId: 'c' },
      { sessionId: 'owned', action: 'pause' },
    ],
    note: 'explicit durable human control',
  },
  '_agnes/v1/session.controls': {
    valid: { sessionId: 'owned', afterSeq: 0 },
    invalid: [{ sessionId: 1 }, { sessionId: 'owned', afterSeq: -1 }],
    note: 'pinned session capability and pause state',
  },
  '_agnes/v1/admin.triggers': {
    note: 'Private webhook administration validates action and secret references.',
    valid: { action: 'list' },
    invalid: [{ action: 'unknown' }, { action: 'upsert', rule: { secretRef: 'plain-text-secret' } }],
  },
  '_agnes/v1/admin.managedWorkspaces.list': AppSamples.ManagedWorkspaceGrantsListParams!,
  '_agnes/v1/admin.managedWorkspaces.grant': AppSamples.ManagedWorkspaceGrantParams!,
  '_agnes/v1/admin.managedWorkspaces.revoke': AppSamples.ManagedWorkspaceGrantParams!,
  '_agnes/v1/session.fileUpload': AGNES_SAMPLES.FileUploadParams as Sample,
  '_agnes/v1/session.references.search': AGNES_SAMPLES.SessionReferenceSearchParams as Sample,
  '_agnes/v1/session.references.searchCancelable':
    AGNES_SAMPLES.SessionReferenceSearchCancelableParams as Sample,
  '_agnes/v1/session.read.cancel': AGNES_SAMPLES.SessionReadCancelParams as Sample,
  '_agnes/v1/session.references.cancel': {
    note: 'Cancel one scoped reference search',
    valid: { sessionId: 'owned', requestId: 'request-1' },
    invalid: [{ sessionId: 'owned' }, { sessionId: 'owned', requestId: '' }],
  },
  '_agnes/v1/plugins.config.get': {
    note: 'Plugin config read contract',
    valid: { profile: 'default', id: '@acme/plugin' },
    invalid: [{}, { profile: 'default' }],
  },
  '_agnes/v1/plugins.config.validate': {
    note: 'Plugin config validation contract',
    valid: { profile: 'default', id: '@acme/plugin', rowId: 'ext:acme/plugin', value: {} },
    invalid: [{}, { profile: 'default' }],
  },
  '_agnes/v1/plugins.config.save': {
    note: 'Plugin config CAS contract',
    valid: {
      profile: 'default',
      id: '@acme/plugin',
      rowId: 'ext:acme/plugin',
      value: {},
      expectedRevision: 'sha256-revision',
      clientId: 'web',
      commandId: 'save-1',
    },
    invalid: [{}, { profile: 'default' }],
  },

  '_agnes/v1/managedInput.list': {
    valid: {},
    invalid: [{ owner: 'plugin' }],
    note: 'no caller-chosen owner: the owner page and the session owner gate decide',
  },
  '_agnes/v1/managedInput.count': MANAGED_INPUT_COUNT_PARAMS,
  '_agnes/v1/managedInput.get': {
    valid: { sessionId: 'owned', key: 'k1' },
    invalid: [{ sessionId: 'owned' }, { sessionId: 'owned', key: 'k1', owner: 'plugin' }],
    note: 'no caller-chosen owner: the session owner gate decides',
  },
  '_agnes/v1/managedInput.decide': {
    valid: { sessionId: 'owned', target: { kind: 'receipt', receiptId: 'r1', decision: 'discard' } },
    invalid: [{ sessionId: 'owned', target: { kind: 'input', key: 'k1', decision: 'deliver', version: 0 } }],
    note: 'a decision names the version it was shown',
  },
  '_agnes/v1/session.share.create': AGNES_SAMPLES.ShareCreateParams!,
  '_agnes/v1/session.share.open': AGNES_SAMPLES.ShareOpenParams!,
  '_agnes/v1/session.share.revoke': AGNES_SAMPLES.ShareRevokeParams!,
  '_agnes/v1/session.share.audit': AGNES_SAMPLES.SessionIdParams!,
  '_agnes/v1/session.resumePermission': AGNES_SAMPLES.ResumePermissionParams!,
  '_agnes/v1/session.promptWithPermission': {
    note: 'The scoped prompt requires its admission receipt alongside the ACP prompt.',
    valid: {
      sessionId: 's',
      prompt: [{ type: 'text', text: 'run' }],
      _meta: { 'ai.agnes.harness': { permissionReceipt: '00000000-0000-4000-8000-000000000001' } },
    },
    invalid: [
      ACP_SAMPLES.PromptRequest!.valid,
      { sessionId: 's', prompt: [], _meta: { 'ai.agnes.harness': { permissionReceipt: 'short' } } },
    ],
  },
  '_agnes/v1/session.treeUsage': AGNES_SAMPLES.SessionIdParams!,
  '_agnes/v1/session.factChain': {
    valid: { sessionId: 'owned', laneId: 'main', anchor: { kind: 'tool', toolUseId: 'tool-1' } },
    invalid: [
      { sessionId: 'owned', anchor: { kind: 'tool', toolUseId: 'tool-1' } },
      {
        sessionId: 'owned',
        laneId: 'main',
        anchor: { kind: 'artifact', seq: 0, ref: { sha256: 'a'.repeat(64), size: 0, mime: 'text/plain' } },
      },
      {
        sessionId: 'owned',
        laneId: 'main',
        anchor: { kind: 'tool', toolUseId: 'tool-1' },
        compareSessionId: 'foreign',
      },
    ],
    note: 'owner-checked exact ledger anchor, no arbitrary cross-session walk',
  },
  '_agnes/v1/doctor.run': {
    valid: {},
    invalid: [{ probeAccounts: 'yes' }, { home: '/untrusted' }],
    note: 'explicit probe only; caller cannot choose home',
  },
  '_agnes/v1/plugins.candidates.list': {
    valid: { profile: 'local-dev' },
    invalid: [{ profile: '../escape' }, { ...{ profile: 'local-dev' }, unknown: true }],
    note: 'candidate hash and authenticated effect contract',
  },
  '_agnes/v1/plugins.candidates.show': {
    valid: { profile: 'local-dev', candidateId: 'candidate-11111111111111111111111111111111' },
    invalid: [
      { profile: '../escape' },
      {
        ...{ profile: 'local-dev', candidateId: 'candidate-11111111111111111111111111111111' },
        unknown: true,
      },
    ],
    note: 'candidate hash and authenticated effect contract',
  },
  '_agnes/v1/plugins.candidates.create': {
    valid: {
      profile: 'local-dev',
      clientId: 'client',
      commandId: 'command',
      files: [{ path: 'package.json', content: '{}' }],
    },
    invalid: [
      { profile: '../escape' },
      {
        ...{
          profile: 'local-dev',
          candidateId: 'candidate-11111111111111111111111111111111',
          clientId: 'client',
          commandId: 'command',
          files: [{ path: 'package.json', content: '{}' }],
        },
        unknown: true,
      },
    ],
    note: 'candidate hash and authenticated effect contract',
  },
  '_agnes/v1/plugins.candidates.write': {
    valid: {
      profile: 'local-dev',
      candidateId: 'candidate-11111111111111111111111111111111',
      clientId: 'client',
      commandId: 'command',
      files: [{ path: 'package.json', content: '{}' }],
      expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
    },
    invalid: [
      { profile: '../escape' },
      {
        ...{
          profile: 'local-dev',
          candidateId: 'candidate-11111111111111111111111111111111',
          clientId: 'client',
          commandId: 'command',
          files: [{ path: 'package.json', content: '{}' }],
          expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
        },
        unknown: true,
      },
    ],
    note: 'candidate hash and authenticated effect contract',
  },
  '_agnes/v1/plugins.candidates.test': {
    valid: {
      profile: 'local-dev',
      candidateId: 'candidate-11111111111111111111111111111111',
      clientId: 'client',
      commandId: 'command',
      expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
    },
    invalid: [
      { profile: '../escape' },
      {
        ...{
          profile: 'local-dev',
          candidateId: 'candidate-11111111111111111111111111111111',
          clientId: 'client',
          commandId: 'command',
          expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
        },
        unknown: true,
      },
    ],
    note: 'candidate hash and authenticated effect contract',
  },
  '_agnes/v1/plugins.candidates.submit': {
    valid: {
      profile: 'local-dev',
      candidateId: 'candidate-11111111111111111111111111111111',
      clientId: 'client',
      commandId: 'command',
      expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
    },
    invalid: [
      { profile: '../escape' },
      {
        ...{
          profile: 'local-dev',
          candidateId: 'candidate-11111111111111111111111111111111',
          clientId: 'client',
          commandId: 'command',
          expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
        },
        unknown: true,
      },
    ],
    note: 'candidate hash and authenticated effect contract',
  },
  '_agnes/v1/plugins.candidates.approve': {
    valid: {
      profile: 'local-dev',
      candidateId: 'candidate-11111111111111111111111111111111',
      clientId: 'client',
      commandId: 'command',
      expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
      reviewHash: 'sha256-2222222222222222222222222222222222222222222222222222222222222222',
    },
    invalid: [
      { profile: '../escape' },
      {
        ...{
          profile: 'local-dev',
          candidateId: 'candidate-11111111111111111111111111111111',
          clientId: 'client',
          commandId: 'command',
          expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
          reviewHash: 'sha256-2222222222222222222222222222222222222222222222222222222222222222',
        },
        unknown: true,
      },
    ],
    note: 'candidate hash and authenticated effect contract',
  },
  '_agnes/v1/plugins.candidates.reject': {
    valid: {
      profile: 'local-dev',
      candidateId: 'candidate-11111111111111111111111111111111',
      clientId: 'client',
      commandId: 'command',
      expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
      reviewHash: 'sha256-2222222222222222222222222222222222222222222222222222222222222222',
    },
    invalid: [
      { profile: '../escape' },
      {
        ...{
          profile: 'local-dev',
          candidateId: 'candidate-11111111111111111111111111111111',
          clientId: 'client',
          commandId: 'command',
          expectedHash: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
          reviewHash: 'sha256-2222222222222222222222222222222222222222222222222222222222222222',
        },
        unknown: true,
      },
    ],
    note: 'candidate hash and authenticated effect contract',
  },

  '_agnes/v1/packages.provenance': {
    valid: { profile: 'local-dev', id: 'fixture' },
    invalid: [{ profile: 'local-dev' }],
    note: 'package identity required',
  },
  '_agnes/v1/packages.sourcePolicy': {
    valid: { profile: 'local-dev' },
    invalid: [{ profile: '../escape' }],
    note: 'profile boundary',
  },
  '_agnes/v1/admin.mcp.oauth.get': {
    valid: { profile: 'local-dev', serverId: 'github' },
    invalid: [
      { profile: 'local-dev', serverId: '../other' },
      { profile: 'local-dev', serverId: 'github', extra: 1 },
    ],
    note: 'sign-in summary lookup',
  },
  '_agnes/v1/admin.mcp.oauth.complete': {
    valid: {
      profile: 'local-dev',
      serverId: 'github',
      expectedEpoch: 0,
      code: 'code-1',
      codeVerifier: 'v'.repeat(43),
      redirectUri: 'http://127.0.0.1:4177/oauth/github/callback',
      client: {
        clientId: 'client-1',
        clientSecret: 'dcr-secret',
        tokenEndpointAuthMethod: 'client_secret_post',
      },
      requestedScope: ['read', 'offline_access'],
      authorization: {
        tokenEndpoint: 'https://as.example/token',
        issuer: 'https://as.example',
        resource: 'https://mcp.example/mcp',
      },
    },
    invalid: [
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
        extra: 1,
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(42),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: -1,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1', accessToken: 'x' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          issuer: 'https://as.example',
          resource: 'https://mcp.example/mcp',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: 'https://as.example/token',
          resource: 'https://mcp.example/mcp',
          clientSecret: 'x',
        },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: { tokenEndpoint: '', resource: 'https://mcp.example/mcp' },
      },
      {
        profile: 'local-dev',
        serverId: 'github',
        expectedEpoch: 0,
        code: 'code-1',
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:4177/cb',
        client: { clientId: 'client-1' },
        requestedScope: [],
        authorization: {
          tokenEndpoint: `https://as.example/${'t'.repeat(2030)}`,
          resource: 'https://mcp.example/mcp',
        },
      },
    ],
    note: 'daemon exchanges the authorization code',
  },
  '_agnes/v1/admin.mcp.oauth.refresh': {
    valid: { profile: 'local-dev', serverId: 'github' },
    invalid: [
      { profile: 'local-dev', serverId: '../other' },
      { profile: 'local-dev', serverId: 'github', refreshToken: 'x' },
    ],
    note: 'refresh names the server only',
  },
  '_agnes/v1/admin.mcp.oauth.logout': {
    valid: { profile: 'local-dev', serverId: 'github' },
    invalid: [
      { profile: 'local-dev', serverId: '../other' },
      { profile: 'local-dev', serverId: 'github', epoch: 1 },
    ],
    note: 'sign-out names the server only',
  },
  '_agnes/v1/admin.bundles.get': { valid: {}, invalid: [{ extra: 1 }], note: 'App Server boundary shape' },
  '_agnes/v1/admin.bundles.save': {
    valid: { revision: 0, bundles: [] },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.composition.get': {
    valid: {},
    invalid: [{ preset: 'INVALID' }],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.search.get': { valid: {}, invalid: [{ extra: 1 }], note: 'App Server boundary shape' },
  '_agnes/v1/admin.search.save': {
    valid: { provider: { id: 'p' } },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.search.test': {
    valid: { provider: 'p', query: 'q' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.telemetry': {
    valid: { settings: { analyticsEnabled: false } },
    invalid: [{ settings: null }, { settings: { analyticsEnabled: 'false' } }],
    note: 'Telemetry administrative patch',
  },
  '_agnes/v1/admin.observability': {
    valid: {},
    invalid: [null, { settings: { enabled: false, headers: { authorization: 'plaintext' } } }],
    note: 'Exporter admin params',
  },
  '_agnes/v1/admin.memory': {
    valid: { cwd: '/tmp' },
    invalid: [null, { cwd: '/tmp', settings: { mode: 'invalid' } }],
    note: 'File memory parameters',
  },
  '_agnes/v1/admin.context': {
    valid: {},
    invalid: [{ config: { maxBytes: 60001 } }],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.history.search': AppSamples.AdminHistoryParams,
  '_agnes/v1/admin.history.searchCancelable': AppSamples.AdminHistorySearchCancelableParams,
  '_agnes/v1/admin.history.cancel': AppSamples.AdminHistoryCancelParams,
  '_agnes/v1/admin.plan': {
    valid: { cwd: '/tmp', line: '/plan on' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/sessionSelection.runtime': {
    valid: {},
    invalid: [{ profile: 'other' }],
    note: 'runtime catalog has no caller scope',
  },
  '_agnes/v1/sessionSelection.reloadLocal': {
    valid: {},
    invalid: [{ path: '/other' }],
    note: 'rescan uses configured roots',
  },
  '_agnes/v1/session.revealWorkspace': AGNES_SAMPLES.SessionRevealWorkspaceParams as Sample,
  '_agnes/v1/session.runtime': {
    valid: { sessionId: 's' },
    invalid: [{}, { sessionId: '' }, { sessionId: 's', extra: true }],
    note: 'runtime descriptor parameters',
  },
  '_agnes/v1/session.integrity': {
    valid: { sessionId: 's', verify: true },
    invalid: [{}, { sessionId: '' }, { sessionId: 's', verify: 'yes' }, { sessionId: 's', extra: true }],
    note: 'owner audit and status parameters',
  },
  '_agnes/v1/session.tools': {
    valid: { sessionId: 's' },
    invalid: [{}, { sessionId: '' }, { sessionId: 's', extra: true }],
    note: 'session catalog parameters',
  },
  '_agnes/v1/session.jobs.read': AGNES_SAMPLES.SessionJobsReadParams as Sample,
  '_agnes/v1/session.jobs.readIfChanged': {
    ...(AGNES_SAMPLES.SessionJobsReadIfChangedParams as Sample),
    valid: { sessionId: 's' },
  },
  '_agnes/v1/session.jobs.control': AGNES_SAMPLES.SessionJobsControlParams as Sample,
  '_agnes/v1/session.undo.preview': AGNES_SAMPLES.SessionUndoPreviewParams as Sample,
  '_agnes/v1/session.undo': AGNES_SAMPLES.SessionUndoParams as Sample,
  '_agnes/v1/session.workspace.changes': AGNES_SAMPLES.SessionWorkspaceChangesParams as Sample,
  '_agnes/v1/session.workspace.changeSummary': AGNES_SAMPLES.SessionWorkspaceChangeSummaryParams as Sample,
  '_agnes/v1/session.workspace.list': AGNES_SAMPLES.SessionWorkspaceListParams as Sample,
  '_agnes/v1/session.workspace.listBatch': AGNES_SAMPLES.SessionWorkspaceListBatchParams as Sample,
  '_agnes/v1/session.workspace.browse': AGNES_SAMPLES.SessionWorkspaceListParams as Sample,
  '_agnes/v1/session.workspace.read': AGNES_SAMPLES.SessionWorkspaceReadParams as Sample,
  '_agnes/v1/session.workspace.readIfChanged': AGNES_SAMPLES.SessionWorkspaceReadIfChangedParams as Sample,
  '_agnes/v1/sessionSelection.loops': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/sessionSelection.modelAdapters': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/sessionSelection.defaults.get': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/sessionSelection.defaults.save': AGNES_SAMPLES.SessionDefaultsState as Sample,
  '_agnes/v1/resources.list': ResourceControlSamples.ResourceListParams,
  '_agnes/v1/resources.get': ResourceControlSamples.ResourceGetParams,
  '_agnes/v1/resources.desired.set': ResourceControlSamples.ResourceDesiredSetParams,
  '_agnes/v1/resources.operation.get': ResourceControlSamples.ResourceOperationGetParams,
  '_agnes/v1/resources.operation.cancel': ResourceControlSamples.ResourceOperationCancelParams,
  '_agnes/v1/skills.refresh': ResourceControlSamples.SkillRefreshParams,
  '_agnes/v1/skills.remove': ResourceControlSamples.SkillRemoveParams,
  '_agnes/v1/skills.priority.set': ResourceControlSamples.SkillPrioritySetParams,
  '_agnes/v1/skills.trust.set': ResourceControlSamples.SkillTrustSetParams,
  '_agnes/v1/mcp.servers.list': ResourceControlSamples.McpServerListParams,
  '_agnes/v1/mcp.servers.get': ResourceControlSamples.McpServerGetParams,
  '_agnes/v1/mcp.servers.status': ResourceControlSamples.McpServerGetParams,
  '_agnes/v1/mcp.servers.tools.list': ResourceControlSamples.McpToolsListParams,
  '_agnes/v1/mcp.servers.create': ResourceControlSamples.McpServerCreateParams,
  '_agnes/v1/mcp.servers.update': ResourceControlSamples.McpServerUpdateParams,
  '_agnes/v1/mcp.servers.remove': ResourceControlSamples.McpServerRemoveParams,
  '_agnes/v1/mcp.servers.trust.set': ResourceControlSamples.McpTrustSetParams,
  '_agnes/v1/mcp.servers.test': ResourceControlSamples.McpServerTestParams,
  '_agnes/v1/mcp.servers.enable': ResourceControlSamples.McpServerEnableParams,
  '_agnes/v1/mcp.servers.disable': ResourceControlSamples.McpServerDisableParams,
  '_agnes/v1/mcp.servers.reconnect': ResourceControlSamples.McpServerReconnectParams,
  '_agnes/v1/mcp.servers.oauth.signOut': ResourceControlSamples.McpServerReconnectParams,
  '_agnes/v1/mcp.servers.oauth.status': ResourceControlSamples.McpServerGetParams,
  '_agnes/v1/mcp.servers.oauth.status.set': ResourceControlSamples.McpOAuthStatusSetParams,
  '_agnes/v1/packages.catalog.list': PackageAdminSamples.PackageCatalogListParams as Sample,
  '_agnes/v1/packages.catalog.refresh': PackageAdminSamples.PackageCatalogRefreshParams as Sample,
  '_agnes/v1/packages.catalog.get': PackageAdminSamples.PackageCatalogGetParams as Sample,
  '_agnes/v1/plugins.publicationStatus': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/sessions.migrate': PackageAdminSamples.SessionGenerationMigrationParams as Sample,
  '_agnes/v1/plugins.generations': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/packages.list': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/packages.docs.get': PackageAdminSamples.PackageDocsGetParams as Sample,
  '_agnes/v1/packages.modelUsage': PackageAdminSamples.PackageProvenanceParams as Sample,
  '_agnes/v1/skins.list': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/skins.read': PackageAdminSamples.SkinReadParams as Sample,
  '_agnes/v1/skins.select': PackageAdminSamples.SkinSelectParams as Sample,
  '_agnes/v1/clientModules.list': PackageAdminSamples.ClientModuleListParams as Sample,
  '_agnes/v1/clientModules.listAdditive': PackageAdminSamples.ClientModuleListParams!,
  '_agnes/v1/clientModules.uiEntries': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/clientModules.read': PackageAdminSamples.ClientModuleReadParams as Sample,
  '_agnes/v1/clientModules.frontendPublication': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/clientModules.callService': PackageAdminSamples.ClientModuleServiceCallParams as Sample,
  '_agnes/v1/clientModules.callEffect': PackageAdminSamples.ClientModuleEffectCallParams as Sample,
  '_agnes/v1/clientModules.handoff': {
    valid: {
      profile: 'local-dev',
      rowId: 'web:acme/panel',
      bindingDigest: 'a'.repeat(64),
      actionId: 'assist',
      operationId: 'dispatch-1',
      taskRef: 'task-1',
      locale: 'en',
    },
    invalid: [
      {
        profile: 'local-dev',
        rowId: 'web:acme/panel',
        bindingDigest: 'a'.repeat(64),
        actionId: 'assist',
        operationId: 'dispatch-1',
        sessionId: 'unrelated',
      },
      {
        profile: 'local-dev',
        rowId: 'web:acme/panel',
        bindingDigest: 'a'.repeat(63),
        actionId: 'assist',
        operationId: 'dispatch-1',
      },
    ],
    note: 'Request cannot select a session and the browser binding digest is exactly 64 lowercase hex digits.',
  },
  '_agnes/v1/packages.inspect': PackageAdminSamples.PackageInspectParams as Sample,
  '_agnes/v1/packages.install': PackageAdminSamples.PackageInstallParams as Sample,
  '_agnes/v1/packages.trust': PackageAdminSamples.PackageTrustParams as Sample,
  '_agnes/v1/packages.untrust': PackageAdminSamples.PackageUntrustParams as Sample,
  '_agnes/v1/packages.enable': PackageAdminSamples.PackageEnableParams as Sample,
  '_agnes/v1/packages.disable': PackageAdminSamples.PackageDisableParams as Sample,
  '_agnes/v1/packages.update': PackageAdminSamples.PackageUpdateParams as Sample,
  '_agnes/v1/packages.rollback': PackageAdminSamples.PackageRollbackParams as Sample,
  '_agnes/v1/packages.remove': PackageAdminSamples.PackageRemoveParams as Sample,
  '_agnes/v1/packages.operation.get': PackageAdminSamples.PackageOperationGetParams as Sample,
  '_agnes/v1/packages.operation.cancel': PackageAdminSamples.PackageOperationCancelParams as Sample,
  '_agnes/v1/packages.pins.inspect': PackageAdminSamples.PackagePinsInspectParams as Sample,
  '_agnes/v1/packages.pins.release': PackageAdminSamples.PackagePinsReleaseParams as Sample,
  '_agnes/v1/packages.trustWorkspace': PackageAdminSamples.PackageTrustWorkspaceParams as Sample,
  '_agnes/v1/plugins.tree.get': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/plugins.tree.list': PackageAdminSamples.PackageListParams as Sample,
  '_agnes/v1/plugins.tree.apply': PackageAdminSamples.PluginTreeApplyParams as Sample,
  '_agnes/v1/plugins.tree.rollback': PackageAdminSamples.PluginTreeRollbackParams as Sample,

  '_agnes/v1/extension.ack': ServiceSamples.ExtensionAckParams as Sample,
  '_agnes/v1/extension.call': ServiceSamples.ExtensionCallParams as Sample,
  '_agnes/v1/autoReview.get': {
    note: 'Reading automatic review settings accepts an empty request',
    valid: {},
    invalid: [{ enabled: true }],
  },
  '_agnes/v1/autoReview.save': {
    note: 'Saving automatic review settings enforces bounded risk and review limits',
    valid: { enabled: true, modelSlot: 'fast' },
    invalid: [{ maxReviews: -1 }, { maxRisk: 'high' }],
  },
  '_agnes/v1/systemPrompt.get': {
    valid: {},
    invalid: [{ sessionId: 1 }],
    note: 'optional owned session preview',
  },
  '_agnes/v1/systemPrompt.save': {
    valid: { config: { personaPrefix: 'Hello' } },
    invalid: [{ config: { unknown: true } }, { config: { personaPrefix: 'x'.repeat(8193) } }],
    note: 'bounded prompt configuration',
  },
  '_agnes/v1/trace.clear': {
    valid: { sessionId: 'session', callId: '11111111-1111-4111-8111-111111111111' },
    invalid: [{ sessionId: 'session' }, { sessionId: 'session', callId: '../secret' }],
    note: 'explicit owned capture deletion',
  },
  '_agnes/v1/trace.request': {
    valid: { sessionId: 'session', callId: '11111111-1111-4111-8111-111111111111' },
    invalid: [{ sessionId: 'session', callId: '../secret' }],
    note: 'owned request identifier',
  },
  '_agnes/v1/config.get': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/config.oauth': {
    note: 'OAuth operation',
    valid: { action: 'poll', operationId: 'op' },
    invalid: [{ action: 'unknown' }],
  },
  '_agnes/v1/config.providers': AGNES_SAMPLES.ConfigProvidersParams as Sample,
  '_agnes/v1/config.test': AGNES_SAMPLES.ConfigTestInput as Sample,
  '_agnes/v1/config.account': {
    note: 'account management validates identity and revision',
    valid: { accountId: 'work', action: 'enable', expectedRevision: 1 },
    invalid: [{ accountId: '../bad', action: 'enable', expectedRevision: 1 }],
  },
  '_agnes/v1/config.childEngines.get': {
    note: 'child engine reads have no caller scope',
    valid: {},
    invalid: [{ profile: 'other' }],
  },
  '_agnes/v1/config.childEngines.save': {
    note: 'child engine saves reject secrets, bad protocols, and publication fields',
    valid: {
      revision: 0,
      engines: {
        codex: { enabled: false, command: 'codex', args: ['exec'], allow: [] },
        claudeCode: { enabled: false, command: 'claude', args: [], allow: [] },
        sdk: { enabled: false, protocol: 'sdk', command: '', args: [], allow: [] },
      },
    },
    invalid: [
      {
        revision: 0,
        engines: { codex: { enabled: false, command: 'codex', args: [], allow: [], env: { SECRET: 'x' } } },
      },
      {
        revision: 0,
        engines: {
          codex: { enabled: false, command: 'codex', args: [], allow: [] },
          claudeCode: { enabled: false, command: 'claude', args: [], allow: [] },
          sdk: { enabled: false, protocol: 'hot', command: '', args: [], allow: [] },
        },
      },
      { revision: -1, engines: {} },
      { revision: 0 },
      {
        revision: 0,
        effect: 'hot',
        engines: {
          codex: { enabled: false, command: 'codex', args: [], allow: [] },
          claudeCode: { enabled: false, command: 'claude', args: [], allow: [] },
          sdk: { enabled: false, protocol: 'sdk', command: '', args: [], allow: [] },
        },
      },
      {
        revision: 0,
        engines: {
          codex: { enabled: false, command: 'codex\n', args: [], allow: [] },
          claudeCode: { enabled: false, command: 'claude', args: [], allow: [] },
          sdk: { enabled: false, protocol: 'sdk', command: '', args: [], allow: [] },
        },
      },
    ],
  },
  '_agnes/v1/config.modelSlots.get': {
    note: 'model slot reads have no caller scope',
    valid: {},
    invalid: [{ profile: 'other' }],
  },
  '_agnes/v1/config.modelSlots.save': {
    note: 'a save names a revision and only the fast and verifier slots',
    valid: { revision: 1, slots: { fast: { route: 'local', model: 'small' }, verifier: null } },
    invalid: [
      { revision: 1 },
      { revision: -1, slots: {} },
      { revision: 1, slots: { fast: { route: 'local' } } },
      { revision: 1, slots: { other: null } },
    ],
  },
  '_agnes/v1/config.save': AGNES_SAMPLES.ConfigSaveInput as Sample,
  '_agnes/v1/computerUse.status': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/computerUse.permissions.status': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/computerUse.permissions.grant': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/computerUse.doctor': AGNES_SAMPLES.ComputerUseDoctorParams as Sample,
  '_agnes/v1/computerUse.operation.start': AGNES_SAMPLES.ComputerUseOperationStartParams as Sample,
  '_agnes/v1/computerUse.operation.status': AGNES_SAMPLES.ComputerUseOperationStatusParams as Sample,
  '_agnes/v1/computerUse.operation.cancel': AGNES_SAMPLES.ComputerUseOperationIdParams as Sample,
  '_agnes/v1/approvalGrants.list': AGNES_SAMPLES.ApprovalGrantListParams as Sample,
  '_agnes/v1/approvalGrants.revoke': AGNES_SAMPLES.ApprovalGrantRevokeParams as Sample,
  '_agnes/v1/approvalGrants.forSession': AGNES_SAMPLES.ApprovalGrantSessionParams as Sample,
  '_agnes/v1/approvalGrants.revokeForSession': AGNES_SAMPLES.ApprovalGrantSessionRevokeParams as Sample,

  '_agnes/v1/session.budget': AGNES_SAMPLES.SessionIdParams as Sample,
  '_agnes/v1/session.projectUI': AGNES_SAMPLES.SessionProjectUIParams as Sample,
  '_agnes/v1/session.projectUIPatch': AGNES_SAMPLES.SessionProjectUIPatchParams as Sample,
  '_agnes/v1/session.view': AGNES_SAMPLES.SessionViewParams as Sample,
  '_agnes/v1/session.projectUIOpening': AGNES_SAMPLES.SessionProjectUIOpeningParams as Sample,
  '_agnes/v1/session.projectUIHistory': AGNES_SAMPLES.SessionProjectUIHistoryParams as Sample,
  '_agnes/v1/session.readToolDetail': AGNES_SAMPLES.SessionReadToolDetailParams as Sample,
  '_agnes/v1/session.deliverables': AGNES_SAMPLES.SessionDeliverablesParams as Sample,
  '_agnes/v1/session.navigationCards': AGNES_SAMPLES.SessionNavigationCardsParams as Sample,
  initialize: ACP_SAMPLES.InitializeRequest as Sample,
  'session/new': ACP_SAMPLES.NewSessionRequest as Sample,
  'session/prompt': ACP_SAMPLES.PromptRequest as Sample,
  'session/cancel': ACP_SAMPLES.CancelNotification as Sample,
  'session/update': ACP_SAMPLES.SessionNotification as Sample,
  'session/request_permission': ACP_SAMPLES.RequestPermissionRequest as Sample,
  '_agnes/v1/session.attach': AGNES_SAMPLES.SessionAttachParams as Sample,
  '_agnes/v1/apis.list': AGNES_SAMPLES.ApisListParams as Sample,
  '_agnes/v1/submit': AGNES_SAMPLES.SubmitParams as Sample,
  '_agnes/v1/submit.ack': AGNES_SAMPLES.CommandAckParams as Sample,
  authenticate: ACP_SAMPLES.AuthenticateRequest as Sample,
  'session/load': ACP_SAMPLES.LoadSessionRequest as Sample,
  '_agnes/v1/session.open': AGNES_SAMPLES.SessionOpenParams as Sample,
  'session/set_mode': ACP_SAMPLES.SetSessionModeRequest as Sample,
  '_agnes/v1/session.detach': AGNES_SAMPLES.SessionIdParams as Sample,
  // The windowed branch of the oneOf, so that between this entry and AGNES_SAMPLES.AuthClaimParams
  // (which takes the once-only branch) both shapes are accepted by a valid sample somewhere, not just
  // rejected by negatives.
  '_agnes/v1/auth.claim': {
    valid: authClaimWindowed,
    invalid: [
      authClaimMixed,
      { kind: 'send', value: 'u1', limit: 2, windowMs: 1000, extra: 1 }, // additionalProperties:false
    ],
    note: 'valid and the first invalid reuse fixtures/methods/i1.jsonl (auth-claim-params-windowed / auth-claim-params-mixed-shapes)',
  },
  '_agnes/v1/session.event': AGNES_SAMPLES.SessionEventParams as Sample,
  '_agnes/v1/session.loading': AGNES_SAMPLES.SessionLoadingParams as Sample,
  '_agnes/v1/session.loadingCancel': AGNES_SAMPLES.SessionLoadingCancelParams as Sample,
  '_agnes/v1/session.preview': AGNES_SAMPLES.SessionPreviewParams as Sample,
  '_agnes/v1/daemon.notice': AGNES_SAMPLES.DaemonNotice as Sample,
  '_agnes/v1/session.fork': AGNES_SAMPLES.SessionForkParams as Sample,
  '_agnes/session/btw': AGNES_SAMPLES.SessionBtwParams as Sample,
  '_agnes/v1/session.btw': AGNES_SAMPLES.SessionBtwParams as Sample,
  '_agnes/v1/session.refine': AGNES_SAMPLES.SessionRefineParams as Sample,
  '_agnes/v1/session.refine.rollback': AGNES_SAMPLES.SessionRefineRollbackParams as Sample,
  '_agnes/v1/session.refine.save': AGNES_SAMPLES.SessionRefineSaveParams as Sample,
  '_agnes/v1/session.voice.transcribe': AGNES_SAMPLES.SessionVoiceTranscribeParams as Sample,
  '_agnes/v1/session.voice.speak': AGNES_SAMPLES.SessionVoiceSpeakParams as Sample,
  '_agnes/v1/voice.status': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/refinement.get': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/refinement.models': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/refinement.save': AGNES_SAMPLES.RefinementSettingsSaveParams as Sample,
  '_agnes/v1/refinement.skills': AGNES_SAMPLES.RefinementSkillsParams as Sample,
  '_agnes/v1/voice.settings.get': AGNES_SAMPLES.ConfigEmptyParams as Sample,
  '_agnes/v1/voice.settings.save': AGNES_SAMPLES.VoiceSettingsSaveParams as Sample,
  '_agnes/v1/session.rename': {
    note: 'manual title',
    valid: { sessionId: 's', title: 'name' },
    invalid: [{ sessionId: 's', title: '' }],
  },
  '_agnes/v1/session.archive': {
    note: 'reversible archive',
    valid: { sessionId: 's', archived: true },
    invalid: [{ sessionId: 's', archived: 'true' }],
  },
  '_agnes/v1/session.pin': AGNES_SAMPLES.SessionPinParams as Sample,
  '_agnes/v1/session.bookmarks.set': AGNES_SAMPLES.SessionBookmarksSetParams as Sample,
  '_agnes/v1/diagnostics.export': AGNES_SAMPLES.DiagnosticsExportParams as Sample,
  '_agnes/v1/diagnostics.collect': AGNES_SAMPLES.DiagnosticsCollectParams as Sample,
  '_agnes/v1/diagnostics.events': AGNES_SAMPLES.DiagnosticsEventsParams as Sample,
  '_agnes/v1/session.list': {
    ...(AGNES_SAMPLES.SessionListParams as Sample),
    valid: {
      q: { archivedOnly: true, cwd: '/work' },
      cursor: rep(4096),
      limit: 500,
      includePromptTitles: true,
    },
    note: 'archive paging accepts ordinary filters and a cursor, and excludes exact lookup and sidebar',
  },
  '_agnes/v1/session.activity': AGNES_SAMPLES.SessionActivityParams as Sample,
  '_agnes/v1/session.groups': AGNES_SAMPLES.SessionGroupsParams as Sample,
  '_agnes/v1/workspace.list': AGNES_SAMPLES.WorkspaceListParams as Sample,
  '_agnes/v1/workspace.ensure': {
    valid: { name: 'Team-project' },
    invalid: [{ name: '../escape' }, { name: 'a/b' }, { name: 'x', path: '/outside' }, { name: '' }],
    note: 'managed project creation accepts a name, never a caller path',
  },
  '_agnes/v1/workspace.add': AGNES_SAMPLES.WorkspaceAddParams as Sample,
  '_agnes/v1/workspace.reveal': AGNES_SAMPLES.WorkspaceRevealParams as Sample,
  '_agnes/v1/workspace.remove': AGNES_SAMPLES.WorkspaceRemoveParams as Sample,
  '_agnes/v1/pluginRuntime.status': AGNES_SAMPLES.PluginRuntimeStatusParams as Sample,
  '_agnes/v1/superagent.sessions.upgrade': SUPERAGENT_SAMPLES.params as Sample,
  '_agnes/v1/pluginStreams.endpoint': AGNES_SAMPLES.PluginStreamsEndpointParams as Sample,
  '_agnes/v1/surfaces.mounts': AGNES_SAMPLES.SurfacesMountsParams as Sample,
  '_agnes/v1/session.setPreset': AGNES_SAMPLES.SessionSetPresetParams as Sample,
  '_agnes/v1/session.setModel': AGNES_SAMPLES.SessionSetModelParams as Sample,
  '_agnes/v1/session.setYolo': AGNES_SAMPLES.SessionSetYoloParams as Sample,
  '_agnes/v1/session.setToolFilter': AGNES_SAMPLES.SessionSetToolFilterParams as Sample,
  '_agnes/v1/approval.withdraw': {
    valid: { sessionId: 's', requestId: 'r', reason: 'stopped' },
    invalid: [
      { sessionId: 's', requestId: 'r', reason: 'user-rejected' },
      { sessionId: 's', reason: 'stopped' },
    ],
    note: 'withdraws an offer without fabricating an answer',
  },
  '_agnes/v1/approval.decide': AGNES_SAMPLES.ApprovalDecideParams as Sample,
  '_agnes/v1/decision.list': AGNES_SAMPLES.SessionIdParams as Sample,
  '_agnes/v1/participant.join': AGNES_SAMPLES.ParticipantParams as Sample,
  '_agnes/v1/participant.leave': AGNES_SAMPLES.ParticipantParams as Sample,
  '_agnes/v1/participant.list': AGNES_SAMPLES.SessionIdParams as Sample,
  '_agnes/v1/jobs.enqueue': AGNES_SAMPLES.JobSpec as Sample,
  '_agnes/v1/jobs.poll': AGNES_SAMPLES.JobIdParams as Sample,
  '_agnes/v1/jobs.cancel': AGNES_SAMPLES.JobIdParams as Sample,
  '_agnes/v1/schedules.history': {
    valid: { limit: 20 },
    invalid: [{ limit: 0 }, { limit: 101 }, { before: 'bad' }],
    note: 'bounded seek pagination',
  },
  '_agnes/v1/schedules.receipt': {
    valid: { id: 'sched_0123456789abcdef', runId: 'run_' + '1'.repeat(32), read: true },
    invalid: [{ id: 'sched_0123456789abcdef' }, { id: 'sched_0123456789abcdef', runId: 'bad', read: true }],
    note: 'explicit persisted receipt state',
  },
  '_agnes/v1/schedules.list': {
    valid: {
      scope: 'session',
      sessionKey: 's',
      search: 'billing',
      status: 'failed',
      workspace: '/work',
      targetKind: 'session',
    },
    invalid: [
      { scope: 'session', extra: true },
      { scope: 'nope' },
      { scope: 'all', sessionKey: '' },
      { scope: 'all', status: 'unknown' },
      { scope: 'all', targetKind: 'unknown' },
      { scope: 'all', search: 'x'.repeat(257) },
      { scope: 'all', workspaceSessionKeys: ['forged'] },
    ],
    note: 'session scope may name a session; global scope is authorized separately',
  },
  '_agnes/v1/schedules.upsert': {
    valid: {
      title: 'Standup',
      prompt: 'Summarize',
      selector: { every_seconds: 60 },
      target: { kind: 'session', sessionKey: 's' },
    },
    invalid: [
      { title: 'Standup', prompt: 'Summarize', selector: { every_seconds: 60 } },
      {
        title: 'Standup',
        prompt: 'Summarize',
        selector: { every_seconds: 59 },
        target: { kind: 'session', sessionKey: 's' },
      },
      {
        title: 'x'.repeat(121),
        prompt: 'Summarize',
        selector: { every_seconds: 60 },
        target: { kind: 'new-session', cwd: '/w' },
      },
      {
        title: 'Standup',
        prompt: 'Summarize',
        selector: { every_seconds: 60 },
        target: { kind: 'new-session', cwd: '/w', sessionKey: 's' },
      },
    ],
    note: 'one selector; every_seconds is at least 60; a target is a session or a new session',
  },
  '_agnes/v1/schedules.archive': {
    valid: { id: 'sched_0123456789abcdef' },
    invalid: [{ id: 'sched_0123456789abcde' }, { id: 'sched_0123456789abcdef', extra: true }],
    note: 'schedule ids are sched_ plus 16 hex characters',
  },
  '_agnes/v1/schedules.control': {
    valid: { id: 'sched_0123456789abcdef', action: 'run' },
    invalid: [{ id: 'sched_0123456789abcdef' }, { id: 'sched_0123456789abcdef', action: 'delete' }],
    note: 'run now, pause or resume',
  },
  '_agnes/v1/artifact.job.status': AGNES_SAMPLES.JobIdParams as Sample,
  '_agnes/v1/artifact.read': AGNES_SAMPLES.ArtifactReadParams as Sample,
  '_agnes/v1/ext.ui.response': AGNES_SAMPLES.ExtUiResponseParams as Sample,
  '_agnes/v1/directory.upsert': AGNES_SAMPLES.DirectoryUpsertParams as Sample,
}

const METHOD_RESULT_SAMPLE: Partial<Record<MethodName, Sample>> = {
  '_agnes/v1/additiveUi.preview': PackageAdminSamples.AdditiveUiPreviewResult!,
  '_agnes/v1/additiveUi.confirm': PackageAdminSamples.AdditiveUiConfirmResult!,
  '_agnes/v1/additiveUi.approve': PackageAdminSamples.AdditiveUiApproval!,
  '_agnes/v1/additiveUi.list': PackageAdminSamples.AdditiveUiListResult!,
  '_agnes/v1/additiveUi.revoke': PackageAdminSamples.AdditiveUiRevokeResult!,
  '_agnes/v1/runtime.version.get': AppSamples.RuntimeVersionSnapshot as Sample,
  '_agnes/v1/runtime.update.check': AppSamples.RuntimeUpdateCheck as Sample,
  '_agnes/v1/admin.cloud.authorize': AppSamples.AdminCloudAuthorization!,
  '_agnes/v1/channels.catalog': {
    valid: { providers: [] },
    invalid: [{}, { providers: 'invalid' }],
    note: 'Channel catalog result',
  },
  '_agnes/v1/channels.pairing': {
    valid: { targets: [] },
    invalid: [[], 'invalid'],
    note: 'Channel pairing result',
  },
  '_agnes/v1/session.channels.list': AppSamples.SessionChannelsListResult!,
  '_agnes/v1/channels.auth.start': AppSamples.ChannelAuthStepResult!,
  '_agnes/v1/channels.auth.poll': {
    valid: {
      attemptId: 'a'.repeat(32),
      state: 'bound',
      instanceId: 'wechat-bot',
      sessionId: 'dedicated-session',
      created: true,
    },
    invalid: [
      { attemptId: 'a'.repeat(32), state: 'bound', instanceId: 'wechat-bot', sessionId: '' },
      { attemptId: 'a'.repeat(32), state: 'bound', instanceId: 'wechat-bot', created: 'yes' },
    ],
    note: 'Bound results can identify the server-owned dedicated conversation',
  },
  '_agnes/v1/channels.auth.submitCode': AppSamples.ChannelAuthStepResult!,
  '_agnes/v1/channels.auth.cancel': AppSamples.ChannelAuthCancelResult!,
  '_agnes/v1/session.channels.bind': AppSamples.JsonValue!,
  '_agnes/v1/session.channels.update': AppSamples.JsonValue!,
  '_agnes/v1/session.channels.unbind': AppSamples.JsonValue!,
  '_agnes/v1/packages.skillImport': {
    valid: { state: 'selection_required', candidates: ['archify'] },
    invalid: [{ state: 'executed' }, { state: 'prepared', actor: 'forged' }],
    note: 'Import state is separate from functional compatibility',
  },
  '_agnes/v1/session.integrity': {
    valid: { state: 'failed', verifiedThroughSeq: 0, lastSeq: 50, legacyThroughSeq: 0, failureSeq: 7 },
    invalid: [
      {},
      { state: 'unknown', verifiedThroughSeq: 0, lastSeq: 50, legacyThroughSeq: 0 },
      { state: 'failed', verifiedThroughSeq: 0, lastSeq: 50, legacyThroughSeq: 0, failureSeq: 0 },
      { state: 'verified', verifiedThroughSeq: 50, lastSeq: 50, legacyThroughSeq: 0, extra: true },
    ],
    note: 'point-in-time status with the failing sequence',
  },
  '_agnes/v1/applications.get': PackageAdminSamples.ApplicationState as Sample,
  '_agnes/v1/applications.preview': PackageAdminSamples.ApplicationPreview as Sample,
  '_agnes/v1/applications.adopt': PackageAdminSamples.ApplicationState as Sample,
  '_agnes/v1/applications.clear': PackageAdminSamples.ApplicationState as Sample,

  '_agnes/v1/extension.wakes.enqueue': ServiceSamples.BoundWakeReceipt as Sample,
  '_agnes/v1/extension.wakes.read': ServiceSamples.BoundWakeReceipt as Sample,
  '_agnes/v1/extension.callScoped': ServiceSamples.ProfileServiceCallResult as Sample,
  '_agnes/v1/extension.readOperation': ServiceSamples.ProfileServiceReceipt as Sample,
  '_agnes/v1/profile.decisions.list': ServiceSamples.ProfileDecisionsListResult as Sample,
  '_agnes/v1/profile.decisions.answer': SESSION_SAMPLES.DecisionCommandReceipt as Sample,
  '_agnes/v1/session.activity': AGNES_SAMPLES.SessionActivityResult!,
  '_agnes/v1/session.groups': AGNES_SAMPLES.SessionGroupsResult!,
  '_agnes/v1/admin.credentials.delete': {
    note: 'Metadata-only response',
    valid: {},
    invalid: [{ value: 'must-not-return' }],
  },
  '_agnes/v1/admin.credentials.rename': {
    note: 'Metadata-only response',
    valid: {
      id: 'secret://generic/11111111-1111-4111-8111-111111111111',
      label: 'Work key',
      kind: 'api-key',
      createdAt: '2026-10-11T00:00:00.000Z',
      references: [],
    },
    invalid: [
      {
        id: 'secret://generic/11111111-1111-4111-8111-111111111111',
        label: 'Work key',
        kind: 'api-key',
        createdAt: '2026-10-11T00:00:00.000Z',
        references: [],
        value: 'must-not-return',
      },
    ],
  },
  '_agnes/v1/admin.credentials.set': {
    note: 'Metadata-only response',
    valid: {
      id: 'secret://generic/11111111-1111-4111-8111-111111111111',
      label: 'Work key',
      kind: 'api-key',
      createdAt: '2026-10-11T00:00:00.000Z',
      references: [],
    },
    invalid: [
      {
        id: 'secret://generic/11111111-1111-4111-8111-111111111111',
        label: 'Work key',
        kind: 'api-key',
        createdAt: '2026-10-11T00:00:00.000Z',
        references: [],
        value: 'must-not-return',
      },
    ],
  },
  '_agnes/v1/admin.credentials.create': {
    note: 'Metadata-only response',
    valid: {
      id: 'secret://generic/11111111-1111-4111-8111-111111111111',
      label: 'Work key',
      kind: 'api-key',
      createdAt: '2026-10-11T00:00:00.000Z',
      references: [],
    },
    invalid: [
      {
        id: 'secret://generic/11111111-1111-4111-8111-111111111111',
        label: 'Work key',
        kind: 'api-key',
        createdAt: '2026-10-11T00:00:00.000Z',
        references: [],
        value: 'must-not-return',
      },
    ],
  },
  '_agnes/v1/admin.credentials.list': {
    note: 'Metadata-only response',
    valid: {
      items: [
        {
          id: 'secret://generic/11111111-1111-4111-8111-111111111111',
          label: 'Work key',
          kind: 'api-key',
          createdAt: '2026-10-11T00:00:00.000Z',
          references: [],
        },
      ],
    },
    invalid: [
      {
        items: [
          {
            id: 'secret://generic/11111111-1111-4111-8111-111111111111',
            label: 'Work key',
            kind: 'api-key',
            createdAt: '2026-10-11T00:00:00.000Z',
            references: [],
          },
        ],
        value: 'must-not-return',
      },
    ],
  },
  '_agnes/v1/admin.feedback': AppSamples.AdminFeedbackResult!,
  '_agnes/v1/admin.triggers': AppSamples.WebhookResult!,
  '_agnes/v1/admin.managedWorkspaces.list': AppSamples.ManagedWorkspaceGrantsList!,
  '_agnes/v1/admin.managedWorkspaces.grant': AppSamples.ManagedWorkspaceGrantChange!,
  '_agnes/v1/admin.managedWorkspaces.revoke': AppSamples.ManagedWorkspaceGrantChange!,
  '_agnes/v1/plugins.config.get': PackageAdminSamples.PluginConfigSnapshot!,
  '_agnes/v1/plugins.config.validate': PackageAdminSamples.PluginConfigValidation!,
  '_agnes/v1/plugins.config.save': PackageAdminSamples.PluginConfigSaveResult!,
  '_agnes/v1/autoReview.get': AGNES_SAMPLES.AutoReviewConfig!,
  '_agnes/v1/autoReview.save': AGNES_SAMPLES.AutoReviewConfig!,
  '_agnes/v1/ui.action': {
    note: 'Persisted action receipt',
    valid: {
      sessionId: 's',
      surfaceId: 'view',
      revision: 1,
      actionId: 'submit',
      commandId: 'c',
      status: 'received',
      seq: 1,
      duplicate: false,
    },
    invalid: [
      {
        sessionId: 's',
        surfaceId: 'view',
        revision: 1,
        actionId: 'submit',
        commandId: 'c',
        status: 'unknown',
        seq: 1,
        duplicate: false,
      },
      {
        sessionId: 's',
        surfaceId: 'view',
        revision: 1,
        actionId: 'submit',
        commandId: 'c',
        status: 'received',
        seq: 0,
        duplicate: false,
      },
    ],
  },
  '_agnes/v1/ui.refresh': {
    note: 'One surface view. Resolved rows stay out of the stored document; sources is optional.',
    valid: {
      surface: {
        id: 'view',
        revision: 1,
        title: 'View',
        placement: { inline: true, workbench: true },
        components: [{ id: 'note', kind: 'text', dataKey: 'note' }],
        data: { note: 'ok' },
        actions: [],
      },
      status: 'open',
      createdSeq: 1,
      updatedSeq: 1,
      owner: 'agnes/intelligent-ui',
      lane: 'main',
      taskId: 'task',
    },
    invalid: [
      {
        surface: {
          id: 'view',
          revision: 1,
          title: 'View',
          placement: { inline: true, workbench: true },
          components: [{ id: 'note', kind: 'text', dataKey: 'note' }],
          data: { note: 'ok' },
          actions: [],
        },
        status: 'open',
        createdSeq: 1,
        updatedSeq: 1,
        owner: 'agnes/intelligent-ui',
        lane: 'main',
      },
      {
        surface: {
          id: 'view',
          revision: 1,
          title: 'View',
          placement: { inline: true, workbench: true },
          components: [{ id: 'note', kind: 'text', dataKey: 'note' }],
          data: { note: 'ok' },
          actions: [],
        },
        status: 'gone',
        createdSeq: 1,
        updatedSeq: 1,
        owner: 'agnes/intelligent-ui',
        lane: 'main',
        taskId: 'task',
      },
    ],
  },
  '_agnes/v1/ui.read': {
    note: 'Snapshot watermark and bounded surface/receipt page',
    valid: { sessionId: 's', lastSeq: 0, surfaces: [], actions: [] },
    invalid: [
      { sessionId: 's', lastSeq: -1, surfaces: [], actions: [] },
      { sessionId: 's', lastSeq: 0, surfaces: [] },
      { sessionId: 's', lastSeq: 0, surfaces: [], actions: [], nextCursor: '' },
    ],
  },
  '_agnes/v1/session.control': AGNES_SAMPLES.SessionSteerResult as Sample,
  '_agnes/v1/session.controls': AGNES_SAMPLES.SessionControlStateResult as Sample,
  '_agnes/v1/session.fileUpload': AGNES_SAMPLES.FileUploadResultSchema as Sample,
  '_agnes/v1/session.share.create': AGNES_SAMPLES.ShareCreateResult!,
  '_agnes/v1/session.share.open': AGNES_SAMPLES.ShareSnapshot!,
  '_agnes/v1/session.share.revoke': AGNES_SAMPLES.Empty!,
  '_agnes/v1/session.share.audit': AGNES_SAMPLES.ShareAuditResult!,
  '_agnes/v1/session.resumePermission': AGNES_SAMPLES.PermissionAdmission!,
  '_agnes/v1/session.promptWithPermission': ACP_SAMPLES.PromptResponse as Sample,
  '_agnes/v1/session.treeUsage': AGNES_SAMPLES.TreeUsageResult!,
  '_agnes/v1/session.factChain': AGNES_SAMPLES.FactChainResult!,
  '_agnes/v1/managedInput.list': AGNES_SAMPLES.ManagedInputListResult!,
  '_agnes/v1/managedInput.count': MANAGED_INPUT_COUNT_RESULT,
  '_agnes/v1/managedInput.get': AGNES_SAMPLES.ManagedInputGetResult!,
  '_agnes/v1/managedInput.decide': AGNES_SAMPLES.ManagedInputDecideResult!,
  '_agnes/v1/doctor.run': AppSamples.DoctorResult!,
  '_agnes/v1/plugins.candidates.reject': PackageAdminSamples.AuthoringCandidate as Sample,
  '_agnes/v1/plugins.candidates.approve': PackageAdminSamples.AuthoringCandidate as Sample,
  '_agnes/v1/plugins.candidates.submit': PackageAdminSamples.AuthoringCandidate as Sample,
  '_agnes/v1/plugins.candidates.test': PackageAdminSamples.AuthoringCandidate as Sample,
  '_agnes/v1/plugins.candidates.write': PackageAdminSamples.AuthoringCandidate as Sample,
  '_agnes/v1/plugins.candidates.create': PackageAdminSamples.AuthoringCandidate as Sample,
  '_agnes/v1/plugins.candidates.show': PackageAdminSamples.AuthoringCandidate as Sample,
  '_agnes/v1/plugins.candidates.list': PackageAdminSamples.AuthoringCandidateList as Sample,
  '_agnes/v1/packages.provenance': PackageAdminSamples.PackageProvenance as Sample,
  '_agnes/v1/packages.sourcePolicy': PackageAdminSamples.PackageSourcePolicy as Sample,
  '_agnes/v1/admin.mcp.oauth.get': {
    valid: {
      epoch: 0,
      signedIn: true,
      refreshable: true,
      expiresAt: 1,
      scope: ['read'],
      requiredScope: [],
      client: { clientId: 'client-1', redirectUri: 'http://127.0.0.1:4177/oauth/github/callback' },
    },
    invalid: [
      { epoch: 0, signedIn: true, refreshable: true, scope: [], requiredScope: [], accessToken: 'leak' },
      { epoch: -1, signedIn: false, refreshable: false, scope: [], requiredScope: [] },
      { epoch: 0, signedIn: false, refreshable: false, scope: ['a b'], requiredScope: [] },
      {
        epoch: 0,
        signedIn: false,
        refreshable: false,
        scope: [],
        requiredScope: [],
        client: { clientId: 'c', redirectUri: 'r', clientSecret: 'leak' },
      },
    ],
    note: 'sign-in summary never carries tokens or secrets',
  },
  '_agnes/v1/admin.mcp.oauth.complete': {
    valid: {},
    invalid: [{ extra: 1 }],
    note: 'completion acknowledges without returning a credential',
  },
  '_agnes/v1/admin.mcp.oauth.refresh': {
    valid: { signedIn: true },
    invalid: [{ signedIn: true, accessToken: 'leak' }, {}],
    note: 'refresh never returns a credential',
  },
  '_agnes/v1/admin.mcp.oauth.logout': {
    valid: { epoch: 2 },
    invalid: [{ epoch: -1 }, { epoch: 2, extra: 1 }],
    note: 'sign-out returns the new epoch only',
  },
  '_agnes/v1/admin.bundles.get': {
    valid: { revision: 0, bundles: [], effect: 'restart-required' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.bundles.save': {
    valid: { revision: 0, bundles: [], effect: 'restart-required' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.composition.get': {
    valid: { status: 'live', validation: 'static', selection: {}, rows: [], sessions: [] },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.search.get': { valid: {}, invalid: [null], note: 'App Server boundary shape' },
  '_agnes/v1/admin.search.save': { valid: {}, invalid: [null], note: 'App Server boundary shape' },
  '_agnes/v1/admin.search.test': { valid: {}, invalid: [null], note: 'App Server boundary shape' },
  '_agnes/v1/admin.telemetry': {
    valid: {
      settings: { analyticsEnabled: false, traceUploadEnabled: true },
      status: { disabledByEnv: true, endpointConfigured: false },
    },
    invalid: [{ settings: { analyticsEnabled: false, traceUploadEnabled: true } }, null],
    note: 'Telemetry administrative snapshot',
  },
  '_agnes/v1/admin.observability': {
    valid: {
      settings: { enabled: false },
      health: { status: 'disabled', queued: 0, seriesDropped: 0, dropped: 0, failures: 0 },
      workerHealth: { status: 'ok', queued: 0, seriesDropped: 2, dropped: 2, failures: 0 },
    },
    invalid: [
      null,
      {
        settings: { enabled: false },
        health: { status: 'ok', queued: 0, seriesDropped: -1, dropped: 0, failures: 0 },
      },
    ],
    note: 'Exporter admin result',
  },
  '_agnes/v1/admin.memory': {
    valid: {
      workspaces: [],
      inspection: {
        root: '/tmp/memory',
        settings: {
          mode: 'off',
          indexMaxBytes: 16384,
          indexMaxLines: 200,
          topicMaxBytes: 32768,
          totalMaxBytes: 262144,
          tokenBudget: 2048,
          userTokenBudget: 512,
          userEnabled: false,
        },
        files: [],
        bytes: 0,
      },
    },
    invalid: [null],
    note: 'File memory result',
  },
  '_agnes/v1/admin.context': {
    valid: {
      config: {
        rulesEnabled: true,
        instructionFiles: [],
        localInstructionFiles: [],
        maxBytes: 0,
        maxSourceBytes: 0,
        timeEnabled: true,
        timeZone: 'UTC',
        refreshIntervalMs: 0,
        customSkillRoots: [],
      },
      workspaces: [],
    },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/admin.history.search': AppSamples.AdminHistoryResult,
  '_agnes/v1/admin.history.searchCancelable': AppSamples.AdminHistoryResult,
  '_agnes/v1/admin.history.cancel': AppSamples.AdminEmpty,
  '_agnes/v1/admin.plan': {
    valid: { active: true, text: 'Plan mode is on' },
    invalid: [null],
    note: 'App Server boundary shape',
  },
  '_agnes/v1/sessionSelection.runtime': {
    valid: {
      providers: [],
      presets: [],
      localPluginFolders: { home: '/synthetic/plugins', workspace: '/synthetic/.agh/plugins' },
    },
    invalid: [
      { providers: [] },
      { providers: [], presets: [], localPluginFolders: { home: '/x', workspace: '/x', secret: 'private' } },
    ],
    note: 'description-only runtime status',
  },
  '_agnes/v1/sessionSelection.reloadLocal': {
    valid: {},
    invalid: [{ error: 'private' }],
    note: 'rescan receipt contains no secrets',
  },
  '_agnes/v1/sessionSelection.loops': AGNES_SAMPLES.SessionLoopCatalogResult as Sample,
  '_agnes/v1/sessionSelection.modelAdapters': AGNES_SAMPLES.SessionAdapterCatalogResult as Sample,
  '_agnes/v1/sessionSelection.defaults.get': AGNES_SAMPLES.SessionDefaultsState as Sample,
  '_agnes/v1/sessionSelection.defaults.save': AGNES_SAMPLES.SessionDefaultsState as Sample,
  '_agnes/v1/session.revealWorkspace': AGNES_SAMPLES.SessionRevealWorkspaceResult as Sample,
  '_agnes/v1/agents.resolve': {
    valid: {
      ref: 'acme/kit#work',
      launch: { title: { en: 'Work' }, description: { en: 'Work' }, preset: 'safe' },
      loop: { id: 'loop', version: '1.0.0' },
      bundles: ['acme/kit#work'],
      preset: 'safe',
      pages: [],
      digest: 'hash',
      compositionHash: 'tree',
      presetHash: 'preset',
      effectivePresetHash: 'effective',
      model: { route: 'demo', model: 'demo' },
      models: { primary: { route: 'demo', model: 'demo' } },
      permission: { readOnly: true, tools: [], allow: [], deny: [] },
      sources: [],
    },
    invalid: [{}, { ref: 'acme/kit#work' }],
    note: 'Resolved plans are complete and carry no credentials',
  },
  '_agnes/v1/session.runtime': {
    valid: {
      sessionKey: 's',
      loaded: true,
      generation: {
        id: 'g1',
        current: false,
        state: 'draining',
        newer: { id: 'g2', effect: 'new-sessions' },
      },
      preset: { name: 'default', bundles: [] },
      loop: { id: 'default', version: '1.0.0' },
      providers: [
        {
          kind: 'sandbox',
          id: 'local',
          binding: 'process',
          pending: { id: 'remote', effect: 'restart-required' },
        },
      ],
      seams: [{ kind: 'approval', provider: 'builtin', pinned: false }],
      resources: { profileHash: 'h', items: [{ id: 'ext:skills', resources: ['skills'], revision: 'r' }] },
      policy: {
        toolPolicy: 'default',
        toolRuntime: 'default',
        readOnly: false,
        sandbox: { provider: 'local', onUnavailable: 'deny' },
      },
      restartRequired: ['sandbox'],
    },
    invalid: [
      { sessionKey: 's' },
      {
        sessionKey: 's',
        loaded: true,
        generation: { current: true, state: 'unknown' },
      },
    ],
    note: 'runtime descriptor result',
  },
  '_agnes/v1/session.tools': {
    valid: { sessionId: 's', tools: [], resources: [] },
    invalid: [
      { sessionId: 's', tools: [] },
      { sessionId: 's', tools: [{ name: 'x' }], resources: [] },
    ],
    note: 'session catalog result',
  },
  '_agnes/v1/session.jobs.read': AGNES_SAMPLES.SessionJobsReadResult as Sample,
  '_agnes/v1/session.jobs.readIfChanged': {
    ...(AGNES_SAMPLES.SessionJobsReadIfChangedResult as Sample),
    valid: { changed: false, version: rep64 },
  },
  '_agnes/v1/session.jobs.control': AGNES_SAMPLES.SessionJobsControlResult as Sample,
  '_agnes/v1/session.undo.preview': AGNES_SAMPLES.SessionUndoPreviewResult as Sample,
  '_agnes/v1/session.undo': AGNES_SAMPLES.SessionUndoResult as Sample,
  '_agnes/v1/session.workspace.changes': AGNES_SAMPLES.SessionWorkspaceChangesResult as Sample,
  '_agnes/v1/session.workspace.changeSummary': AGNES_SAMPLES.SessionWorkspaceChangeSummaryResult as Sample,
  '_agnes/v1/session.workspace.list': AGNES_SAMPLES.SessionWorkspaceListResult as Sample,
  '_agnes/v1/session.workspace.listBatch': AGNES_SAMPLES.SessionWorkspaceListBatchResult as Sample,
  '_agnes/v1/session.workspace.browse': AGNES_SAMPLES.SessionWorkspaceListResult as Sample,
  '_agnes/v1/session.references.search': AGNES_SAMPLES.SessionReferenceSearchResult as Sample,
  '_agnes/v1/session.references.searchCancelable': AGNES_SAMPLES.SessionReferenceSearchResult as Sample,
  '_agnes/v1/session.read.cancel': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/session.references.cancel': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/session.workspace.read': AGNES_SAMPLES.SessionWorkspaceReadResult as Sample,
  '_agnes/v1/session.workspace.readIfChanged': AGNES_SAMPLES.SessionWorkspaceReadIfChangedResult as Sample,

  '_agnes/v1/session.rename': AGNES_SAMPLES.SessionPreferences as Sample,
  '_agnes/v1/session.archive': AGNES_SAMPLES.SessionPreferences as Sample,
  '_agnes/v1/session.pin': AGNES_SAMPLES.SessionPreferences as Sample,
  '_agnes/v1/session.bookmarks.set': AGNES_SAMPLES.SessionPreferences as Sample,
  '_agnes/v1/diagnostics.export': AGNES_SAMPLES.DiagnosticsExportResult as Sample,
  '_agnes/v1/diagnostics.collect': AGNES_SAMPLES.DiagnosticsCollectResult as Sample,
  '_agnes/v1/diagnostics.events': {
    note: 'empty last page',
    valid: { events: [], lastSeq: 0, nextAfterSeq: null },
    invalid: [{ events: [], lastSeq: 0 }],
  },
  '_agnes/v1/resources.list': ResourceControlSamples.ResourceListResult,
  '_agnes/v1/resources.get': ResourceControlSamples.ResourceDescriptor,
  '_agnes/v1/resources.desired.set': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/resources.operation.get': ResourceControlSamples.ResourceOperation,
  '_agnes/v1/resources.operation.cancel': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/skills.refresh': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/skills.remove': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/skills.priority.set': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/skills.trust.set': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.list': ResourceControlSamples.McpServerListResult,
  '_agnes/v1/mcp.servers.get': ResourceControlSamples.McpServerDescriptor,
  '_agnes/v1/mcp.servers.status': ResourceControlSamples.McpStatus,
  '_agnes/v1/mcp.servers.tools.list': ResourceControlSamples.McpToolCatalogPage,
  '_agnes/v1/mcp.servers.create': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.update': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.remove': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.trust.set': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.test': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.enable': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.disable': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.reconnect': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.oauth.signOut': ResourceControlSamples.ResourceOperationReceipt,
  '_agnes/v1/mcp.servers.oauth.status': ResourceControlSamples.McpOAuthStatusResult,
  '_agnes/v1/mcp.servers.oauth.status.set': ResourceControlSamples.McpOAuthStatusResult,
  '_agnes/v1/packages.catalog.list': PackageAdminSamples.PackageCatalogPage as Sample,
  '_agnes/v1/packages.catalog.refresh': PackageAdminSamples.PackageCatalogPage as Sample,
  '_agnes/v1/packages.catalog.get': PackageAdminSamples.PackageCatalogDescriptor as Sample,
  '_agnes/v1/plugins.publicationStatus': PackageAdminSamples.PluginPublicationStatusResult as Sample,
  '_agnes/v1/sessions.migrate': PackageAdminSamples.SessionGenerationMigrationResult as Sample,
  '_agnes/v1/plugins.generations': {
    valid: { generations: [], plugins: [] },
    invalid: [{ generations: [], plugins: [], unknown: true }],
    note: 'Generation status rejects extra fields',
  },
  '_agnes/v1/packages.list': PackageAdminSamples.PackageListResult as Sample,
  '_agnes/v1/packages.docs.get': PackageAdminSamples.PackageDocsGetResult as Sample,
  '_agnes/v1/packages.modelUsage': PackageAdminSamples.PackageModelUsageResult as Sample,
  '_agnes/v1/skins.list': PackageAdminSamples.SkinListResult as Sample,
  '_agnes/v1/skins.read': PackageAdminSamples.SkinReadResult as Sample,
  '_agnes/v1/skins.select': PackageAdminSamples.SkinConfigSnapshot as Sample,
  '_agnes/v1/clientModules.list': PackageAdminSamples.ClientModuleListResult as Sample,
  '_agnes/v1/clientModules.listAdditive': PackageAdminSamples.ClientModuleListAdditiveResult!,
  '_agnes/v1/clientModules.uiEntries': PackageAdminSamples.PluginUiEntriesResult as Sample,
  '_agnes/v1/clientModules.read': PackageAdminSamples.ClientModuleReadResult as Sample,
  '_agnes/v1/clientModules.frontendPublication': PackageAdminSamples.FrontendPublicationOwnerResult as Sample,
  '_agnes/v1/clientModules.callService': PackageAdminSamples.ClientModuleServiceCallResult as Sample,
  '_agnes/v1/clientModules.callEffect': PackageAdminSamples.ClientModuleEffectCallResult as Sample,
  '_agnes/v1/clientModules.handoff': {
    valid: { state: 'queued', sessionId: 'session-1', workspaceId: 'project-1' },
    invalid: [
      { state: 'running', sessionId: 'session-1' },
      { state: 'queued', sessionId: 'session-1', cwd: '/user/path' },
      { state: 'refused', code: 'invalid code' },
    ],
    note: 'The receipt returns a native workspace ID, not the workspace path.',
  },
  '_agnes/v1/packages.inspect': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.install': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.trust': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.untrust': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.enable': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.disable': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.update': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.rollback': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.remove': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.operation.get': PackageAdminSamples.PackageOperation as Sample,
  '_agnes/v1/packages.operation.cancel': PackageAdminSamples.PackageOperationReceipt as Sample,
  '_agnes/v1/packages.pins.inspect': PackageAdminSamples.PackagePinsInspectResult as Sample,
  '_agnes/v1/packages.pins.release': PackageAdminSamples.PackagePinsReleaseResult as Sample,
  '_agnes/v1/packages.trustWorkspace': PackageAdminSamples.PackageTrustWorkspaceResult as Sample,
  '_agnes/v1/plugins.tree.get': PackageAdminSamples.PluginTreeView as Sample,
  '_agnes/v1/plugins.tree.list': PackageAdminSamples.PluginTreeView as Sample,
  '_agnes/v1/plugins.tree.apply': PackageAdminSamples.PluginTreeApplyResult as Sample,
  '_agnes/v1/plugins.tree.rollback': PackageAdminSamples.PluginTreeRollbackResult as Sample,

  '_agnes/v1/extension.ack': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/extension.call': ServiceSamples.ExtensionCallResult as Sample,
  '_agnes/v1/systemPrompt.get': AGNES_SAMPLES.SystemPromptSnapshot as Sample,
  '_agnes/v1/systemPrompt.save': AGNES_SAMPLES.SystemPromptSnapshot as Sample,
  '_agnes/v1/trace.clear': AGNES_SAMPLES.ModelRequestClearResult as Sample,
  '_agnes/v1/trace.request': AGNES_SAMPLES.ModelRequestResult as Sample,
  '_agnes/v1/config.get': AGNES_SAMPLES.ConfigSnapshot as Sample,
  '_agnes/v1/config.oauth': {
    note: 'OAuth result has no tokens',
    valid: { operationId: 'op', state: 'running' },
    invalid: [{ operationId: 'op', state: 'running', access: 'secret' }],
  },
  '_agnes/v1/config.providers': AGNES_SAMPLES.ConfigProvidersResult as Sample,
  '_agnes/v1/config.test': AGNES_SAMPLES.ConfigTestResult as Sample,
  '_agnes/v1/config.account': AGNES_SAMPLES.ConfigSnapshot as Sample,
  '_agnes/v1/config.childEngines.get': {
    note: 'a read may omit the publication effect',
    valid: {
      revision: 0,
      engines: {
        codex: { enabled: false, command: 'codex', args: ['exec'], allow: [] },
        claudeCode: { enabled: false, command: 'claude', args: [], allow: [] },
        sdk: { enabled: false, protocol: 'sdk', command: '', args: [], allow: [] },
      },
    },
    invalid: [
      { revision: 0 },
      {
        revision: 0,
        effect: 'hot',
        engines: {
          codex: { enabled: false, command: 'codex', args: [], allow: [] },
          claudeCode: { enabled: false, command: 'claude', args: [], allow: [] },
          sdk: { enabled: false, protocol: 'sdk', command: '', args: [], allow: [] },
        },
      },
    ],
  },
  '_agnes/v1/config.modelSlots.get': {
    note: 'the saved auxiliary slots, with no publication effect',
    valid: { revision: 0, slots: {} },
    invalid: [{ revision: 0 }, { revision: 0, slots: {}, extra: true }],
  },
  '_agnes/v1/config.modelSlots.save': {
    note: 'a save returns the same snapshot shape',
    valid: { revision: 2, slots: { verifier: { route: 'local', model: 'check' } } },
    invalid: [{ revision: 2, slots: { fast: { route: 'has space', model: 'small' } } }],
  },
  '_agnes/v1/config.childEngines.save': {
    note: 'a save reports whether new sessions can see the rows',
    valid: {
      revision: 1,
      effect: 'new-sessions',
      engines: {
        codex: { enabled: true, command: 'codex', args: ['exec'], allow: ['codex'] },
        claudeCode: { enabled: false, command: 'claude', args: [], allow: [] },
        sdk: { enabled: false, protocol: 'acp', command: '', args: [], allow: [] },
      },
    },
    invalid: [{ revision: 1, effect: 'hot', engines: {} }],
  },
  '_agnes/v1/config.save': AGNES_SAMPLES.ConfigSnapshot as Sample,
  '_agnes/v1/computerUse.status': AGNES_SAMPLES.ComputerUseStatusResult as Sample,
  '_agnes/v1/computerUse.permissions.status': AGNES_SAMPLES.ComputerUsePermissionsStatusResult as Sample,
  '_agnes/v1/computerUse.permissions.grant': AGNES_SAMPLES.ComputerUsePermissionsStatusResult as Sample,
  '_agnes/v1/computerUse.doctor': AGNES_SAMPLES.ComputerUseDoctorResult as Sample,
  '_agnes/v1/computerUse.operation.start': AGNES_SAMPLES.ComputerUseOperationResult as Sample,
  '_agnes/v1/computerUse.operation.status': AGNES_SAMPLES.ComputerUseOperationResult as Sample,
  '_agnes/v1/computerUse.operation.cancel': AGNES_SAMPLES.ComputerUseOperationResult as Sample,
  '_agnes/v1/approvalGrants.list': AGNES_SAMPLES.ApprovalGrantListResult as Sample,
  '_agnes/v1/approvalGrants.revoke': AGNES_SAMPLES.ApprovalGrantRecord as Sample,
  '_agnes/v1/approvalGrants.forSession': AGNES_SAMPLES.ApprovalGrantSessionResult as Sample,
  '_agnes/v1/approvalGrants.revokeForSession': AGNES_SAMPLES.SessionApprovalGrant as Sample,

  '_agnes/v1/session.budget': AGNES_SAMPLES.SessionBudgetResult as Sample,
  '_agnes/v1/session.projectUI': AGNES_SAMPLES.UITimeline as Sample,
  '_agnes/v1/session.projectUIPatch': AGNES_SAMPLES.UIProjectionUpdate as Sample,
  '_agnes/v1/session.view': AGNES_SAMPLES.SessionViewResult as Sample,
  '_agnes/v1/session.projectUIOpening': AGNES_SAMPLES.UIOpeningResult as Sample,
  '_agnes/v1/session.projectUIHistory': AGNES_SAMPLES.UIHistoryPage as Sample,
  '_agnes/v1/session.readToolDetail': AGNES_SAMPLES.SessionReadToolDetailResult as Sample,
  '_agnes/v1/session.deliverables': AGNES_SAMPLES.SessionDeliverablesResult as Sample,
  '_agnes/v1/session.navigationCards': AGNES_SAMPLES.SessionNavigationCardsResult as Sample,
  '_agnes/v1/session.fork': AGNES_SAMPLES.SessionIdParams as Sample,
  '_agnes/session/btw': AGNES_SAMPLES.SessionBtwResult as Sample,
  '_agnes/v1/session.btw': AGNES_SAMPLES.SessionBtwResult as Sample,
  '_agnes/v1/session.refine': AGNES_SAMPLES.SessionRefineResult as Sample,
  '_agnes/v1/session.refine.rollback': AGNES_SAMPLES.SessionRefineRollbackResult as Sample,
  '_agnes/v1/session.refine.save': AGNES_SAMPLES.SessionRefineSaveResult as Sample,
  '_agnes/v1/session.voice.transcribe': AGNES_SAMPLES.SessionVoiceTranscribeResult as Sample,
  '_agnes/v1/session.voice.speak': AGNES_SAMPLES.SessionVoiceSpeakResult as Sample,
  '_agnes/v1/voice.status': AGNES_SAMPLES.VoiceStatusResult as Sample,
  '_agnes/v1/refinement.get': AGNES_SAMPLES.RefinementSettingsSnapshot as Sample,
  '_agnes/v1/refinement.models': AGNES_SAMPLES.RefinementModelsResult as Sample,
  '_agnes/v1/refinement.save': AGNES_SAMPLES.RefinementSettingsSaveResult as Sample,
  '_agnes/v1/refinement.skills': AGNES_SAMPLES.RefinementSkillsResult as Sample,
  '_agnes/v1/voice.settings.get': AGNES_SAMPLES.VoiceSettingsSnapshot as Sample,
  '_agnes/v1/voice.settings.save': AGNES_SAMPLES.VoiceSettingsSnapshot as Sample,
  '_agnes/v1/session.list': AGNES_SAMPLES.PageSessionMeta as Sample,
  '_agnes/v1/workspace.list': AGNES_SAMPLES.WorkspaceListResult as Sample,
  '_agnes/v1/workspace.ensure': AGNES_SAMPLES.WorkspaceAddResult as Sample,
  '_agnes/v1/workspace.add': AGNES_SAMPLES.WorkspaceAddResult as Sample,
  '_agnes/v1/workspace.reveal': AGNES_SAMPLES.WorkspaceRevealResult as Sample,
  '_agnes/v1/workspace.remove': AGNES_SAMPLES.WorkspaceRemoveResult as Sample,
  '_agnes/v1/pluginRuntime.status': AGNES_SAMPLES.PluginRuntimeStatusResult as Sample,
  '_agnes/v1/superagent.sessions.upgrade': SUPERAGENT_SAMPLES.result as Sample,
  '_agnes/v1/pluginStreams.endpoint': AGNES_SAMPLES.PluginStreamsEndpointResult as Sample,
  '_agnes/v1/surfaces.mounts': AGNES_SAMPLES.SurfacesMountsResult as Sample,
  '_agnes/v1/session.setPreset': AGNES_SAMPLES.EffectiveFromResult as Sample,
  '_agnes/v1/session.setModel': AGNES_SAMPLES.SessionSetModelResult as Sample,
  '_agnes/v1/session.setYolo': AGNES_SAMPLES.EffectiveFromResult as Sample,
  '_agnes/v1/session.setToolFilter': AGNES_SAMPLES.SessionSetToolFilterResult as Sample,
  initialize: ACP_SAMPLES.InitializeResponse as Sample,
  'session/new': ACP_SAMPLES.NewSessionResponse as Sample,
  'session/prompt': ACP_SAMPLES.PromptResponse as Sample,
  'session/request_permission': ACP_SAMPLES.RequestPermissionResponse as Sample,
  '_agnes/v1/session.attach': AGNES_SAMPLES.SessionAttachResult as Sample,
  '_agnes/v1/apis.list': AGNES_SAMPLES.ApisListResult as Sample,
  '_agnes/v1/submit': AGNES_SAMPLES.Ack as Sample,
  '_agnes/v1/submit.ack': AGNES_SAMPLES.Empty as Sample,
  authenticate: ACP_SAMPLES.AuthenticateResponse as Sample,
  'session/load': ACP_SAMPLES.LoadSessionResponse as Sample,
  '_agnes/v1/session.open': AGNES_SAMPLES.Empty as Sample,
  'session/set_mode': ACP_SAMPLES.SetSessionModeResponse as Sample,
  '_agnes/v1/session.detach': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/auth.claim': AGNES_SAMPLES.AuthClaimResult as Sample,
  '_agnes/v1/approval.decide': AGNES_SAMPLES.DecisionCommandReceipt as Sample,
  '_agnes/v1/decision.list': AGNES_SAMPLES.DecisionListResult as Sample,
  '_agnes/v1/participant.join': AGNES_SAMPLES.SeqResult as Sample,
  '_agnes/v1/participant.leave': AGNES_SAMPLES.SeqResult as Sample,
  '_agnes/v1/participant.list': AGNES_SAMPLES.ParticipantListResult as Sample,
  '_agnes/v1/jobs.enqueue': AGNES_SAMPLES.JobIdResult as Sample,
  '_agnes/v1/jobs.poll': AGNES_SAMPLES.JobStatus as Sample,
  '_agnes/v1/jobs.cancel': AGNES_SAMPLES.Empty as Sample,
  '_agnes/v1/schedules.history': {
    valid: {
      runs: [
        {
          id: 'run_' + '1'.repeat(32),
          scheduleId: 'sched_0123456789abcdef',
          title: 'Report',
          at: 1,
          outcome: 'ran',
          read: false,
          summary: 'Done',
        },
      ],
    },
    invalid: [{ runs: [{ at: 1 }] }, { runs: [], nextCursor: 'bad' }],
    note: 'durable history receipts',
  },
  '_agnes/v1/schedules.receipt': {
    valid: { updated: true },
    invalid: [{}, { updated: 'yes' }],
    note: 'receipt update result',
  },
  '_agnes/v1/schedules.list': {
    valid: {
      activity: { nextRunAt: 123, hasOpenRuns: false },
      schedules: [
        {
          id: 'sched_0123456789abcdef',
          title: 'Standup',
          prompt: 'Summarize',
          selector: { daily: { time: '09:00', timeZone: 'UTC' } },
          target: { kind: 'new-session', cwd: '/w', preset: 'default' },
          origin: 's',
          status: 'paused',
          nextRunAt: null,
          revision: 1,
          runs: [
            { at: 1, outcome: 'ran', sessionKey: 'r1', endedAt: 2 },
            { at: 3, outcome: 'failed', reason: 'workspace_missing' },
          ],
        },
      ],
    },
    invalid: [
      { schedules: [], activity: { nextRunAt: null } },
      { schedules: [], activity: { nextRunAt: 1.5, hasOpenRuns: true } },
      { schedules: [], activity: { nextRunAt: null, hasOpenRuns: 'yes' } },
      { schedules: [], extra: true },
      { schedules: [{ id: 'sched_0123456789abcdef' }] },
      {
        schedules: [
          {
            id: 'sched_0123456789abcdef',
            title: 'Standup',
            prompt: 'Summarize',
            selector: { daily: { time: '09:00', timeZone: 'UTC' } },
            target: { kind: 'session', sessionKey: 's' },
            status: 'active',
            nextRunAt: 1,
            revision: 1,
            runs: [{ at: 1, outcome: 'delivered-maybe' }],
          },
        ],
      },
    ],
    note: 'list returns task views with a target and run history',
  },
  '_agnes/v1/schedules.upsert': {
    valid: { updated: false, code: 'schedule_not_found' },
    invalid: [{ updated: false }, { updated: false, code: 'schedule_not_found', extra: true }],
    note: 'a refused update names a code; success is a reminder view',
  },
  '_agnes/v1/schedules.archive': {
    valid: { deleted: false },
    invalid: [{}, { deleted: false, extra: true }],
    note: 'unknown and already archived ids report deleted false',
  },
  '_agnes/v1/schedules.control': {
    valid: { updated: false, code: 'schedule_running' },
    invalid: [{ updated: true, code: 'x' }],
    note: 'a refused action names a code; success is the task view',
  },
  '_agnes/v1/artifact.job.status': AGNES_SAMPLES.ArtifactJob as Sample,
  '_agnes/v1/artifact.read': AGNES_SAMPLES.ArtifactReadResult as Sample,
  '_agnes/v1/ext.ui.response': AGNES_SAMPLES.SeqResult as Sample,
  '_agnes/v1/directory.upsert': AGNES_SAMPLES.DirectoryUpsertResult as Sample,
}

describe('request media structural schema versus semantic validator boundary', () => {
  const structuralOnly = [
    { ...requestMediaOk, selectionOrder: [2] },
    { ...requestMediaOk, selectionOrder: [] },
    {
      ...requestMediaOk,
      manifest: [
        requestMediaManifestOk[0],
        { ...requestMediaManifestEntryOk, artifactUri: `artifact://${'d'.repeat(64)}` },
      ],
    },
    {
      ...requestMediaOk,
      manifest: [
        requestMediaManifestOk[0],
        { ...requestMediaManifestEntryOk, selected: true, reason: 'unsupported' },
      ],
    },
    { ...requestMediaOk, route: 'text-only' },
  ]

  it('documents that AJV and generated TypeBox cannot enforce the cross-field invariants', () => {
    const ajvCheck = ajvDef(SESSION_ID, 'RequestMediaHeader')
    for (const value of structuralOnly) {
      expect(ajvCheck(value)).toBe(true)
      expect(Value.Check(SessionGen.RequestMediaHeader, value)).toBe(true)
      expect(validateRequestMedia(value).ok).toBe(false)
    }
  })
})

describe('METHODS table: validateMethod ↔ ajv parity per method (params + result)', () => {
  for (const name of Object.keys(METHODS) as MethodName[]) {
    const def = METHOD_DEF[name]
    const paramsSample = METHOD_PARAMS_SAMPLE[name]
    it(`${name} params: validateMethod and ajv agree`, () => {
      const check = ajvDef(def.fileId, def.params)
      expect(validateMethod(name, 'params', paramsSample.valid).ok).toBe(true)
      expect(check(paramsSample.valid)).toBe(true)
      for (const bad of paramsSample.invalid) {
        expect(validateMethod(name, 'params', bad).ok, `validateMethod ${name} params ${preview(bad)}`).toBe(
          false,
        )
        expect(check(bad), `ajv ${name} params ${preview(bad)}`).toBe(false)
      }
    })
    if (def.result) {
      const resultSample = METHOD_RESULT_SAMPLE[name]
      it(`${name} result: validateMethod and ajv agree`, () => {
        if (!resultSample) throw new Error(`no result sample registered for ${name}`)
        const check = ajvDef(def.fileId, def.result as string)
        expect(validateMethod(name, 'result', resultSample.valid).ok).toBe(true)
        expect(check(resultSample.valid)).toBe(true)
        for (const bad of resultSample.invalid) {
          expect(
            validateMethod(name, 'result', bad).ok,
            `validateMethod ${name} result ${preview(bad)}`,
          ).toBe(false)
          expect(check(bad), `ajv ${name} result ${preview(bad)}`).toBe(false)
        }
      })
    } else {
      it(`${name} has no result (notification)`, () => {
        // METHODS is built from per-entry literals with `satisfies MethodSpec`, so the literal type of
        // a notification entry has no `result` key at all — not "present but undefined". Read it
        // through MethodSpec's public shape rather than through one entry's narrow literal type.
        const spec = METHODS[name] as unknown as { result?: unknown }
        expect(spec.result).toBeUndefined()
      })
    }
  }
})

describe('session.attach workspace read opt-in compatibility', () => {
  const method = '_agnes/v1/session.attach'
  const checkParams = ajvDef(AGNES_ID, 'SessionAttachParams')
  const checkResult = ajvDef(AGNES_ID, 'SessionAttachResult')

  it('accepts the legacy request and reply with no workspace read fields', () => {
    expect(validateMethod(method, 'params', attachOk).ok).toBe(true)
    expect(checkParams(attachOk)).toBe(true)
    expect(validateMethod(method, 'result', attachResultOk).ok).toBe(true)
    expect(checkResult(attachResultOk)).toBe(true)
  })

  it.each([
    { workspaceListBatch: true },
    { workspaceReadIfChanged: true },
    { workspaceChangeSummary: true },
    { workspaceListBatch: true, workspaceReadIfChanged: true },
    { workspaceListBatch: true, workspaceChangeSummary: true },
    { workspaceReadIfChanged: true, workspaceChangeSummary: true },
  ])('accepts the workspace read offer %j', (workspaceReadOnAttach) => {
    const reply = { ...attachResultOk, workspaceReadOnAttach }
    expect(validateMethod(method, 'result', reply).ok).toBe(true)
    expect(checkResult(reply)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Coverage drift guards. The three hand-written Records are the sole source of coverage, and nothing
// previously kept them in sync with the schemas: adding a $def to a schema and forgetting to register
// it here silently left one entry uncovered — demonstrated with a `ZzzNewDef` probe. These guards
// compare **both directions** as sets for the two self-owned schemas, and on the ACP side compare
// against both the "definitions used by this repo" line of UPSTREAM.md and the names METHOD_DEF
// actually references.
// Precedent: DATA_DEFS in src/validate.ts has long carried a "read the schema directly and check"
// assertion; this follows the same approach.

function defNamesOf(doc: Json): string[] {
  return Object.keys(doc.$defs as Json).sort()
}

describe('coverage drift guards', () => {
  it('SESSION_DEFS covers exactly schema/session-v1.json $defs (both directions)', () => {
    expect(Object.keys(SESSION_DEFS).sort()).toEqual(defNamesOf(sessionSchemaDoc))
  })
  it('AGNES_DEFS covers exactly schema/agnes-v1.json $defs (both directions)', () => {
    expect(Object.keys(AGNES_DEFS).sort()).toEqual(defNamesOf(agnesSchemaDoc))
  })
  it('MODEL_DEFS covers exactly schema/model.json $defs (both directions)', () => {
    expect(Object.keys(MODEL_DEFS).sort()).toEqual(defNamesOf(modelSchemaDoc))
  })
  it('TOOLDEF_DEFS covers exactly schema/tooldef.json $defs (both directions)', () => {
    expect(Object.keys(TOOLDEF_DEFS).sort()).toEqual(defNamesOf(toolDefSchemaDoc))
  })
  it('HOOKS_DEFS covers exactly schema/hooks.json $defs (both directions)', () => {
    expect(Object.keys(HOOKS_DEFS).sort()).toEqual(defNamesOf(hooksSchemaDoc))
  })
  it('SLOTS_DEFS covers exactly schema/slots.json $defs (both directions)', () => {
    expect(Object.keys(SLOTS_DEFS).sort()).toEqual(defNamesOf(slotsSchemaDoc))
  })
  it('SESSION_SAMPLES covers exactly SESSION_DEFS (both directions)', () => {
    expect(Object.keys(SESSION_SAMPLES).sort()).toEqual(Object.keys(SESSION_DEFS).sort())
  })
  it('AGNES_SAMPLES covers exactly AGNES_DEFS (both directions)', () => {
    expect(Object.keys(AGNES_SAMPLES).sort()).toEqual(Object.keys(AGNES_DEFS).sort())
  })
  it('MODEL_SAMPLES covers exactly MODEL_DEFS (both directions)', () => {
    expect(Object.keys(MODEL_SAMPLES).sort()).toEqual(Object.keys(MODEL_DEFS).sort())
  })
  it('TOOLDEF_SAMPLES covers exactly TOOLDEF_DEFS (both directions)', () => {
    expect(Object.keys(TOOLDEF_SAMPLES).sort()).toEqual(Object.keys(TOOLDEF_DEFS).sort())
  })
  it('HOOKS_SAMPLES covers exactly HOOKS_DEFS (both directions)', () => {
    expect(Object.keys(HOOKS_SAMPLES).sort()).toEqual(Object.keys(HOOKS_DEFS).sort())
  })
  it('SLOTS_SAMPLES covers exactly SLOTS_DEFS (both directions)', () => {
    expect(Object.keys(SLOTS_SAMPLES).sort()).toEqual(Object.keys(SLOTS_DEFS).sort())
  })
  it('ACP_SAMPLES covers exactly ACP_DEFS (both directions)', () => {
    expect(Object.keys(ACP_SAMPLES).sort()).toEqual(Object.keys(ACP_DEFS).sort())
  })
  it('FORMAT_SAMPLES covers exactly FORMAT_DEFS (both directions)', () => {
    expect(Object.keys(FORMAT_SAMPLES).sort()).toEqual(Object.keys(FORMAT_DEFS).sort())
  })
  it('ACP_DEFS matches UPSTREAM.md "definitions used by this repo"', () => {
    const line = acpUpstreamMd.split('\n').find((l) => l.includes('definitions used by this repo'))
    expect(line, 'no "definitions used by this repo" line found in UPSTREAM.md').toBeDefined()
    const names = String(line)
      .split(':')
      .slice(1)
      .join(':')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z][A-Za-z0-9]*$/.test(s))
    expect(names.slice().sort()).toEqual(Object.keys(ACP_DEFS).sort())
  })
  it('ACP_DEFS matches the ACP definitions METHOD_DEF actually references', () => {
    const referenced = new Set<string>()
    for (const def of Object.values(METHOD_DEF)) {
      if (def.fileId !== ACP_ID) continue
      referenced.add(def.params)
      if (def.result) referenced.add(def.result)
    }
    expect([...referenced].sort()).toEqual(Object.keys(ACP_DEFS).sort())
  })
  it('every $def in every self-owned schema doc compiles on the ajv side', () => {
    for (const [, doc, id] of SELF_OWNED_DOCS)
      for (const name of defNamesOf(doc)) expect(ajvDef(id, name), name).toBeTypeOf('function')
  })

  // The three guards above name their document by hand, so **adding a fourth self-owned schema
  // document would have been covered by nothing at all** — which is exactly what happened when
  // model.json was added: the whole suite stayed green while none of its 21 $defs was compared.
  // This case reads the schema directory instead, so a new document has to be registered in
  // SELF_OWNED_DOCS (and therefore given a $defs table and samples) before the suite goes green.
  // The vendored acp/ subtree is excluded: it is an upstream asset covered by ACP_DEFS, which is
  // deliberately the 10 referenced definitions rather than all 170.
  it('every self-owned schema document on disk is registered for comparison', () => {
    const onDisk = readdirSync(`${pkgRoot}schema`)
      .filter((e) => e.endsWith('.json'))
      .sort()
    expect(onDisk).toEqual(SELF_OWNED_DOCS.map(([file]) => file).sort())
  })

  // Registration alone still proved nothing: a document could be listed in SELF_OWNED_DOCS and given
  // no $defs table and no samples, and the suite stayed green because every table-to-schema
  // comparison names its document by hand. This case closes the chain generically — for whatever is
  // registered, the $defs table and the sample table must each cover the document's $defs exactly, in
  // both directions. Together with the runParity loop being driven from the same list, and with each
  // registered $def owing at least one negative sample, registration is now what forces a document to
  // be compared rather than merely tabulated.
  it('every registered document has a $defs table and a sample table covering its $defs', () => {
    for (const [file, doc, id, samples] of SELF_OWNED_DOCS) {
      const names = defNamesOf(doc)
      expect(names.length, `${file} declares no $defs`).toBeGreaterThan(0)
      const defs = DEFS_BY_FILE[id]
      expect(defs, `${file} has no entry in DEFS_BY_FILE`).toBeDefined()
      expect(Object.keys(defs as Record<string, TSchema>).sort(), `${file} $defs table`).toEqual(names)
      expect(Object.keys(samples).sort(), `${file} sample table`).toEqual(names)
    }
  })
})

// METHOD_DEF used to restate the "method → schema name" mapping with nothing forcing it to agree with
// src/methods.ts. Once the two drifted — someone repointing session/prompt at a different definition —
// the comparison would check the **old** ajv schema against validateMethod's **new** result, and quite
// possibly still pass because the shapes are similar. This identity assertion pins the two together.
describe('METHOD_DEF ↔ src/methods.ts METHODS (no restated mapping drift)', () => {
  it('covers exactly the METHODS keys (both directions)', () => {
    expect(Object.keys(METHOD_DEF).sort()).toEqual(Object.keys(METHODS).sort())
  })
  for (const name of Object.keys(METHODS) as MethodName[]) {
    it(`${name}: METHOD_DEF names the same TSchema objects METHODS holds`, () => {
      const def = METHOD_DEF[name]
      const spec: MethodSpec = METHODS[name]
      const table = DEFS_BY_FILE[def.fileId]
      expect(table, `unknown fileId ${def.fileId}`).toBeDefined()
      expect((table as Record<string, TSchema>)[def.params]).toBe(spec.params)
      if (def.result) expect((table as Record<string, TSchema>)[def.result]).toBe(spec.result)
      else expect(spec.result).toBeUndefined()
    })
  }
})

// Zombie-entry guard: every KNOWN_DIFFS entry must actually be hit by one of the samples above.
// Leaving an entry that can never take effect writes yourself a blank cheque ("we already handled that
// difference") and is just as harmful as deleting an entry.
describe('KNOWN_DIFFS table hygiene', () => {
  it('every registered difference is reachable from a registered sample', () => {
    const orphans = KNOWN_DIFFS.filter((_, i) => !usedDiffs.has(i)).map(
      (d) => `${d.scope}#${d.def} ${preview(d.sample)}`,
    )
    expect(orphans, 'KNOWN_DIFFS entries not hit by any sample (zombie entries)').toEqual([])
  })
  it('every registered difference is an actual divergence (ajv ≠ typebox)', () => {
    for (const d of KNOWN_DIFFS)
      expect(
        d.ajv,
        `${d.scope}#${d.def}: both registered verdicts are equal, so it does not belong in this table`,
      ).not.toBe(d.typebox)
  })
})

describe('every Task20 language-neutral positive and negative has actual Ajv/TypeBox parity', () => {
  it.each(task20Fixtures)('$id', (row) => {
    // A method schema may expose an honest cross-file `$ref` alias (for example agnes-v1's
    // JobSpec), so definition names are no longer globally unique. Task20 owns the defining config
    // document: exclude ref-only aliases and compare its fixtures against the concrete definition.
    const found = SELF_OWNED_DOCS.filter(([, doc]) => {
      const definition = (doc.$defs as Json)[row.name]
      return (
        definition !== undefined &&
        !(typeof definition === 'object' && definition !== null && '$ref' in definition)
      )
    })
    expect(found).toHaveLength(1)
    const [, , id] = found[0] as [string, Json, string, Record<string, Sample>]
    const schema = DEFS_BY_FILE[id]?.[row.name]
    if (!schema) throw new Error(`missing generated schema ${row.name}`)
    const want = row.kind === 'valid'
    // Exact known reference-library defects still assert both concrete verdicts. The public
    // validator suite independently requires every invalid row to be rejected.
    assertParity({ schema, check: ajvDef(id, row.name) }, id, row.name, row.payload, want)
  })
})

describe('Task21 language-neutral public-validator fixture parity', () => {
  const rows = loadJsonl(`${pkgRoot}fixtures/configs/task21.jsonl`) as Array<
    FixtureRow & { name: string; kind: string }
  >
  it.each(rows)('$id', (row) => {
    const name =
      row.name === 'BridgeFrame'
        ? row.payload && typeof row.payload === 'object' && 'method' in row.payload
          ? 'BridgeRequest'
          : 'BridgeResponse'
        : row.name
    const doc =
      row.name === 'BridgeFrame'
        ? 'bridge'
        : ['Actor', 'Action', 'Target', 'Decision'].includes(name)
          ? 'authz'
          : 'channel'
    const id = `https://agnes.ai/schema/${doc}.json`
    const schema = DEFS_BY_FILE[id]?.[name]
    if (!schema) throw new Error(`missing schema ${doc}.${name}`)
    assertParity({ schema, check: ajvDef(id, name) }, id, name, row.payload, row.kind === 'valid')
  })
})

describe('non-tool approval continuation parity', () => {
  it.each([
    { label: 'no tool', continues: { turn: 1, step: 1, requestId: 'review' }, valid: true },
    { label: 'legacy tool', continues: { turn: 1, step: 1, toolUseId: 'call' }, valid: true },
    { label: 'invalid tool id', continues: { turn: 1, step: 1, toolUseId: 1 }, valid: false },
  ])('$label', ({ continues, valid }) => {
    const schema = SESSION_DEFS.TurnStart
    if (!schema) throw new Error('missing TurnStart schema')
    assertParity(
      { schema, check: ajvDef(SESSION_ID, 'TurnStart') },
      SESSION_ID,
      'TurnStart',
      { turn: 2, trigger: 'approval-resume', continues },
      valid,
    )
  })
})

describe('F1 Surface fixture differential checks', () => {
  for (const row of loadJsonl(`${pkgRoot}fixtures/surface/surface.jsonl`) as (FixtureRow & {
    name: string
    kind: string
  })[]) {
    const file =
      row.name === 'Lockfile' ? 'lockfile' : row.name === 'DeployManifest' ? 'deploy-manifest' : 'surface'
    const id = `https://agnes.ai/schema/${file}.json`
    const schema = DEFS_BY_FILE[id]?.[row.name]
    if (!schema) throw new Error(`missing F1 schema ${row.name}`)
    it(row.id, () =>
      assertParity({ schema, check: ajvDef(id, row.name) }, id, row.name, row.payload, row.kind === 'valid'),
    )
  }
})

describe('P1 Projection schema differential checks', () => {
  const definitions = {
    ProjectionCapability: ProjectionGen.ProjectionCapability,
    ProjectionReadResult: ProjectionGen.ProjectionReadResult,
  }
  for (const row of loadJsonl(`${pkgRoot}fixtures/projection/projection.jsonl`) as (FixtureRow & {
    name: string
    kind: string
  })[]) {
    if (!(row.name in definitions)) continue
    it(row.id, () => {
      const schema = definitions[row.name as keyof typeof definitions]
      const expected = row.kind === 'valid'
      expect(ajvDef('https://agnes.ai/schema/projection.json', row.name)(row.payload)).toBe(expected)
      expect(Value.Check(schema, row.payload)).toBe(expected)
    })
  }
})

describe('PM4 every fixture compares production, generated TypeBox and AJV', () => {
  for (const row of PackageAdminRows)
    it(row.id, () => {
      const method = row.target === 'method' ? METHOD_DEF[row.name as MethodName] : undefined
      const name = method ? (row.side === 'params' ? method.params : method.result) : row.name
      const id = method
        ? // Package-admin methods own their DTOs in package-admin.json; only the core ACP methods
          // are re-exported through agnes-v1.json. Keeping this distinction here prevents a new
          // private package BFF DTO from being incorrectly promoted to the core protocol surface.
          method.fileId === 'https://agnes.ai/schema/package-admin.json'
          ? method.fileId
          : AGNES_ID
        : row.name === 'Lockfile'
          ? 'https://agnes.ai/schema/lockfile.json'
          : row.name === 'ExtensionManifest'
            ? 'https://agnes.ai/schema/extension-manifest.json'
            : 'https://agnes.ai/schema/package-admin.json'
      if (!name) throw new Error('missing definition')
      const schema = DEFS_BY_FILE[id]?.[name]
      if (!schema) throw new Error('missing schema')
      const expected = row.kind === 'valid'
      expect(validateAgainst(schema, row.payload).ok).toBe(expected)
      expect(ajvDef(id, name)(row.payload)).toBe(expected)
    })
})

describe('UITurn.trace is optional', () => {
  const usage = {
    totals: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 1 },
    reasoningComplete: true,
    billingComplete: false,
    calls: [],
  }
  const turn = {
    id: 'turn:1',
    turn: 1,
    startSeq: 2,
    startedAt: '2026-09-17T00:00:00.000Z',
    status: 'completed' as const,
    nodeIds: [] as string[],
    usage,
    inherited: false,
    forkable: true,
  }
  const trace = {
    id: 'turn:1',
    kind: 'turn' as const,
    name: 'Turn 1',
    status: 'completed' as const,
    startSeq: 2,
    startedAt: '2026-09-17T00:00:00.000Z',
    children: [],
  }

  it('accepts a turn without trace', () => {
    expect(validateAgainst(AgnesGen.UITurn, turn).ok).toBe(true)
  })

  it('accepts a turn with a well-formed trace tree', () => {
    expect(validateAgainst(AgnesGen.UITurn, { ...turn, trace }).ok).toBe(true)
  })

  it('rejects an unknown span kind', () => {
    expect(validateAgainst(AgnesGen.UISpan, { ...trace, kind: 'span' }).ok).toBe(false)
  })
})

describe('side-call protocol additions: ajv ↔ TypeBox parity', () => {
  const catalogEntry = (capabilities: Json) => ({
    modelAdapters: [
      {
        id: 'adapter',
        version: '1.0.0',
        wireApi: 'wire',
        sourcePackage: '@acme/adapter',
        capabilities,
        models: [],
      },
    ],
  })
  const baseCapabilities = { imageInput: false, tools: false, streaming: false }
  const uiSpanOk = {
    id: 'span:side-call:e1',
    kind: 'generation',
    name: 'side call',
    status: 'completed',
    startSeq: 1,
    startedAt: '2026-09-17T00:00:00.000Z',
    children: [],
  }
  const uiTurnCallOk = { id: 'e1', seq: 1, purpose: 'inference', model: 'm', creditSource: 'estimated' }

  // [file, def, label, sample, expected verdict]
  const cases: Array<[string, string, string, unknown, boolean]> = [
    [MODEL_ID, 'RequestBody', 'payload object', { ...modelRequestBody, payload: { a: 1 } }, true],
    [
      MODEL_ID,
      'RequestBody',
      'payload nested array',
      { ...modelRequestBody, payload: [1, 'a', null, { b: [] }] },
      true,
    ],
    [MODEL_ID, 'RequestBody', 'payload scalar', { ...modelRequestBody, payload: 'text' }, true],
    [MODEL_ID, 'RequestBody', 'payload undefined', { ...modelRequestBody, payload: undefined }, true],
    [
      MODEL_ID,
      'RequestBody',
      'timeoutMs at the lowered floor',
      { ...modelRequestBody, timeoutMs: { firstToken: 100, total: 100 } },
      true,
    ],
    [
      MODEL_ID,
      'RequestBody',
      'timeoutMs one below the floor',
      { ...modelRequestBody, timeoutMs: { firstToken: 99, total: 100 } },
      false,
    ],
    [
      SESSION_ID,
      'EffectIntent',
      'side-call never',
      { effectId: 'e1', kind: 'side-call', replay: 'never' },
      true,
    ],
    [
      SESSION_ID,
      'EffectIntent',
      'side-call safe',
      { effectId: 'e1', kind: 'side-call', replay: 'safe' },
      false,
    ],
    [
      SESSION_ID,
      'EffectIntent',
      'side-call idempotent',
      { effectId: 'e1', kind: 'side-call', replay: 'idempotent' },
      false,
    ],
    [SESSION_ID, 'EffectIntent', 'media never', { effectId: 'e1', kind: 'media', replay: 'never' }, true],
    [SESSION_ID, 'EffectIntent', 'media safe', { effectId: 'e1', kind: 'media', replay: 'safe' }, false],
    [
      SESSION_ID,
      'EffectIntent',
      'tool safe is unaffected',
      { effectId: 'e1', kind: 'tool', replay: 'safe' },
      true,
    ],
    [
      SESSION_ID,
      'CostLedger',
      'side-call row with route, adapter and host',
      {
        ...costLedgerOk,
        purpose: 'side-call',
        route: 'jev',
        adapter: { id: 'x' },
        endpointHost: 'h',
      },
      true,
    ],
    [
      SESSION_ID,
      'CostLedger',
      'adapter with version',
      { ...costLedgerOk, purpose: 'side-call', adapter: { id: 'x', version: '1' } },
      true,
    ],
    [SESSION_ID, 'CostLedger', 'inference row without the new fields', costLedgerOk, true],
    [SESSION_ID, 'CostLedger', 'route at maxLength', { ...costLedgerOk, route: rep(128) }, true],
    [
      SESSION_ID,
      'CostLedger',
      'endpointHost at maxLength',
      { ...costLedgerOk, endpointHost: rep(253) },
      true,
    ],
    [
      SESSION_ID,
      'CostLedger',
      'endpointHost over maxLength',
      { ...costLedgerOk, endpointHost: rep(254) },
      false,
    ],
    [
      SESSION_ID,
      'CostLedger',
      'adapter id and version at maxLength',
      { ...costLedgerOk, adapter: { id: rep(128), version: rep(64) } },
      true,
    ],
    [AGNES_ID, 'UITurnCall', 'side-call purpose', { ...uiTurnCallOk, purpose: 'side-call' }, true],
    [AGNES_ID, 'UITurnCall', 'unknown purpose', { ...uiTurnCallOk, purpose: 'side' }, false],
    [AGNES_ID, 'UISpan', 'side-call purpose', { ...uiSpanOk, purpose: 'side-call' }, true],
    [AGNES_ID, 'UISpan', 'unknown purpose', { ...uiSpanOk, purpose: 'side' }, false],
    [
      AGNES_ID,
      'SessionAdapterCatalogResult',
      'payload capabilities',
      catalogEntry({ ...baseCapabilities, payload: true, payloadOnly: true }),
      true,
    ],
    [
      AGNES_ID,
      'SessionAdapterCatalogResult',
      'payload alone',
      catalogEntry({ ...baseCapabilities, payload: true }),
      true,
    ],
    [
      AGNES_ID,
      'SessionAdapterCatalogResult',
      'capabilities without payload',
      catalogEntry(baseCapabilities),
      true,
    ],
    [
      AGNES_ID,
      'SessionAdapterCatalogResult',
      'payload not boolean',
      catalogEntry({ ...baseCapabilities, payload: 'yes' }),
      false,
    ],
    [
      AGNES_ID,
      'SessionAdapterCatalogResult',
      'payloadOnly not boolean',
      catalogEntry({ ...baseCapabilities, payloadOnly: 'yes' }),
      false,
    ],
    [
      AGNES_ID,
      'SessionAdapterCatalogResult',
      'unknown capability key',
      catalogEntry({ ...baseCapabilities, batch: true }),
      false,
    ],
  ]

  it.each(cases)('%s %s: %s', (fileId, name, _label, sample, expected) => {
    const schema = DEFS_BY_FILE[fileId]?.[name]
    if (!schema) throw new Error(`missing generated schema ${name}`)
    assertParity({ schema, check: ajvDef(fileId, name) }, fileId, name, sample, expected)
  })
})

describe('voice additions: ajv ↔ TypeBox parity on the language pattern and astral text', () => {
  const lang = (language?: string) => ({
    sessionId: 's',
    audio: 'A'.repeat(64),
    ...(language === undefined ? {} : { language }),
  })
  const settingsWith = (language: string) => ({
    ...VOICE_SETTINGS,
    input: { ...VOICE_SETTINGS.input, language },
  })
  const cases: [string, unknown, boolean][] = [
    ['SessionVoiceTranscribeParams', lang(), true], // language absent
    ['SessionVoiceTranscribeParams', lang(''), true], // pattern branch: empty
    ['SessionVoiceTranscribeParams', lang('zh'), true], // pattern branch: bare language
    ['SessionVoiceTranscribeParams', lang('zh-Hans-CN'), true], // pattern branch: subtags
    ['SessionVoiceTranscribeParams', lang('z'), false], // one letter
    ['SessionVoiceTranscribeParams', lang('zh_CN'), false], // underscore
    ['SessionVoiceTranscribeParams', lang('zh-'), false], // dangling subtag separator
    ['VoiceSettings', settingsWith('zh-CN'), true], // non-empty language in the settings
    ['VoiceSettings', settingsWith('en'), true],
    ['VoiceSettings', settingsWith('english-US-x'), false], // first subtag longer than 3 letters
  ]
  it.each(cases)('%s %j', (name, sample, expected) => {
    const schema = DEFS_BY_FILE[AGNES_ID]?.[name]
    if (!schema) throw new Error(`missing generated schema ${name}`)
    assertParity({ schema, check: ajvDef(AGNES_ID, name) }, AGNES_ID, name, sample, expected)
  })

  // `maxLength` counts UTF-16 code units in the TypeBox runtime gate (the authority the daemon uses).
  it('counts an emoji as two units in speech text', () => {
    const name = 'SessionVoiceSpeakParams'
    const schema = DEFS_BY_FILE[AGNES_ID]?.[name]
    if (!schema) throw new Error(`missing generated schema ${name}`)
    const ajv = ajvDef(AGNES_ID, name)
    const sample = (n: number) => ({ sessionId: 's', text: '😀'.repeat(n) })
    expect(Value.Check(schema, sample(60))).toBe(true)
    expect(Value.Check(schema, sample(61))).toBe(false)
    expect(validateMethod('_agnes/v1/session.voice.speak', 'params', sample(60)).ok).toBe(true)
    expect(validateMethod('_agnes/v1/session.voice.speak', 'params', sample(61)).ok).toBe(false)
    // Known library difference: ajv counts code points, so it still accepts 61 emoji (122 units). The
    // daemon's gate is TypeBox, which stays the authority; this pins the difference so a change in
    // either library shows up here instead of silently moving the limit.
    expect(ajv(sample(60))).toBe(true)
    expect(ajv(sample(61))).toBe(true)
  })
})

describe('navigation-card optional attachments and wake source parity', () => {
  const wakeBase = {
    target: { bindingId: 'binding-1' },
    idempotencyKey: 'wake-1',
    event: { name: 'report.done', summary: 'Done' },
  }
  const jobBase = {
    idempotencyKey: 'job-1',
    sessionKey: 'session-1',
    payload: {
      pluginNotification: {
        bindingId: 'binding-1',
        event: { name: 'report.done', summary: 'Done' },
      },
    },
    schedule: { kind: 'once' },
  }
  const cases: Array<[string, string, string, unknown, boolean]> = [
    [
      'https://agnes.ai/schema/extension-service.json',
      'BoundWakeEnqueueParams',
      'with valid navigationCard',
      { ...wakeBase, navigationCard: navigationCardPayload },
      true,
    ],
    [
      'https://agnes.ai/schema/extension-service.json',
      'BoundWakeEnqueueParams',
      'with invalid navigationCard',
      { ...wakeBase, navigationCard: { surface: navigationCardSurface } },
      false,
    ],
    [
      'https://agnes.ai/schema/jobs.json',
      'JobSpec',
      'pluginNotification with valid navigationCard',
      {
        ...jobBase,
        payload: {
          pluginNotification: {
            ...jobBase.payload.pluginNotification,
            navigationCard: navigationCardPayload,
          },
        },
      },
      true,
    ],
    [
      'https://agnes.ai/schema/jobs.json',
      'JobSpec',
      'pluginNotification with invalid navigationCard',
      {
        ...jobBase,
        payload: {
          pluginNotification: {
            ...jobBase.payload.pluginNotification,
            navigationCard: { navigation: navigationCardTarget },
          },
        },
      },
      false,
    ],
    [
      NAVIGATION_CARD_ID,
      'NavigationCardSource',
      'wake source branch',
      { kind: 'wake', commandId: 'cmd-1', messageId: 'msg-1' },
      true,
    ],
  ]

  it.each(cases)('%s %s: %s', (fileId, name, _label, sample, expected) => {
    const schema = DEFS_BY_FILE[fileId]?.[name]
    if (!schema) throw new Error(`missing generated schema ${name}`)
    assertParity({ schema, check: ajvDef(fileId, name) }, fileId, name, sample, expected)
  })
})
