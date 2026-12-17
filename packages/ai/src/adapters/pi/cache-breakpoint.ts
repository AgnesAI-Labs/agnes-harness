import type { RequestBody } from '@agnes/protocol'
import { sha256Hex } from '../../hash.js'

type Json = Record<string, unknown>
type Block = Json & { type?: unknown; text?: unknown }
type Message = Json & { role?: unknown; content?: unknown }

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block: Block) => (typeof block?.text === 'string' ? block.text : '')).join('')
}

/** Anthropic block types that may carry `cache_control` in a conversation message. */
const ANTHROPIC_MARKABLE = new Set(['text', 'image', 'tool_result', 'tool_use', 'document'])

type Marks = {
  /** Removes the marks from one message, returning the first one found. */
  take(message: Message): unknown
  /** Puts the mark on one message; false when the message has no block that can carry it. */
  put(message: Message, mark: unknown): boolean
}

const anthropic: Marks = {
  take(message) {
    let found: unknown
    for (const block of Array.isArray(message.content) ? (message.content as Block[]) : []) {
      if (!isObject(block) || block.cache_control === undefined) continue
      found ??= block.cache_control
      delete block.cache_control
    }
    return found
  },
  put(message, mark) {
    if (typeof message.content === 'string') {
      if (!message.content) return false
      message.content = [{ type: 'text', text: message.content, cache_control: mark }]
      return true
    }
    const last = Array.isArray(message.content) ? (message.content as Block[]).at(-1) : undefined
    if (!isObject(last) || !ANTHROPIC_MARKABLE.has(String(last.type))) return false
    last.cache_control = mark
    return true
  },
}

/** OpenAI-compatible chat with Anthropic-style marks (an OpenRouter Claude model): text parts only. */
const completions: Marks = {
  take: anthropic.take,
  put(message, mark) {
    if (!['user', 'assistant', 'tool'].includes(String(message.role))) return false
    if (typeof message.content === 'string') return anthropic.put(message, mark)
    const parts = Array.isArray(message.content) ? (message.content as Block[]) : []
    const text = parts.findLast((part) => isObject(part) && part.type === 'text')
    if (!text) return false
    text.cache_control = mark
    return true
  },
}

/** Bedrock Converse: a `cachePoint` block at the end of a user message. */
const bedrock: Marks = {
  take(message) {
    if (!Array.isArray(message.content)) return undefined
    const isMark = (block: unknown) => isObject(block) && block.cachePoint !== undefined
    const mark = (message.content as unknown[]).find(isMark)
    if (mark !== undefined) message.content = (message.content as unknown[]).filter((block) => !isMark(block))
    return mark
  },
  put(message, mark) {
    if (message.role !== 'user' || !Array.isArray(message.content)) return false
    message.content.push(mark)
    return true
  },
}

const MARKS: Readonly<Record<string, Marks>> = {
  'anthropic-messages': anthropic,
  'openai-completions': completions,
  'bedrock-converse-stream': bedrock,
}

/**
 * These wire libraries mark a prompt-cache breakpoint on the request's last message, and a cache
 * entry is only written at a breakpoint. When the last messages are for this request only (a
 * timed turn's measured time, a loop's uncommitted note), an entry written there is never matched
 * again, because the next request carries different ones; every request of such a turn would
 * rewrite the whole conversation's cache. So the mark moves to the last message of the history
 * before them, which the next request repeats unchanged. The provider payload is changed in place,
 * and only when its trailing messages are exactly the request-only ones the request names; anything
 * else is left as the library built it.
 */
export function keepCacheBreakpointOnHistory(api: string, payload: unknown, req: RequestBody): void {
  const marks = MARKS[api]
  const count = req.requestOnlyMessages ?? 0
  if (!marks || count < 1 || !isObject(payload) || !Array.isArray(payload.messages)) return
  const messages = payload.messages as Message[]
  const own = req.messages.slice(-count)
  const tail = messages.slice(-count)
  if (own.length !== count || tail.length !== count || messages.length <= count) return
  for (const [i, message] of tail.entries()) {
    const wire = own[i]
    if (!isObject(message) || message.role !== 'user' || wire?.role !== 'user') return
    if (textOf(message.content) !== textOf(wire.content)) return
  }
  let mark: unknown
  for (const message of tail) mark = marks.take(message) ?? mark
  if (mark === undefined) return
  for (let i = messages.length - count - 1; i >= 0; i--) {
    const message = messages[i]
    if (isObject(message) && marks.put(message, mark)) return
  }
}

// Only these provider field names cross the observer boundary. Paths into tool arguments,
// reasoning, media or arbitrary user objects stay private to this comparison.
type Field =
  | 'scope'
  | 'system'
  | 'tools'
  | 'messages'
  | 'media'
  | 'thinking-replay'
  | 'cache-breakpoint'
  | 'output-cap'
  | 'other'
export type PhysicalPrefix = {
  previousAttemptId?: string
  attemptId: string
  sentHash: string
  commonPrefixBytes: number | null
  firstDifference: Field | 'unknown' | 'identical'
  outputCapOnly?: boolean
  fields: Partial<Record<Field, string>>
}
function position(path: readonly (string | number)[]) {
  const root = path[0]
  const message = ['messages', 'input', 'contents'].includes(String(root)) && typeof path[1] === 'number'
  const block =
    message &&
    path.length === 4 &&
    ['content', 'parts'].includes(String(path[2])) &&
    typeof path[3] === 'number'
  const system = root === 'system' && path.length === 2 && typeof path[1] === 'number'
  return { message: message && path.length === 2, block, system }
}
function fieldFor(key: string, parent: Field, path: readonly (string | number)[]): Field {
  const pos = position(path)
  if (pos.block || pos.system || (path[0] === 'tools' && path.length === 2)) {
    if (key === 'cache_control' || key === 'cachePoint') return 'cache-breakpoint'
  }
  if (
    (pos.message || pos.block) &&
    ['reasoning_content', 'reasoning', 'thinking', 'signature', 'encrypted_content'].includes(key)
  )
    return 'thinking-replay'
  if (pos.block && ['image_url', 'image', 'inlineData', 'input_image'].includes(key)) return 'media'
  if (path.length) return parent
  if (['messages', 'input', 'contents'].includes(key)) return 'messages'
  if (['system', 'instructions', 'systemInstruction'].includes(key)) return 'system'
  if (['tools', 'toolConfig'].includes(key)) return 'tools'
  if (['max_tokens', 'max_completion_tokens', 'max_output_tokens'].includes(key)) return 'output-cap'
  if (key === 'model') return 'scope'
  return parent
}

/** Classify bytes in the actual serializer order. Noncompact JSON still gets an exact byte LCP,
 * with unknown attribution when its encoding cannot be reproduced. */
function payloadFields(bytes: Uint8Array) {
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const payload: unknown = JSON.parse(json)
  const compact = JSON.stringify(payload) === json
  const encoder = new TextEncoder()
  let offset = 0
  const parts: Partial<Record<Field, string[]>> = {}
  const ranges: { end: number; field: Field }[] = []
  const add = (s: string, field: Field) => {
    offset += encoder.encode(s).length
    if (ranges.at(-1)?.field === field) ranges[ranges.length - 1]!.end = offset
    else ranges.push({ end: offset, field })
    const part = parts[field] ?? []
    part.push(s)
    parts[field] = part
  }
  function visit(value: unknown, field: Field, path: readonly (string | number)[]) {
    if (Array.isArray(value)) {
      add('[', field)
      for (const [i, item] of value.entries()) {
        if (i) add(',', field)
        visit(item, field, [...path, i])
      }
      add(']', field)
    } else if (isObject(value)) {
      const pos = position(path)
      if (pos.message && (value.role === 'system' || value.role === 'developer')) field = 'system'
      if (
        (pos.block || (pos.message && path[0] === 'input')) &&
        ['thinking', 'reasoning', 'redacted_thinking'].includes(String(value.type))
      )
        field = 'thinking-replay'
      if (pos.block && ['image', 'input_image', 'image_url'].includes(String(value.type))) field = 'media'
      add('{', field)
      for (const [i, [k, v]] of Object.entries(value).entries()) {
        const child = fieldFor(k, field, path)
        if (i) {
          // The comma belongs to the byte range, but is not part of the field value.
          add(',', child)
          parts[child]!.pop()
        }
        add(JSON.stringify(k) + ':', child)
        if (child === 'cache-breakpoint' || child === 'media' || child === 'thinking-replay') {
          const pieces = parts[child] ?? []
          pieces.push(JSON.stringify([...path, k]))
          parts[child] = pieces
        }
        visit(v, child, [...path, k])
      }
      add('}', field)
    } else add(JSON.stringify(value), field)
  }
  visit(payload, 'other', [])
  const fields = Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, sha256Hex(v.join(''))]))
  return { fields, ranges: compact ? ranges : [] }
}

/** Bounded, adapter-local adjacent physical sends. Eviction and unobservable transports yield unknown. */
export class PhysicalPrefixObserver {
  private previous = new Map<
    string,
    {
      bytes: Uint8Array
      attemptId: string
      route: string
      model: string
      fields: PhysicalPrefix['fields']
      ranges: { end: number; field: Field }[]
    }
  >()
  observe(
    key: string,
    route: string,
    model: string,
    attemptId: string,
    bytes: Uint8Array,
    sentHash: string,
  ): PhysicalPrefix {
    const previous = this.previous.get(key)
    this.previous.delete(key)
    const unknown: PhysicalPrefix = {
      attemptId,
      sentHash,
      fields: {},
      commonPrefixBytes: null,
      firstDifference: 'unknown',
    }
    // Bounds apply to observation only. Larger payloads still reach the provider.
    if (bytes.byteLength > 2 * 1024 * 1024) return unknown
    try {
      const { fields, ranges } = payloadFields(bytes)
      fields.scope = sha256Hex(JSON.stringify([route, model, fields.scope]))
      this.previous.set(key, { attemptId, bytes, route, model, fields, ranges })
      if (this.previous.size > 8) this.previous.delete(this.previous.keys().next().value!)
      if (!previous) return { ...unknown, fields }
      let i = 0
      const length = Math.min(bytes.length, previous.bytes.length)
      while (i < length && bytes[i] === previous.bytes[i]) i++
      const before = previous.ranges.find((r) => i < r.end)?.field
      const after = ranges.find((r) => i < r.end)?.field
      const changed = [...new Set([before, after])].filter(
        (field): field is Field => field !== undefined && fields[field] !== previous.fields[field],
      )
      const difference = changed.length === 1 ? changed[0]! : 'unknown'
      const firstDifference =
        previous.route !== route || previous.model !== model
          ? 'scope'
          : i === bytes.length && i === previous.bytes.length
            ? 'identical'
            : difference
      const others = new Set([...Object.keys(fields), ...Object.keys(previous.fields)] as Field[])
      others.delete('output-cap')
      const outputCapOnly =
        firstDifference === 'output-cap' && [...others].every((k) => fields[k] === previous.fields[k])
      return {
        previousAttemptId: previous.attemptId,
        attemptId,
        sentHash,
        fields,
        commonPrefixBytes: i,
        firstDifference,
        outputCapOnly,
      }
    } catch {
      return unknown
    }
  }
}

const observers = new WeakMap<object, PhysicalPrefixObserver>()
/** Core supplies one terminal observer per physical view, lane and authorization epoch.
 * A new observer starts cold. No payload bytes cross observers or persist in the trace. */
export function physicalPrefixCapture(observer: object | undefined, req: RequestBody, route: string) {
  if (!observer) return
  const scope =
    'prefixScope' in observer && observer.prefixScope && typeof observer.prefixScope === 'object'
      ? observer.prefixScope
      : observer
  const store = observers.get(scope) ?? new PhysicalPrefixObserver()
  observers.set(scope, store)
  const key = JSON.stringify([req.sessionKey, req.slot])
  const attempts: PhysicalPrefix[] = []
  return {
    attempts,
    record(attemptId: string, bytes: Uint8Array, hash: string, endpoint: string) {
      const physical = store.observe(
        key,
        JSON.stringify([route, endpoint]),
        req.model,
        attemptId,
        bytes,
        hash,
      )
      attempts.push(physical)
      if ('observePhysicalPrefix' in observer && typeof observer.observePhysicalPrefix === 'function')
        observer.observePhysicalPrefix(attemptId, physical)
    },
    report(attemptId?: string) {
      return attempts.length ? { physical: attempts.filter((p) => p.attemptId === attemptId) } : {}
    },
  }
}
