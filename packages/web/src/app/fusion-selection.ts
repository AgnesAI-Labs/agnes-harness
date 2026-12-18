import {
  type ProfileServiceCallResult,
  type RuntimeAdminSnapshot,
  type ThinkingLevel,
  validateMethod,
} from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import type { KnownSessionModel } from '@agnes/web-conversation/presentation'
import { fusionText } from '../fusion-locale.js'
import type { ModelPickerOption } from '../model-picker/types.js'

import { frontendBackendIdentity, selectedRemoteOrigin } from '../remote-frontend.js'

export const WEB_FUSION_MEMORY_KEY = 'agnes-web-fusion-selection'
export const FUSION_BUNDLE = '@agnes/fusion-x#fusion-x'
export const FUSION_PRESET = 'fusion-x'

const PERMISSION_PRESETS = new Set(['read-only', 'workspace-write', 'full-access'])

export type FusionChoices = {
  planner?: string
  worker?: string
  plannerThinking?: string
  workerThinking?: string
}
export type FusionMemory = { active: boolean; choices: FusionChoices }
export type FusionModel = { selector: string; canonicalId: string }
type Target = FusionModel & {
  route: string
  model: string
  defaultThinking: ThinkingLevel | null
  supportedThinking?: readonly ThinkingLevel[]
}
export type FusionPair = {
  planner: Target
  worker: Target
  mode: { planner: 'manual' | 'auto'; worker: 'manual' | 'auto' }
}
export type FusionPreview = {
  models: FusionModel[]
  distinctCanonicalCount?: number
  selection?: FusionPair
}

type SelectionRequest =
  | { service: 'fusion.previewSelection'; input: FusionChoices }
  | {
      service: 'fusion.stageSelection'
      input:
        | (FusionChoices & { sessionKey: string; activateNow?: boolean })
        | { sessionKey: string; clear: true }
      operationId: string
    }

async function postSelection(
  body: SelectionRequest,
  signal?: AbortSignal,
): Promise<ProfileServiceCallResult> {
  const response = await fetch('/api/fusion/selection', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
  const result: unknown = response.ok ? await response.json() : undefined
  if (!response.ok || !validateMethod('_agnes/v1/extension.callScoped', 'result', result).ok)
    throw new Error(
      body.service === 'fusion.previewSelection' ? fusionText().previewFailed : fusionText().stageFailed,
    )
  return result as ProfileServiceCallResult
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isModel(value: unknown): value is FusionModel {
  return (
    isObject(value) &&
    typeof value.selector === 'string' &&
    !!value.selector &&
    typeof value.canonicalId === 'string' &&
    !!value.canonicalId
  )
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
}

function isTarget(value: unknown): value is Target {
  if (!isObject(value)) return false
  const { route, model, defaultThinking, supportedThinking } = value
  return (
    isModel(value) &&
    typeof route === 'string' &&
    !!route &&
    typeof model === 'string' &&
    !!model &&
    value.selector === `${route}/${model}` &&
    (defaultThinking === null || isThinkingLevel(defaultThinking)) &&
    (supportedThinking === undefined ||
      (Array.isArray(supportedThinking) && supportedThinking.every(isThinkingLevel)))
  )
}

function matchesThinkingChoice(requested: string | undefined, actual: ThinkingLevel | null): boolean {
  const value = requested?.trim().toLowerCase()
  if (!value || value === 'auto') return true
  if (value === 'default') return actual === null
  return actual === value
}

function selection(value: unknown, choices: FusionChoices): FusionPair | undefined {
  if (!isObject(value) || value.schemaVersion !== 1) return
  const { planner, worker, mode } = value
  if (!isTarget(planner) || !isTarget(worker) || planner.canonicalId === worker.canonicalId) return
  if (
    !isObject(mode) ||
    (mode.planner !== 'auto' && mode.planner !== 'manual') ||
    (mode.worker !== 'auto' && mode.worker !== 'manual')
  )
    return
  if (choices.planner && choices.planner !== 'auto' && planner.selector !== choices.planner) return
  if (choices.worker && choices.worker !== 'auto' && worker.selector !== choices.worker) return
  if (!matchesThinkingChoice(choices.plannerThinking, planner.defaultThinking)) return
  if (!matchesThinkingChoice(choices.workerThinking, worker.defaultThinking)) return
  return { planner, worker, mode: { planner: mode.planner, worker: mode.worker } }
}

export function withConfirmedPair(preview: FusionPreview | undefined, pair: FusionPair): FusionPreview {
  return preview
    ? { ...preview, selection: pair }
    : { models: [pair.planner, pair.worker], distinctCanonicalCount: 2, selection: pair }
}

export function plannerModel({ planner }: FusionPair): KnownSessionModel {
  return {
    route: planner.route,
    id: planner.model,
    settings: planner.defaultThinking ? { thinking: planner.defaultThinking } : {},
  }
}

export function parseFusionMemory(raw: unknown): FusionMemory | undefined {
  if (!isObject(raw) || typeof raw.active !== 'boolean') return undefined
  const choices: FusionChoices = {}
  if (isObject(raw.choices)) {
    const { planner, worker, plannerThinking, workerThinking } = raw.choices
    if (typeof planner === 'string' && planner.trim()) choices.planner = planner
    if (typeof worker === 'string' && worker.trim()) choices.worker = worker
    if (typeof plannerThinking === 'string' && plannerThinking.trim())
      choices.plannerThinking = plannerThinking
    if (typeof workerThinking === 'string' && workerThinking.trim()) choices.workerThinking = workerThinking
  }
  return { active: raw.active, choices }
}

export function hasCustomChoices(choices: FusionChoices): boolean {
  return Boolean(choices.planner || choices.worker || choices.plannerThinking || choices.workerThinking)
}

function fusionMemoryKey(): string {
  const remote = selectedRemoteOrigin()
  return remote ? `${WEB_FUSION_MEMORY_KEY}:${frontendBackendIdentity()}` : WEB_FUSION_MEMORY_KEY
}

export function readFusionMemory(persist: boolean): FusionMemory | undefined {
  if (!persist) return undefined
  try {
    const raw = globalThis.localStorage?.getItem(fusionMemoryKey())
    return raw ? parseFusionMemory(JSON.parse(raw) as unknown) : undefined
  } catch {
    return undefined
  }
}

export function writeFusionMemory(persist: boolean, memory: FusionMemory): void {
  if (!persist) return
  try {
    globalThis.localStorage?.setItem(fusionMemoryKey(), JSON.stringify(memory))
  } catch {
    // A private browser can refuse storage; keep the preference in memory for this page.
  }
}

export function isInsufficientFusionModels(
  preview: FusionPreview | undefined,
  runtimeCount: number,
  settled: boolean,
  loading: boolean,
): boolean {
  return Boolean(
    !loading &&
      settled &&
      !preview?.selection &&
      ((preview?.distinctCanonicalCount !== undefined && preview.distinctCanonicalCount < 2) ||
        runtimeCount < 2),
  )
}

export function fusionAvailableInCatalog(catalog: RuntimeAdminSnapshot | undefined): boolean {
  if (!catalog) return false
  return Boolean(
    catalog.presets?.some((preset) => preset.id === FUSION_PRESET) ||
      catalog.bundles?.some((bundle) => bundle.id === FUSION_BUNDLE),
  )
}

export type LockedPair = { planner: string; worker: string }

export type FusionView =
  | { kind: 'locked'; pair?: LockedPair; loading: boolean }
  | {
      kind: 'draft'
      live?: boolean
      active: boolean
      loading: boolean
      insufficientModels?: boolean
      choices: FusionChoices
      models: readonly FusionModel[]
      pair?: FusionPair
      toggle(): void | Promise<boolean>
      choose(role: 'planner' | 'worker', value: string): void | Promise<boolean>
      chooseThinking?(role: 'planner' | 'worker', value: string): void | Promise<boolean>
      retry(): void
    }

const UNSWITCHABLE_BUILTIN_PRESETS = new Set(['claw', 'minimal-rl'])

export function isSandboxCompatibleWithFusion(
  preset: string | null | undefined,
  catalog: RuntimeAdminSnapshot | undefined,
): boolean {
  if (!preset || preset === FUSION_PRESET) return true
  const policies = catalog?.security?.presetPolicies
  if (policies?.length) {
    const target = policies.find((entry) => entry.id === preset)
    const fusion =
      policies.find((entry) => entry.id === FUSION_PRESET) ??
      policies.find((entry) => entry.id === 'standard')
    if (target && fusion) {
      return (
        target.level === fusion.level &&
        target.required === fusion.required &&
        target.onUnavailable === fusion.onUnavailable
      )
    }
  }
  return !UNSWITCHABLE_BUILTIN_PRESETS.has(preset)
}

export function isCustomAgentPreset(
  preset: string | null | undefined,
  catalog: RuntimeAdminSnapshot | undefined,
): boolean {
  if (!preset || preset === FUSION_PRESET || PERMISSION_PRESETS.has(preset)) return false
  if (preset.startsWith('agent:') || preset.includes('#')) return true
  if (catalog?.presets?.length && !catalog.presets.some((entry) => entry.id === preset)) return true
  return false
}

export function resolveDefaultBasePreset(
  catalog: RuntimeAdminSnapshot | undefined,
  adminDefaultPreset?: string,
): string {
  const usable = (candidate: string | undefined): candidate is string =>
    Boolean(
      candidate &&
        candidate !== FUSION_PRESET &&
        !isCustomAgentPreset(candidate, catalog) &&
        isSandboxCompatibleWithFusion(candidate, catalog),
    )
  const extended = catalog as (RuntimeAdminSnapshot & { defaultPreset?: string }) | undefined
  if (usable(extended?.defaultPreset)) return extended.defaultPreset
  const flagged = extended?.presets?.find((entry) => entry.isDefault && usable(entry.id))?.id
  if (flagged) return flagged
  return usable(adminDefaultPreset) ? adminDefaultPreset : 'standard'
}

export function targetFromSelector(selector: string, defaultThinking: ThinkingLevel | null = null): Target {
  const slash = selector.indexOf('/')
  const route = slash > 0 ? selector.slice(0, slash) : selector
  const model = slash > 0 ? selector.slice(slash + 1) : selector
  return { selector, canonicalId: model, route, model, defaultThinking }
}

function rollbackThinking(target: Target, fallbackChoice: string | undefined): string | undefined {
  if (target.defaultThinking) return target.defaultThinking
  if (fallbackChoice?.trim().toLowerCase() === 'default' || (target.supportedThinking?.length ?? 0) > 0)
    return 'default'
  return undefined
}

export function pairRollbackChoices(pair: FusionPair | undefined, fallback: FusionChoices): FusionChoices {
  if (!pair) return fallback
  const plannerThinking = rollbackThinking(pair.planner, fallback.plannerThinking)
  const workerThinking = rollbackThinking(pair.worker, fallback.workerThinking)
  return {
    planner: pair.planner.selector,
    worker: pair.worker.selector,
    ...(plannerThinking ? { plannerThinking } : {}),
    ...(workerThinking ? { workerThinking } : {}),
  }
}

export function liveRollbackChoices(
  pair: FusionPair | undefined,
  choices: FusionChoices,
): FusionChoices | undefined {
  if (pair) return pairRollbackChoices(pair, choices)
  return hasCustomChoices(choices) ? { ...choices } : undefined
}

export function fallbackSingleModel(
  activePair: FusionPair | undefined,
  knownModel: { route: string; id: string } | undefined,
  runtimeModels: readonly { route: string; id: string }[],
): Pick<ModelPickerOption, 'route' | 'id'> | undefined {
  if (activePair) return { route: activePair.planner.route, id: activePair.planner.model }
  if (knownModel) return { route: knownModel.route, id: knownModel.id }
  const first = runtimeModels[0]
  return first ? { route: first.route, id: first.id } : undefined
}

export function applyRoleChoice(
  choices: FusionChoices,
  role: 'planner' | 'worker',
  value: string,
): { next: FusionChoices; fallbackThinkingKey?: 'plannerThinking' | 'workerThinking' } {
  const ownThinkingKey = role === 'planner' ? 'plannerThinking' : 'workerThinking'
  const otherRole = role === 'planner' ? 'worker' : 'planner'
  const otherThinkingKey = role === 'planner' ? 'workerThinking' : 'plannerThinking'
  const next: FusionChoices = { ...choices, [role]: value }
  delete next[ownThinkingKey]
  const fallbackThinkingKey =
    (!next[otherRole] || next[otherRole] === 'auto') && next[otherThinkingKey] ? otherThinkingKey : undefined
  return fallbackThinkingKey ? { next, fallbackThinkingKey } : { next }
}

export function applyThinkingChoice(
  choices: FusionChoices,
  role: 'planner' | 'worker',
  value: string,
): { next: FusionChoices; same: boolean } {
  const key = role === 'planner' ? 'plannerThinking' : 'workerThinking'
  const trimmed = value.trim()
  const nextValue = !trimmed || trimmed.toLowerCase() === 'auto' ? undefined : trimmed
  const next: FusionChoices = { ...choices }
  if (nextValue === undefined) delete next[key]
  else next[key] = nextValue
  return { next, same: choices[key] === nextValue }
}

export async function ensureRuntimeCatalog(
  context: { runtimeCatalog?: RuntimeAdminSnapshot | undefined; renderControls(): void },
  load: () => Promise<RuntimeAdminSnapshot>,
): Promise<void> {
  const runtime = await load().catch(() => undefined)
  if (!runtime) return
  context.runtimeCatalog = runtime
  context.renderControls()
}

export function hasExplicitNewDraftUrlParams(): boolean {
  const search = globalThis.location?.search
  if (!search) return false
  const params = new URLSearchParams(search)
  return params.get('new') === '1' && (params.has('loop') || params.has('preset') || params.has('bundle'))
}

export function canAutoRestoreDraft(context: {
  draftingNew: boolean
  draftPreset: string | undefined
  draftBundles: readonly string[]
  draftLoopEdited?: boolean
  draftSessionRequest?: (() => Record<string, unknown> | undefined) | undefined
}): boolean {
  if (!context.draftingNew) return false
  if (context.draftPreset !== undefined || context.draftBundles.length > 0) return false
  if (context.draftLoopEdited) return false
  if (hasExplicitNewDraftUrlParams()) return false
  const request = context.draftSessionRequest?.()
  return !(request && 'agent' in request)
}

export async function readLockedFusionPair(
  session: Session,
): Promise<{ planner: string; worker: string } | undefined> {
  const snapshot = await session.capabilities().catch(() => undefined)
  const [planner, worker] = snapshot?.childModels ?? []
  if (
    snapshot?.preset === FUSION_PRESET &&
    snapshot.childModels.length === 2 &&
    planner?.enabled &&
    worker?.enabled
  )
    return { planner: planner.id, worker: worker.id }
  return undefined
}

export function updateSessionRowPreset<T extends { sessionId: string; preset?: string | null }>(
  context: { sessionRows: T[] },
  sessionId: string,
  preset: string,
): void {
  const index = context.sessionRows.findIndex((row) => row.sessionId === sessionId)
  if (index < 0 || context.sessionRows[index]?.preset === preset) return
  context.sessionRows = context.sessionRows.map((entry, i) => (i === index ? { ...entry, preset } : entry))
}

export function isTurnBusy(context: { projection?: { opState?: unknown } | undefined }): boolean {
  return context.projection?.opState !== null && context.projection?.opState !== undefined
}

export function canSwitchLiveSession(
  context: {
    draftingNew: boolean
    readOnly?: unknown
    connected: boolean
    configured: boolean
    runtimeModels: readonly unknown[]
    runtimeCatalog: RuntimeAdminSnapshot | undefined
    sessionRows: readonly {
      sessionId: string
      parent?: string | undefined
      forkAt?: number | undefined
      preset?: string | null
    }[]
  },
  session: Session,
): boolean {
  if (context.draftingNew || context.readOnly) return false
  if (!context.connected || !context.configured || context.runtimeModels.length === 0) return false
  if (!fusionAvailableInCatalog(context.runtimeCatalog)) return false
  if (typeof session.setPreset !== 'function' || typeof session.setModel !== 'function') return false
  const row = context.sessionRows.find((entry) => entry.sessionId === session.id)
  if (row?.parent !== undefined && row.forkAt === undefined) return false
  return (
    !isCustomAgentPreset(row?.preset, context.runtimeCatalog) &&
    isSandboxCompatibleWithFusion(row?.preset, context.runtimeCatalog)
  )
}

export async function previewFusion(choices: FusionChoices, signal: AbortSignal): Promise<FusionPreview> {
  const { output } = await postSelection({ service: 'fusion.previewSelection', input: choices }, signal)
  if (!isObject(output) || !Array.isArray(output.models) || !output.models.every(isModel))
    throw new Error(fusionText().previewFailed)
  const distinctCanonicalCount =
    typeof output.distinctCanonicalCount === 'number' ? output.distinctCanonicalCount : undefined
  const pair =
    output.eligible === true &&
    distinctCanonicalCount !== undefined &&
    distinctCanonicalCount >= 2 &&
    selection(output.resolvedSelection, choices)
  return {
    models: output.models,
    ...(distinctCanonicalCount !== undefined ? { distinctCanonicalCount } : {}),
    ...(pair ? { selection: pair } : {}),
  }
}

/** The effect receipt, not the earlier preview, is the authority for the first primary model. */
export async function stageFusion(
  sessionKey: string,
  choices: FusionChoices,
  options?: { activateNow?: boolean },
): Promise<FusionPair> {
  const operationId = crypto.randomUUID()
  const receipt = await postSelection({
    service: 'fusion.stageSelection',
    operationId,
    input: { sessionKey, ...choices, ...(options?.activateNow ? { activateNow: true } : {}) },
  })
  const { output } = receipt
  const pair =
    'state' in receipt &&
    receipt.state === 'completed' &&
    receipt.operationId === operationId &&
    isObject(output) &&
    output.staged === true &&
    selection(output.resolvedSelection, choices)
  if (!pair) throw new Error(fusionText().stageFailed)
  return pair
}

export async function clearFusion(sessionKey: string): Promise<void> {
  const operationId = crypto.randomUUID()
  const receipt = await postSelection({
    service: 'fusion.stageSelection',
    operationId,
    input: { sessionKey, clear: true },
  })
  const { output } = receipt
  const cleared =
    'state' in receipt &&
    receipt.state === 'completed' &&
    receipt.operationId === operationId &&
    isObject(output) &&
    output.staged === false &&
    output.cleared === true
  if (!cleared) throw new Error(fusionText().stageFailed)
}

export async function activateFusionOnLiveSession(
  session: Session,
  choices: FusionChoices,
  stillCurrent: () => boolean,
  onPresetCommitted: (pair: FusionPair) => void,
): Promise<{ pair: FusionPair; effectiveFromSeq: number } | undefined> {
  let presetSwitched = false
  let stagedPair: FusionPair | undefined
  try {
    const pair = await stageFusion(session.id, choices, { activateNow: true })
    stagedPair = pair
    if (!stillCurrent()) return undefined
    try {
      await session.setPreset(FUSION_PRESET)
      presetSwitched = true
    } catch (error) {
      void clearFusion(session.id).catch(() => undefined)
      throw error
    }
    if (!stillCurrent()) return undefined
    const applied = await session.setModel({
      slot: 'primary',
      route: pair.planner.route,
      model: pair.planner.model,
      thinking: pair.planner.defaultThinking,
    })
    if (!stillCurrent()) return undefined
    return { pair, effectiveFromSeq: applied.effectiveFromSeq }
  } catch (error) {
    if (presetSwitched && stagedPair && stillCurrent()) onPresetCommitted(stagedPair)
    throw error
  }
}

export async function updateFusionOnLiveSession(
  session: Session,
  nextChoices: FusionChoices,
  fallbackKey: 'plannerThinking' | 'workerThinking' | undefined,
  rollbackChoices: FusionChoices | undefined,
  stillCurrent: () => boolean,
): Promise<{ pair: FusionPair; choices: FusionChoices; effectiveFromSeq: number } | undefined> {
  let effectiveChoices = nextChoices
  let pair: FusionPair
  try {
    pair = await stageFusion(session.id, effectiveChoices, { activateNow: true })
  } catch (error) {
    if (!fallbackKey || !effectiveChoices[fallbackKey]) throw error
    const retried = { ...effectiveChoices }
    delete retried[fallbackKey]
    effectiveChoices = retried
    pair = await stageFusion(session.id, effectiveChoices, { activateNow: true })
  }
  if (!stillCurrent()) return undefined
  let applied: Awaited<ReturnType<Session['setModel']>>
  try {
    applied = await session.setModel({
      slot: 'primary',
      route: pair.planner.route,
      model: pair.planner.model,
      thinking: pair.planner.defaultThinking,
    })
  } catch (error) {
    await (rollbackChoices
      ? stageFusion(session.id, rollbackChoices, { activateNow: true })
      : clearFusion(session.id)
    ).catch(() => undefined)
    throw error
  }
  if (!stillCurrent()) return undefined
  return { pair, choices: effectiveChoices, effectiveFromSeq: applied.effectiveFromSeq }
}

export type PendingForkStage = {
  readonly id: string
  readonly choices: FusionChoices
  readonly staged: Promise<FusionPair>
}

export function stageForkedFusion(
  childId: string,
  pair: FusionPair,
  choices: FusionChoices,
): PendingForkStage {
  const staged = stageFusion(childId, pairRollbackChoices(pair, choices), { activateNow: true })
  staged.catch(() => undefined)
  return { id: childId, choices: { ...choices }, staged }
}

export async function applyForkedFusionStage(
  session: Session,
  pending: PendingForkStage,
  stillCurrent: () => boolean,
): Promise<{ pair: FusionPair; choices: FusionChoices; effectiveFromSeq: number } | undefined> {
  const pair = await pending.staged
  if (!stillCurrent()) return undefined
  const applied = await session.setModel({
    slot: 'primary',
    route: pair.planner.route,
    model: pair.planner.model,
    thinking: pair.planner.defaultThinking,
  })
  if (!stillCurrent()) return undefined
  return { pair, choices: pending.choices, effectiveFromSeq: applied.effectiveFromSeq }
}

export function settleForkedFusionStage(
  session: Session,
  pending: PendingForkStage,
  stillCurrent: () => boolean,
  onApplied: (pair: FusionPair, choices: FusionChoices, effectiveFromSeq: number) => void,
  onFailed: () => void,
): void {
  void applyForkedFusionStage(session, pending, stillCurrent).then(
    (applied) => {
      if (applied) onApplied(applied.pair, applied.choices, applied.effectiveFromSeq)
    },
    () => {
      if (stillCurrent()) onFailed()
    },
  )
}

export async function leaveFusionOnLiveSession(
  session: Session,
  targetPreset: string,
  option: Pick<ModelPickerOption, 'route' | 'id'>,
  rollback: FusionChoices,
  stillCurrent: () => boolean,
  onPresetCommitted: () => void,
): Promise<{ effectiveFromSeq: number } | undefined> {
  let presetSwitched = false
  try {
    await session.setPreset(targetPreset)
    presetSwitched = true
    await clearFusion(session.id).catch(() => undefined)
    if (!stillCurrent()) return undefined
    let applied: Awaited<ReturnType<Session['setModel']>>
    try {
      applied = await session.setModel({ slot: 'primary', route: option.route, model: option.id })
    } catch (error) {
      const rolledBack = await session.setPreset(FUSION_PRESET).then(
        () => true,
        () => false,
      )
      if (rolledBack) {
        presetSwitched = false
        await stageFusion(session.id, rollback, { activateNow: true }).catch(() => undefined)
      }
      throw error
    }
    if (!stillCurrent()) return undefined
    return { effectiveFromSeq: applied.effectiveFromSeq }
  } catch (error) {
    if (presetSwitched && stillCurrent()) onPresetCommitted()
    throw error
  }
}

export async function readLiveFusionHydration(
  session: Session,
  knownThinking: ThinkingLevel | undefined,
  signal: AbortSignal,
): Promise<{ choices?: FusionChoices; fallbackPair?: FusionPair; preview?: FusionPreview }> {
  const snapshot = await session.capabilities().catch(() => undefined)
  if (signal.aborted) return {}
  const [planner, worker] = snapshot?.childModels ?? []
  if (
    snapshot?.preset === FUSION_PRESET &&
    snapshot.childModels.length === 2 &&
    planner?.enabled &&
    worker?.enabled
  ) {
    const pinned: FusionChoices = {
      planner: planner.id,
      worker: worker.id,
      ...(knownThinking ? { plannerThinking: knownThinking } : {}),
    }
    const fallbackPair: FusionPair = {
      planner: targetFromSelector(planner.id, knownThinking ?? null),
      worker: targetFromSelector(worker.id),
      mode: { planner: 'manual', worker: 'manual' },
    }
    let choices = pinned
    let preview = await previewFusion(pinned, signal).catch(() => undefined)
    if (signal.aborted) return {}
    if (!preview?.selection && pinned.plannerThinking) {
      const withoutThinking: FusionChoices = { planner: planner.id, worker: worker.id }
      preview = await previewFusion(withoutThinking, signal).catch(() => undefined)
      if (signal.aborted) return {}
      if (preview?.selection) choices = withoutThinking
    }
    return { choices, fallbackPair, ...(preview ? { preview } : {}) }
  }
  const preview = await previewFusion({}, signal).catch(() => undefined)
  return preview ? { preview } : {}
}
