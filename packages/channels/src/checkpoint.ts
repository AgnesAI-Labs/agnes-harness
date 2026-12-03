import type { OwnedStore } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import type { ChannelCheckpointPort } from './adapter.js'

export const MAX_CHECKPOINT_BYTES = 65_536
export const MAX_CHECKPOINT_DEPTH = 8
const MAX_CHECKPOINT_NODES = 65_536

export const checkpointStorageKey = (instanceKey: string): string => `checkpoint:${instanceKey}`

function validateCheckpointTree(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
  counter: { nodes: number },
): void {
  if (++counter.nodes > MAX_CHECKPOINT_NODES) {
    throw new Error('Channel checkpoint exceeds maximum complexity')
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Channel checkpoint value must be valid JSON')
    return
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
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) throw new Error('Channel checkpoint value must be valid JSON')
        validateCheckpointTree(value[i], nextDepth, ancestors, counter)
      }
      return
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('Channel checkpoint value must be a plain JSON object')
    }
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      throw new Error('Channel checkpoint value must be a plain JSON object')
    }
    for (const key of Object.keys(value)) {
      validateCheckpointTree((value as Record<string, unknown>)[key], nextDepth, ancestors, counter)
    }
  } finally {
    ancestors.delete(value)
  }
}

export function validateCheckpointPayload(value: JsonValue): JsonValue {
  validateCheckpointTree(value, 0, new Set<object>(), { nodes: 0 })
  const serialized = JSON.stringify(value)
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
