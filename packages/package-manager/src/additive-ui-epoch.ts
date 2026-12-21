import { randomUUID } from 'node:crypto'
import { constants, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { renameWriteThroughSync } from '@agnes/system-node'
import { canonical, snapshotHash } from './integrity.js'
import type { LockEntry } from './lockfile.js'

const epochPath = (directory: string, packageId: string) =>
  join(directory, `.agnes-additive-ui-${snapshotHash(packageId)}.json`)

type Epoch = { revision: number; prior?: { revision: number; entryDigest: string } }

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function readEpoch(path: string): Epoch | undefined {
  let raw: string
  try {
    raw = readFileSync(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  const value: unknown = JSON.parse(raw)
  if (value && typeof value === 'object' && 'revision' in value && revision(value.revision)) {
    if (!('prior' in value)) return { revision: value.revision }
    const { prior } = value
    if (
      prior &&
      typeof prior === 'object' &&
      'revision' in prior &&
      revision(prior.revision) &&
      'entryDigest' in prior &&
      typeof prior.entryDigest === 'string' &&
      prior.revision + 1 === value.revision
    )
      return { revision: value.revision, prior: { revision: prior.revision, entryDigest: prior.entryDigest } }
  }
  throw new Error('Invalid additive UI lifecycle state')
}

function writeEpoch(path: string, state: Epoch): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx', flush: true })
    renameWriteThroughSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function effective(state: Epoch, entry: LockEntry | null): number {
  return state.prior?.entryDigest === snapshotHash(entry) ? state.prior.revision : state.revision
}

/** Reads the epoch for this installed fact. Only create under the same lock as package writers. */
export function readPackageUiEpoch(
  directory: string,
  packageId: string,
  entry: LockEntry | null,
  track = false,
): number {
  const path = epochPath(directory, packageId)
  const state = readEpoch(path)
  if (state) return effective(state, entry)
  if (!track) throw new Error('Missing additive UI lifecycle state')
  writeEpoch(path, { revision: 0 })
  return 0
}

/** Called with the package lock immediately before atomically publishing the new lockfile. */
export function fencePackageUiEpoch(
  directory: string,
  packageId: string,
  old: LockEntry | null,
  next: LockEntry | null,
): void {
  const path = epochPath(directory, packageId)
  const state = readEpoch(path)
  if (!state) return
  if (canonical(old) === canonical(next)) return
  const current = effective(state, old)
  const retired =
    old !== null &&
    (next === null ||
      old.integrity !== next.integrity ||
      old.treeIntegrity !== next.treeIntegrity ||
      old.version !== next.version ||
      canonical(old.source) !== canonical(next.source) ||
      (old.state.enabled && !next.state.enabled) ||
      (old.state.trusted !== null && next.state.trusted === null))
  if (retired) {
    if (!revision(current + 1)) throw new Error('Additive UI lifecycle epoch exhausted')
    // Until the lock publishes, the old installed fact still names its original epoch. The next
    // write resolves that pending cut against its own old entry before it can recreate those bytes.
    writeEpoch(path, { revision: current + 1, prior: { revision: current, entryDigest: snapshotHash(old) } })
  } else if (state.prior) {
    writeEpoch(path, { revision: current })
  }
}
