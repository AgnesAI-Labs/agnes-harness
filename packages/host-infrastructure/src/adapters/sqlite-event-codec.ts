import { CoreError, type Event, type IntegrityRow } from '@agnes/core'
import type { SqlParam } from './storage-sqlite.js'
export type Row = {
  session_key: string
  seq: number
  ts: string
  id: string
  lane: Uint8Array
  type: string
  v: number
  actor: string
  origin: string
  trust: string
  register: string | null
  ignorable: number | null
  surface_op: string | null
  source_event_seqs: string | null
  data: string
  fields?: string | null
  integrity_mode: string | null
  integrity_prev: string | null
  integrity_digest: string | null
}

/**
 * Whether a register write erases its cell. This mirrors the rule the in-memory reference
 * implementation applies; the shared contract suite runs both adapters through it, so the two
 * cannot drift apart without a test going red.
 */
export function isTombstone(register: string, data: unknown): boolean {
  if (data === null) return true
  return (
    register === 'harness/entry' &&
    typeof data === 'object' &&
    (data as { tombstone?: unknown }).tombstone === true
  )
}

// A caller reaching a table handle passes plain values, so the conversion is checked rather than
// cast: an object arriving here is a caller bug, and a stated refusal beats whatever the driver
// would make of it.
export function toSqlParams(params: readonly unknown[]): SqlParam[] {
  return params.map((p, i) => {
    if (typeof p === 'string') {
      if (p.includes('\u0000'))
        throw new TypeError(`bind parameter ${i} contains NUL, unsafe for SQLite TEXT`)
      return p
    }
    if (p === null || typeof p === 'number' || typeof p === 'bigint' || p instanceof Uint8Array) return p
    throw new TypeError(`bind parameter ${i} is not a value SQLite can carry: ${typeof p}`)
  })
}

// A register cell key and a lane travel as bytes. See the DDL: a TEXT round-trip truncates either
// at the NUL that joins a harness/entry cell's two halves.
//
// The encoding is WTF-8, not UTF-8, and the difference is one JavaScript strings force on anyone
// storing them. A key half comes out of event data, which is JSON from a model or an extension, and
// JSON admits a lone surrogate: `Buffer.from('\ud800', 'utf8')` replaces it with U+FFFD, so two
// distinct ids differing only in their surrogate merged into one cell here while staying apart in
// the in-memory reference. WTF-8 encodes an unpaired surrogate as its own three bytes, so every
// string a JavaScript engine can hold survives the round trip. Well-formed text encodes exactly as
// UTF-8 does, so this is not a second encoding for anything that already worked.
export function keyBytes(key: string): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < key.length; i++) {
    let cp = key.charCodeAt(i)
    const next = key.charCodeAt(i + 1)
    if (cp >= 0xd800 && cp <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00)
      i++
    }
    if (cp < 0x80) out.push(cp)
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    else
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
  }
  return Uint8Array.from(out)
}
export function keyText(key: Uint8Array): string {
  let out = ''
  for (let i = 0; i < key.length; ) {
    const b = key[i] as number
    const len = b < 0x80 ? 1 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4
    let cp = len === 1 ? b : b & (len === 2 ? 0x1f : len === 3 ? 0x0f : 0x07)
    for (let j = 1; j < len; j++) cp = (cp << 6) | ((key[i + j] as number) & 0x3f)
    // fromCharCode, not fromCodePoint: a lone surrogate is not a code point, and fromCodePoint
    // refuses it. Everything else in range is the same value either way.
    out += cp <= 0xffff ? String.fromCharCode(cp) : String.fromCodePoint(cp)
    i += len
  }
  return out
}

// The file name has to be one-to-one. Two owners sharing a file share their tables, which is a
// cross-package read and write with no SQL in it at all — no ATTACH, neither containment layer
// touched. The previous derivation, `owner.replace(/[^a-z0-9._-]/g, '_')`, was not one-to-one:
// upper case is an unsafe character there, so `@A/x` and `@_/x` both became `___x`.
//
// Every byte outside the safe set becomes `_` followed by its two lower-case hex digits, and `_`
// escapes itself, so the mapping is decodable and therefore injective by construction rather than
// by an assumption about which owners exist. The bytes are the same WTF-8 `keyBytes` produces, so an
// owner carrying a lone surrogate is distinguished too. Output is lower case throughout, which keeps
// two owners from colliding on a case-insensitive filesystem as well. An owner long enough to
// overrun the platform's name limit fails to open the file, which is a refusal, not a shared file.
const OWNER_SAFE = /[a-z0-9.-]/
export function ownerFile(owner: string): string {
  let out = ''
  for (const b of keyBytes(owner)) {
    const c = String.fromCharCode(b)
    out += b < 0x80 && c !== '_' && OWNER_SAFE.test(c) ? c : `_${b.toString(16).padStart(2, '0')}`
  }
  return out
}

// SQLite checks stored size before transferring data to JS, so a preview replaces the payload it
// would otherwise carry whole. Only display payload is replaced: the three model-visible types keep
// their envelope fields, and an ignorable extension row becomes the omission marker. A row that
// carries ledger state is read byte for byte, because the projection folds it and a placeholder is
// either rejected (decision/state is schema- and digest-checked) or silently replaces that state:
//   - any row that materializes a register, whatever its type, and
//   - any built-in type. `isEventType` is EVENT_TYPES or the `x/<name>/<rest>` extension pattern
//     (`packages/protocol/src/constants.ts`), so a valid row outside that namespace is a built-in
//     ledger row, and a type added to EVENT_TYPES later is preserved without touching this SQL.
// Raw scans and integrity scans always read the original.
const PREVIEW_CONTENT = '[{"type":"text","text":"[Large stored event omitted from unverified preview]"}]'
export const LEAN_COLUMNS = `session_key, seq, ts, id,
  CASE WHEN octet_length(data) > 16384 AND register IS NULL AND type LIKE 'x/%' AND ignorable = 1
    THEN 'x/agnes/preview-omitted' ELSE type END AS type,
  lane, v, actor, origin, trust, register, ignorable, surface_op, source_event_seqs,
  CASE WHEN octet_length(data) <= 16384 THEN data
    WHEN register IS NOT NULL THEN data
    WHEN type = 'user/message' THEN json_object('content', json('${PREVIEW_CONTENT}'), 'kind', json_extract(data, '$.kind'))
    WHEN type = 'assistant/message' THEN json_object('content', json('${PREVIEW_CONTENT}'), 'stopReason', json_extract(data, '$.stopReason'))
    WHEN type = 'tool/result' THEN json_object(
      'toolUseId', json_extract(data, '$.toolUseId'), 'content', json('${PREVIEW_CONTENT}'),
      'isError', json_extract(data, '$.isError'), 'code', json_extract(data, '$.code'),
      'cancelledBy', json_extract(data, '$.cancelledBy'), 'enforcement', json_extract(data, '$.enforcement'))
    WHEN type LIKE 'x/%' AND ignorable = 1 THEN '{"content":${PREVIEW_CONTENT}}'
    ELSE data END AS data`

export function rowToEvent(r: Row): Event {
  return {
    seq: r.seq,
    ts: r.ts,
    id: r.id,
    type: r.type,
    lane: keyText(r.lane),
    v: r.v,
    actor: JSON.parse(r.actor),
    origin: r.origin,
    trust: r.trust as Event['trust'],
    data: JSON.parse(r.data),
    ...(r.register ? { register: r.register } : {}),
    ...(r.ignorable ? { ignorable: true as const } : {}),
    ...(r.surface_op ? { surfaceOp: JSON.parse(r.surface_op) } : {}),
    ...(r.source_event_seqs ? { sourceEventSeqs: JSON.parse(r.source_event_seqs) } : {}),
  } as Event
}

export function rowToIntegrity(r: Row): IntegrityRow {
  let event: Event
  try {
    event = rowToEvent(r)
    if (r.fields) Object.assign(event, { ledgerContext: JSON.parse(r.fields) })
  } catch {
    throw new CoreError('E_LEDGER_INTEGRITY', 'stored event cannot be decoded', { seq: r.seq })
  }
  const empty = r.integrity_mode === null && r.integrity_prev === null && r.integrity_digest === null
  if (empty) return { sessionKey: r.session_key, event, integrity: null }
  if ((r.integrity_mode !== 'anchor' && r.integrity_mode !== 'chain') || r.integrity_digest === null)
    throw new CoreError('E_LEDGER_INTEGRITY', 'malformed stored integrity metadata', { seq: r.seq })
  return {
    sessionKey: r.session_key,
    event,
    integrity: {
      mode: r.integrity_mode,
      previousDigest: r.integrity_prev,
      digest: r.integrity_digest,
    },
  }
}
