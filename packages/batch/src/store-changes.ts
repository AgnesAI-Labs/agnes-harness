import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Store } from './contracts.js'

const readers = new WeakMap<Store, () => string | undefined>()

/** Register only the connection that backs this instance of the owned store. */
export function trackStoreChanges(store: Store, database: DatabaseSync): void {
  let statement: StatementSync | undefined
  readers.set(store, () => {
    // total_changes covers this connection; data_version covers commits from other connections.
    statement ??= database.prepare(
      'SELECT CAST(total_changes() AS TEXT) AS local, CAST(data_version AS TEXT) AS other FROM pragma_data_version',
    )
    const row = statement.get()
    if (typeof row?.local === 'string' && typeof row.other === 'string') return `${row.local}:${row.other}`
  })
}

export function readStoreChanges(store: Store): string | undefined {
  try {
    return readers.get(store)?.()
  } catch {
    // The optimization is optional. An unavailable marker requires normal discovery.
    return undefined
  }
}
