import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export function readMinimalCostRows(ledger: string | undefined) {
  const costs: unknown[] = []
  if (ledger && existsSync(ledger)) {
    const db = new DatabaseSync(ledger, { readOnly: true })
    try {
      for (const r of db
        .prepare("SELECT seq, session_key, origin, data FROM events WHERE type = 'cost/ledger' ORDER BY seq")
        .iterate()) {
        const d = JSON.parse(String(r.data))
        costs.push({
          sessionKey: r.session_key,
          seq: r.seq,
          producer: d.producer ?? d.caller ?? d.purpose ?? r.origin,
          effectId: d.effectId ?? null,
          sourceTurn: d.sourceTurn ?? null,
          interrupted: d.interrupted ?? false,
          tokens: d.tokens ?? null,
          cacheRead: d.tokens?.cacheRead ?? null,
        })
      }
    } finally {
      db.close()
    }
  }
  return costs
}
