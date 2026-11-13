import type { DatabaseSync } from 'node:sqlite'
import { CoreError } from '@agnes/core'
import { preparedStatement } from './prepared-statements.js'

/** Called inside the session creation/append transaction; never rewrites historical events. */
export function recordStoredHead(db: DatabaseSync, key: string, seq: number, digest: string | null): void {
  preparedStatement(
    db,
    'UPDATE sessions SET head_version = 1, head_seq = ?, head_digest = ? WHERE session_key = ?',
  ).run(seq, digest, key)
}

/** An atomic append watermark detects a removed tail. It never replaces full chain verification. */
export function assertStoredHead(db: DatabaseSync, key: string, seen = new Set<string>()): void {
  if (seen.has(key) || seen.size >= 64) throw new CoreError('E_LEDGER_INTEGRITY', 'invalid session ancestry')
  seen.add(key)
  // INTEGER affinity does not constrain stored types. Project fixed-shape metadata in SQLite
  // before transfer; validity flags distinguish corrupt values from legitimate nullable metadata.
  const session = preparedStatement(
    db,
    `SELECT parent_key,
      CASE WHEN typeof(head_version) = 'integer' AND head_version IN (0, 1) THEN head_version END AS head_version,
      CASE WHEN typeof(head_seq) = 'integer' AND head_seq BETWEEN 0 AND 9007199254740991 THEN head_seq END AS head_seq,
      (head_seq IS NULL OR (typeof(head_seq) = 'integer' AND head_seq BETWEEN 0 AND 9007199254740991)) AS seq_valid,
      CASE WHEN typeof(head_digest) = 'text' AND octet_length(head_digest) = 64 THEN head_digest END AS head_digest,
      (head_digest IS NULL OR (typeof(head_digest) = 'text' AND octet_length(head_digest) = 64)) AS digest_valid
      FROM sessions WHERE session_key = ?`,
  ).get(key) as
    | {
        parent_key: string | null
        head_version: number | null
        head_seq: number | null
        head_digest: string | null
        seq_valid: number
        digest_valid: number
      }
    | undefined
  const tail = preparedStatement(
    db,
    `SELECT
      CASE WHEN typeof(seq) = 'integer' AND seq BETWEEN 1 AND 9007199254740991 THEN seq END AS seq,
      CASE WHEN typeof(integrity_digest) = 'text' AND octet_length(integrity_digest) = 64 THEN integrity_digest END AS digest,
      (integrity_digest IS NULL OR (typeof(integrity_digest) = 'text' AND octet_length(integrity_digest) = 64)) AS digest_valid
      FROM events WHERE session_key = ? ORDER BY events.seq DESC LIMIT 1`,
  ).get(key) as { seq: number | null; digest: string | null; digest_valid: number } | undefined
  if (
    session?.seq_valid !== 1 ||
    session.digest_valid !== 1 ||
    (session.head_digest !== null && !/^[0-9a-f]{64}$/.test(session.head_digest)) ||
    (tail &&
      (!Number.isSafeInteger(tail.seq) ||
        tail.digest_valid !== 1 ||
        (tail.digest !== null && !/^[0-9a-f]{64}$/.test(tail.digest)))) ||
    (session.head_version !== 0 && session.head_version !== 1) ||
    (session.head_seq === null && session.head_version === 1) ||
    (session.head_seq !== null &&
      (session.head_seq !== (tail?.seq ?? 0) || session.head_digest !== (tail?.digest ?? null)))
  )
    throw new CoreError('E_LEDGER_INTEGRITY', 'stored ledger head does not match its append watermark')
  // A version-zero history still goes through authoritative chain verification in SessionLog.open.
  if (session.parent_key) assertStoredHead(db, session.parent_key, seen)
}
