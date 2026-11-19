import type { DatabaseSync } from 'node:sqlite'
import type { Event } from '@agnes/core'
import {
  type IntegrityState,
  verifyIntegrityRowCooperatively,
  verifyParsedIntegrityRow,
} from '@agnes/core-ledger/log/integrity'
import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import { preparedStatement } from './prepared-statements.js'
import {
  assertStructure,
  type Cooperate,
  encodeStoredRow,
  INTEGRITY_COLUMNS,
  integrityFailure,
  type StoredIntegrity,
} from './storage-observer-encoding.js'
import type { SourceRange } from './storage-observer-retention.js'
import { assertStoredHead } from './storage-sqlite-head.js'

export type Query = Parameters<PersistenceObserverReadPort['scanBounded']>[1]
type EncodedRow = Awaited<ReturnType<PersistenceObserverReadPort['scanBounded']>>['rows'][number]
export type SourceRow = Omit<EncodedRow, 'integrity'> & {
  key: string
  integrity: NonNullable<EncodedRow['integrity']>
}

/** Oldest physical source first. The same 64-level ancestry boundary is used by ordinary ledger reads. */
export function observerSources(db: DatabaseSync, key: string, cut?: number): SourceRange[] {
  assertStoredHead(db, key)
  const result: SourceRange[] = []
  const seen = new Set<string>()
  let upper = cut
  let requiredParentSeq = 0
  for (;;) {
    if (seen.has(key) || seen.size >= 64) integrityFailure('invalid ancestry')
    seen.add(key)
    if (preparedStatement(db, 'SELECT 1 FROM ledger_integrity_failure_v1 WHERE session_key = ?').get(key))
      integrityFailure('source has a persisted verification failure')
    const row = preparedStatement(
      db,
      `SELECT
        CASE WHEN typeof(format_version) = 'integer' AND format_version = 1 THEN format_version END AS format_version,
        parent_key,
        CASE WHEN typeof(boundary_seq) = 'integer' AND boundary_seq BETWEEN 0 AND 9007199254740991 THEN boundary_seq END AS boundary_seq,
        (boundary_seq IS NULL OR (typeof(boundary_seq) = 'integer' AND boundary_seq BETWEEN 0 AND 9007199254740991)) AS boundary_valid,
        CASE WHEN typeof(last_seq) = 'integer' AND last_seq BETWEEN 0 AND 9007199254740991 THEN last_seq END AS last_seq
        FROM (SELECT format_version, parent_key, boundary_seq,
          COALESCE((SELECT MAX(seq) FROM events WHERE session_key = sessions.session_key), boundary_seq, 0) AS last_seq
          FROM sessions WHERE session_key = ?)`,
    ).get(key) as
      | {
          format_version: number | null
          parent_key: string | null
          boundary_seq: number | null
          boundary_valid: number
          last_seq: number | null
        }
      | undefined
    if (row?.format_version !== 1 || row.boundary_valid !== 1 || row.last_seq === null)
      integrityFailure('session unavailable or invalid source metadata')
    const throughSeq = upper ?? row.last_seq
    const boundary = row.parent_key ? row.boundary_seq : 0
    if (
      !Number.isSafeInteger(throughSeq) ||
      throughSeq < 0 ||
      throughSeq > row.last_seq ||
      row.last_seq < requiredParentSeq ||
      boundary === null ||
      !Number.isSafeInteger(boundary) ||
      boundary < 0 ||
      (row.parent_key === null && row.boundary_seq !== null)
    )
      integrityFailure('invalid source cut or ancestry')
    if (throughSeq > boundary) result.unshift({ key, fromSeq: boundary + 1, throughSeq })
    if (!row.parent_key) return result
    upper = Math.min(throughSeq, boundary)
    requiredParentSeq = boundary
    key = row.parent_key
  }
}

const DIGEST = /^[0-9a-f]{64}$/
/** The bounded integrity metadata of one row must name a well-formed anchor or chain digest. */
export function checkedIntegrity(row: StoredIntegrity | undefined): NonNullable<EncodedRow['integrity']> {
  if (
    !row ||
    row.modeBytes > 6 ||
    row.digestBytes !== 64 ||
    (row.prevBytes !== null && row.prevBytes !== 64) ||
    (row.mode !== 'anchor' && row.mode !== 'chain') ||
    !row.digest ||
    !DIGEST.test(row.digest) ||
    (row.previousDigest !== null && !DIGEST.test(row.previousDigest))
  )
    integrityFailure('missing or malformed integrity evidence')
  return { mode: row.mode, previousDigest: row.previousDigest, digest: row.digest }
}
export function rowIntegrity(
  db: DatabaseSync,
  key: string,
  seq: number,
): NonNullable<EncodedRow['integrity']> {
  // Even corrupt metadata is transferred with fixed bounds; source payload columns are never selected here.
  return checkedIntegrity(
    preparedStatement(db, `SELECT ${INTEGRITY_COLUMNS} FROM events WHERE session_key = ? AND seq = ?`).get(
      key,
      seq,
    ) as StoredIntegrity | undefined,
  )
}

/** Check strict key bounds before the ordinary ancestry verifier transfers parent strings. */
export function strictObserverSources(db: DatabaseSync, key: string, cut: number) {
  const seen = new Set<string>()
  const ancestry: { key: string; boundary: number | null }[] = []
  for (let current: string | null = key; current !== null; ) {
    if (Buffer.byteLength(current) > 256 || seen.has(current) || seen.size >= 64)
      integrityFailure('strict source ancestry unavailable')
    seen.add(current)
    const row = db
      .prepare(`SELECT
      CASE WHEN octet_length(parent_key) <= 256 THEN parent_key END AS parent,
      (parent_key IS NULL OR octet_length(parent_key) <= 256) AS valid,
      CASE WHEN typeof(boundary_seq) = 'integer' AND boundary_seq BETWEEN 0 AND 9007199254740991
        THEN boundary_seq END AS boundary
      FROM sessions WHERE session_key = ?`)
      .get(current) as { parent: string | null; valid: number; boundary: number | null } | undefined
    if (row?.valid !== 1 || (row.parent !== null && typeof row.parent !== 'string'))
      integrityFailure('strict source ancestry unavailable')
    ancestry.push({ key: current, boundary: row.boundary })
    current = row.parent
  }
  return { sources: observerSources(db, key, cut), ancestry }
}

export async function page(
  db: DatabaseSync,
  sources: readonly SourceRange[],
  query: Query,
  cooperate: Cooperate,
) {
  const rows: SourceRow[] = []
  let sourceBytes = 0
  let nextSeq = query.fromSeq
  while (nextSeq <= query.toSeq && rows.length < query.limit) {
    const source = sources.find((range) => range.fromSeq <= nextSeq && range.throughSeq >= nextSeq)
    if (!source) integrityFailure('source sequence unavailable')
    const fit = rows.length > 0 ? query.maxBytes - sourceBytes : Number.POSITIVE_INFINITY
    const { size, encoded, integrity } = await encodeStoredRow(
      db,
      source.key,
      nextSeq,
      { max: query.maxEventBytes, fit },
      cooperate,
    )
    if (!encoded) break
    await assertStructure(encoded, cooperate)
    rows.push({ key: source.key, seq: nextSeq, encoded, integrity: checkedIntegrity(integrity) })
    sourceBytes += size
    nextSeq++
    if (sourceBytes >= query.maxBytes) break
  }
  return { rows, sourceBytes, nextSeq }
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
/**
 * Up to this many encoded bytes a row's digest is computed in one synchronous step from the value
 * just parsed, far below the 5 ms yield bound. Larger rows hash token by token and yield in
 * between. Both check the identical stored chain digest.
 */
const SYNCHRONOUS_DIGEST_BYTES = 64 * 1024
/**
 * Verifying a row is a pure function of the chain state before it, its source key, its stored
 * bytes and its stored integrity. Passes over the same new rows (usage scope inspection, then the
 * page context) repeat that computation, so its successful results for the most recent rows are
 * kept and reused only when all four inputs are identical, bytes compared in full. Nothing here
 * resumes a chain or skips a returned row; a failure is never kept. Bounded to 1 MiB of row bytes.
 */
type Verified = {
  encoded: Uint8Array
  integrity: SourceRow['integrity']
  before: IntegrityState
  after: IntegrityState
}
const verified = new Map<string, Verified>()
const VERIFIED_BYTES = 1024 * 1024
let verifiedBytes = 0
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength &&
  Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength))
const sameState = (a: IntegrityState, b: IntegrityState) =>
  a.lastSeq === b.lastSeq && a.legacyThroughSeq === b.legacyThroughSeq && a.headDigest === b.headDigest
function reuse(id: string, row: SourceRow, state: IntegrityState): IntegrityState | undefined {
  const known = verified.get(id)
  if (
    !known ||
    !sameState(known.before, state) ||
    known.integrity.mode !== row.integrity.mode ||
    known.integrity.previousDigest !== row.integrity.previousDigest ||
    known.integrity.digest !== row.integrity.digest ||
    !sameBytes(known.encoded, row.encoded)
  )
    return undefined
  return { ...known.after }
}
function keep(id: string, row: SourceRow, before: IntegrityState, after: IntegrityState): void {
  if (row.encoded.byteLength > VERIFIED_BYTES) return
  const previous = verified.get(id)
  if (previous) {
    verified.delete(id)
    verifiedBytes -= previous.encoded.byteLength
  }
  verified.set(id, {
    encoded: row.encoded.slice(),
    integrity: { ...row.integrity },
    before: { ...before },
    after: { ...after },
  })
  verifiedBytes += row.encoded.byteLength
  for (const [oldest, entry] of verified) {
    if (verifiedBytes <= VERIFIED_BYTES) break
    verified.delete(oldest)
    verifiedBytes -= entry.encoded.byteLength
  }
}
export async function verify(
  rows: readonly SourceRow[],
  state: IntegrityState,
  cooperate: Cooperate,
): Promise<IntegrityState> {
  for (const row of rows) {
    const id = `${row.key}\u0000${row.seq}`
    const repeated = reuse(id, row, state)
    if (repeated) {
      state = repeated
      await cooperate()
      continue
    }
    let event: Event
    try {
      event = JSON.parse(utf8.decode(row.encoded)) as Event
    } catch {
      integrityFailure('stored event cannot be decoded')
    }
    const input = { sessionKey: row.key, event, integrity: row.integrity }
    const before = state
    state =
      row.encoded.byteLength <= SYNCHRONOUS_DIGEST_BYTES
        ? verifyParsedIntegrityRow(input, state)
        : await verifyIntegrityRowCooperatively(input, state, cooperate)
    keep(id, row, before, state)
    await cooperate()
  }
  return state
}
