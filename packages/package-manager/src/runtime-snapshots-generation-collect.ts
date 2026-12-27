import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { renameDirectoryNoReplaceSync, renameWriteThroughSync } from '@agnes/system-node'
import { pidExists } from '@agnes/system-node/owner-lock'
import type { ProcessLiveness } from './runtime-snapshots-generations.js'

export const OWNER_FILE = 'owner.json'
export const ADOPTERS_DIR = 'adopters'
export const UNOWNED_GRACE_MS = 10 * 60_000

/** A process recorded as holding a generation: its pid, and its start identity when one was known. */
export type Holder = Readonly<{ pid: number; startId?: string }>
export type HolderRecords = Map<string, string>

function parseHolder(bytes: string): Holder | undefined {
  try {
    const value = JSON.parse(bytes) as { pid?: unknown; startId?: unknown } | null
    if (!value || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return undefined
    return {
      pid: value.pid as number,
      ...(typeof value.startId === 'string' && value.startId ? { startId: value.startId } : {}),
    }
  } catch {
    return undefined
  }
}

async function isRunning(holder: Holder, liveness: ProcessLiveness | undefined): Promise<boolean> {
  if (holder.startId !== undefined && liveness) {
    try {
      return await liveness.isRunning(holder.pid, holder.startId)
    } catch {
      return true
    }
  }
  return pidExists(holder.pid)
}

/** Capture the records used by liveness probes, or stand down when they cannot safely be read. */
function holderRecords(directory: string, checkOwner: boolean): HolderRecords | undefined {
  const records: HolderRecords = new Map()
  const adopters = join(directory, ADOPTERS_DIR)
  let names: string[]
  try {
    names = readdirSync(adopters)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    names = []
  }
  const files = names.map((name) => join(ADOPTERS_DIR, name))
  if (checkOwner) files.push(OWNER_FILE)
  for (const file of files) {
    const path = join(directory, file)
    let bytes: string | undefined
    try {
      bytes = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
      if (file !== OWNER_FILE) continue // The adopter was released after enumeration.
    }
    if (bytes === undefined || !parseHolder(bytes)) {
      try {
        // A creator writes owner.json first, and the directory's age covers a missing or torn write.
        if (Date.now() - statSync(file === OWNER_FILE ? directory : path).mtimeMs < UNOWNED_GRACE_MS)
          return undefined
      } catch (error) {
        if (file === OWNER_FILE || (error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
        continue
      }
    }
    if (bytes !== undefined) records.set(file, bytes)
  }
  return records
}

export async function probeHolders(
  directory: string,
  checkOwner: boolean,
  liveness: ProcessLiveness | undefined,
): Promise<HolderRecords | undefined> {
  const records = holderRecords(directory, checkOwner)
  if (!records) return undefined
  for (const bytes of records.values()) {
    const holder = parseHolder(bytes)
    if (holder && (await isRunning(holder, liveness))) return undefined
  }
  return records
}

/** A claim can be deleted only while the records used by the liveness probes still match. */
export function holdersMatch(directory: string, checkOwner: boolean, probed: HolderRecords): boolean {
  const current = holderRecords(directory, checkOwner)
  return (
    current !== undefined &&
    current.size === probed.size &&
    [...current].every(([file, bytes]) => probed.get(file) === bytes)
  )
}

export function restoreClaim(path: string, directory: string): void {
  try {
    if (sep === '\\') {
      // Windows refuses to replace a directory in MoveFileExW, including an empty one.
      if (lstatSync(directory, { throwIfNoEntry: false }) === undefined)
        renameWriteThroughSync(path, directory)
    } else {
      renameDirectoryNoReplaceSync(path, directory)
    }
  } catch {
    // An occupied destination or a filesystem error leaves this claim recoverable after the grace.
  }
}
