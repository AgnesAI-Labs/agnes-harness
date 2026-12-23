import type { DatabaseSync, StatementSync } from 'node:sqlite'

/** Read a cheap invalidation hint from this ledger connection, outside any transaction. */
export function sqliteHistoryReadMarker(db: DatabaseSync) {
  let version: StatementSync | undefined
  let changes: StatementSync | undefined
  let root: StatementSync | undefined

  return (key: string): string | undefined => {
    if (db.isOpen !== true || db.isTransaction !== false || !db.location('main')) return

    // Prepare lazily so an unavailable hint cannot change whether storage opens.
    version ??= db.prepare('PRAGMA main.data_version')
    root ??= db.prepare(
      'SELECT 1 FROM main.sessions WHERE session_key = ? AND parent_key IS NULL AND boundary_seq IS NULL',
    )
    if (!changes) {
      const statement = db.prepare('SELECT total_changes() AS count')
      statement.setReadBigInts(true)
      changes = statement
    }

    // Other connections can commit during sampling. Bracket the eligibility read with data_version.
    // total_changes() covers writes on this connection, including changes later rolled back.
    const before = version.get()?.data_version
    if (!root.get(key)) return
    const count = changes.get()?.count
    const after = version.get()?.data_version
    if (
      typeof before !== 'number' ||
      !Number.isSafeInteger(before) ||
      before < 0 ||
      before !== after ||
      typeof count !== 'bigint' ||
      count < 0n ||
      db.isTransaction !== false
    )
      return
    return `${before}:${count}`
  }
}
