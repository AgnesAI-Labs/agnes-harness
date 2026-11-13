import type { DatabaseSync } from 'node:sqlite'
import { integrityFailure } from './storage-observer-encoding.js'
import { observerSources } from './storage-observer-scan.js'

/** Privacy-only delegation edges. Never an inherited sequence range, pin or spending owner. */
export function observerPrivacyParents(
  db: DatabaseSync,
  initial: string,
): readonly { key: string; throughSeq: number }[] {
  const result: { key: string; throughSeq: number }[] = [],
    seen = new Set<string>()
  let key = initial
  for (;;) {
    if (seen.has(key) || seen.size >= 64) integrityFailure('invalid privacy ancestry')
    seen.add(key)
    observerSources(db, key)
    // Read only bounded owner metadata, never task input or a decoded task row.
    const owned = db
      .prepare(`SELECT
      CASE WHEN typeof(parent_key) = 'text' AND octet_length(parent_key) BETWEEN 1 AND 2048 THEN parent_key END AS key
      FROM child_tasks WHERE child_key = ?`)
      .get(key) as { key: string | null } | undefined
    if (!owned) return result.reverse()
    if (!owned.key) integrityFailure('invalid delegation ancestry')
    const sources = observerSources(db, owned.key)
    const throughSeq = sources.at(-1)?.throughSeq ?? 0
    result.push({ key: owned.key, throughSeq })
    key = owned.key
  }
}
