import { type BigIntStats, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { createPlatform } from './platform.js'
import { ownerFile } from './sqlite-event-codec.js'
import type { TableHandle, TableStore } from './storage-sqlite.js'

type FileIdentity = { path: string; physical: string; revision: string }
type OpeningIdentity = FileIdentity & { directory: string }
type JournalFiles = { wal: string | null; shm: string | null }
type OriginalOpening = OpeningIdentity & { owner: string; journal: JournalFiles }
type Observation = { bindJournal(): boolean; bindStore(store: TableStore): void; close(): void }
const openingWitnesses = new WeakSet<OriginalOpening>()
const revisionTable = 'session_principal_ownership_revision'
const revisionDDL = [
  `CREATE TABLE ${revisionTable} (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 0))`,
  ...(['INSERT', 'UPDATE', 'DELETE'] as const).map(
    (
      change,
    ) => `CREATE TRIGGER ${revisionTable}_${change.toLowerCase()} AFTER ${change} ON session_principal_ownership
      BEGIN UPDATE ${revisionTable} SET revision = revision + 1 WHERE id = 1; END`,
  ),
]

function initializeOwnershipRevision(db: DatabaseSync): void {
  // Existing installations will be validated by the observer without taking a write lock.
  if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(revisionTable))
    return
  // The daemon table is already installed by the ownership index. Older readers can still use it.
  // Install the counter and its peer-visible triggers atomically on the original writable handle.
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const ddl of revisionDDL) db.exec(ddl.replace(/^(CREATE (?:TABLE|TRIGGER)) /u, '$1 IF NOT EXISTS '))
    db.exec(`INSERT OR IGNORE INTO ${revisionTable} (id, revision) VALUES (1, 0)`)
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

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

function sidecarIdentity(path: string): string | null | undefined {
  try {
    return physicalIdentity(lstatSync(path, { bigint: true }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
  }
}

function journalFiles(path: string): JournalFiles | undefined {
  const wal = sidecarIdentity(`${path}-wal`)
  const shm = sidecarIdentity(`${path}-shm`)
  if (wal !== undefined && shm !== undefined) return { wal, shm }
}

// Opening SQLite may create sidecars. Any sidecar already present must keep its identity.
function preservesJournal(before: JournalFiles, after: JournalFiles | undefined): after is JournalFiles {
  return (
    !!after &&
    (before.wal === null || before.wal === after.wal) &&
    (before.shm === null || before.shm === after.shm)
  )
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

export function captureOwnerOpening(file: string, owner: string): OriginalOpening | undefined {
  // Start with the platform where SQLite's canonical paths and file identity have been verified.
  try {
    if (createPlatform().os !== 'darwin' || basename(file) !== `${ownerFile(owner)}.db`) return
    const opening = openingIdentity(file)
    if (!opening) return
    const journal = journalFiles(opening.path)
    if (!journal) return
    const witness = Object.freeze({ ...opening, owner, journal: Object.freeze(journal) })
    openingWitnesses.add(witness)
    return witness
  } catch {
    // An unavailable platform probe leaves the normal table store usable.
  }
}

function sameFile(expected: FileIdentity, current: FileIdentity | undefined): boolean {
  return expected.path === current?.path && expected.physical === current.physical
}

export function observeOwnerConnection(
  file: string,
  db: DatabaseSync,
  before: OriginalOpening,
  assertLive: () => void,
): Observation | undefined {
  // This runs on the physical open path, before initialization or reuse can obscure its identity.
  if (!openingWitnesses.delete(before)) return
  const after = openingIdentity(file)
  if (!after) return
  const afterJournal = journalFiles(after.path)
  if (!preservesJournal(before.journal, afterJournal)) return
  try {
    if (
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
  let schemaVersion: StatementSync | undefined
  let revision: StatementSync | undefined
  let checkedSchema: number | undefined
  let initialized = false
  type Marker = { schema: number; revision: bigint; fileRevision: string }
  let previous: (Marker & { stamp: symbol }) | undefined
  let journal: JournalFiles | undefined
  let retired = false

  function discardObserver(): undefined {
    previous = undefined
    version = undefined
    schemaVersion = undefined
    revision = undefined
    checkedSchema = undefined
    try {
      if (observer?.isOpen) observer.close()
      observer = undefined
    } catch {
      // Keep the handle for a later close attempt and avoid opening a second observer.
    }
  }

  function close(): undefined {
    retired = true
    discardObserver()
  }

  function marker(): Marker | undefined {
    if (retired || !journal) return
    if (db.isOpen !== true) return close()
    if (db.isTransaction !== false) return
    const initial = fileIdentity(file)
    if (!initial || !sameFile(bound, initial) || !preservesJournal(journal, journalFiles(bound.path)))
      return close()
    assertLive()
    if (!initialized) {
      initializeOwnershipRevision(db)
      initialized = true
      return marker()
    }
    let opening: OpeningIdentity | undefined
    if (!observer?.isOpen || !version) {
      discardObserver()
      if (observer) return
      opening = openingIdentity(file)
      if (!opening || !sameFile(bound, opening)) return close()
      observer = new DatabaseSync(bound.path, { readOnly: true })
      if (observer.location() !== bound.path) return close()
      version = observer.prepare('PRAGMA main.data_version')
      schemaVersion = observer.prepare('PRAGMA main.schema_version')
      revision = observer.prepare(`SELECT revision FROM main.${revisionTable} WHERE id = 1`)
      revision.setReadBigInts(true)
    }
    if (!schemaVersion || !revision || observer.isTransaction !== false) return discardObserver()

    // The two readings are comparable only on this observer. A peer may commit during sampling.
    const first = version.get()?.data_version
    const schema = schemaVersion.get()?.schema_version
    if (typeof schema !== 'number' || !Number.isSafeInteger(schema) || schema < 0) return
    if (schema !== checkedSchema) {
      const installed = new Set(
        observer
          .prepare(
            "SELECT sql FROM main.sqlite_schema WHERE name = ? OR (type = 'trigger' AND tbl_name = 'session_principal_ownership')",
          )
          .all(revisionTable)
          .map(({ sql }) => sql),
      )
      if (revisionDDL.some((ddl) => !installed.has(ddl))) return
    }
    const count = revision.get()?.revision
    const last = version.get()?.data_version
    const opened = opening ? openingIdentity(file) : undefined
    const final = opened ?? fileIdentity(file)
    if (
      !final ||
      !sameFile(bound, final) ||
      (opening && opened?.directory !== opening.directory) ||
      !preservesJournal(journal, journalFiles(bound.path))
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
    ) {
      checkedSchema = schema
      return { schema, revision: count, fileRevision: final.revision }
    }
  }

  function read(): symbol | undefined {
    try {
      const current = marker()
      if (current) {
        if (
          previous?.schema !== current.schema ||
          previous.revision !== current.revision ||
          previous.fileRevision !== current.fileRevision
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
      const initialized = journalFiles(bound.path)
      if (!preservesJournal(afterJournal, initialized) || !initialized.wal || !initialized.shm) return false
      journal = initialized
      return true
    },
    bindStore(store) {
      if (!retired && journal) stores.set(store, { owner: before.owner, method: store.table, read })
    },
    close,
  }
}

type StoreBinding = {
  owner: string
  method: TableStore['table']
  read(): symbol | undefined
  source?: TableStore
  live?: () => boolean
}
type TableBinding = {
  store: TableStore
  name: string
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

export function wrapOwnerStore(
  store: TableStore,
  source: TableStore,
  owner: unknown,
  isOpen: () => boolean,
): void {
  const binding = trustedStore(source)
  if (binding && binding.owner === owner)
    stores.set(store, {
      owner: binding.owner,
      method: store.table,
      read: binding.read,
      source,
      live: () => isOpen() && trustedStore(source) === binding,
    })
}

export function bindOwnerTable(store: TableStore, table: TableHandle, source?: TableHandle): void {
  const binding = trustedStore(store)
  if (!binding) return
  if (source) {
    const original = tables.get(source)
    if (
      !original ||
      original.store !== binding.source ||
      original.name !== table.name ||
      !trustedTable(source, original)
    )
      return
  } else if (binding.source) return
  tables.set(table, {
    store,
    name: table.name,
    members: Object.entries(table),
    ...(source ? { source } : {}),
  })
}

/** An opaque invalidation hint for a matched built-in table, sampled outside transactions. */
export function daemonOwnershipStamp(
  store: object,
  table: object,
  expectedOwner: string,
  expectedTable: string,
): symbol | undefined {
  const binding = tables.get(table)
  if (!binding || binding.store !== store || binding.name !== expectedTable) return
  const original = trustedStore(store)
  if (original && original.owner === expectedOwner && trustedTable(table, binding)) return original.read()
}
