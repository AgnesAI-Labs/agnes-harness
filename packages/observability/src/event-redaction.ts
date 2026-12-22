import {
  DEFAULT_RULES,
  type RedactRules,
  redact,
  redactDiagnostic,
  redactText,
} from '@agnes/error-sanitization'
import { type EventEnvelope, validateEvent } from '@agnes/protocol'

const SHA256 = /^[0-9a-f]{64}$/
const RESOLVED_HASH = /^(?:sha256-)?[0-9a-f]{64}$/
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/
const EFFECT_ID = /^e-[0-9a-f]{32}$/
const TOOL_ID = /^t\d+-[0-9a-f]{32}$/
const REQUEST_ID = /^r-[0-9a-f]{32}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
type Field = readonly [path: string, shape: RegExp]
const REQUEST_HASHES: Field[] = ['derived_hash', 'sent_hash', 'prompt_prefix_hash', 'tool_schema_hash'].map(
  (name) => [`data.${name}`, SHA256],
)
const ARTIFACT: Field[] = [['sha256', SHA256]]
const CONTENT: Field[] = [
  ['reference.hash', SHA256],
  ['attachment.artifact.sha256', SHA256],
  ['attachment.thumbnail.sha256', SHA256],
  ['attachment.receiptId', UUID],
]
const under = (prefix: string, fields: Field[]): Field[] =>
  fields.map(([path, shape]) => [`${prefix}.${path}`, shape])

// These are protocol locations, never field-name or string-shape exemptions for arbitrary JSON.
// In particular, tool args/structured output, actor attributes and extension event data stay redacted.
const FIELDS: Record<string, Field[]> = {
  'session/start': [
    ['data.resolvedProfileHash', RESOLVED_HASH],
    ['data.resolvedPresetHash', RESOLVED_HASH],
    ['data.systemPrompt.hash', SHA256],
  ],
  'request/header': [
    ...REQUEST_HASHES,
    ['data.envelopeNonce', /^[0-9a-f]{32,64}$/],
    ['data.media.manifest.*.sha256', SHA256],
    ['data.media.manifest.*.elementMapDigest', SHA256],
    ['data.media.manifest.*.artifactUri', /^artifact:\/\/[0-9a-f]{64}$/],
  ],
  'request/sent': [...REQUEST_HASHES, ['data.requestTraceId', UUID]],
  'tool/call': [
    ['data.toolUseId', TOOL_ID],
    ['data.parentEffectId', EFFECT_ID],
    ['data.definitionFingerprint', SHA256],
    ['data.policyHash', SHA256],
  ],
  'tool/result': [
    ['data.toolUseId', TOOL_ID],
    ['data.authz.decisionId', ULID],
    ...under('data.artifactRefs.*', ARTIFACT),
    ...under('data.content.*', CONTENT),
  ],
  'user/message': under('data.content.*', CONTENT),
  'assistant/message': under('data.content.*', CONTENT),
  'assistant/output': [['data.effectId', EFFECT_ID]],
  'effect/intent': [
    ['data.effectId', EFFECT_ID],
    ['data.parentEffectId', EFFECT_ID],
    ['data.tool.toolUseId', TOOL_ID],
  ],
  'effect/settled': [['data.effectId', EFFECT_ID]],
  'cost/ledger': [['data.effectId', EFFECT_ID]],
  'turn/start': [
    ['data.continues.toolUseId', TOOL_ID],
    ['data.continues.requestId', REQUEST_ID],
  ],
  'verifier/signal': [['data.toolUseId', TOOL_ID]],
  'artifact/job': under('data.ref', ARTIFACT),
  'budget.state': [['data.lastPreflight.boundHash', SHA256]],
  inbox: [['data.items.*.admissionId', SHA256], ...under('data.items.*.content.*', CONTENT)],
  'format/deviation': [['data.sampleHash', SHA256]],
  'decision/state': [
    ['data.handle.id', ULID],
    ['data.request.subjectDigest', SHA256],
    ['data.answerCommand.digest', SHA256],
    ['data.consumption.effectId', EFFECT_ID],
    ['data.consumption.operationId', TOOL_ID],
    ['data.request.operationId', TOOL_ID],
    ['data.request.operationId', ULID],
    ['data.consumption.operationId', ULID],
    ['data.request.spec.key', ULID],
    ['data.answerCommand.commandId', UUID],
  ],
}

function preserveAt(
  source: unknown,
  target: unknown,
  path: string[],
  shape: RegExp,
  placeholder?: string,
): void {
  if (source === null || target === null || typeof source !== 'object' || typeof target !== 'object') return
  const [key, ...rest] = path
  if (!key) return
  if (key === '*') {
    if (Array.isArray(source) && Array.isArray(target))
      source.forEach((value, index) => {
        preserveAt(value, target[index], rest, shape, placeholder)
      })
    return
  }
  const original = source as Record<string, unknown>
  const copy = target as Record<string, unknown>
  if (rest.length > 0) preserveAt(original[key], copy[key], rest, shape, placeholder)
  else if (typeof original[key] === 'string' && shape.test(original[key]))
    copy[key] = placeholder ?? original[key]
}

export function redactContentValue<T>(value: T, rules: RedactRules = DEFAULT_RULES): T {
  const copy = redact(rules.secrets ? redactDiagnostic(value) : value, rules)
  if (hasSensitiveKey(copy, rules)) throw new Error('redaction left an unsafe property name')
  return copy
}

function redactEvent(event: EventEnvelope, rules: RedactRules) {
  const copy = redactContentValue(event, rules)
  // A renderer presents text blocks as one field. Check the assembled value
  // before the envelope is verified, retaining metadata on unchanged blocks.
  const blocks = (copy.data as { content?: { type?: string; text?: string }[] } | null)?.content
  if (Array.isArray(blocks)) {
    const text = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string')
    if (text.length > 1) {
      const joined = text.map((block) => block.text).join('')
      const safe = redactContentValue(joined, rules)
      if (safe !== joined) {
        text[0]!.text = safe
        for (const block of text.slice(1)) block.text = ''
      }
    }
  }
  preserveAt(event, copy, ['id'], ULID)
  for (const [path, shape] of FIELDS[event.type] ?? []) preserveAt(event, copy, path.split('.'), shape)
  return copy
}

export function redactSessionEvents(
  events: readonly EventEnvelope[],
  rules: RedactRules = DEFAULT_RULES,
  opts: { memoryPrivate?: boolean } = {},
): EventEnvelope[] {
  return events.map((event) => {
    try {
      const copy = redactEvent(event, rules)
      const serialized = JSON.stringify(copy)
      const shadow = JSON.parse(serialized)
      preserveAt(copy, shadow, ['id'], ULID, 'identifier')
      for (const [path, shape] of FIELDS[event.type] ?? [])
        preserveAt(copy, shadow, path.split('.'), shape, 'identifier')
      const scan = JSON.stringify(shadow)
      if (
        !opts.memoryPrivate &&
        validateEvent(copy).ok &&
        JSON.stringify(redactEvent(JSON.parse(serialized), rules)) === serialized &&
        redactText(scan, rules).text === scan
      )
        return copy
    } catch {
      /* Use a minimum, schema-checked envelope. */
    }
    const { seq, ts, id, v, trust } = event
    const opaque = (text: string) => {
      try {
        if (redactText(text, rules).text === text && redactText(text, DEFAULT_RULES).text === text)
          return text
      } catch {
        /* A broken custom rule cannot authorize copying the original string. */
      }
      return 'redacted'
    }
    const anonymous = {
      id: 'redacted',
      org: 'redacted',
      role: 'redacted',
      deptPath: [],
      attrs: {},
    } as EventEnvelope['actor']
    let actor = anonymous
    try {
      const scrubbed = redactContentValue(event.actor, rules)
      if (
        !hasSensitiveKey(scrubbed, DEFAULT_RULES) &&
        JSON.stringify(scrubbed) === JSON.stringify(redactContentValue(scrubbed, rules))
      )
        actor = scrubbed
    } catch {
      /* Retain the anonymous actor. */
    }
    // Keep the provenance class even when its free-form identifier must be withheld.
    const origin =
      event.origin.includes(':') && opaque(event.origin) !== event.origin
        ? event.origin.slice(0, event.origin.indexOf(':') + 1) + 'redacted'
        : event.origin
    const shell = {
      seq,
      ts,
      id,
      ...(v === undefined ? {} : { v }),
      actor,
      origin,
      trust,
      ...(event.lane ? { lane: opaque(event.lane) } : {}),
    }
    const content = [{ type: 'text', text: '[REDACTED:unverified]' }]
    const fallback =
      !opts.memoryPrivate && ['user/message', 'assistant/message'].includes(event.type)
        ? {
            ...shell,
            type: event.type,
            data: { content, ...(event.type === 'assistant/message' ? { stopReason: 'error' } : {}) },
          }
        : {
            ...shell,
            type: 'x/observability/redacted-event',
            ignorable: true,
            data: {
              originalType: event.type.startsWith('x/') ? 'extension' : opaque(event.type),
              reason: 'redaction-unverified',
              ...(opts.memoryPrivate ? { memoryContentOmitted: true } : {}),
            },
          }
    let verified = validateEvent(fallback)
    if (!verified.ok && actor !== anonymous) verified = validateEvent({ ...fallback, actor: anonymous })
    if (!verified.ok) throw new Error(`invalid export envelope at sequence ${seq}`)
    return verified.value
  })
}

function hasSensitiveKey(value: unknown, rules: RedactRules): boolean {
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(
    ([key, child]) => redactText(key, rules).text !== key || hasSensitiveKey(child, rules),
  )
}
