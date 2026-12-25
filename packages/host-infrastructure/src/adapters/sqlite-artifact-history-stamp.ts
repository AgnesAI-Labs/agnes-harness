import type { DatabaseSync, StatementSync } from 'node:sqlite'

function isSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function checkAncestry(session: StatementSync, key: string): boolean {
  const seen = new Set<string>()
  let required = 0
  // Match scanRows' limit and keep walking even if a descendant's cut is below this edge.
  while (!seen.has(key) && seen.size < 64) {
    seen.add(key)
    const row = session.get(key)
    if (!row || (row.format_version !== 1 && row.format_version !== 2)) return false
    const { parent_key: parent, boundary_seq: boundary, own_head: head } = row
    if (!isSequence(head)) return false
    if (parent === null) return boundary === null && required <= head
    if (typeof parent !== 'string' || !parent || !isSequence(boundary) || required > (head || boundary))
      return false
    required = boundary
    key = parent
  }
  return false
}

/** Sample the ledger version even when just this key's ancestry is invalid. */
export function sqliteArtifactHistoryMarker(db: DatabaseSync) {
  let version: StatementSync | undefined
  let schema: StatementSync | undefined
  let changes: StatementSync | undefined
  let session: StatementSync | undefined

  return (key: string): { marker: string; ancestryValid: boolean } | undefined => {
    if (db.isOpen !== true || db.isTransaction !== false || !db.location('main')) return

    // Prepare on demand so failure to sample never prevents opening the ledger.
    version ??= db.prepare('PRAGMA main.data_version')
    schema ??= db.prepare('PRAGMA main.schema_version')
    session ??= db.prepare(`SELECT format_version, parent_key, boundary_seq,
      coalesce((SELECT max(seq) FROM main.events WHERE session_key = s.session_key), 0) AS own_head
      FROM main.sessions AS s WHERE session_key = ?`)
    if (!changes) {
      const statement = db.prepare('SELECT total_changes() AS count')
      statement.setReadBigInts(true)
      changes = statement
    }

    // data_version covers peer commits, including edits below the head anywhere in the chain.
    // On this connection, total_changes counts even rolled-back row writes; schema_version covers DDL.
    const before = version.get()?.data_version
    const ancestryValid = checkAncestry(session, key)
    const count = changes.get()?.count
    const cookie = schema.get()?.schema_version
    const after = version.get()?.data_version
    if (
      !isSequence(before) ||
      before !== after ||
      typeof count !== 'bigint' ||
      count < 0n ||
      !isSequence(cookie) ||
      db.isOpen !== true ||
      db.isTransaction !== false
    )
      return
    return { marker: `${before}:${count}:${cookie}`, ancestryValid }
  }
}
