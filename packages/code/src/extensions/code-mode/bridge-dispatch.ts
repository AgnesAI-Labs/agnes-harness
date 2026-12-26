import { TOOL_PATH_REFERENCES, type ToolContext } from '@agnes/extension-api'
import { type BridgeRequest, validateAgainst } from '@agnes/protocol'
import { ArtifactRef, PlanItems } from '@agnes/protocol/gen/session-v1'
import { toBridgeError } from './bridge-errors.js'

/** How a nested tool call ended, as the `nested calls:` line reports it. */
export type NestedCallStatus = 'ok' | 'error' | 'pending'

/** A failed call whose bridge code is 1006 is waiting for approval, not failed. */
const failedStatus = (error: unknown): NestedCallStatus =>
  toBridgeError(error).code === 1006 ? 'pending' : 'error'

const PAGE_NOTE_KEYS = ['total_bytes', 'offset', 'length', 'next_cursor', 'artifact_uri'] as const
const PAGE_NOTE_KEY_SET: ReadonlySet<string> = new Set(PAGE_NOTE_KEYS)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isSourceObservation(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.captureComplete === 'boolean' &&
    typeof value.viewComplete === 'boolean' &&
    (value.version === undefined || typeof value.version === 'string') &&
    Object.keys(value).every(
      (key) => key === 'captureComplete' || key === 'viewComplete' || key === 'version',
    )
  )
}

function isTruncationNote(value: unknown): boolean {
  return isRecord(value) && isNonNegativeInt(value.totalBytes)
}

function isPageNote(fields: Record<string, unknown>): boolean {
  return (
    isNonNegativeInt(fields.total_bytes) &&
    isNonNegativeInt(fields.offset) &&
    isNonNegativeInt(fields.length) &&
    (fields.next_cursor === null || isNonNegativeInt(fields.next_cursor)) &&
    typeof fields.artifact_uri === 'string' &&
    fields.artifact_uri.startsWith('artifact://')
  )
}

function isSideNote(structured: unknown): boolean {
  if (!isRecord(structured)) return false
  if (structured.schema === TOOL_PATH_REFERENCES) return true
  const keys = Object.keys(structured)
  if (keys.length === 0) return false
  const hasAnyPageKey = PAGE_NOTE_KEYS.some((key) => Object.hasOwn(structured, key))
  if (hasAnyPageKey && !isPageNote(structured)) return false
  for (const key of keys) {
    if (key === 'sourceObservation') {
      if (!isSourceObservation(structured.sourceObservation)) return false
    } else if (key === 'pagedSource') {
      if (structured.pagedSource !== true) return false
    } else if (key === 'truncation') {
      if (!isTruncationNote(structured.truncation)) return false
    } else if (!PAGE_NOTE_KEY_SET.has(key)) {
      return false
    }
  }
  return true
}

function invalid(): never {
  throw Object.assign(new Error('invalid bridge parameters'), { bridgeCode: -32602 })
}
function object(value: unknown, allowed: string[], required: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const p = value as Record<string, unknown>
  if (Object.keys(p).some((key) => !allowed.includes(key)) || required.some((key) => !Object.hasOwn(p, key)))
    return invalid()
  return p
}
const string = (value: unknown): string => (typeof value === 'string' ? value : invalid())
function options(value: unknown, kind: 'fork' | 'spawn' | 'collect') {
  const opts = object(
    value,
    kind === 'spawn' ? ['model', 'isolation', 'budget'] : kind === 'fork' ? ['model'] : ['wait'],
  )
  if (opts.model !== undefined) string(opts.model)
  if (opts.isolation !== undefined && opts.isolation !== 'worktree' && opts.isolation !== 'shared') invalid()
  if (
    opts.budget !== undefined &&
    (typeof opts.budget !== 'number' || !Number.isFinite(opts.budget) || opts.budget < 0)
  )
    invalid()
  if (opts.wait !== undefined && typeof opts.wait !== 'boolean') invalid()
  return { ...opts } as { model?: string; isolation?: 'worktree' | 'shared'; budget?: number; wait?: boolean }
}

/** Validation finishes before the returned closure may perform any operation. */
export function bridgeDispatch(
  ctx: ToolContext,
  request: BridgeRequest,
  /**
   * Told once per nested tool call how it ended: `pending` when its failure maps to bridge code 1006
   * (waiting for approval), otherwise `error` for a thrown invoke or an error result.
   */
  record: (name: string, status: NestedCallStatus) => void = () => {},
): () => Promise<unknown> {
  switch (request.method) {
    case 'bridge.tools.invoke': {
      const { name, args } = request.params
      if (name === 'run_code')
        throw Object.assign(new Error('recursive code calls are unavailable'), { bridgeCode: 1003 })
      // Keep the invocation port of this particular parent attempt, including its request binding.
      const invoke = ctx.tools.invoke.bind(ctx.tools)
      const input = structuredClone(args)
      return async () => {
        let result: Awaited<ReturnType<ToolContext['tools']['invoke']>>
        try {
          result = await invoke(name, input, { signal: ctx.signal })
        } catch (error) {
          record(name, failedStatus(error))
          throw error
        }
        if (result.isError) {
          const details = result.details
          const code =
            details && typeof details === 'object' && !Array.isArray(details) ? details.code : undefined
          if (typeof code === 'string' || result.structured === undefined) {
            const error = Object.assign(
              new Error('tool execution failed'),
              typeof code === 'string' ? { code } : {},
            )
            record(name, failedStatus(error))
            throw error
          }
        }
        record(name, result.isError ? 'error' : 'ok')
        // details is UI-only; structured is the public machine-readable half when present.
        const structured = result.structured
        const hasText = result.content.some((b) => b.type === 'text')
        if (structured !== undefined && (!hasText || !isSideNote(structured))) return structured
        return result.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
      }
    }
    case 'bridge.subagent.spawn': {
      const p = object(request.params, ['task', 'opts'], ['task']),
        task = string(p.task)
      const opts = p.opts === undefined ? undefined : options(p.opts, 'spawn')
      return () => ctx.subagent.spawn(task, opts)
    }
    case 'bridge.subagent.fork': {
      const p = object(request.params, ['question', 'opts'], ['question']),
        question = string(p.question)
      const opts = p.opts === undefined ? undefined : options(p.opts, 'fork')
      return () => ctx.subagent.fork(question, opts)
    }
    case 'bridge.subagent.collect': {
      const p = object(request.params, ['childKey', 'opts'], ['childKey']),
        key = string(p.childKey)
      const opts = p.opts === undefined ? undefined : options(p.opts, 'collect')
      return () => ctx.subagent.collect(key, opts)
    }
    case 'bridge.artifacts.put': {
      const p = object(request.params, ['bytes', 'meta'], ['bytes'])
      if (
        !Array.isArray(p.bytes) ||
        !p.bytes.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 255)
      )
        invalid()
      const bytes = Uint8Array.from(p.bytes as number[])
      const meta = p.meta === undefined ? undefined : object(p.meta, ['mime', 'name'])
      if (meta?.mime !== undefined) string(meta.mime)
      if (meta?.name !== undefined) string(meta.name)
      const rebuilt =
        meta === undefined
          ? undefined
          : {
              ...(meta.mime === undefined ? {} : { mime: meta.mime as string }),
              ...(meta.name === undefined ? {} : { name: meta.name as string }),
            }
      return () => ctx.artifacts.put(bytes, rebuilt)
    }
    case 'bridge.artifacts.get': {
      const p = object(request.params, ['ref'], ['ref'])
      const check = validateAgainst<ArtifactRef>(ArtifactRef, p.ref)
      if (!check.ok) return invalid()
      const ref = { ...check.value }
      return async () => Array.from(await ctx.artifacts.get(ref))
    }
    case 'bridge.plan.set': {
      const p = object(request.params, ['items'], ['items'])
      const check = validateAgainst<PlanItems>(PlanItems, p)
      if (!check.ok || !check.value) return invalid()
      const items = check.value.items.map((item) => ({ ...item }))
      return async () => ({ seq: await ctx.plan.set(items) })
    }
    case 'bridge.log': {
      const p = object(request.params, ['level', 'message'], ['level', 'message'])
      if (!['debug', 'info', 'warn', 'error'].includes(string(p.level))) return invalid()
      const level = p.level as 'debug' | 'info' | 'warn' | 'error',
        message = string(p.message)
      return async () => {
        ctx.log[level](message)
        return null
      }
    }
  }
}
