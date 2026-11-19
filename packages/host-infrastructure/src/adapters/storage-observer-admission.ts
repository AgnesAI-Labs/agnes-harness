import { closeSync, fstatSync, lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { openCanonicalFileSync } from '@agnes/system-node'
import { nativeRealpathSync } from '@agnes/system-node/realpath'
import { type Cooperate, integrityFailure } from './storage-observer-encoding.js'
import { assertObserverPinState } from './storage-observer-retention.js'

export type ObserverSourceIdentity = { path: string; device: string; inode: string }
type SourceUncertainty = { connection?: DatabaseSync; descriptor?: number; failure?: unknown }
export type ObserverReadCall = <T>(
  signal: AbortSignal,
  operation: (db: DatabaseSync, cooperate: Cooperate, identity?: ObserverSourceIdentity) => Promise<T>,
  strict?: { identity?: ObserverSourceIdentity },
) => Promise<T>

/** Native canonical admission only; no raw-path fallback. The selected SQLite owner is append-only. */
function sourceIdentity(
  file: string,
  quarantine: (receipt: SourceUncertainty) => void,
): ObserverSourceIdentity {
  const path = join(nativeRealpathSync(dirname(file)), basename(file))
  const fd = openCanonicalFileSync(path)
  const failures: unknown[] = []
  let identity: ObserverSourceIdentity | undefined
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.ino <= 0n ||
      stat.dev < 0n ||
      (process.getuid && stat.uid !== BigInt(process.getuid()))
    )
      integrityFailure('strict source binding unavailable')
    identity = { path, device: String(stat.dev), inode: String(stat.ino) }
  } catch (error) {
    failures.push(error)
  }
  try {
    closeSync(fd)
  } catch (error) {
    quarantine({ descriptor: fd, failure: error })
    failures.push(error)
  }
  if (failures.length > 1) throw new AggregateError(failures, 'Strict source admission failed')
  if (failures.length) throw failures[0]
  if (!identity) integrityFailure('strict source binding unavailable')
  return identity
}
const sameIdentity = (a: ObserverSourceIdentity, b: ObserverSourceIdentity) =>
  a.path === b.path && a.device === b.device && a.inode === b.inode

/** Page cache of one Observer read connection: its reads are short sequential scans of recent rows. */
const CACHE_KIB = 512
/** An idle connection serves the next read of the same pass and closes once the pass is over. */
const IDLE_MS = 1000

/** Defensive selected-instance admission. The actual one-HOME budget is a separate owning layer. */
export function observerReadAdmission(file: string, lifetime: AbortSignal) {
  let occupied = false,
    unavailable = false
  let retained: SourceUncertainty | undefined
  // Reads are admitted one at a time, so at most one read-only connection exists. Between reads it
  // stays open, outside any transaction, for at most IDLE_MS and only while the canonical path
  // still names the file it opened.
  let idle: { db: DatabaseSync; generation: string; timer: ReturnType<typeof setTimeout> } | undefined
  const takeIdle = () => {
    const kept = idle
    idle = undefined
    if (kept) clearTimeout(kept.timer)
    return kept
  }
  const quarantine = (receipt?: SourceUncertainty) => {
    unavailable = true
    retained = { ...retained, ...receipt }
  }
  // Called by the actual createSqliteStorage owner after opening its append-only writer.
  // An unsupported canonical binding disables strict reads, not ordinary provider execution.
  let originalIdentity: ObserverSourceIdentity | undefined, originalFailure: unknown
  try {
    originalIdentity = sourceIdentity(file, quarantine)
  } catch (error) {
    originalFailure = error
  }
  const enter = () => {
    lifetime.throwIfAborted()
    if (unavailable) integrityFailure('source original drain unavailable')
    if (occupied) throw Error('observer source busy')
    occupied = true
    return () => {
      if (!unavailable) occupied = false
    }
  }
  /** A read-only connection for one admitted read: the idle one when its file is still current. */
  const connect = (): { db: DatabaseSync; generation: string | undefined } => {
    const current = generation(),
      kept = takeIdle()
    if (kept && current !== undefined && kept.generation === current)
      return { db: kept.db, generation: kept.generation }
    if (kept) closeConnection(kept.db)
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      db.exec(`PRAGMA cache_size = -${CACHE_KIB}`)
    } catch (error) {
      closeConnection(db)
      throw error
    }
    return { db, generation: current }
  }
  const closeConnection = (db: DatabaseSync) => {
    try {
      db.close()
    } catch (error) {
      quarantine({ connection: db, failure: error })
      throw error
    }
  }
  /**
   * Ends a read on a connection whose transaction ended cleanly: keeps it idle when nothing failed
   * and the file is unchanged, else closes it. Throws (after quarantine) only when close fails.
   */
  const disconnect = (connection: { db: DatabaseSync; generation: string | undefined }, clean: boolean) => {
    if (
      clean &&
      !idle &&
      !unavailable &&
      !lifetime.aborted &&
      connection.generation !== undefined &&
      connection.generation === generation()
    ) {
      const timer = setTimeout(closeIdle, IDLE_MS)
      timer.unref()
      idle = { db: connection.db, generation: connection.generation, timer }
    } else closeConnection(connection.db)
  }
  const closeIdle = () => {
    const kept = takeIdle()
    if (kept)
      try {
        closeConnection(kept.db)
      } catch {
        /* Quarantined; the drain reports it. */
      }
  }
  lifetime.addEventListener('abort', closeIdle, { once: true })
  const run: ObserverReadCall = async (signal, operation, strict) => {
    const joined = AbortSignal.any([signal, lifetime])
    joined.throwIfAborted()
    const release = enter(),
      failures: unknown[] = []
    let connection: ReturnType<typeof connect> | undefined,
      began = false,
      identity: ObserverSourceIdentity | undefined
    let result: { value: Awaited<ReturnType<typeof operation>> } | undefined
    let yieldedAt = performance.now()
    const cooperate: Cooperate = async (force = false) => {
      joined.throwIfAborted()
      if (force || performance.now() - yieldedAt >= 5) {
        await setImmediate(undefined, { signal: joined })
        yieldedAt = performance.now()
      }
      joined.throwIfAborted()
    }
    try {
      if (strict) {
        if (originalFailure) throw originalFailure
        identity = sourceIdentity(file, quarantine)
        if (
          !originalIdentity ||
          !sameIdentity(identity, originalIdentity) ||
          (strict.identity && !sameIdentity(identity, strict.identity))
        )
          integrityFailure('strict source generation changed')
      }
      connection = connect()
      connection.db.exec('BEGIN')
      began = true
      assertObserverPinState(connection.db)
      result = { value: await operation(connection.db, cooperate, identity) }
      await cooperate(true)
    } catch (error) {
      failures.push(error)
    } finally {
      // Preserve all original cleanup failures, and never admit a replacement on unknown close.
      const db = connection?.db
      for (const cleanup of [
        () => {
          if (began) db?.exec('ROLLBACK')
        },
        () => {
          if (connection) disconnect(connection, began && !failures.length)
        },
      ]) {
        try {
          cleanup()
        } catch (error) {
          quarantine(db ? { connection: db, failure: error } : { failure: error })
          failures.push(error)
        }
      }
      if (strict && identity && !unavailable) {
        try {
          if (!sameIdentity(identity, sourceIdentity(file, quarantine)))
            integrityFailure('strict source generation changed')
        } catch (error) {
          failures.push(error)
        }
      }
      release()
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Observer source operation failed')
    if (failures.length) throw failures[0]
    if (!result) integrityFailure('source result unavailable')
    return result.value
  }
  /** The original file's identity while its canonical path still names that one regular file. */
  const generation = (): string | undefined => {
    if (!originalIdentity) return undefined
    try {
      const stat = lstatSync(originalIdentity.path, { bigint: true })
      return stat.isFile() &&
        stat.nlink === 1n &&
        String(stat.dev) === originalIdentity.device &&
        String(stat.ino) === originalIdentity.inode
        ? `${originalIdentity.device}:${originalIdentity.inode}`
        : undefined
    } catch {
      return undefined
    }
  }
  /** Closes the idle connection; a failed close is quarantined and rethrown. */
  const close = () => {
    const kept = takeIdle()
    if (kept) closeConnection(kept.db)
  }
  return {
    run,
    enter,
    quarantine,
    generation,
    connect,
    disconnect,
    close,
    unavailable: () => unavailable,
    uncertainty: () => retained,
  }
}
