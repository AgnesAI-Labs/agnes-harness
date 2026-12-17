import type { ChildAgentPluginContext, Context, OwnedStore } from '@agnes/plugin-runtime'
import type { ThinkingLevel } from '@agnes/protocol'

export type FusionPlugin = Context & ChildAgentPluginContext
export type FusionRole = 'none' | 'main' | 'child'
export type Tier = 'planner' | 'worker'
export type DownshiftLevel = 'low' | 'medium'
export type NudgeKind =
  | 'downshift'
  | 'restore'
  | 'fail-escalate'
  | 'auto-return'
  | 'worker-cadence'
  | 'high-thinking-spawn'

// JSON data contracts shared by the projection, profile services and tools.
export type FusionRoleTarget = {
  readonly route: string
  readonly model: string
  readonly selector: string
  readonly canonicalId: string
  readonly reasoning: boolean
  readonly input: ('text' | 'image')[]
  readonly supportedThinking: ThinkingLevel[]
  readonly defaultThinking: ThinkingLevel | null
  readonly compositeScore?: number
  readonly blendedCost?: number
  readonly costKnown: boolean
}

export type FusionSelection = {
  readonly schemaVersion: 1
  readonly snapshotId: string
  readonly mode: { readonly planner: 'auto' | 'manual'; readonly worker: 'auto' | 'manual' }
  readonly planner: FusionRoleTarget
  readonly worker: FusionRoleTarget
  readonly rationale: {
    readonly strategy: 'benchmark-priced' | 'benchmark-tier-hint' | 'heuristic-fallback' | 'manual'
    readonly warnings: string[]
  }
}

export type FusionChoices = {
  planner?: string
  worker?: string
  plannerThinking?: string
  workerThinking?: string
}
export type FusionConfig = {
  defaultPlanner?: string
  defaultWorker?: string
  extraCandidateModels?: string[]
  thresholds?: {
    phaseDownshiftSteps?: number
    failEscalateStreak?: number
    workerCadenceSteps?: number
    preDeliveryMinSteps?: number
  }
  features?: {
    phaseNudge?: boolean
    restoreForJudgment?: boolean
    autoRestoreOnImage?: boolean
    failEscalate?: boolean
    autoReturn?: boolean
    workerCadence?: boolean
    preDeliveryCheck?: boolean
  }
}

export type FusionPreview = {
  eligible: boolean
  distinctCanonicalCount: number
  models: { selector: string; canonicalId: string }[]
  resolvedSelection: FusionSelection | null
  rationale: FusionSelection['rationale'] | null
  error?: string
}

export type ConsumeStagedSelectionFn = (sessionKey: string, store?: OwnedStore) => FusionSelection | undefined
export type PeekStagedSelectionFn = (sessionKey: string, store?: OwnedStore) => FusionSelection | undefined

export type VisibleNudge =
  | [deliveredSeq: number, kind: NudgeKind, evidenceSeq: number]
  | [deliveredSeq: number, kind: 'downshift', evidenceSeq: number, level: DownshiftLevel]
  | [deliveredSeq: number, literal: string]

export type FusionState = {
  role: FusionRole
  isChild: boolean
  selection: FusionSelection | null
  selectionError: string | null
  currentTier: Tier
  thinking: ThinkingLevel | null
  sessionHasImages: boolean
  pendingToolCalls: Record<string, { name: string; readImagePath: boolean; planAdvanced?: boolean }>
  pendingToolOrder: string[]
  failStreak: number
  mechanicalStepStreak: number
  loweredForExecution: boolean
  execution: {
    actions: number
    stepsSinceCommand: number | null
    last: 'boundary' | 'work' | 'pause'
  } | null
  workerStepCount: number
  modifiedStepCount: number
  fileModified: boolean
  subagentSpawnCount: number
  deliveryChecked: boolean
  downshiftCount: number
  restoreNotified: boolean
  failureNotified: boolean
  cadenceNotified: boolean
  highSpawnNotified: boolean
  step: {
    mechanical: boolean
    error: boolean
    write: boolean
    image: boolean
    modified: boolean
    command: boolean
    pending: boolean
    boundary: boolean
    controlled: boolean
  }
  stepTier: Tier | 'changed' | null
  activeNudge: { eventSeq: number; deliveredSeq: number | null; kind: NudgeKind; text: string } | null
  visibleNudges: VisibleNudge[]
  pendingCompactionRangeStart: number | null
  pendingCompactionRangeEnd: number | null
  pendingForkSync: boolean
}
