import { join } from 'node:path'
import { jcs } from '@agnes/protocol'
import { reconstructionUnknown } from './trajectory-spool-reconstruction-values.js'
import { readTrajectoryTransition } from './trajectory-spool-recovery.js'
import { closed, prefix, same, snapshot } from './trajectory-spool-values.js'
import type { CatalogPrefix } from './usage-checkpoint-contract.js'
import { isMissing, readUsageFile, usageNames } from './usage-journal.js'

export async function catalogAbsent(directory: string, signal: AbortSignal): Promise<boolean> {
  try {
    for await (const _name of usageNames(directory, signal)) return false
    return true
  } catch (error) {
    if (isMissing(error)) return true
    throw error
  }
}
/** Inspect only the fixed existing slots/header BEFORE attempting old-prefix replay. */
export async function reconstructionHeader(input: {
  directory: string
  namespace: string
  outside: CatalogPrefix
  quota: number
  signal: AbortSignal
}): Promise<CatalogPrefix | undefined> {
  let chosen: CatalogPrefix | undefined,
    other = false
  for (const name of [
    'publication-a.json',
    'publication-b.json',
    'publication-a.json.tmp',
    'publication-b.json.tmp',
  ]) {
    input.signal.throwIfAborted()
    let bytes: Buffer
    try {
      bytes = readUsageFile(join(input.directory, name), 16384)
    } catch (error) {
      if (isMissing(error)) continue
      throw error
    }
    const slot = snapshot<{
      version: number
      namespace: string
      previous: CatalogPrefix | null
      next: CatalogPrefix
      state: string
    }>(bytes, 16384)
    closed(slot, 'namespace,next,previous,state,version')
    if (
      slot.version !== 1 ||
      slot.namespace !== input.namespace ||
      bytes.toString('utf8') !== `${jcs(slot)}\n` ||
      !['candidate', 'published'].includes(slot.state)
    )
      reconstructionUnknown()
    const next = prefix(slot.next, input.quota)
    if (slot.previous === null && next.sequence === 1 && next.id !== input.outside.id) {
      if (slot.state !== 'candidate' || (chosen && !same(chosen, next))) reconstructionUnknown()
      chosen = next
    } else other = true
  }
  if (chosen) {
    if (other) reconstructionUnknown()
    await readTrajectoryTransition({ ...input, outside: chosen, pending: undefined })
  }
  return chosen
}

/** Recovery never treats an unknown surviving file as proof of a clean new generation. */
export async function reconstructionNames(directory: string, signal: AbortSignal): Promise<void> {
  try {
    for await (const name of usageNames(directory, signal)) {
      if (
        name !== 'writer.lock' &&
        !/^catalog-v1-[0-9]{10}\.jsonl$/.test(name) &&
        !/^publication-[ab]\.json(?:\.tmp)?$/.test(name) &&
        !/^metadata-v1-(?:root|[0-9]{10}\.page)(?:\.tmp)?$/.test(name)
      )
        reconstructionUnknown()
    }
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}
