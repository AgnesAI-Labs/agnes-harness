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

function quotedChunk(bytes: Uint8Array): Buffer {
  const parts: Uint8Array[] = []
  let start = 0
  for (let i = 0; i < bytes.length; i++) {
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

type Header = { v: number | null; ignorable: number | null; ignorable_valid: number; n: number } & Record<
  `n${number}`,
  number | null
>
// One fixed-shape metadata row: header fields, every column's byte length and their sum, the cheap
// lower bound that refuses giant columns without transferring any of their bytes.
const HEADER = `SELECT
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
  for (const [index, [column, name, json]] of fields.entries()) {
    const n = header[`n${index}`]
    if (n === null || n === undefined) {
      if (OPTIONAL.has(column)) continue
      integrityFailure('missing event field')
    }
    yield Buffer.from(`,"${name}":${json ? '' : '"'}`)
    if (whole) {
      const bytes = whole[`c${index}`]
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
    if (!json) yield Buffer.from('"')
  }
  if (header.ignorable) yield Buffer.from(',"ignorable":true')
  yield Buffer.from('}')
}

/**
 * The exact envelope bytes, read once, including JSON escaping, UTF-8 and all envelope fields.
 * Above `max` the event is refused. Above `fit` (the rest of a page) the row is still sized exactly,
 * so an oversized event is refused at the same row as before, but its bytes are not kept.
 */
export async function encodeStoredRow(
  db: DatabaseSync,
  key: string,
  seq: number,
  limits: { max: number; fit: number },
  cooperate: Cooperate,
): Promise<{ size: number; encoded?: Buffer }> {
  const header = preparedStatement(db, HEADER).get(key, seq) as Header | undefined
  if (!header) integrityFailure('missing event')
  if (header.n > limits.max) eventTooLarge()
  const parts: Uint8Array[] = []
  let size = 0
  let keep = true
  for (const chunk of encodedChunks(db, key, seq, header)) {
    size += chunk.byteLength
    if (size > limits.max) eventTooLarge()
    if (keep && size > limits.fit) {
      keep = false
      parts.length = 0
    }
    if (keep) parts.push(chunk)
    await cooperate()
  }
  return keep ? { size, encoded: Buffer.concat(parts, size) } : { size }
}

/** Count JSON values (including the root), not property names; root depth is zero. */
export async function assertStructure(bytes: Uint8Array, cooperate: Cooperate): Promise<void> {
  const stack: { object: boolean; key: boolean }[] = []
  let string = false
  let escaped = false
  let primitive = false
  let nodes = 0
  const value = () => {
    if (++nodes > 65_536 || stack.length > 64) eventTooLarge()
  }
  for (let at = 0; at < bytes.length; at++) {
    if (at % CHUNK === 0) await cooperate()
    const b = bytes[at] as number
    if (string) {
      if (escaped) escaped = false
      else if (b === 92) escaped = true
      else if (b === 34) string = false
      continue
    }
    if (b === 32 || b === 9 || b === 10 || b === 13) {
      primitive = false
      continue
    }
    const top = stack.at(-1)
    if (b === 34) {
      if (!top?.key) value()
      string = true
      primitive = false
    } else if (b === 123 || b === 91) {
      value()
      stack.push({ object: b === 123, key: b === 123 })
      primitive = false
    } else if (b === 125 || b === 93) {
      stack.pop()
      primitive = false
    } else if (b === 58) {
      if (top) top.key = false
      primitive = false
    } else if (b === 44) {
      if (top) top.key = top.object
      primitive = false
    } else if (!primitive) {
      value()
      primitive = true
    }
  }
}
