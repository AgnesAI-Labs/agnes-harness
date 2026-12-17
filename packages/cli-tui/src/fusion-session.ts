import { randomUUID } from 'node:crypto'
import type { ThinkingLevel } from '@agnes/protocol'
import type { NewSessionOptions, Session } from '@agnes/sdk'
import type { TuiApp } from './app.js'
import { type InheritedFreshSession, inheritFreshSession } from './composer-memory.js'
import { freshTuiSessionKey } from './session-key.js'
import { isRecord } from './type-guards.js'

export const FUSION_EXTENSION = 'plugin/6917775c7c7e027e'
export const FUSION_BUNDLE = '@agnes/fusion-x#fusion-x'
export const FUSION_PRESET = 'fusion-x'

export type FusionRoleTarget = {
  readonly route: string
  readonly model: string
  readonly selector: string
  readonly canonicalId: string
  readonly reasoning: boolean
  readonly input: readonly ('text' | 'image')[]
  readonly supportedThinking: readonly ThinkingLevel[]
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
    readonly warnings: readonly string[]
  }
}

export type FusionPreview = {
  readonly eligible: boolean
  readonly distinctCanonicalCount: number
  readonly models: readonly { readonly selector: string; readonly canonicalId: string }[]
  readonly resolvedSelection: FusionSelection | null
  readonly rationale: FusionSelection['rationale'] | null
  readonly error?: string
}

export type FusionPreference = {
  readonly enabled: boolean
  readonly planner?: string
  readonly worker?: string
}

export type CreatedTuiSession = {
  readonly session: Session
  readonly fusionSelection?: FusionSelection
}

export type FusionCurrent = {
  readonly active: boolean
  readonly reported: boolean
  readonly childModels: readonly string[]
}

type FusionChoiceInput = { planner?: string; worker?: string }
type ProfileCallResult = { output?: unknown }
type ProfileReceipt = { state?: unknown; operationId?: unknown; output?: unknown; code?: unknown }

const preferences = new WeakMap<TuiApp, FusionPreference>()
const DEFAULT_FUSION_PREFERENCE: FusionPreference = { enabled: false }
const THINKING_LEVELS: Record<ThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
}

/** The prospective Fusion setting of this TUI process. It never changes an already-created session. */
export function readFusionPreference(app: TuiApp): FusionPreference {
  return preferences.get(app) ?? DEFAULT_FUSION_PREFERENCE
}

export function setFusionEnabled(app: TuiApp, enabled: boolean): void {
  const current = readFusionPreference(app)
  preferences.set(app, { ...current, enabled })
}

/**
 * `null` is the user's explicit Auto/Auto choice. It is stored as the exact service values instead of
 * being erased, because an omitted role means the plugin configuration's default rather than Auto.
 */
export function setFusionChoices(app: TuiApp, choices: { planner: string; worker: string } | null): void {
  const current = readFusionPreference(app)
  const next: { enabled: boolean; planner?: string; worker?: string } = { enabled: current.enabled }
  if (choices) {
    next.planner = choices.planner
    next.worker = choices.worker
  } else {
    next.planner = 'auto'
    next.worker = 'auto'
  }
  preferences.set(app, next)
}

export function fusionChoiceInput(preference: FusionPreference): FusionChoiceInput {
  return {
    ...(preference.planner !== undefined ? { planner: preference.planner } : {}),
    ...(preference.worker !== undefined ? { worker: preference.worker } : {}),
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function validRoleTarget(value: unknown): value is FusionRoleTarget {
  if (!isRecord(value)) return false
  if (
    typeof value.route !== 'string' ||
    typeof value.model !== 'string' ||
    typeof value.selector !== 'string' ||
    typeof value.canonicalId !== 'string' ||
    typeof value.reasoning !== 'boolean' ||
    typeof value.costKnown !== 'boolean'
  )
    return false
  if (!Array.isArray(value.input) || value.input.some((item) => item !== 'text' && item !== 'image'))
    return false
  if (
    !isStringArray(value.supportedThinking) ||
    value.supportedThinking.some((item) => !Object.hasOwn(THINKING_LEVELS, item))
  )
    return false
  if (
    value.defaultThinking !== null &&
    (typeof value.defaultThinking !== 'string' || !Object.hasOwn(THINKING_LEVELS, value.defaultThinking))
  )
    return false
  if (value.compositeScore !== undefined && typeof value.compositeScore !== 'number') return false
  if (value.blendedCost !== undefined && typeof value.blendedCost !== 'number') return false
  return true
}

function validRationale(value: unknown): value is FusionSelection['rationale'] {
  if (!isRecord(value) || typeof value.strategy !== 'string' || !isStringArray(value.warnings)) return false
  return ['benchmark-priced', 'benchmark-tier-hint', 'heuristic-fallback', 'manual'].includes(value.strategy)
}

function validSelection(value: unknown): value is FusionSelection {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.snapshotId !== 'string') return false
  if (!isRecord(value.mode)) return false
  const plannerMode = value.mode.planner
  const workerMode = value.mode.worker
  if (
    (plannerMode !== 'auto' && plannerMode !== 'manual') ||
    (workerMode !== 'auto' && workerMode !== 'manual')
  )
    return false
  return validRoleTarget(value.planner) && validRoleTarget(value.worker) && validRationale(value.rationale)
}

function validPreview(value: unknown): value is FusionPreview {
  if (
    !isRecord(value) ||
    typeof value.eligible !== 'boolean' ||
    typeof value.distinctCanonicalCount !== 'number'
  )
    return false
  if (
    !Array.isArray(value.models) ||
    value.models.some(
      (item) => !isRecord(item) || typeof item.selector !== 'string' || typeof item.canonicalId !== 'string',
    )
  )
    return false
  if (value.resolvedSelection !== null && !validSelection(value.resolvedSelection)) return false
  if (value.rationale !== null && !validRationale(value.rationale)) return false
  return value.error === undefined || typeof value.error === 'string'
}

function validStageOutput(value: unknown): value is { staged: true; resolvedSelection: FusionSelection } {
  return isRecord(value) && value.staged === true && validSelection(value.resolvedSelection)
}

/** Reads the fail-closed preview from the plugin's profile service; no selection logic is duplicated here. */
export async function previewFusionSelection(
  app: TuiApp,
  choices: FusionChoiceInput,
): Promise<FusionPreview> {
  const result = await app.session.client.call<ProfileCallResult>('_agnes/v1/extension.callScoped', {
    extension: FUSION_EXTENSION,
    service: 'fusion.previewSelection',
    input: choices,
  })
  if (!validPreview(result.output)) throw new Error('fusion previewSelection returned an invalid payload')
  return result.output
}

/** Effects use one fresh operation id per new-session attempt and are accepted only when completed. */
export async function stageFusionSelection(
  app: TuiApp,
  sessionKey: string,
  choices: FusionChoiceInput,
): Promise<{ staged: true; resolvedSelection: FusionSelection }> {
  const operationId = `fusion-stage-${randomUUID()}`
  const receipt = await app.session.client.call<ProfileReceipt>('_agnes/v1/extension.callScoped', {
    extension: FUSION_EXTENSION,
    service: 'fusion.stageSelection',
    operationId,
    input: { sessionKey, ...choices },
  })
  if (receipt.state !== 'completed') {
    const code = typeof receipt.code === 'string' ? ` (${receipt.code})` : ''
    throw new Error(
      `fusion stageSelection did not complete: ${String(receipt.state ?? 'missing-state')}${code}`,
    )
  }
  if (receipt.operationId !== operationId) throw new Error('fusion stageSelection operation id mismatch')
  if (!validStageOutput(receipt.output)) throw new Error('fusion stageSelection returned an invalid payload')
  return receipt.output
}

async function readFusionCurrent(session: Session): Promise<FusionCurrent> {
  // Older tests and very old daemons may not have this method at all; absence is a non-fusion answer,
  // not a reason to break ordinary model switching.
  if (typeof (session as unknown as { capabilities?: unknown }).capabilities !== 'function')
    return { active: false, reported: false, childModels: [] }
  const capabilities = await session.capabilities()
  if (!capabilities) return { active: false, reported: false, childModels: [] }
  return {
    active: capabilities.preset === FUSION_PRESET || capabilities.bundles.includes(FUSION_BUNDLE),
    reported: true,
    childModels: capabilities.childModels.filter((item) => item.enabled).map((item) => item.id),
  }
}

/** The session's own capability snapshot: childModels is the authoritative [planner, worker] allowlist. */
export async function fusionCurrent(app: TuiApp): Promise<FusionCurrent> {
  return readFusionCurrent(app.session)
}

const currentBySession = new WeakMap<Session, Promise<FusionCurrent>>()

async function cachedFusionCurrent(app: TuiApp): Promise<FusionCurrent> {
  const session = app.session
  const existing = currentBySession.get(session)
  if (existing) return existing
  const pending = readFusionCurrent(session).catch((error: unknown) => {
    currentBySession.delete(session)
    throw error
  })
  currentBySession.set(session, pending)
  return pending
}

/**
 * Conditional guard for a user-initiated primary-model write. It performs no background polling and no
 * RPC merely because the session is in default mode; the one capability read happens only when the user
 * actually tries to write the primary slot, and is cached for that immutable session. An unreadable or
 * absent capability snapshot fails open so ordinary sessions keep their existing behavior.
 */
export async function checkFusionPrimaryMutation(
  app: TuiApp,
  route: string,
  model: string,
  currentModel: { route: string; id: string } | undefined,
): Promise<{ active: boolean; allowed: boolean }> {
  let current: FusionCurrent
  try {
    current = await cachedFusionCurrent(app)
  } catch {
    return { active: false, allowed: true }
  }
  if (!current.active) return { active: false, allowed: true }
  return {
    active: true,
    allowed: currentModel?.route === route && currentModel.id === model,
  }
}

export type FusionPresetMutation = 'allow' | 'noop' | 'refuse'

export async function checkFusionPresetMutation(app: TuiApp, preset: string): Promise<FusionPresetMutation> {
  let active: boolean
  try {
    active = (await cachedFusionCurrent(app)).active
  } catch {
    return 'allow'
  }
  if (active) return preset === FUSION_PRESET ? 'noop' : 'refuse'
  return preset === FUSION_PRESET ? 'refuse' : 'allow'
}

/**
 * Creates a session. When Fusion is enabled for new sessions, the selection is staged against the exact
 * session key before `session/new`, and only that session receives the fusion-x preset and bundle.
 */
export async function createTuiSession(
  app: TuiApp,
  input: Omit<NewSessionOptions, 'sessionKey'> & { sessionKey?: string },
): Promise<CreatedTuiSession> {
  const client = app.session.client
  const sessionKey = input.sessionKey ?? freshTuiSessionKey(app.profile)
  const base = { ...input, sessionKey }
  const preference = readFusionPreference(app)
  if (!preference.enabled) return { session: await client.session.new(base) }
  if (input.agent !== undefined) throw new Error('Fusion cannot be combined with an agent selection')
  const staged = await stageFusionSelection(app, sessionKey, fusionChoiceInput(preference))
  const bundles = [...new Set([...(input.bundles ?? []), FUSION_BUNDLE])]
  const session = await client.session.new({ ...base, preset: FUSION_PRESET, bundles })
  const planner = staged.resolvedSelection.planner
  await session.setModel({
    slot: 'primary',
    route: planner.route,
    model: planner.model,
    thinking: planner.defaultThinking,
  })
  return { session, fusionSelection: staged.resolvedSelection }
}

/** Applies fresh-session permission memory without overwriting the planner fusion session_start installed. */
export async function inheritCreatedSession(
  app: TuiApp,
  created: CreatedTuiSession,
  locale: string,
): Promise<InheritedFreshSession> {
  if (!created.fusionSelection)
    return inheritFreshSession(created.session, app.composerSelectionPath, undefined, locale)
  return inheritFreshSession(created.session, app.composerSelectionPath, undefined, locale, {
    preserveModel: true,
  })
}
