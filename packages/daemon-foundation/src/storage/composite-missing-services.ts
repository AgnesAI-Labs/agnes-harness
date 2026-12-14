import type { PluginRow } from '@agnes/plugin-runtime/host'
import { isPublicPluginDependencyName } from '@agnes/protocol/plugin-dependency'
import { ownsRow } from '../composite-desired.js'

/** Only a matching row's declared inject names may leave the worker's failure diagnostic. */
export function packageMissingServices(
  rows: readonly PluginRow[],
  failure: { phase: string; message: string },
  packageId: string,
): string[] {
  if (failure.phase !== 'dependency-missing' || failure.message.length > 64 * 1024) return []
  let report: unknown
  try {
    report = JSON.parse(failure.message)
  } catch {
    // Existing workers and persisted failures may only carry a generic message.
    return []
  }
  if (!Array.isArray(report)) return []
  const declared = new Map(
    rows
      .filter((row) => !row.disabled && ownsRow(row.plugin, packageId))
      .map((row) => [row.id, new Set(row.inject)]),
  )
  const missing = new Set<string>()
  for (const entry of report) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue
    const names = declared.get(entry[0])
    if (!names) continue
    for (const name of entry[1])
      if (typeof name === 'string' && names.has(name) && isPublicPluginDependencyName(name)) missing.add(name)
  }
  return [...missing].sort()
}
