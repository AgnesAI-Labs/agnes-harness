import type { DatabaseSync } from 'node:sqlite'
import { budgetEffectIdError } from '@agnes/extension-api'

const HELD =
  "SELECT effect_id AS effectId, permit_id AS permitId FROM budget_reservations WHERE status = 'held'"
export const HELD_BY_PREFIX = HELD + " AND effect_id >= :prefix AND effect_id < (:prefix || X'FF')"

export function heldReservationsByPrefix(db: Pick<DatabaseSync, 'prepare'>) {
  const utf8 = db.prepare('PRAGMA encoding').get()?.encoding === 'UTF-8'
  const query = db.prepare(utf8 ? HELD_BY_PREFIX : HELD + ' AND instr(effect_id, :prefix) = 1')
  return async (prefix: string) => {
    const error = budgetEffectIdError(prefix)
    if (error) throw error
    return query.all({ prefix }) as { effectId: string; permitId: string }[]
  }
}
