import type { DatabaseSync } from 'node:sqlite'
import type { ReserveRequest } from '@agnes/core'

type Owner = NonNullable<ReserveRequest['owner']>

export function sqliteReservationDispatch(db: Pick<DatabaseSync, 'exec' | 'prepare'>) {
  // Like child_unbounded_floors, this optional capability is created by its first writer.
  const exists = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'budget_reservation_dispatch'",
  )
  return {
    owner(permitId: string): Owner | undefined {
      if (!exists.get()) return
      const row = db
        .prepare('SELECT owner FROM budget_reservation_dispatch WHERE permit_id = ?')
        .get(permitId)
      return row && JSON.parse(String(row.owner))
    },
    bind(permitId: string, owner: Owner) {
      db.exec(`CREATE TABLE IF NOT EXISTS budget_reservation_dispatch (
        permit_id TEXT PRIMARY KEY REFERENCES budget_reservations(permit_id), owner TEXT NOT NULL, spent INTEGER NOT NULL DEFAULT 0)`)
      db.prepare('INSERT INTO budget_reservation_dispatch (permit_id, owner) VALUES (?, ?)').run(
        permitId,
        JSON.stringify(owner),
      )
    },
    claim(permitId: string, generation: number) {
      if (!exists.get()) return false
      return (
        Number(
          db
            .prepare(`UPDATE budget_reservation_dispatch SET spent = 1 WHERE spent = 0
        AND permit_id = ? AND EXISTS (SELECT 1 FROM budget_reservations r WHERE r.permit_id = ?
        AND status = 'held' AND writer_generation = ? AND writer_generation = COALESCE(
        (SELECT generation FROM child_writer_gens WHERE root_task_id = r.root_task_id), 1))`)
            .run(permitId, permitId, generation).changes,
        ) === 1
      )
    },
  }
}
