import type { OwnedStore } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import type { ChannelCheckpointPort } from './adapter.js'

export const MAX_CHECKPOINT_BYTES = 65_536
export const MAX_CHECKPOINT_DEPTH = 8
const MAX_CHECKPOINT_NODES = 65_536

export const checkpointStorageKey = (instanceKey: string): string => `checkpoint:${instanceKey}`

function chargeBytes(counter: { nodes: number; bytes: number }, bytes: number): void {
  counter.bytes += bytes
  if (counter.bytes > MAX_CHECKPOINT_BYTES) {
    throw new Error(`Channel checkpoint exceeds maximum size of ${MAX_CHECKPOINT_BYTES} bytes`)
  }
}

function validateCheckpointTree(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
  counter: { nodes: number; bytes: number },
): JsonValue {
  if (++counter.nodes > MAX_CHECKPOINT_NODES) {
    throw new Error('Channel checkpoint exceeds maximum complexity')
  }
  if (value === null) {
    chargeBytes(counter, 4)
    return value
  }
  if (typeof value === 'boolean') {
    chargeBytes(counter, value ? 4 : 5)
    return value
  }
  if (typeof value === 'string') {
    chargeBytes(counter, Buffer.byteLength(value, 'utf8') + 2)
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Channel checkpoint value must be valid JSON')
    chargeBytes(counter, String(value).length)
    return value
  }
  if (typeof value !== 'object') {
    throw new Error('Channel checkpoint value must be valid JSON')
  }
  const nextDepth = depth + 1
  if (nextDepth > MAX_CHECKPOINT_DEPTH) {
    throw new Error(`Channel checkpoint exceeds maximum nesting depth of ${MAX_CHECKPOINT_DEPTH}`)
  }
  if (ancestors.has(value)) {
    throw new Error('Channel checkpoint value contains a circular reference')
  }
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      chargeBytes(counter, 2 + Math.max(0, value.length - 1))
      const out: JsonValue[] = []
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) throw new Error('Channel checkpoint value must be valid JSON')
        out.push(validateCheckpointTree(value[i], nextDepth, ancestors, counter))
      }
      return out
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('Channel checkpoint value must be a plain JSON object')
    }
    const toJsonDesc = Object.getOwnPropertyDescriptor(value, 'toJSON')
    if (toJsonDesc !== undefined && !toJsonDesc.enumerable) {
      if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
        throw new Error('Channel checkpoint value must be a plain JSON object')
      }
    }
    const keys = Object.keys(value)
    chargeBytes(counter, 2 + Math.max(0, keys.length - 1))
    const out: Record<string, JsonValue> = Object.create(null)
    for (const key of keys) {
      chargeBytes(counter, Buffer.byteLength(key, 'utf8') + 3)
      const entry = (value as Record<string, unknown>)[key]
      if (key === 'toJSON' && typeof entry === 'function') {
        throw new Error('Channel checkpoint value must be a plain JSON object')
      }
      out[key] = validateCheckpointTree(entry, nextDepth, ancestors, counter)
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

export function validateCheckpointPayload(value: JsonValue): JsonValue {
  const cloned = validateCheckpointTree(value, 0, new Set<object>(), { nodes: 0, bytes: 0 })
  const serialized = JSON.stringify(cloned)
  if (typeof serialized !== 'string') {
    throw new Error('Channel checkpoint value must be valid JSON')
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CHECKPOINT_BYTES) {
    throw new Error(`Channel checkpoint exceeds maximum size of ${MAX_CHECKPOINT_BYTES} bytes`)
  }
  return JSON.parse(serialized) as JsonValue
}

/** Per-instance durable checkpoint store fenced by instance/row liveness. */
export function createInstanceCheckpointPort(
  store: OwnedStore,
  instanceKey: string,
  assertLive: () => void,
): ChannelCheckpointPort {
  const storageKey = checkpointStorageKey(instanceKey)
  return {
    async get() {
      assertLive()
      const stored = store.get(storageKey)
      return stored === undefined ? undefined : structuredClone(stored)
    },
    async set(value) {
      assertLive()
      const sanitized = validateCheckpointPayload(value)
      assertLive()
      store.set(storageKey, sanitized)
    },
    async clear() {
      assertLive()
      store.delete(storageKey)
    },
  }
}
