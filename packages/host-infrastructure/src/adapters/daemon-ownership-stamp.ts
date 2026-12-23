import { type BigIntStats, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { createPlatform } from './platform.js'
import { ownerFile } from './sqlite-event-codec.js'
import type { TableHandle, TableStore } from './storage-sqlite.js'

export const DAEMON_TABLE_OWNER = '@agnes/daemon'
const DAEMON_FILENAME = `${ownerFile(DAEMON_TABLE_OWNER)}.db`
const OWNERSHIP_TABLE = 'session_principal_ownership'

type FileIdentity = { path: string; physical: string; revision: string }
type OpeningIdentity = FileIdentity & { directory: string }
type OriginalOpening = OpeningIdentity & { journal: string | undefined }
type Observation = { bindJournal(): boolean; bindStore(store: TableStore): void; close(): void }
const openingWitnesses = new WeakSet<OriginalOpening>()

function physicalIdentity(stat: BigIntStats): string | undefined {
  if (stat.isFile() && stat.nlink === 1n && stat.dev > 0n && stat.ino > 0n && stat.birthtimeNs > 0n)
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function fileIdentity(file: string): FileIdentity | undefined {
  try {
    // Resolve directory aliases while inspecting the owner filename itself without following a symlink.
    const path = join(realpathSync.native(dirname(file)), basename(file))
    const stat = lstatSync(path, { bigint: true })
    const physical = physicalIdentity(stat)
    if (physical) return { path, physical, revision: `${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}` }
  } catch {
    // Missing or inaccessible files have no usable identity.
  }
}

function journalIdentity(path: string): string | undefined {
  try {
    const wal = physicalIdentity(lstatSync(`${path}-wal`, { bigint: true }))
    const shm = physicalIdentity(lstatSync(`${path}-shm`, { bigint: true }))
    if (wal && shm) return `${wal}:${shm}`
  } catch {
    // A WAL observation requires the original initialized journal and shared memory files.
  }
}

function openingIdentity(file: string): OpeningIdentity | undefined {
  const identity = fileIdentity(file)
  if (!identity) return
  try {
    const parent = lstatSync(dirname(identity.path), { bigint: true })
    if (parent.isDirectory() && parent.ino > 0n && parent.birthtimeNs > 0n && parent.ctimeNs > 0n)
      return { ...identity, directory: `${parent.dev}:${parent.ino}:${parent.birthtimeNs}:${parent.ctimeNs}` }
  } catch {
    // Directory changes during open can make pathname identity ambiguous.
  }
}

export function captureDaemonOwnerFile(file: string): OriginalOpening | undefined {
  // Start with the platform where SQLite's canonical paths and file identity have been verified.
  try {
    if (basename(file) !== DAEMON_FILENAME || createPlatform().os !== 'darwin') return
    const opening = openingIdentity(file)
    if (opening) {
      const witness = Object.freeze({ ...opening, journal: journalIdentity(opening.path) })
      openingWitnesses.add(witness)
      return witness
    }
  } catch {
    // An unavailable platform probe leaves the normal table store usable.
  }
}

function sameFile(expected: FileIdentity, current: FileIdentity | undefined): boolean {
  return expected.path === current?.path && expected.physical === current.physical
}

export function observeDaemonOwnership(
  file: string,
  db: DatabaseSync,
  before: OriginalOpening,
  assertLive: () => void,
): Observation | undefined {
  // This runs on the physical open path, before initialization or reuse can obscure its identity.
  if (!openingWitnesses.delete(before)) return
  const after = openingIdentity(file)
  try {
    if (
      !after ||
      !sameFile(before, after) ||
      before.directory !== after.directory ||
      before.revision !== after.revision ||
      db.location() !== after.path
    )
      return
  } catch {
    return
  }
  const bound = after
  let observer: DatabaseSync | undefined
  let version: StatementSync | undefined
  let changes: StatementSync | undefined
  type Marker = { version: number; changes: bigint; revision: string }
  let previous: (Marker & { stamp: symbol }) | undefined
  let journal: string | undefined
  let retired = false

  function discardObserver(): undefined {
    previous = undefined
    version = undefined
    try {
      if (observer?.isOpen) observer.close()
      observer = undefined
    } catch {
      // Keep the handle for a later close attempt and avoid opening a second observer.
    }
  }

  function close(): undefined {
    retired = true
    changes = undefined
    discardObserver()
  }

  function marker(): Marker | undefined {
    if (retired || !journal) return
    if (db.isOpen !== true) return close()
    if (db.isTransaction !== false) return
    const initial = fileIdentity(file)
    if (!initial || !sameFile(bound, initial) || journalIdentity(bound.path) !== journal) return close()
    assertLive()
    let opening: OpeningIdentity | undefined
    if (!observer?.isOpen || !version) {
      discardObserver()
      if (observer) return
      opening = openingIdentity(file)
      if (!opening || !sameFile(bound, opening)) return close()
      observer = new DatabaseSync(bound.path, { readOnly: true })
      if (observer.location() !== bound.path) return close()
      version = observer.prepare('PRAGMA main.data_version')
    }
    if (!changes) {
      const statement = db.prepare('SELECT total_changes() AS count')
      statement.setReadBigInts(true)
      changes = statement
    }
    if (observer.isTransaction !== false) return discardObserver()

    // The two readings are comparable only on this observer. A peer may commit during sampling.
    const first = version.get()?.data_version
    const count = changes.get()?.count
    const last = version.get()?.data_version
    const opened = opening ? openingIdentity(file) : undefined
    const final = opened ?? fileIdentity(file)
    if (
      !final ||
      !sameFile(bound, final) ||
      (opening && opened?.directory !== opening.directory) ||
      journalIdentity(bound.path) !== journal
    )
      return close()
    assertLive()
    if (
      typeof first === 'number' &&
      Number.isSafeInteger(first) &&
      first >= 0 &&
      first === last &&
      typeof count === 'bigint' &&
      count >= 0n &&
      initial.revision === final.revision &&
      db.isTransaction === false &&
      observer.isTransaction === false
    )
      return { version: first, changes: count, revision: final.revision }
  }

  function read(): symbol | undefined {
    try {
      const current = marker()
      if (current) {
        if (
          previous?.version !== current.version ||
          previous.changes !== current.changes ||
          previous.revision !== current.revision
        )
          previous = { ...current, stamp: Symbol() }
        return previous.stamp
      }
      previous = undefined
    } catch {
      // Normal operations retain responsibility for original connection errors and forensic capture.
      discardObserver()
    }
  }

  return {
    bindJournal() {
      if (!sameFile(bound, fileIdentity(file))) return false
      const initialized = journalIdentity(bound.path)
      if (!initialized || (before.journal !== undefined && initialized !== before.journal)) return false
      journal = initialized
      return true
    },
    bindStore(store) {
      if (!retired && journal) stores.set(store, { method: store.table, read })
    },
    close,
  }
}

type StoreBinding = {
  method: TableStore['table']
  read(): symbol | undefined
  source?: TableStore
  live?: () => boolean
}
type TableBinding = {
  store: TableStore
  members: [string, unknown][]
  source?: TableHandle
}
const stores = new WeakMap<object, StoreBinding>()
const tables = new WeakMap<object, TableBinding>()

function trustedStore(store: object): StoreBinding | undefined {
  const binding = stores.get(store)
  if (!binding) return
  if (Object.getOwnPropertyDescriptor(store, 'table')?.value !== binding.method) {
    stores.delete(store)
    return
  }
  if (!binding.live || binding.live()) return binding
}

function trustedTable(table: object, binding: TableBinding): boolean {
  for (const [key, value] of binding.members) {
    if (Object.getOwnPropertyDescriptor(table, key)?.value !== value) {
      tables.delete(table)
      return false
    }
  }
  if (!binding.source) return true
  const original = tables.get(binding.source)
  return original !== undefined && trustedTable(binding.source, original)
}

export function wrapDaemonOwnershipStore(store: TableStore, source: TableStore, isOpen: () => boolean): void {
  const binding = trustedStore(source)
  if (binding)
    stores.set(store, {
      method: store.table,
      read: binding.read,
      source,
      live: () => isOpen() && trustedStore(source) === binding,
    })
}

export function bindDaemonOwnershipTable(store: TableStore, table: TableHandle, source?: TableHandle): void {
  if (table.name !== OWNERSHIP_TABLE) return
  const binding = trustedStore(store)
  if (!binding) return
  if (source) {
    const original = tables.get(source)
    if (!original || original.store !== binding.source || !trustedTable(source, original)) return
  } else if (binding.source) return
  tables.set(table, { store, members: Object.entries(table), ...(source ? { source } : {}) })
}

/** An invalidation hint for a specific built-in ownership table, sampled outside transactions. */
export function daemonOwnershipStamp(store: object, table: object): symbol | undefined {
  const binding = tables.get(table)
  if (binding?.store === store && trustedTable(table, binding)) return trustedStore(store)?.read()
}
