import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { captureDaemonOwnerFile, observeDaemonOwnership } from './daemon-ownership-stamp.js'
import { sqliteArtifactHistoryMarker } from './sqlite-artifact-history-stamp.js'
import type { SnapshotReader } from './sqlite-explicit-continuation.js'
import type { sqliteHistoryReadMarker } from './sqlite-history-read-stamp.js'
import type { SqliteStorage, TableStore } from './storage-sqlite.js'

const MAX_ARTIFACT_STAMP_KEYS = 256
const MAX_ARTIFACT_STAMP_KEY_BYTES = 64 * 1024

function corrupt(error: unknown) {
  const code = (error as { errcode?: number } | null)?.errcode
  return code !== undefined && [11, 26].includes(code & 255)
}

// SQLite's POSIX locks belong to a process. Copy in a child process so opening and closing
// the files cannot drop our live locks, and copying a large ledger cannot stall the daemon.
const copyEvidence = promisify(execFile)
const captures = new Map<string, Promise<void>>()
const failedCaptures = new Map<string, unknown>()
const copyScript = `
  const { closeSync, copyFileSync, fstatSync, mkdtempSync, openSync, readSync, writeFileSync, constants } = require('node:fs')
  const { join, basename } = require('node:path')
  const [file] = process.argv.slice(1)
  const destination = mkdtempSync(file + '.fault-')
  const copyShmUnlocked = (source, target) => {
    const fd = openSync(source, 'r')
    try {
      const size = fstatSync(fd).size
      const data = Buffer.alloc(size)
      const readRange = (start, end) => {
        for (let pos = start; pos < end; ) {
          const n = readSync(fd, data, pos, end - pos, pos)
          if (n <= 0) break
          pos += n
        }
      }
      // Windows SQLite holds LockFileEx byte-range locks on the 8 WAL lock bytes (120..127) while open.
      readRange(0, Math.min(120, size))
      if (size > 128) readRange(128, size)
      writeFileSync(target, data)
    } finally { closeSync(fd) }
  }
  for (const suffix of ['', '-wal', '-shm']) {
    const source = file + suffix
    const target = join(destination, basename(file) + suffix)
    try { copyFileSync(source, target, constants.COPYFILE_FICLONE) }
    catch (error) {
      if (suffix === '-shm' && (error.code === 'EBUSY' || error.code === 'EACCES')) {
        copyShmUnlocked(source, target)
        continue
      }
      if (!suffix || error.code !== 'ENOENT') throw error
    }
  }`

function canonicalFile(file: string) {
  try {
    return realpathSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return join(realpathSync(dirname(resolve(file))), basename(file))
  }
}
function markerFor(file: string) {
  const path = canonicalFile(file)
  const name = createHash('sha256').update(basename(path)).digest('hex')
  return join(dirname(path), '.agnes-quarantine-' + name)
}
function marked(file: string) {
  try {
    lstatSync(markerFor(file))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
function assertLiveCapture(path: string) {
  if (path === ':memory:') return
  if (failedCaptures.has(path))
    throw new Error('SQLite evidence capture failed; offline recovery required', {
      cause: failedCaptures.get(path),
    })
  if (captures.has(path)) throw new Error('SQLite database is being preserved after corruption')
}
export function assertCaptureComplete(file: string) {
  if (file === ':memory:') return
  const path = canonicalFile(file)
  if (failedCaptures.has(path) || (marked(path) && !captures.has(path)))
    throw new Error('SQLite evidence capture failed; offline recovery required', {
      cause: failedCaptures.get(path),
    })
  if (captures.has(path)) throw new Error('SQLite database is being preserved after corruption')
}

export function retireConnection(db: DatabaseSync, file: string, error: unknown): Promise<void> | undefined {
  if (file === ':memory:' || !corrupt(error)) {
    db.close()
    return
  }
  const path = canonicalFile(file)
  const existing = captures.get(path)
  if (existing) return existing.then(() => db.close())
  try {
    writeFileSync(markerFor(path), 'Offline recovery required before reopening this database.\n', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
  } catch (cause) {
    failedCaptures.set(path, { cause, db })
    const rejected = Promise.reject<void>(cause)
    void rejected.catch(() => {})
    return rejected
  }
  const copying = captures.get(path) ?? copyEvidence(process.execPath, ['-e', copyScript, '--', path])
  const pending = copying.then(
    () => {
      db.close()
      unlinkSync(markerFor(path))
    },
    (cause: unknown) => {
      failedCaptures.set(path, { cause, db })
      throw cause
    },
  )
  captures.set(path, pending)
  const clear = () => {
    if (captures.get(path) === pending) captures.delete(path)
  }
  // A failed capture stays sealed until explicit offline recovery.
  void pending.then(clear, () => {})
  return pending
}

export function guardedTransaction<T>(
  db: DatabaseSync,
  work: () => T,
  retire: (e: unknown) => void,
  mode: 'read' | 'write' = 'write',
): T {
  try {
    db.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE')
  } catch (error) {
    if (corrupt(error)) retire(error)
    throw error
  }
  let result: T
  try {
    result = work()
  } catch (error) {
    if (corrupt(error)) retire(error)
    else if (db.isTransaction) rollback(db, error, retire)
    throw error
  }
  try {
    db.exec('COMMIT')
  } catch (error) {
    if (!corrupt(error) && db.isTransaction) {
      rollback(db, error, retire)
      throw error
    }
    retire(error)
    throw unknownOutcome(error)
  }
  return result
}

function unknownOutcome(cause?: unknown) {
  return Object.assign(new Error('SQLite writer outcome unknown; reopen and reconcile', { cause }), {
    code: 'STORAGE_OUTCOME_UNKNOWN',
  })
}

function rollback(db: DatabaseSync, original: unknown, retire: (error: unknown) => void) {
  try {
    db.exec('ROLLBACK')
  } catch (error) {
    retire(error)
    throw unknownOutcome(new AggregateError([original, error]))
  }
}

/** A package's prepared handles survive retirement of its own database or the separate ledger. */
export function ownerConnections() {
  const handles = new Map<string, DatabaseSync>()
  const canonicals = new Map<string, string>()
  const retiring = new Set<Promise<void>>()
  let daemon:
    | { db: DatabaseSync; observation: NonNullable<ReturnType<typeof observeDaemonOwnership>> }
    | undefined
  function retire(file: string, db: DatabaseSync, error: unknown) {
    if (handles.get(file) !== db) return
    handles.delete(file)
    canonicals.delete(file)
    if (daemon?.db === db) {
      daemon.observation.close()
      daemon = undefined
    }
    const pending = retireConnection(db, file, error)
    if (pending) {
      retiring.add(pending)
      void pending.then(
        () => retiring.delete(pending),
        () => retiring.delete(pending),
      )
    }
  }
  let closed = false
  return {
    open(file: string, initialize: (db: DatabaseSync) => void, observeDaemon = false) {
      if (closed) throw new Error('SQLite storage is closed')
      assertCaptureComplete(file)
      const existing = handles.get(file)
      if (existing) return existing
      const opening = observeDaemon ? captureDaemonOwnerFile(file) : undefined
      const db = new DatabaseSync(file)
      const observation = opening
        ? observeDaemonOwnership(file, db, opening, () => assertCaptureComplete(file))
        : undefined
      handles.set(file, db)
      canonicals.set(file, file === ':memory:' ? file : canonicalFile(file))
      try {
        initialize(db)
        if (observation?.bindJournal()) daemon = { db, observation }
        return db
      } catch (error) {
        retire(file, db, error)
        throw error
      }
    },
    bindDaemonStore(db: DatabaseSync, store: TableStore) {
      if (daemon?.db === db) daemon.observation.bindStore(store)
    },
    use<T>(file: string, db: DatabaseSync, run: (db: DatabaseSync) => T): T {
      if (handles.get(file) !== db) throw unknownOutcome()
      assertLiveCapture(canonicals.get(file) ?? (file === ':memory:' ? file : canonicalFile(file)))
      try {
        return run(db)
      } catch (error) {
        if (corrupt(error) && handles.get(file) === db) retire(file, db, error)
        throw error
      }
    },
    retire,
    async close() {
      closed = true
      daemon?.observation.close()
      daemon = undefined
      for (const db of handles.values()) db.close()
      handles.clear()
      canonicals.clear()
      await Promise.all(retiring)
    },
  }
}

/** Preserve method references held by live sessions across a connection replacement. Only the
 * poisoned connection and its prepared statements retire. Owner table handles are independent. */
export function recoverableLedger(
  file: string,
  assemble: (
    db: DatabaseSync,
    retire: (e: unknown) => void,
  ) => {
    storage: SqliteStorage
    readHistoryMarker: ReturnType<typeof sqliteHistoryReadMarker>
    readExplicitContinuation: SnapshotReader
  },
  closeOwned: () => Promise<void>,
): {
  storage: SqliteStorage
  artifactHistoryStamp(childKey: string): symbol | undefined
  inspectExplicitContinuation: SnapshotReader
} {
  let retireCurrent: ((error: unknown) => void) | undefined
  let current: SqliteStorage | undefined
  let readHistoryMarker: ReturnType<typeof sqliteHistoryReadMarker> | undefined
  let historyStamp: { marker: string; stamp: symbol } | undefined
  let readArtifactMarker: ReturnType<typeof sqliteArtifactHistoryMarker> | undefined
  let readExplicitContinuation: SnapshotReader | undefined
  let artifactStamps: { marker: string; keys: Map<string, symbol>; keyBytes: number } | undefined
  const path = file === ':memory:' ? file : canonicalFile(file)
  let generation = 0
  let tail = Promise.resolve()
  let closing = false
  let closePromise: Promise<void> | undefined
  let retirement: Promise<void> | undefined
  let memoryLost = false
  let closed = false
  function open(): SqliteStorage {
    if (closed) throw new Error('SQLite ledger is closed')
    if (memoryLost) throw new Error('In-memory SQLite ledger was retired')
    assertCaptureComplete(path)
    if (current) return current
    const db = new DatabaseSync(file)
    const retire = (error: unknown) => {
      if (retireCurrent !== retire) return
      retireCurrent = undefined
      current = undefined
      readHistoryMarker = undefined
      historyStamp = undefined
      readArtifactMarker = undefined
      readExplicitContinuation = undefined
      artifactStamps = undefined
      generation++
      memoryLost = file === ':memory:'
      retirement = retireConnection(db, file, error)
    }
    retireCurrent = retire
    try {
      const ledger = assemble(db, retire)
      current = ledger.storage
      if (!closing) {
        readHistoryMarker = ledger.readHistoryMarker
        readExplicitContinuation = ledger.readExplicitContinuation
        if (file !== ':memory:') readArtifactMarker = sqliteArtifactHistoryMarker(db)
      }
      return current
    } catch (error) {
      retire(error)
      throw error
    }
  }
  const first = open()
  // A stable forwarding method resolves its generation at invocation time, even when bound
  // before the fault. Keep the nested crash-reclaim port stable for the same reason.
  function methods<T extends object>(
    initial: T,
    latest: () => T,
    dispatch = (call: () => unknown) => call(),
  ): T {
    return Object.fromEntries(
      Object.entries(initial).map(([key, value]) => [
        key,
        typeof value === 'function'
          ? (...args: unknown[]) =>
              dispatch(() => {
                const receiver = latest()
                const method: unknown = Reflect.get(receiver, key)
                if (typeof method !== 'function') throw new TypeError('SQLite port is unavailable')
                return Reflect.apply(method, receiver, args)
              })
          : value,
      ]),
    ) as T
  }
  function read<T>(call: (storage: SqliteStorage) => T): T {
    if (closing) throw new Error('SQLite ledger is closed')
    const storage = open()
    try {
      return call(storage)
    } catch (error) {
      if (current === storage && corrupt(error)) retireCurrent?.(error)
      throw error
    }
  }
  const storage: SqliteStorage = {
    ...methods(first, open, (call) => {
      if (closing) return Promise.reject(new Error('SQLite ledger is closed'))
      const admitted = generation
      const result = tail.then(async () => {
        if (generation !== admitted) throw unknownOutcome()
        const pending = captures.get(path)
        if (pending) await pending
        const storage = open()
        try {
          return await call()
        } catch (error) {
          if (current === storage && corrupt(error)) retireCurrent?.(error)
          throw error
        }
      })
      tail = result.then(
        () => {},
        () => {},
      )
      return result
    }),
    tables: (owner) => {
      if (closing) throw new Error('SQLite ledger is closed')
      return first.tables(owner)
    },
    childControlFormat: () => read((storage) => storage.childControlFormat()),
    assertWritableFormat: () => read((storage) => storage.assertWritableFormat()),
    bindUnusedTakeover: (...args) => read((storage) => storage.bindUnusedTakeover?.(...args) ?? false),
    claimReservationSend: (...args) => read((storage) => storage.claimReservationSend?.(...args) ?? false),
    coreTableNames: () => read((storage) => storage.coreTableNames()),
    journalMode: () => read((storage) => storage.journalMode()),
    async historyReadStamp(key) {
      let marker: string | undefined
      if (!closing && readHistoryMarker) {
        try {
          // Sampling must neither reopen a retired ledger nor wait on forensic capture.
          assertCaptureComplete(path)
          marker = readHistoryMarker(key)
        } catch {
          // Normal reads own error reporting, recovery and quarantine.
        }
      }
      if (marker === undefined) {
        historyStamp = undefined
        return
      }
      if (historyStamp?.marker !== marker) historyStamp = { marker, stamp: Symbol() }
      return historyStamp.stamp
    },
    crashReclaim: methods(
      first.crashReclaim,
      () => open().crashReclaim,
      (call) => read(call),
    ),
    close() {
      closing = true
      readHistoryMarker = undefined
      historyStamp = undefined
      readArtifactMarker = undefined
      readExplicitContinuation = undefined
      artifactStamps = undefined
      if (closePromise) return closePromise
      closePromise = Promise.allSettled([
        closeOwned(),
        tail.then(async () => {
          closed = true
          await (retirement ?? captures.get(path))
          await current?.close()
        }),
      ]).then((results) => {
        for (const result of results) if (result.status === 'rejected') throw result.reason
      })
      return closePromise
    },
  }
  const originalScan = storage.scan
  const inspectExplicitContinuation: SnapshotReader = (key) => {
    const inspect = readExplicitContinuation
    if (!inspect || Object.getOwnPropertyDescriptor(storage, 'scan')?.value !== originalScan) return 'unknown'
    try {
      // Only a normal ledger operation may reopen and initialize a connection after retirement.
      assertCaptureComplete(path)
      const result = inspect(key)
      return inspect === readExplicitContinuation ? result : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  function artifactHistoryStamp(childKey: string): symbol | undefined {
    const readMarker = readArtifactMarker
    try {
      if (readMarker && Object.getOwnPropertyDescriptor(storage, 'scan')?.value === originalScan) {
        assertCaptureComplete(path)
        const sample = readMarker(childKey)
        if (sample && readMarker === readArtifactMarker) {
          const { marker, ancestryValid } = sample
          if (artifactStamps?.marker !== marker) artifactStamps = undefined
          if (!ancestryValid) {
            if (artifactStamps?.keys.delete(childKey)) artifactStamps.keyBytes -= Buffer.byteLength(childKey)
            return
          }
          artifactStamps ??= { marker, keys: new Map(), keyBytes: 0 }
          const { keys, keyBytes } = artifactStamps
          const existing = keys.get(childKey)
          if (existing !== undefined) return existing

          // Leave admitted stamps valid for in-flight reads when the cache fills.
          if (keys.size >= MAX_ARTIFACT_STAMP_KEYS) return
          const bytes = Buffer.byteLength(childKey)
          if (bytes > MAX_ARTIFACT_STAMP_KEY_BYTES - keyBytes) return
          const stamp = Symbol()
          keys.set(childKey, stamp)
          artifactStamps.keyBytes += bytes
          return stamp
        }
      }
    } catch {
      // Normal operations own errors, recovery and forensic capture.
    }
    artifactStamps = undefined
  }
  return { storage, artifactHistoryStamp, inspectExplicitContinuation }
}
