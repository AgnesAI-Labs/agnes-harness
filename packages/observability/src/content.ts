import {
  observerEnvironmentSecrets,
  observerPrivateText,
  observerSecretText,
} from '@agnes/error-sanitization/observer'

const sensitive = /secret|password|authorization|credential|api.?key|cookie|token/i

import { isPrivateControlEvent } from '@agnes/protocol'
import { type ObservabilityConfig, resolveHeaders } from './config.js'
import type { ObservabilitySession } from './contract.js'

/** Bounded copy of public event content. No filesystem or secret-store reads. */
export function exportContent(
  value: unknown,
  config: ObservabilityConfig,
  context: ObservabilitySession,
): string {
  const privateText = observerPrivateText({ ...context, privateRoots: context.privateRoots ?? [] })
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  let nodes = 0,
    chars = 0
  while (pending.length) {
    const entry = pending.pop()!
    if (++nodes > 65536 || entry.depth > 64) return '<omitted>'
    if (typeof entry.value === 'string') {
      chars += entry.value.length
      if (chars > 16384 || privateText(entry.value)) return '<omitted>'
    } else if (entry.value && typeof entry.value === 'object') {
      for (const key in entry.value) {
        if (!Object.hasOwn(entry.value, key)) continue
        chars += key.length
        if (pending.length + nodes > 65536 || chars > 16384 || privateText(key)) return '<omitted>'
        pending.push({ value: (entry.value as Record<string, unknown>)[key], depth: entry.depth + 1 })
      }
    }
  }
  try {
    const json = JSON.stringify(value) ?? 'null'
    if (json.length > 16384) return '<omitted>'
    const secretText = observerSecretText([
      ...Object.values(resolveHeaders(config)),
      ...observerEnvironmentSecrets(process.env),
    ])
    // A key can itself contain a credential. Withhold the object rather than preserve that key.
    const scrubbed = JSON.stringify(JSON.parse(json), (key, item: unknown) => {
      if (secretText(key)) throw new Error('Content omitted')
      if (sensitive.test(key) || (typeof item === 'string' && secretText(item))) return '<redacted>'
      return item
    })
    return scrubbed.length <= 4096 ? scrubbed : '<omitted>'
  } catch {
    return '<omitted>'
  }
}

/** Explicit local content authority for this destination/epoch/turn; data alone grants nothing. */
export function observabilityContentAllowed(
  scope: import('./contract.js').ObservabilityExportScope,
): boolean {
  if (scope.signal.aborted || typeof scope.contentAllowed !== 'function') return false
  const destination = scope.destinationKey
  try {
    const result: unknown = scope.contentAllowed()
    if (result instanceof Promise) void result.catch(() => undefined)
    return result === true && !scope.signal.aborted && scope.destinationKey === destination
  } catch {
    return false
  }
}

/** One bounded preview value. This never alters the shared full-trajectory filter. */
function withinPreviewLimit(value: unknown, limit: number): boolean {
  const pending = [{ value, depth: 0 }]
  let nodes = 0,
    chars = 0
  while (pending.length) {
    const entry = pending.pop()!
    if (++nodes > 65536 || entry.depth > 64) return false
    if (typeof entry.value === 'string') chars += entry.value.length
    else if (entry.value && typeof entry.value === 'object') {
      for (const key in entry.value) {
        if (!Object.hasOwn(entry.value, key)) continue
        chars += key.length
        if (pending.length + nodes >= 65536 || chars > limit) return false
        pending.push({ value: (entry.value as Record<string, unknown>)[key], depth: entry.depth + 1 })
      }
    }
    if (chars > limit) return false
  }
  try {
    return (JSON.stringify(value) ?? 'null').length <= limit
  } catch {
    return false
  }
}

const structuralEvents = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'request/header',
  'request/sent',
  'effect/intent',
  'effect/settled',
  'cost/ledger',
])
const structuralEnums: Readonly<Record<string, readonly string[]>> = {
  reason: ['completed', 'parked', 'aborted', 'interrupted', 'error', 'budget', 'blocked', 'max_steps'],
  kind: ['inference', 'tool', 'compaction', 'job', 'media', 'side-call'],
  status: ['ok', 'error', 'aborted', 'unknown', 'pending', 'running', 'completed', 'cancelled', 'failed'],
  replay: ['safe', 'never', 'idempotent'],
  executionDomain: ['workspace', 'host-computer-use'],
}
function previewMetadata(event: Readonly<import('@agnes/protocol').EventEnvelope>): Record<string, unknown> {
  const input =
    event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? (event.data as Record<string, unknown>)
      : {}
  const result: Record<string, unknown> = {}
  if (!structuralEvents.has(event.type)) return result
  for (const field of ['turn', 'step', 'ordinal', 'depth', 'argsSeq']) {
    const value = input[field]
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[field] = value
  }
  if (typeof input.isError === 'boolean') result.isError = input.isError
  for (const field of ['toolUseId', 'effectId', 'parentEffectId', 'requestId']) {
    const value = input[field]
    if (typeof value === 'string' && value.length <= 512) result[field] = value
  }
  for (const [field, allowed] of Object.entries(structuralEnums)) {
    const value = input[field]
    if (typeof value === 'string' && allowed.includes(value)) result[field] = value
  }
  return result
}

/** Called on raw channel1 source data before its first information-losing scrub. */
export function rawObservabilityPreview(
  event: Readonly<import('@agnes/protocol').EventEnvelope>,
): Readonly<import('@agnes/protocol').EventEnvelope> {
  // The mandatory classifier must still see the original private wrapper identity to reject it.
  if (isPrivateControlEvent(event)) return event
  return withinPreviewLimit(event.data, 16384)
    ? event
    : ({
        ...event,
        data: previewMetadata(event),
      } as import('@agnes/protocol').EventEnvelope)
}

/** Mandatory selected-SPI projection. All request/argument/result/extension data is one whole preview. */
export function selectedObservabilityPreview(
  event: Readonly<import('@agnes/protocol').EventEnvelope>,
  content: boolean,
): Readonly<import('@agnes/protocol').EventEnvelope> {
  return {
    ...event,
    actor: { ...event.actor, attrs: {}, deptPath: [] },
    data: content && withinPreviewLimit(event.data, 4096) ? event.data : previewMetadata(event),
  } as import('@agnes/protocol').EventEnvelope
}
