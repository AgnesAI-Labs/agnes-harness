import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { CommandReceipt, ToolContext, ToolResult, ToolRuntime } from '@agnes/extension-api'
import { type ExecutionDomain, inspectJsonData } from '@agnes/protocol'
import { attestedRejection } from './effect-scope.js'
import type { ExecuteAttempt } from './execute-permits.js'
import { boundTyped, finalRetention, type RetentionAttempt, retentionOf } from './result-retention.js'

/** Bounded diagnostic data; only platform-owned ports can attest no effect. */
export type RejectedBeforeEffectError = Readonly<{
  code: string
  message: string
  path?: string
  expected?: string
  issues?: Array<{ path: string; expected: string }>
}>

export { hostPortRequest } from './effect-scope.js'

export type HostDispatchObservation =
  | Readonly<{ phase: 'responded'; result: ToolResult }>
  | Readonly<{ phase: 'rejected_before_effect'; error: RejectedBeforeEffectError }>
  | Readonly<{ phase: 'not_sent'; error: unknown }>
  | Readonly<{ phase: 'may_have_sent'; error: unknown }>

export type HostToolDispatchInput = Readonly<{
  name: string
  args: unknown
  context: ToolContext
  attempt: ExecuteAttempt
  /** The one-shot, permit-bound invocation the Host port observes. */
  invoke: () => Promise<ToolResult>
}>

/**
 * Host-private dispatch attestation. Returning `unknown` is intentional: Core validates the
 * observation at the trust boundary instead of trusting a structurally compatible object.
 */
export type HostToolDispatchPort = Readonly<{
  dispatch(input: HostToolDispatchInput): Promise<unknown>
  /**
   * Optional platform validation for either execution domain, before runtime or author code.
   * Return undefined to dispatch, or diagnostic data only when the adapter proves rejection
   * before ANY observable effect. Throws and invalid diagnostics remain uncertain. This is
   * Host-owned authority, never a plugin error-code classifier or a ToolContext capability.
   */
  preflight?(input: Omit<HostToolDispatchInput, 'invoke'>): Promise<unknown>
}>

type DispatchInput = Omit<HostToolDispatchInput, 'invoke'> &
  Readonly<{
    executionDomain: ExecutionDomain
    invoke: () => Promise<ToolResult>
    hostPort?: HostToolDispatchPort
    runtime?: ToolRuntime
    concurrencySafe?: boolean
  }>

export type ProcessReceipt = CommandReceipt

type ReceiptInput = { exitCode?: unknown; signal?: unknown; timedOut?: unknown; providerExecuted?: unknown }
const RECEIPT_KEYS = ['exitCode', 'signal', 'timedOut', 'providerExecuted']

function readReceipt(input: ReceiptInput): ProcessReceipt | undefined {
  if (!RECEIPT_KEYS.some((key) => Object.hasOwn(input, key))) return {}
  const { exitCode, signal, timedOut, providerExecuted } = input
  if (
    providerExecuted !== true ||
    typeof timedOut !== 'boolean' ||
    !(
      exitCode === null ||
      (typeof exitCode === 'number' && Number.isSafeInteger(exitCode) && exitCode >= 0)
    ) ||
    !(signal === null || (typeof signal === 'string' && /^SIG[A-Z0-9]{1,29}$/.test(signal)))
  )
    return undefined
  return { exitCode, signal, timedOut, providerExecuted }
}

/** A legacy result has no receipt. Malformed partial receipts must not become legacy results during replay. */
export function processReceipt(input: ReceiptInput): ProcessReceipt {
  const receipt = readReceipt(input)
  if (!receipt) throw new CoreError('E_ENVELOPE', 'invalid process receipt')
  return receipt
}

export function validProcessReceipt(input: ReceiptInput): boolean {
  return readReceipt(input) !== undefined
}

const TOOL_RESULT_KEYS = new Set([
  'content',
  'isError',
  'details',
  'terminate',
  'structured',
  'deferred',
  ...RECEIPT_KEYS,
])
const ARTIFACT_REF_KEYS = new Set(['sha256', 'size', 'mime'])
const DEFERRED_KEYS = new Set(['jobId'])
const TOOL_TEXT_MAX_LENGTH = 1_048_576
const MIME_MAX_LENGTH = 128

/** Ceilings on one tool result that no preset can raise; `outputMaxBytes` bounds the text on top of them. */
export const TOOL_RESULT_LIMITS = Object.freeze({
  maxBlocks: 256,
  maxJsonBytes: 262_144,
  maxJsonDepth: 32,
  maxJsonNodes: 50_000,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key))
}

function isJsonValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  const valid = Array.isArray(value)
    ? value.every((item) => isJsonValue(item, seen))
    : (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
      Object.values(value as Record<string, unknown>).every((item) => isJsonValue(item, seen))
  seen.delete(value)
  return valid
}

function isArtifactRef(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ARTIFACT_REF_KEYS)) return false
  return (
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256) &&
    Number.isSafeInteger(value.size) &&
    (value.size as number) >= 0 &&
    typeof value.mime === 'string' &&
    value.mime.length <= MIME_MAX_LENGTH
  )
}

function isContentBlock(value: unknown): boolean {
  if (!isRecord(value) || typeof value.type !== 'string') return false
  switch (value.type) {
    case 'text':
      return (
        hasOnlyKeys(value, new Set(['type', 'text'])) &&
        typeof value.text === 'string' &&
        value.text.length <= TOOL_TEXT_MAX_LENGTH
      )
    case 'image':
      return (
        hasOnlyKeys(value, new Set(['type', 'ref', 'mime'])) &&
        isArtifactRef(value.ref) &&
        typeof value.mime === 'string' &&
        value.mime.length <= MIME_MAX_LENGTH
      )
    case 'ref':
      return (
        hasOnlyKeys(value, new Set(['type', 'ref', 'mime'])) &&
        isArtifactRef(value.ref) &&
        (value.mime === undefined || (typeof value.mime === 'string' && value.mime.length <= MIME_MAX_LENGTH))
      )
    default:
      return false
  }
}

/**
 * Encoded size of a JSON-ish value, or undefined once it is over the depth, node or byte ceiling. Container
 * width is checked while children are queued, so a huge array or object is never enumerated in full.
 */
function boundedJsonSize(root: unknown): number | undefined {
  const { maxJsonBytes, maxJsonDepth, maxJsonNodes } = TOOL_RESULT_LIMITS
  let bytes = 0
  let nodes = 0
  const stack: Array<[unknown, number]> = [[root, 1]]
  const push = (child: unknown, depth: number): boolean => {
    stack.push([child, depth])
    return nodes + stack.length <= maxJsonNodes
  }
  for (let item = stack.pop(); item; item = stack.pop()) {
    const [value, depth] = item
    if (++nodes > maxJsonNodes || depth > maxJsonDepth) return undefined
    if (typeof value === 'string') {
      if (value.length > maxJsonBytes) return undefined
      bytes += Buffer.byteLength(JSON.stringify(value), 'utf8')
    } else if (typeof value !== 'object' || value === null) bytes += String(value).length
    else if (Array.isArray(value)) {
      bytes += 2 + value.length
      for (let i = 0; i < value.length; i++) if (!push(value[i], depth + 1)) return undefined
    } else {
      bytes += 2
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue
        if (key.length > maxJsonBytes) return undefined
        bytes += Buffer.byteLength(JSON.stringify(key), 'utf8') + 2
        if (!push((value as Record<string, unknown>)[key], depth + 1)) return undefined
      }
    }
    if (bytes > maxJsonBytes) return undefined
  }
  return bytes
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  // A UTF-16 unit encodes to at least one byte, so the first `maxBytes` units hold every byte that can survive.
  const cut = Buffer.from(text.slice(0, maxBytes), 'utf8').subarray(0, maxBytes).toString('utf8')
  return cut.endsWith('\uFFFD') ? cut.slice(0, -1) : cut
}

// The hook dispatcher owns the scope. A late callback cannot amend a finished attempt.
const hookScopes = new WeakMap<object, { attempt: RetentionAttempt | undefined; active: boolean }>()
export type BindResultRetention = <P extends object>(payload: P) => P
export async function withResultHookRetention<T>(
  attempt: RetentionAttempt | undefined,
  run: (bind: BindResultRetention) => Promise<T>,
) {
  const scope = { attempt, active: true }
  try {
    return await run((payload) => {
      hookScopes.set(payload, scope)
      return payload
    })
  } finally {
    scope.active = false
  }
}

function hookContent(input: unknown[]): input is ToolResult['content'] {
  if (input.length > 4096) return false
  let bytes = 0
  for (const b of input) {
    if (
      isRecord(b) &&
      b.type === 'text' &&
      typeof b.text === 'string' &&
      hasOnlyKeys(b, new Set(['type', 'text']))
    )
      bytes += Buffer.byteLength(b.text)
    else if (isContentBlock(b)) bytes += Buffer.byteLength(JSON.stringify(b))
    else return false
    if (bytes > 16_777_216) return false
  }
  return true
}

/**
 * Enforce the result budget on a value that has not been validated, cloned, hooked or persisted yet:
 * total UTF-8 text bytes (`outputMaxBytes`), block count, and the encoded size and depth of
 * `structured`/`details`. An over-budget result keeps what fits and gains one text marker saying what was
 * dropped (a few hundred bytes beyond the budget, and the block count still includes it). The cut itself is
 * lossy: dropped blocks and refs are gone, and a replaced `structured`/`details` becomes `{ truncated: true }`.
 * `kept` says where the dispatch stored the whole content first (see `boundAndKeep`). A value that is not
 * result-shaped is returned untouched for validation to refuse.
 */
const hookCandidates = new WeakMap<object, () => void>()

export function acceptHookResult(value: unknown) {
  if (!isRecord(value)) return
  const commit = hookCandidates.get(value)
  hookCandidates.delete(value)
  commit?.()
}

export function boundHookToolResult<T>(value: T, outputMaxBytes: number, owner?: object, preview = false): T {
  if (!isRecord(value) || !Array.isArray(value.content)) return value
  const scope = owner && hookScopes.get(owner)
  if (scope?.active && scope.attempt) {
    if (!hookContent(value.content)) return undefined as T
    const header = boundToolResult({ ...value, content: [] }, outputMaxBytes)
    if (!isToolResult(header)) return undefined as T
    const content = header.content.length ? [...value.content, ...header.content] : value.content
    const attempt = scope.attempt
    if (!preview) return { ...header, content: finalRetention(content, attempt) } as T
    const candidate = { ...header, content: finalRetention(content, { ...attempt }) }
    hookCandidates.set(candidate, () => {
      if (scope.active) candidate.content = finalRetention(content, attempt)
    })
    return candidate as T
  }
  return boundToolResult(value, outputMaxBytes)
}

export function boundToolResult<T>(value: T, outputMaxBytes: number, kept?: string): T {
  if (!isRecord(value) || !Array.isArray(value.content)) return value
  const omitted: string[] = []
  const limit = Number.isFinite(outputMaxBytes)
    ? Math.max(0, Math.floor(outputMaxBytes))
    : Number.POSITIVE_INFINITY
  let remaining = limit
  const { maxBlocks } = TOOL_RESULT_LIMITS
  const tooMany = value.content.length > maxBlocks
  const blocks = value.content.slice(0, tooMany ? maxBlocks - 1 : maxBlocks)
  if (tooMany)
    omitted.push(`${value.content.length - blocks.length} blocks over the ${maxBlocks}-block limit`)
  let droppedText = 0
  const content: unknown[] = []
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
      content.push(block)
      continue
    }
    const size = Buffer.byteLength(block.text, 'utf8')
    if (size <= remaining) {
      remaining -= size
      content.push(block)
    } else {
      droppedText += size - remaining
      if (remaining > 0) content.push({ ...block, text: truncateUtf8(block.text, remaining) })
      remaining = 0
    }
  }
  if (droppedText) omitted.push(`${droppedText} text bytes over the ${limit}-byte limit`)
  if (kept && (tooMany || droppedText)) omitted.push(kept)
  const json: Record<string, unknown> = {}
  for (const key of ['details', 'structured'] as const) {
    if (value[key] !== undefined && boundedJsonSize(value[key]) === undefined) {
      json[key] = { truncated: true }
      omitted.push(`${key} over the size or depth limit`)
    }
  }
  if (!omitted.length) return value
  if (content.length >= maxBlocks) content.pop()
  content.push({ type: 'text', text: `[output truncated: ${omitted.join('; ')}]` })
  return { ...value, ...json, content } as T
}

export function isToolResult(value: unknown): value is ToolResult {
  if (!isRecord(value) || !hasOnlyKeys(value, TOOL_RESULT_KEYS) || !Array.isArray(value.content)) return false
  if (!validProcessReceipt(value)) return false
  if (!value.content.every(isContentBlock)) return false
  if (value.isError !== undefined && typeof value.isError !== 'boolean') return false
  if (value.terminate !== undefined && typeof value.terminate !== 'boolean') return false
  if (value.details !== undefined && !isJsonValue(value.details)) return false
  if (value.structured !== undefined && !isJsonValue(value.structured)) return false
  if (
    value.deferred !== undefined &&
    (!isRecord(value.deferred) ||
      !hasOnlyKeys(value.deferred, DEFERRED_KEYS) ||
      typeof value.deferred.jobId !== 'string' ||
      value.deferred.jobId.length < 1 ||
      value.deferred.jobId.length > 128)
  )
    return false
  return true
}

function rejectedBeforeEffect(value: unknown): RejectedBeforeEffectError | undefined {
  const parsed = inspectJsonData(value, 16_384)
  if (!parsed.ok || !isRecord(parsed.value)) return undefined
  const data = parsed.value
  const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096
  if (
    !hasOnlyKeys(data, new Set(['code', 'message', 'path', 'expected', 'issues'])) ||
    typeof data.code !== 'string' ||
    !/^[A-Z][A-Z0-9_]{0,63}$/.test(data.code) ||
    !text(data.message) ||
    (data.path !== undefined && !text(data.path)) ||
    (data.expected !== undefined && !text(data.expected)) ||
    (data.issues !== undefined &&
      (!Array.isArray(data.issues) ||
        data.issues.length > 8 ||
        !data.issues.every(
          (issue) =>
            isRecord(issue) &&
            hasOnlyKeys(issue, new Set(['path', 'expected'])) &&
            text(issue.path) &&
            text(issue.expected),
        )))
  )
    return undefined
  return data as RejectedBeforeEffectError
}

function invalidObservation(reason: string): HostDispatchObservation {
  return {
    phase: 'may_have_sent',
    error: new CoreError('E_ENVELOPE', `invalid Host dispatch observation: ${reason}`),
  }
}

/** Whether the bound would drop content blocks or text, the parts of a result the model reads. */
function cutsContent(value: unknown, outputMaxBytes: number): value is { content: unknown[] } {
  if (!isRecord(value) || !Array.isArray(value.content)) return false
  if (value.content.length > TOOL_RESULT_LIMITS.maxBlocks) return true
  let bytes = 0
  for (const block of value.content)
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      bytes += Buffer.byteLength(block.text, 'utf8')
      if (bytes > outputMaxBytes) return true
    }
  return false
}

type BoundContext = Readonly<{ outputMaxBytes: number; artifacts?: Pick<ToolContext['artifacts'], 'put'> }>

/**
 * The bound, with the whole content kept first: a tool that does not guard its own output loses only the
 * inline view, and the marker says where the rest is, in the form `read` and `grep` accept. A store failure
 * still cuts, and says so; without a store the cut is as before.
 */
async function boundAndKeep(value: unknown, context: BoundContext): Promise<unknown> {
  const max = context.outputMaxBytes
  const attempt = retentionOf(context)
  if (attempt) {
    if (!isRecord(value) || !Array.isArray(value.content)) return value
    // Validate block shapes before inspecting or staging them. Only text length is
    // allowed to exceed the normal envelope at this upstream observation boundary.
    for (const block of value.content) {
      if (
        isRecord(block) &&
        block.type === 'text' &&
        typeof block.text === 'string' &&
        hasOnlyKeys(block, new Set(['type', 'text']))
      )
        continue
      if (!isContentBlock(block)) return undefined
    }
    const bounded = boundToolResult({ ...value, content: [] as ToolResult['content'] }, max)
    if (!isToolResult(bounded)) return undefined
    attempt.originalIsError = bounded.isError === true
    if (attempt.trustedSource && isRecord(bounded.structured)) {
      const facts = bounded.structured.sourceObservation
      if (isRecord(facts)) {
        if (typeof facts.version === 'string' && facts.version.length <= 256)
          attempt.sourceVersion = facts.version
        attempt.captureComplete = facts.captureComplete === true && attempt.captureComplete !== false
        attempt.sourceViewComplete = facts.viewComplete === true
      }
    }
    const content = value.content as ToolResult['content']
    return {
      ...bounded,
      content: await boundTyped(bounded.content.length ? [...content, ...bounded.content] : content, attempt),
    }
  }
  if (!context.artifacts || !cutsContent(value, max)) return boundToolResult(value, max)
  let kept: string
  try {
    const ref = await context.artifacts.put(new TextEncoder().encode(JSON.stringify(value.content)), {
      mime: 'application/json',
    })
    kept = `full set stored at artifact://${ref.sha256}?size=${ref.size}. To read it, call read with that full path, ?size= included, and an offset/limit, or grep that full path to search it; it is a JSON array with one entry per content block`
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 160)
    kept = `full set could not be stored: ${reason}`
  }
  return boundToolResult(value, max, kept)
}

async function boundObservation(value: unknown, context: BoundContext): Promise<unknown> {
  return isRecord(value) && value.phase === 'responded'
    ? { ...value, result: await boundAndKeep(value.result, context) }
    : value
}

function validateObservation(value: unknown, invoked: boolean): HostDispatchObservation {
  if (!isRecord(value) || typeof value.phase !== 'string') return invalidObservation('expected an object')
  if (value.phase === 'responded') {
    if (!hasOnlyKeys(value, new Set(['phase', 'result'])) || !isToolResult(value.result))
      return invalidObservation('responded requires one valid ToolResult')
    if (!invoked) return invalidObservation('responded without invoking the bound tool')
    return { phase: 'responded', result: value.result }
  }
  if (value.phase === 'not_sent' || value.phase === 'may_have_sent') {
    if (!hasOnlyKeys(value, new Set(['phase', 'error'])) || !Object.hasOwn(value, 'error'))
      return invalidObservation(`${value.phase} requires an error`)
    // The trusted Host port sits around the real connection. It may enter the wrapper and still
    // prove that the OS/pipe accepted zero bytes; ordinary tools cannot return this observation.
    return { phase: value.phase, error: value.error }
  }
  return invalidObservation('unknown phase')
}

export function assertToolDispatchAvailable(
  executionDomain: ExecutionDomain,
  hostPort: HostToolDispatchPort | undefined,
): void {
  if (executionDomain === 'host-computer-use')
    throw new CoreError('E_SEAM_MISSING', 'retired desktop dispatch port')
  if (executionDomain !== 'workspace' && typeof hostPort?.dispatch !== 'function')
    throw new CoreError('E_SEAM_MISSING', `${executionDomain} dispatch port`)
}

/** Dispatches one already-authorized attempt and returns only Core-minted phase observations. */
export async function dispatchTool(input: DispatchInput): Promise<HostDispatchObservation> {
  assertToolDispatchAvailable(input.executionDomain, input.hostPort)
  if (input.executionDomain === 'host-native-action' && input.attempt !== 1)
    throw new CoreError('E_EXECUTE_PERMIT', 'native action cannot be replayed')
  if (input.hostPort?.preflight) {
    try {
      const value = await input.hostPort.preflight({
        name: input.name,
        args: structuredClone(input.args),
        context: input.context,
        attempt: input.attempt,
      })
      if (value !== undefined) {
        const error = rejectedBeforeEffect(value)
        return error
          ? { phase: 'rejected_before_effect', error }
          : invalidObservation('invalid pre-effect rejection diagnostic')
      }
    } catch (error) {
      return { phase: 'may_have_sent', error }
    }
  }
  if (input.runtime) {
    const runtime = input.runtime
    const parsed = inspectJsonData(input.args)
    if (!parsed.ok) throw new CoreError('E_ENVELOPE', 'invalid runtime tool arguments')
    const call = {
      id: input.context.session.toolUseId,
      name: input.name,
      args: parsed.value,
      concurrencySafe: input.concurrencySafe === true,
    }
    const expectedId = call.id,
      expectedName = call.name,
      expectedArgs = canonicalJson(call.args)
    let dispatched = false
    const originalInvoke = input.invoke
    input = {
      ...input,
      invoke: () =>
        runtime.execute(
          structuredClone(call),
          {
            dispatch: async (next, signal) => {
              signal.throwIfAborted()
              if (dispatched)
                throw new CoreError('E_EXECUTE_PERMIT', 'ToolRuntime dispatched an attempt more than once')
              if (
                next.id !== expectedId ||
                next.name !== expectedName ||
                canonicalJson(next.args) !== expectedArgs
              )
                throw new CoreError('E_EXECUTE_PERMIT', 'ToolRuntime changed an authorized call')
              dispatched = true
              return originalInvoke()
            },
          },
          input.context.signal,
        ),
    }
  }
  if (input.executionDomain === 'workspace') {
    try {
      const result = await boundAndKeep(await input.invoke(), input.context)
      return isToolResult(result)
        ? { phase: 'responded', result }
        : invalidObservation('workspace tool returned an invalid ToolResult')
    } catch (error) {
      const refusal = attestedRejection(input.context, error)
      const diagnostic = refusal && rejectedBeforeEffect(refusal)
      return diagnostic
        ? { phase: 'rejected_before_effect', error: diagnostic }
        : { phase: 'may_have_sent', error }
    }
  }

  let invoked = false
  const invoke = async () => {
    if (invoked) throw new CoreError('E_EXECUTE_PERMIT', 'Host dispatch port invoked the tool more than once')
    invoked = true
    return input.invoke()
  }
  try {
    const value = await input.hostPort?.dispatch({
      name: input.name,
      args: structuredClone(input.args),
      context: input.context,
      attempt: input.attempt,
      invoke,
    })
    return validateObservation(await boundObservation(value, input.context), invoked)
  } catch (error) {
    return { phase: 'may_have_sent', error }
  }
}
