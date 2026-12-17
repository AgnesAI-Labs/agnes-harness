import { createHash } from 'node:crypto'
import type {
  AvailableSessionModel,
  OwnedStore,
  ServiceCapability,
  ServiceContext,
} from '@agnes/plugin-runtime'
import type { JsonValue, ThinkingLevel } from '@agnes/protocol'
import { previewSelection } from './selector.js'
import type {
  ConsumeStagedSelectionFn,
  FusionConfig,
  FusionPlugin,
  FusionPreview,
  FusionRoleTarget,
  FusionSelection,
} from './types.js'

const PREVIEW_MAX_RESULT_BYTES = 32768
const STAGED_TTL_MS = 24 * 60 * 60 * 1000
const MAX_STAGED_KEYS = 128
const STAGE_PREFIX = 'fusion-stage:'
const MODELS_TRUNCATED_WARNING = 'models_truncated_to_fit_32768_byte_service_result'
const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const previewCapability = {
  name: 'fusion.previewSelection',
  scope: 'profile',
  kind: 'query',
  timeoutMs: 5000,
  maxResultBytes: PREVIEW_MAX_RESULT_BYTES,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      planner: { type: 'string' },
      worker: { type: 'string' },
      plannerThinking: { type: 'string' },
      workerThinking: { type: 'string' },
    },
  },
  outputSchema: { type: 'object' },
} satisfies ServiceCapability

const stageCapability = {
  name: 'fusion.stageSelection',
  scope: 'profile',
  kind: 'effect',
  timeoutMs: 5000,
  maxResultBytes: 8192,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['sessionKey'],
    properties: {
      sessionKey: { type: 'string', minLength: 1 },
      planner: { type: 'string' },
      worker: { type: 'string' },
      plannerThinking: { type: 'string' },
      workerThinking: { type: 'string' },
      activateNow: { type: 'boolean' },
      clear: { type: 'boolean' },
    },
  },
  outputSchema: { type: 'object' },
  effectPolicy: {
    isDestructive: false,
    isOpenWorld: false,
    replay: 'idempotent',
    requiresApproval: 'never',
    approvalScopes: [],
  },
} satisfies ServiceCapability

type SelectionInput = {
  planner?: string
  worker?: string
  plannerThinking?: string
  workerThinking?: string
}
type SelectionInputKey = keyof SelectionInput
type StageInput = SelectionInput & {
  sessionKey: string
  activateNow?: boolean
  clear?: boolean
}
type StagedSelectionRecord = {
  schemaVersion: 1
  sessionKey: string
  selection: FusionSelection
  createdAt: number
  expiresAt: number
  operationId: string
}

function objectInput(input: JsonValue): Record<string, JsonValue> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('service input must be an object')
  return input
}

function optionalString(record: Record<string, JsonValue>, key: SelectionInputKey): string | undefined {
  const value = record[key]
  if (value !== undefined && typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value
}

function optionalBoolean(
  record: Record<string, JsonValue>,
  key: 'activateNow' | 'clear',
): boolean | undefined {
  const value = record[key]
  if (value !== undefined && typeof value !== 'boolean') throw new Error(`${key} must be a boolean`)
  return value
}

function selectionInput(input: JsonValue): SelectionInput {
  const record = objectInput(input)
  const planner = optionalString(record, 'planner')
  const worker = optionalString(record, 'worker')
  const plannerThinking = optionalString(record, 'plannerThinking')
  const workerThinking = optionalString(record, 'workerThinking')
  return {
    ...(planner === undefined ? {} : { planner }),
    ...(worker === undefined ? {} : { worker }),
    ...(plannerThinking === undefined ? {} : { plannerThinking }),
    ...(workerThinking === undefined ? {} : { workerThinking }),
  }
}

function stageInput(input: JsonValue): StageInput {
  const record = objectInput(input)
  const sessionKey = record.sessionKey
  if (typeof sessionKey !== 'string' || sessionKey.length === 0)
    throw new Error('sessionKey must be a nonempty string')
  const activateNow = optionalBoolean(record, 'activateNow')
  const clear = optionalBoolean(record, 'clear')
  return {
    ...selectionInput(input),
    sessionKey,
    ...(activateNow === undefined ? {} : { activateNow }),
    ...(clear === undefined ? {} : { clear }),
  }
}

function catalog(ctx: ServiceContext): readonly AvailableSessionModel[] {
  if (!ctx.sessionModel) throw new Error('session model catalog is unavailable')
  return ctx.sessionModel.catalog()
}

function resolveSelection(input: SelectionInput, ctx: ServiceContext, config: FusionConfig): FusionSelection {
  const preview = previewSelection(catalog(ctx), input, config)
  if (!preview.resolvedSelection) throw new Error(preview.error ?? 'fusion selection is unavailable')
  return preview.resolvedSelection
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function clipError(text: string): string {
  return Array.from(text).slice(0, 512).join('')
}

function withTruncationWarning(preview: FusionPreview): FusionPreview {
  if (!preview.rationale) {
    const detail = 'model list truncated to fit the 32768-byte service result'
    return {
      ...preview,
      error: preview.error ? `${clipError(preview.error)}; ${detail}` : detail,
    }
  }
  const rationale = {
    ...preview.rationale,
    warnings: [...new Set([...preview.rationale.warnings, MODELS_TRUNCATED_WARNING])],
  }
  return {
    ...preview,
    resolvedSelection: preview.resolvedSelection ? { ...preview.resolvedSelection, rationale } : null,
    rationale,
  }
}

function fitPreviewResult(preview: FusionPreview): FusionPreview {
  const normalized = preview.error ? { ...preview, error: clipError(preview.error) } : preview
  if (jsonBytes(normalized) <= PREVIEW_MAX_RESULT_BYTES) return normalized
  const noticed = withTruncationWarning(normalized)
  const build = (count: number): FusionPreview => ({ ...noticed, models: noticed.models.slice(0, count) })
  if (jsonBytes(build(0)) > PREVIEW_MAX_RESULT_BYTES) {
    throw new Error('fusion preview exceeds the 32768-byte service result even without the model list')
  }
  let low = 0
  let high = noticed.models.length
  let best = 0
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (jsonBytes(build(middle)) <= PREVIEW_MAX_RESULT_BYTES) {
      best = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return build(best)
}

function stageKey(sessionKey: string): string {
  return `${STAGE_PREFIX}${createHash('sha256').update(sessionKey, 'utf8').digest('hex')}`
}

function isObjectValue(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isThinkingLevel(value: JsonValue | undefined): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
}

function validRoleTarget(value: JsonValue | undefined): value is FusionRoleTarget {
  if (!isObjectValue(value)) return false
  if (
    typeof value.route !== 'string' ||
    typeof value.model !== 'string' ||
    typeof value.selector !== 'string' ||
    typeof value.canonicalId !== 'string' ||
    typeof value.reasoning !== 'boolean' ||
    typeof value.costKnown !== 'boolean'
  ) {
    return false
  }
  if (!Array.isArray(value.input) || value.input.some((item) => item !== 'text' && item !== 'image'))
    return false
  if (
    !Array.isArray(value.supportedThinking) ||
    value.supportedThinking.some((item) => !isThinkingLevel(item))
  )
    return false
  if (value.defaultThinking !== null && !isThinkingLevel(value.defaultThinking)) return false
  if (value.compositeScore !== undefined && typeof value.compositeScore !== 'number') return false
  if (value.blendedCost !== undefined && typeof value.blendedCost !== 'number') return false
  return true
}

function validSelection(value: JsonValue | undefined): value is FusionSelection {
  if (!isObjectValue(value) || value.schemaVersion !== 1 || typeof value.snapshotId !== 'string') return false
  if (!isObjectValue(value.mode)) return false
  if (
    !['auto', 'manual'].includes(String(value.mode.planner)) ||
    !['auto', 'manual'].includes(String(value.mode.worker))
  ) {
    return false
  }
  if (!validRoleTarget(value.planner) || !validRoleTarget(value.worker)) return false
  if (!isObjectValue(value.rationale)) return false
  if (
    !['benchmark-priced', 'benchmark-tier-hint', 'heuristic-fallback', 'manual'].includes(
      String(value.rationale.strategy),
    )
  ) {
    return false
  }
  return (
    Array.isArray(value.rationale.warnings) &&
    value.rationale.warnings.every((item) => typeof item === 'string')
  )
}

function validStagedRecord(value: JsonValue | undefined): value is StagedSelectionRecord {
  if (!isObjectValue(value) || value.schemaVersion !== 1) return false
  return (
    typeof value.sessionKey === 'string' &&
    validSelection(value.selection) &&
    typeof value.createdAt === 'number' &&
    Number.isFinite(value.createdAt) &&
    typeof value.expiresAt === 'number' &&
    Number.isFinite(value.expiresAt) &&
    typeof value.operationId === 'string'
  )
}

function pruneStagedStore(store: OwnedStore, now: number, incomingKey?: string): void {
  const live: { key: string; createdAt: number }[] = []
  let cursor: string | undefined
  do {
    const page = store.scan({
      prefix: STAGE_PREFIX,
      limit: 256,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const row of page.rows) {
      if (isObjectValue(row.value) && typeof row.value.expiresAt === 'number' && row.value.expiresAt <= now) {
        store.delete(row.key)
      } else if (incomingKey !== undefined && row.key !== incomingKey) {
        const createdAt =
          isObjectValue(row.value) && typeof row.value.createdAt === 'number' ? row.value.createdAt : 0
        live.push({ key: row.key, createdAt })
      }
    }
    cursor = page.nextCursor
  } while (cursor !== undefined)
  if (incomingKey === undefined || live.length < MAX_STAGED_KEYS) return
  live.sort((left, right) => left.createdAt - right.createdAt || left.key.localeCompare(right.key))
  const excess = live.length - (MAX_STAGED_KEYS - 1)
  for (let i = 0; i < excess; i++) {
    const entry = live[i]
    if (entry) store.delete(entry.key)
  }
}

export function peekStagedSelection(sessionKey: string, store?: OwnedStore): FusionSelection | undefined {
  if (!store || !sessionKey) return undefined
  const raw = store.get(stageKey(sessionKey))
  if (raw === undefined || !validStagedRecord(raw) || raw.sessionKey !== sessionKey) return undefined
  return raw.expiresAt <= Date.now() ? undefined : raw.selection
}

function consumeStagedSelection(sessionKey: string, store?: OwnedStore): FusionSelection | undefined {
  if (!store) throw new Error('fusion staged-selection store is unavailable')
  if (!sessionKey) throw new Error('sessionKey must be a nonempty string')
  return store.transaction(() => {
    const now = Date.now()
    pruneStagedStore(store, now)
    const key = stageKey(sessionKey)
    const raw = store.get(key)
    if (raw === undefined) return undefined
    if (!validStagedRecord(raw)) throw new Error('fusion staged selection is corrupt')
    if (raw.sessionKey !== sessionKey) throw new Error('fusion staged selection session binding mismatch')
    store.delete(key)
    if (raw.expiresAt <= now) return undefined
    return raw.selection
  })
}

/** Registers the two profile services and returns the session-start staged-selection consumer. */
export function registerServices(plugin: FusionPlugin, config: FusionConfig): ConsumeStagedSelectionFn {
  plugin.services.register({
    ...previewCapability,
    async handler(input, ctx) {
      const preview = previewSelection(catalog(ctx), selectionInput(input), config)
      return fitPreviewResult(preview)
    },
  })
  plugin.services.register({
    ...stageCapability,
    async prepare(input, ctx) {
      const staged = stageInput(input)
      if (staged.clear === true) {
        return {
          input,
          presentation: {
            action: 'Clear Fusion model selection',
            sessionKey: staged.sessionKey,
          },
        }
      }
      const selection = resolveSelection(staged, ctx, config)
      return {
        input,
        presentation: {
          action: 'Stage Fusion model selection',
          sessionKey: staged.sessionKey,
          planner: selection.planner.selector,
          worker: selection.worker.selector,
        },
      }
    },
    async handler(input, ctx) {
      const staged = stageInput(input)
      if (!ctx.admission?.operationId) throw new Error('fusion stage operation id is unavailable')
      const store = ctx.store
      if (!store) throw new Error('fusion staged-selection store is unavailable')
      const key = stageKey(staged.sessionKey)
      if (staged.clear === true) {
        store.transaction(() => {
          pruneStagedStore(store, Date.now())
          store.delete(key)
        })
        return { staged: false, cleared: true }
      }
      const selection = resolveSelection(staged, ctx, config)
      const now = Date.now()
      const record: StagedSelectionRecord = {
        schemaVersion: 1,
        sessionKey: staged.sessionKey,
        selection,
        createdAt: now,
        expiresAt: now + STAGED_TTL_MS,
        operationId: ctx.admission.operationId,
      }
      store.transaction(() => {
        pruneStagedStore(store, now, key)
        store.set(key, record)
      })
      return { staged: true, resolvedSelection: selection }
    },
  })
  return consumeStagedSelection
}
