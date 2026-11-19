import type { DatabaseSync } from 'node:sqlite'
import { CoreError } from '@agnes/core'
import { preparedStatement } from './prepared-statements.js'

export const OBSERVER_PAGE_BYTES = 1024 * 1024
export const OBSERVER_EVENT_BYTES = 4 * OBSERVER_PAGE_BYTES
const CHUNK = 16 * 1024
export function eventTooLarge(): never {
  throw new CoreError(
    'E_STORAGE_FAULT',
    'eventTooLarge: observer source exceeds its encoded or structural limit',
  )
}
export function integrityFailure(message: string): never {
  throw new CoreError('E_LEDGER_INTEGRITY', `observer source integrity: ${message}`)
}
export type Cooperate = (force?: boolean) => Promise<void>

// JSON columns are copied as originally stored, never parsed and reserialized. Scalar columns
// acquire the JSON quoting that the split-column storage format leaves implicit.
const fields = [
  ['ts', 'ts', false],
  ['id', 'id', false],
  ['type', 'type', false],
  ['lane', 'lane', false],
  ['actor', 'actor', true],
  ['origin', 'origin', false],
  ['trust', 'trust', false],
  ['data', 'data', true],
  ['register', 'register', false],
  ['surface_op', 'surfaceOp', true],
  ['source_event_seqs', 'sourceEventSeqs', true],
] as const

function quotedChunk(bytes: Uint8Array): Uint8Array {
  let i = 0
  while (i < bytes.length) {
    const b = bytes[i] as number
    if (b === 34 || b === 92 || b < 32 || b === 0xed) break
    i++
  }
  // Most scalar columns need no escaping at all: their stored bytes are already the JSON content.
  if (i === bytes.length) return bytes
  const parts: Uint8Array[] = []
  let start = 0
  for (; i < bytes.length; i++) {
    const b = bytes[i] as number
    let escapedBytes: string | undefined
    let take = 1
    if (b === 34) escapedBytes = '\\"'
    else if (b === 92) escapedBytes = '\\\\'
    else if (b < 32) {
      escapedBytes =
        ({ 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' } as Record<number, string>)[b] ??
        `\\u${b.toString(16).padStart(4, '0')}`
    } else if (b === 0xed && (bytes[i + 1] as number) >= 0xa0 && (bytes[i + 1] as number) <= 0xbf) {
      // The lane is WTF-8; JSON represents an unpaired surrogate with a Unicode escape.
      const cp = ((b & 15) << 12) | (((bytes[i + 1] as number) & 63) << 6) | ((bytes[i + 2] as number) & 63)
      escapedBytes = `\\u${cp.toString(16)}`
      take = 3
    }
    if (escapedBytes) {
      parts.push(bytes.subarray(start, i), Buffer.from(escapedBytes))
      i += take - 1
      start = i + 1
    }
  }
  parts.push(bytes.subarray(start))
  return Buffer.concat(parts)
}

/** A row's integrity metadata, transferred with fixed bounds even when corrupt; never trusted unchecked. */
export type StoredIntegrity = {
  mode: string | null
  previousDigest: string | null
  digest: string | null
  modeBytes: number
  prevBytes: number | null
  digestBytes: number
}
// Source payload columns are never selected here.
export const INTEGRITY_COLUMNS = `substr(integrity_mode, 1, 7) AS mode,
    substr(integrity_prev, 1, 65) AS previousDigest, substr(integrity_digest, 1, 65) AS digest,
    octet_length(integrity_mode) AS modeBytes, octet_length(integrity_prev) AS prevBytes, octet_length(integrity_digest) AS digestBytes`
type Header = StoredIntegrity & {
  v: number | null
  ignorable: number | null
  ignorable_valid: number
  n: number
} & Record<`n${number}`, number | null>
// One fixed-shape metadata row: header fields, every column's byte length and their sum, the cheap
// lower bound that refuses giant columns without transferring any of their bytes, and the row's
// bounded integrity metadata.
const HEADER = `SELECT ${INTEGRITY_COLUMNS},
  CASE WHEN typeof(v) = 'integer' AND v BETWEEN 1 AND 9007199254740991 THEN v END AS v,
  CASE WHEN typeof(ignorable) = 'integer' AND ignorable IN (0, 1) THEN ignorable END AS ignorable,
  (ignorable IS NULL OR (typeof(ignorable) = 'integer' AND ignorable IN (0, 1))) AS ignorable_valid,
  ${fields.map(([column], i) => `octet_length(${column}) AS n${i}`).join(', ')},
  ${fields.map(([column]) => `COALESCE(octet_length(${column}), 0)`).join(' + ')} AS n
  FROM events WHERE session_key = ? AND seq = ?`
// Used only when all columns together are at most one chunk, so this transfer is also bounded.
const WHOLE = `SELECT ${fields.map(([column], i) => `CAST(${column} AS BLOB) AS c${i}`).join(', ')}
  FROM events WHERE session_key = ? AND seq = ?`
const PART = fields.map(
  ([column]) =>
    `SELECT substr(CAST(${column} AS BLOB), ?, ?) AS chunk FROM events WHERE session_key = ? AND seq = ?`,
)
const OPTIONAL = new Set(['register', 'surface_op', 'source_event_seqs'])
const N_KEYS = fields.map((_, i) => `n${i}`),
  C_KEYS = fields.map((_, i) => `c${i}`)
const PREFIX = fields.map(([, name, json]) => Buffer.from(`,"${name}":${json ? '' : '"'}`))
const QUOTE = Buffer.from('"'),
  IGNORABLE = Buffer.from(',"ignorable":true'),
  CLOSE = Buffer.from('}')

/** Each transfer from SQLite is at most 16 KiB; no SELECT ever transfers more than one chunk. */
function* encodedChunks(db: DatabaseSync, key: string, seq: number, header: Header): Generator<Uint8Array> {
  if (!Number.isSafeInteger(header.v) || header.ignorable_valid !== 1)
    integrityFailure('missing or invalid event header')
  yield Buffer.from(`{"seq":${seq},"v":${header.v}`)
  const whole =
    header.n <= CHUNK
      ? (preparedStatement(db, WHOLE).get(key, seq) as Record<string, Uint8Array | null> | undefined)
      : undefined
  if (header.n <= CHUNK && !whole) integrityFailure('source changed during snapshot')
  for (let index = 0; index < fields.length; index++) {
    const [column, , json] = fields[index] as (typeof fields)[number]
    const n = header[N_KEYS[index] as `n${number}`]
    if (n === null || n === undefined) {
      if (OPTIONAL.has(column)) continue
      integrityFailure('missing event field')
    }
    yield PREFIX[index] as Buffer
    if (whole) {
      const bytes = whole[C_KEYS[index] as string]
      if (!(bytes instanceof Uint8Array) || bytes.length !== n)
        integrityFailure('source changed during snapshot')
      if (n) yield json ? bytes : quotedChunk(bytes)
    } else
      for (let at = 0; at < n; ) {
        const row = preparedStatement(db, PART[index] as string).get(at + 1, CHUNK, key, seq) as
          | { chunk: Uint8Array }
          | undefined
        let bytes = row?.chunk ?? new Uint8Array()
        // Do not split a UTF-8/WTF-8 sequence at a scalar chunk boundary.
        if (!json && at + bytes.length < n) {
          let end = bytes.length - 1
          while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--
          if ((bytes[end] as number) >= 0xc0) bytes = bytes.subarray(0, end)
        }
        if (!bytes.length) integrityFailure('empty source chunk')
        at += bytes.length
        yield json ? bytes : quotedChunk(bytes)
      }
    if (!json) yield QUOTE
  }
  if (header.ignorable) yield IGNORABLE
  yield CLOSE
}

/**
 * The exact envelope bytes, read once, including JSON escaping, UTF-8 and all envelope fields.
 * Above `max` the event is refused. Above `fit` (the rest of a page) the row is still sized exactly,
 * so an oversized event is refused at the same row as before, but its bytes are not kept.
 * The row's bounded integrity metadata comes from the same header read.
 */
export async function encodeStoredRow(
  db: DatabaseSync,
  key: string,
  seq: number,
  limits: { max: number; fit: number },
  cooperate: Cooperate,
): Promise<{ size: number; encoded?: Buffer; integrity: StoredIntegrity }> {
  const header = preparedStatement(db, HEADER).get(key, seq) as Header | undefined
  if (!header) integrityFailure('missing event')
  if (header.n > limits.max) eventTooLarge()
  const parts: Uint8Array[] = []
  let size = 0
  let keep = true
  // A row of at most one chunk is a single bounded transfer: it is assembled without yielding.
  const chunked = header.n > CHUNK
  for (const chunk of encodedChunks(db, key, seq, header)) {
    size += chunk.byteLength
    if (size > limits.max) eventTooLarge()
    if (keep && size > limits.fit) {
      keep = false
      parts.length = 0
    }
    if (keep) parts.push(chunk)
    if (chunked) await cooperate()
  }
  if (!chunked) await cooperate()
  const { mode, previousDigest, digest, modeBytes, prevBytes, digestBytes } = header
  const integrity = { mode, previousDigest, digest, modeBytes, prevBytes, digestBytes }
  return keep ? { size, encoded: Buffer.concat(parts, size), integrity } : { size, integrity }
}

/** Count JSON values (including the root), not property names; root depth is zero. */
export async function assertStructure(bytes: Uint8Array, cooperate: Cooperate): Promise<void> {
  // Open containers: whether each is an object, and whether it next expects a property name. A value
  // is refused before a 66th container is opened, so 65 entries always suffice.
  const object = new Uint8Array(65)
  const key = new Uint8Array(65)
  let depth = 0
  let primitive = false
  let nodes = 0
  let cooperateAt = 0
  const value = () => {
    if (++nodes > 65_536 || depth > 64) eventTooLarge()
  }
  for (let at = 0; at < bytes.length; at++) {
    if (at >= cooperateAt) {
      await cooperate()
      cooperateAt = at + CHUNK
    }
    const b = bytes[at] as number
    if (b === 34) {
      if (!(depth && key[depth - 1])) value()
      primitive = false
      // Skip the string body: its closing quote is the first one after an even run of backslashes.
      // An unterminated string extends to the end, as JSON parsing will then refuse it.
      for (let end = at; ; ) {
        end = bytes.indexOf(34, end + 1)
        if (end < 0) {
          at = bytes.length
          break
        }
        let slashes = 0
        while (bytes[end - 1 - slashes] === 92) slashes++
        if (slashes % 2 === 0) {
          at = end
          break
        }
      }
      continue
    }
    if (b === 32 || b === 9 || b === 10 || b === 13) {
      primitive = false
      continue
    }
    if (b === 123 || b === 91) {
      value()
      object[depth] = key[depth] = b === 123 ? 1 : 0
      depth++
      primitive = false
    } else if (b === 125 || b === 93) {
      if (depth) depth--
      primitive = false
    } else if (b === 58) {
      if (depth) key[depth - 1] = 0
      primitive = false
    } else if (b === 44) {
      if (depth) key[depth - 1] = object[depth - 1] as number
      primitive = false
    } else if (!primitive) {
      value()
      primitive = true
    }
  }
}
