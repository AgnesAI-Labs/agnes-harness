import { jcs, type ObserverPrepared, type ObserverReceipt, sha256Hex, validateAgainst } from '@agnes/protocol'
import {
  ObserverReceipt as AckSchema,
  ObserverPrepared as ManifestSchema,
} from '@agnes/protocol/gen/session-v1'

export type IngestManifest = ObserverPrepared
export type IngestManifestDraft =
  | Omit<Extract<IngestManifest, { channel: 'usage' }>, 'batchId'>
  | Omit<Extract<IngestManifest, { channel: 'trajectory' }>, 'batchId'>
declare const validatedAck: unique symbol
/** Wire validation only: this is NOT authenticated receiver authority or a backend capability. */
export type ValidatedIngestAck = Readonly<ObserverReceipt> & { readonly [validatedAck]: true }

export const INGEST_LIMITS = Object.freeze({
  recordBytes: 16 * 1024,
  usageRecords: 64,
  usageBodyBytes: 256 * 1024,
  manifestBytes: 16 * 1024,
  responseBytes: 64 * 1024,
  jsonDepth: 64,
  jsonNodes: 65_536,
})
function invalid(): never {
  throw new Error('invalidIngestJson')
}

// Bound structure before recursive schema/JCS work, and inspect data descriptors without getters.
function inspect(value: unknown, maxBytes: number): void {
  let nodes = 0,
    floor = 0
  const active = new Set<object>()
  const grow = (bytes: number) => {
    floor += bytes
    if (floor > maxBytes) invalid()
  }
  const walk = (item: unknown, depth: number): void => {
    if (++nodes > INGEST_LIMITS.jsonNodes || depth > INGEST_LIMITS.jsonDepth) invalid()
    if (item === null || typeof item === 'boolean') {
      grow(1)
      return
    }
    if (typeof item === 'string') {
      grow(item.length + 2)
      return
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      grow(1)
      return
    }
    if (typeof item !== 'object' || item === null || active.has(item)) invalid()
    const object = item as object
    const array = Array.isArray(object),
      prototype = Object.getPrototypeOf(object)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
      invalid()
    if (array && object.length > INGEST_LIMITS.jsonNodes) invalid()
    grow(2)
    active.add(object)
    let count = 0
    for (const key of Reflect.ownKeys(object)) {
      if (array && key === 'length') continue
      if (typeof key !== 'string') invalid()
      const descriptor = Object.getOwnPropertyDescriptor(object, key)
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid()
      if (array && key !== String(count)) invalid()
      if (!array) grow((key as string).length + 3)
      count++
      walk(descriptor.value, depth + 1)
    }
    if (array && count !== object.length) invalid()
    active.delete(object)
  }
  walk(value, 0)
}

// Lexical preflight bounds nesting and nodes before JSON.parse, and rejects duplicate JSON keys.
function preflight(text: string): void {
  const stack: Array<{ keys?: Set<string>; key: boolean }> = []
  let nodes = 0
  const node = () => {
    if (++nodes > INGEST_LIMITS.jsonNodes) invalid()
  }
  for (let at = 0; at < text.length; at++) {
    const char = text.charAt(at)
    if (/\s/.test(char) || char === ':') continue
    if (char === '{' || char === '[') {
      node()
      stack.push(char === '{' ? { keys: new Set(), key: true } : { key: false })
      if (stack.length > INGEST_LIMITS.jsonDepth) invalid()
    } else if (char === '}' || char === ']') stack.pop()
    else if (char === ',') {
      const top = stack.at(-1)
      if (top?.keys) top.key = true
    } else if (char === '"') {
      const start = at
      for (at++; at < text.length; at++) {
        if (text[at] === '\\') at++
        else if (text[at] === '"') break
      }
      if (at >= text.length) invalid()
      const top = stack.at(-1)
      if (top?.keys && top.key) {
        const key: string = JSON.parse(text.slice(start, at + 1))
        if (top.keys.has(key)) invalid()
        top.keys.add(key)
        top.key = false
      } else node()
    } else {
      node()
      while (at + 1 < text.length && !/[\s,\]}:]/.test(text.charAt(at + 1))) at++
    }
  }
}

/** Bounded data snapshot shared with the synthetic conformance fixture; no authorization decisions. */
export function parseIngestJson(value: unknown, maxBytes: number): unknown {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 2 * INGEST_LIMITS.usageBodyBytes)
    invalid()
  let text: string
  if (typeof value === 'string') {
    if (value.length > maxBytes || Buffer.byteLength(value, 'utf8') > maxBytes) invalid()
    text = value
  } else if (value instanceof Uint8Array) {
    if (value.byteLength > maxBytes) invalid()
    text = new TextDecoder('utf-8', { fatal: true }).decode(value)
  } else {
    inspect(value, maxBytes)
    text = jcs(value, maxBytes)
  }
  preflight(text)
  const snapshot: unknown = JSON.parse(text)
  inspect(snapshot, maxBytes)
  return snapshot
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}
function batchDigest(manifest: IngestManifest): string {
  const { batchId: _batch, ...content } = manifest
  if (content.channel === 'usage') return sha256Hex(jcs(content))
  const { frameIndex: _index, frameCount: _count, frameDigest: _digest, ...common } = content
  return sha256Hex(jcs(common))
}

export function validateIngestManifest(value: unknown): IngestManifest {
  try {
    const snapshot = parseIngestJson(value, INGEST_LIMITS.manifestBytes)
    const checked = validateAgainst<IngestManifest>(ManifestSchema, snapshot)
    if (!checked.ok) invalid()
    const manifest = checked.value
    if (manifest.channel === 'usage') {
      if (new Set(manifest.records.map((pair) => pair.recordId)).size !== manifest.records.length) invalid()
    } else if (
      manifest.fromSeq > manifest.toSeq ||
      manifest.frameIndex >= manifest.frameCount ||
      !Number.isSafeInteger(manifest.frameCount)
    )
      invalid()
    if (manifest.batchId !== batchDigest(manifest)) invalid()
    return freeze(manifest)
  } catch {
    throw new Error('invalidIngestManifest')
  }
}

export function createIngestManifest(input: IngestManifestDraft): IngestManifest {
  try {
    const snapshot = parseIngestJson(input, INGEST_LIMITS.manifestBytes) as IngestManifestDraft
    if (Object.hasOwn(snapshot, 'batchId')) invalid()
    const candidate = { ...snapshot, batchId: '0'.repeat(64) } as IngestManifest
    candidate.batchId = batchDigest(candidate)
    return validateIngestManifest(candidate)
  } catch {
    throw new Error('invalidIngestManifest')
  }
}
export function encodeIngestManifest(manifest: IngestManifest): string {
  return Buffer.from(jcs(validateIngestManifest(manifest)), 'utf8').toString('base64url')
}
export function decodeIngestManifest(header: string): IngestManifest {
  try {
    if (
      typeof header !== 'string' ||
      header.length > Math.ceil((INGEST_LIMITS.manifestBytes * 4) / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(header)
    )
      invalid()
    const bytes = Buffer.from(header, 'base64url')
    if (bytes.toString('base64url') !== header) invalid()
    const manifest = validateIngestManifest(bytes)
    if (Buffer.from(jcs(manifest), 'utf8').toString('base64url') !== header) invalid()
    return manifest
  } catch {
    throw new Error('invalidIngestManifest')
  }
}

/** Matching closed wire content does not authenticate a receiver. Only the network owner can do that. */
export function validateIngestAck(request: IngestManifest, response: unknown): ValidatedIngestAck {
  try {
    const manifest = validateIngestManifest(request)
    const checked = validateAgainst<ObserverReceipt>(
      AckSchema,
      parseIngestJson(response, INGEST_LIMITS.responseBytes),
    )
    if (!checked.ok) invalid()
    const ack = checked.value
    for (const key of ['version', 'channel', 'destinationId', 'streamId', 'epoch', 'batchId'] as const)
      if (ack[key] !== manifest[key]) invalid()
    if (manifest.channel === 'usage' && ack.channel === 'usage') {
      let previous = -1
      for (const pair of ack.accepted) {
        const index = manifest.records.findIndex((record) => record.recordId === pair.recordId)
        if (index <= previous || manifest.records[index]?.recordDigest !== pair.recordDigest) invalid()
        previous = index
      }
    } else if (manifest.channel === 'trajectory' && ack.channel === 'trajectory') {
      if (ack.payloadDigest !== manifest.payloadDigest || ack.acceptedThrough !== manifest.toSeq) invalid()
    } else invalid()
    return freeze(ack) as ValidatedIngestAck
  } catch {
    throw new Error('invalidIngestAck')
  }
}
