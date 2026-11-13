import type { DatabaseSync } from 'node:sqlite'
import { CoreError } from '@agnes/core'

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

/** Each transfer from SQLite is at most 16 KiB; no SELECT ever transfers the whole payload column. */
function* encodedChunks(db: DatabaseSync, key: string, seq: number): Generator<Uint8Array> {
  const header = db
    .prepare(`SELECT
      CASE WHEN typeof(v) = 'integer' AND v BETWEEN 1 AND 9007199254740991 THEN v END AS v,
      CASE WHEN typeof(ignorable) = 'integer' AND ignorable IN (0, 1) THEN ignorable END AS ignorable,
      (ignorable IS NULL OR (typeof(ignorable) = 'integer' AND ignorable IN (0, 1))) AS ignorable_valid
      FROM events WHERE session_key = ? AND seq = ?`)
    .get(key, seq) as { v: number | null; ignorable: number | null; ignorable_valid: number } | undefined
  if (!header || !Number.isSafeInteger(header.v) || header.ignorable_valid !== 1)
    integrityFailure('missing or invalid event header')
  yield Buffer.from(`{"seq":${seq},"v":${header.v}`)
  for (const [column, name, json] of fields) {
    const size = db
      .prepare(`SELECT octet_length(${column}) AS n FROM events WHERE session_key = ? AND seq = ?`)
      .get(key, seq) as { n: number | null }
    if (size.n === null) {
      if (['register', 'surface_op', 'source_event_seqs'].includes(column)) continue
      integrityFailure('missing event field')
    }
    yield Buffer.from(`,"${name}":${json ? '' : '"'}`)
    for (let at = 0; at < size.n; ) {
      const row = db
        .prepare(
          `SELECT substr(CAST(${column} AS BLOB), ?, ?) AS chunk FROM events WHERE session_key = ? AND seq = ?`,
        )
        .get(at + 1, CHUNK, key, seq) as { chunk: Uint8Array }
      let bytes = row.chunk
      // Do not split a UTF-8/WTF-8 sequence at a scalar chunk boundary.
      if (!json && at + bytes.length < size.n) {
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

/** Exact size pass before allocation, including JSON escaping, UTF-8 and all envelope fields. */
export async function encodedSize(
  db: DatabaseSync,
  key: string,
  seq: number,
  max: number,
  cooperate: Cooperate,
): Promise<number> {
  // A cheap lower bound refuses giant columns without even transferring their first chunk.
  const columns = fields.map(([column]) => `COALESCE(octet_length(${column}), 0)`).join(' + ')
  const floor = db
    .prepare(`SELECT ${columns} AS n FROM events WHERE session_key = ? AND seq = ?`)
    .get(key, seq) as { n: number } | undefined
  if (!floor) integrityFailure('missing event')
  if (floor.n > max) eventTooLarge()
  let size = 0
  for (const chunk of encodedChunks(db, key, seq)) {
    size += chunk.byteLength
    if (size > max) eventTooLarge()
    await cooperate()
  }
  return size
}

export async function encodeStoredRow(
  db: DatabaseSync,
  key: string,
  seq: number,
  size: number,
  cooperate: Cooperate,
): Promise<Buffer> {
  const encoded = Buffer.allocUnsafe(size)
  let offset = 0
  for (const chunk of encodedChunks(db, key, seq)) {
    encoded.set(chunk, offset)
    offset += chunk.length
    await cooperate()
  }
  if (offset !== size) integrityFailure('source changed during snapshot')
  await assertStructure(encoded, cooperate)
  return encoded
}

/** Count JSON values (including the root), not property names; root depth is zero. */
async function assertStructure(bytes: Uint8Array, cooperate: Cooperate): Promise<void> {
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
