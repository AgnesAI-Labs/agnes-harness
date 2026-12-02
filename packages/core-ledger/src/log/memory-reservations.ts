import type { ReservationRecord } from '@agnes/core-child-control/child/types'
import { budgetEffectIdError } from '@agnes/extension-api'

const namespaces = ['preflight:', 'preflight-u16:']
const namespaceOf = (id: string) => namespaces.find((prefix) => id.startsWith(prefix))

// Session keys can themselves contain colons. Index each delimiter so nested keys retain literal
// prefix semantics. Session-prefix lookups visit only the matching bucket, including nested keys.
function* sessionPrefixes(effectId: string) {
  const namespace = namespaceOf(effectId)
  if (!namespace) return
  for (let end = effectId.indexOf(':', namespace.length); end !== -1; end = effectId.indexOf(':', end + 1))
    yield effectId.slice(0, end + 1)
}

/** Index only held permits for recovery while retaining all identities for idempotent reserve/settle. */
export class MemoryReservations {
  readonly byId = new Map<string, ReservationRecord>()
  private readonly held = new Set<ReservationRecord>()
  private readonly byPrefix = new Map<string, Set<ReservationRecord>>()

  add(row: ReservationRecord) {
    this.byId.set(row.permitId, row)
    this.held.add(row)
    for (const prefix of sessionPrefixes(row.effectId)) {
      const rows = this.byPrefix.get(prefix)
      if (rows) rows.add(row)
      else this.byPrefix.set(prefix, new Set([row]))
    }
  }

  finish(row: ReservationRecord, status: Exclude<ReservationRecord['status'], 'held'>) {
    row.status = status
    this.held.delete(row)
    for (const prefix of sessionPrefixes(row.effectId)) {
      const rows = this.byPrefix.get(prefix)
      if (rows?.delete(row) && rows.size === 0) this.byPrefix.delete(prefix)
    }
  }

  listHeld(prefix: string) {
    const error = budgetEffectIdError(prefix)
    if (error) throw error
    const namespace = namespaceOf(prefix)
    const indexed = namespace && prefix.length > namespace.length && prefix.endsWith(':')
    const rows = indexed ? this.byPrefix.get(prefix) : this.held
    const result: Pick<ReservationRecord, 'effectId' | 'permitId'>[] = []
    for (const { effectId, permitId } of rows ?? [])
      if (indexed || effectId.startsWith(prefix)) result.push({ effectId, permitId })
    return result
  }

  lookup(rootTaskId: string, effectId: string, requestHash: string) {
    const error = budgetEffectIdError(effectId)
    if (error) throw error
    const row = this.find(rootTaskId, effectId)
    return row?.requestHash === requestHash ? row : null
  }

  find(rootTaskId: string, effectId: string) {
    for (const row of this.byId.values())
      if (row.rootTaskId === rootTaskId && row.effectId === effectId) return row
  }
}
