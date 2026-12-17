import { type ProfileServiceCallResult, type ThinkingLevel, validateMethod } from '@agnes/protocol'
import type { KnownSessionModel } from '@agnes/web-conversation/presentation'
import { fusionText } from '../fusion-locale.js'

export const FUSION_BUNDLE = '@agnes/fusion-x#fusion-x'
export const FUSION_PRESET = 'fusion-x'

export type FusionChoices = {
  planner?: string
  worker?: string
  plannerThinking?: string
  workerThinking?: string
}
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
  | { service: 'fusion.stageSelection'; input: FusionChoices & { sessionKey: string }; operationId: string }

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

export function plannerModel({ planner }: FusionPair): KnownSessionModel {
  return {
    route: planner.route,
    id: planner.model,
    settings: planner.defaultThinking ? { thinking: planner.defaultThinking } : {},
  }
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
export async function stageFusion(sessionKey: string, choices: FusionChoices): Promise<FusionPair> {
  const operationId = crypto.randomUUID()
  const receipt = await postSelection({
    service: 'fusion.stageSelection',
    operationId,
    input: { sessionKey, ...choices },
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
