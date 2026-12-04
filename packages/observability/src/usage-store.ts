import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ObserverUsageRecord } from '@agnes/protocol'
import { validateAgainst } from '@agnes/protocol'
import { ObserverUsageRecord as RecordSchema } from '@agnes/protocol/gen/session-v1'
import {
  createUsageStorageBudget,
  type UsageStorageAccount,
  type UsageStorageBudget,
} from './usage-budget.js'
import {
  appendUsageFile,
  createUsageFile,
  isMissing,
  lockUsageDirectory,
  readUsageFile,
  readUsageLocation,
  removeUsageFile,
  type UsageLocation,
  UsageSegments,
  usageDigest,
  usageDirectory,
  retiredUsageJournal,
  usageFailure,
  usageNames,
} from './usage-journal.js'
import { ResidentUsageIndex } from './usage-resident-index.js'

export type UsagePair = { recordId: string; digest: string }
export type UsageOrigin = Readonly<{
  streamId: string
  turnStartSeq: number
  sourceCut: number
  rulesDigest: string
}>
/**
 * The local, content-free usage records of one home: canonical bytes, retained under the owner's
 * retention evidence. Nothing here sends a record anywhere (design 16.10). Older homes may still hold
 * `prepared-v1-*` and `accepted-v1-*` journals from external sending; they are never read again.
 */
export interface UsageStoreOptions {
  directory: string
  /** Owner ports must stop their work before settling cancellation; never detach a write. */
  signal?: AbortSignal
  /** Trusted owning projection: closed normalization, validation and canonical UTF-8 plus LF. */
  encode(record: ObserverUsageRecord): Uint8Array
  /** Immutable backend evidence; the record ID itself is never authorization. */
  origin(recordId: string, signal: AbortSignal): Promise<UsageOrigin | undefined>
  /** Source pins belong to the owner and are never released by this projection store. */
  retainSource(origin: UsageOrigin, recordId: string, signal: AbortSignal): Promise<void>
  /**
   * Owner evidence that no grant ever covered a record. Anything else, including a missing or
   * unreadable answer, is unknown, and unknown evidence always retains the bytes.
   */
  retention?(
    recordId: string,
    signal: AbortSignal,
  ): Promise<{ state: 'neverAuthorized'; at: string } | undefined>
  now?: () => Date
  quotaBytes?: number
  /** Shared home/channel budget, including projection and outside checkpoint control bytes. */
  budget?: UsageStorageBudget
}
export interface UsageStore {
  put(record: ObserverUsageRecord): Promise<UsagePair>
  read(recordId: string): Promise<Uint8Array>
  /** Owner discard: records without never-authorized evidence retain both bytes and source holds. */
  discard(recordId: string): Promise<boolean>
  /** Applies retention; true when it removed any canonical segment. */
  maintain(): Promise<boolean>
  close(): Promise<void>
}
type UsageIndexEntry = UsagePair &
  UsageLocation & { streamId: string; sourceCut: number; rulesDigest: string; order: string }
class FileUsageStore implements UsageStore {
  private readonly metadata: ResidentUsageIndex
  private held = 0
  private consumingHold = false
  private accountingUnknown = false
  private closing = false
  private closed = false
  private closeWork: Promise<void> | undefined
  private failed = false
  private queued = Promise.resolve()
  private readonly account: UsageStorageAccount
  private get used() {
    return this.account.used
  }
  private set used(bytes: number) {
    this.account.replace(bytes)
  }
  private readonly quota: number
  /**
   * An authoritative append failed after its bytes may have reached the file: until a reopen rebuilds
   * the index from the journals, it cannot prove what the journal holds, so nothing is pruned or
   * discarded.
   */
  private indexUncertain = false
  private readonly segments: UsageSegments

  private constructor(
    private readonly options: UsageStoreOptions,
    private readonly lifetime: AbortController,
    private readonly signal: AbortSignal,
    private readonly unlock: () => void,
  ) {
    const budget = options.budget ?? createUsageStorageBudget(options.quotaBytes)
    this.account = budget.account(options.directory)
    this.quota = budget.quota
    if (options.quotaBytes !== undefined && options.quotaBytes !== this.quota)
      throw usageFailure('usageQuotaInvalid')
    if (!Number.isSafeInteger(this.quota) || this.quota < 16 * 1024 * 1024 || this.quota > 1024 * 1024 * 1024)
      throw usageFailure('usageQuotaInvalid')
    this.metadata = new ResidentUsageIndex(
      options.directory,
      this.reserve,
      (bytes) => {
        if (!this.accountingUnknown) this.used -= bytes
      },
      signal,
    )
    this.segments = new UsageSegments(options.directory, 'records', 16 * 1024, this.reserve, false, signal)
  }

  static async open(options: UsageStoreOptions): Promise<UsageStore> {
    const lifetime = new AbortController()
    const signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal
    signal.throwIfAborted()
    await usageDirectory(options.directory)
    signal.throwIfAborted()
    const budget = options.budget ?? createUsageStorageBudget(options.quotaBytes)
    options = { ...options, budget }
    const unlock = await lockUsageDirectory(options.directory, budget.account(options.directory))
    let store: FileUsageStore | undefined
    try {
      store = new FileUsageStore(options, lifetime, signal, unlock)
      store.used = await store.measureBytes()
      await store.recover()
      return store
    } catch (error) {
      try {
        store?.closeJournals()
      } finally {
        unlock()
      }
      throw error
    }
  }
  /** Held journal descriptors close before the writer lock is released. */
  private closeJournals(): void {
    this.segments.close()
  }

  private async measureBytes(): Promise<number> {
    let bytes = 0
    for await (const name of usageNames(this.options.directory, this.signal))
      if (!retiredUsageJournal(name)) bytes += lstatSync(join(this.options.directory, name)).size
    return bytes
  }
  private reserve = (bytes: number, control: boolean) => {
    if (this.held >= bytes && this.consumingHold) {
      this.held -= bytes
      return
    }
    this.account.reserve(bytes, control)
  }
  private entry = (id: string): UsageIndexEntry | undefined => this.metadata.get(`r|${id}`)
  private async reconcileMetadata(): Promise<void> {
    if (this.accountingUnknown) {
      await this.metadata.drainCleanup()
      this.used = await this.measureBytes()
      this.accountingUnknown = false
    }
  }
  /**
   * The append hold is reserved before staging; the authoritative append consumes it. The resident
   * index only writes (spills) inside begin(), before any mutation, and commits in memory after the
   * append. Once the append may have reached its file, the index can no longer prove what the
   * journal holds, so a failure from then on keeps every record until reopen rebuilds from it.
   */
  private async indexed<T>(
    control: boolean,
    appendBytes: number,
    stage: () => Promise<T>,
    append?: (writing: () => void) => Promise<void>,
  ): Promise<T> {
    await this.reconcileMetadata()
    let written = false
    this.reserve(appendBytes, control)
    this.held = appendBytes
    try {
      await this.metadata.begin(control)
      const result = await stage()
      this.signal.throwIfAborted()
      if (append) {
        this.consumingHold = true
        try {
          await append(() => {
            written = true
          })
        } finally {
          this.consumingHold = false
        }
      }
      this.metadata.commit()
      this.used -= this.held
      this.held = 0
      return result
    } catch (error) {
      // Retention and hold safety never depend on fallible cleanup or measurement.
      if (written) {
        if (!control) this.failed = true
        this.indexUncertain = true
      }
      this.consumingHold = false
      this.used -= this.held
      this.held = 0
      this.accountingUnknown = true
      this.account.quarantine()
      const failures = [error]
      try {
        await this.metadata.rollback()
      } catch (cleanupError) {
        failures.push(cleanupError)
      }
      try {
        this.used = await this.measureBytes()
      } catch (measurementError) {
        if (!failures.includes(measurementError)) failures.push(measurementError)
      }
      if (failures.length > 1)
        throw new AggregateError(failures, 'usageIndexRecoveryFailed', { cause: error })
      throw error
    }
  }
  private decode = (bytes: Uint8Array): ObserverUsageRecord => {
    let record: ObserverUsageRecord
    try {
      record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } catch {
      throw usageFailure('observerRecordInvalid')
    }
    if (!validateAgainst(RecordSchema, record).ok) throw usageFailure('observerRecordInvalid')
    const encoded = this.options.encode(record)
    if (!Buffer.from(encoded).equals(Buffer.from(bytes))) throw usageFailure('projectionConflict')
    return record
  }
  private remember = async (
    record: ObserverUsageRecord,
    bytes: Uint8Array,
    location: UsageLocation,
  ): Promise<UsagePair> => {
    const digest = usageDigest(bytes),
      previous = this.entry(record.recordId)
    if (previous && previous.digest !== digest) throw usageFailure('projectionConflict')
    const order =
      previous?.order ?? `o|${basename(location.file)}|${String(location.offset).padStart(10, '0')}`
    await this.metadata.set(`r|${record.recordId}`, {
      recordId: record.recordId,
      digest,
      ...location,
      streamId: record.streamId,
      sourceCut: record.sourceCut,
      rulesDigest: record.rulesDigest,
      order,
    })
    await this.metadata.set(order, record.recordId)
    return { recordId: record.recordId, digest }
  }
  private async recover(): Promise<void> {
    this.signal.throwIfAborted()
    const format = join(this.options.directory, 'format.json')
    try {
      if (readUsageFile(format, 4096).toString('utf8') !== '{"version":1}\n')
        throw usageFailure('usageFormatUnsupported')
    } catch (error) {
      if (!isMissing(error)) throw error
      for await (const name of usageNames(this.options.directory, this.signal))
        if (name.endsWith('.jsonl')) throw usageFailure('usageFormatUnsupported')
      this.reserve(14, true)
      await createUsageFile(format)
      await appendUsageFile(format, Buffer.from('{"version":1}\n'))
    }
    for await (const name of usageNames(this.options.directory, this.signal)) {
      if (!/^\.rewrite-[0-9a-f-]{36}$/.test(name)) continue
      const path = join(this.options.directory, name)
      readUsageFile(path) // Admit only a private owned temporary, never a canonical authority.
      await removeUsageFile(path)
    }
    this.used = await this.measureBytes()
    await this.metadata.reset()
    await this.segments.recover(async (bytes, location) => {
      await this.indexed(true, 0, () => this.remember(this.decode(bytes), bytes, location))
    })
    await this.retainExpired()
    this.used = await this.measureBytes()
  }
  private async retainExpired(): Promise<boolean> {
    if (!this.options.retention || this.indexUncertain) return false
    const now = (this.options.now?.() ?? new Date()).getTime()
    let cursor: string | undefined,
      file: string | undefined,
      remove = true,
      removed = false
    const prune = async (): Promise<void> => {
      if (!file || !remove) return
      const prefix = `o|${basename(file)}|`
      // Stage only a bounded batch; a segment is deleted first, then its derived keys disappear.
      removed = true
      await this.segments.remove(file)
      this.used = await this.measureBytes()
      for (;;) {
        let count = 0
        const start = await this.metadata.next<string>(prefix)
        if (!start) break
        await this.indexed(true, 0, async () => {
          let after: string | undefined
          while (count++ < 64) {
            const item = await this.metadata.next<string>(prefix, after)
            if (!item) break
            after = item[0]
            await this.metadata.set(`r|${item[1]}`, null)
            await this.metadata.set(item[0], null)
          }
        })
      }
    }
    for (;;) {
      this.signal.throwIfAborted()
      const item = await this.metadata.next<string>('o|', cursor)
      if (!item) break
      cursor = item[0]
      const value = this.entry(item[1])
      if (!value) throw usageFailure('usageIndexCorrupt')
      if (file !== value.file) {
        await prune()
        file = value.file
        remove = true
      }
      if (!remove) continue
      // One record without never-authorized evidence keeps its whole segment.
      const evidence = await this.options.retention(value.recordId, this.signal)
      this.signal.throwIfAborted()
      const at = evidence?.state === 'neverAuthorized' ? Date.parse(evidence.at) : Number.NaN
      if (!Number.isFinite(at) || !Number.isFinite(now) || now - at < 30 * 86400000) remove = false
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    await prune()
    return removed
  }
  private run = <T>(action: () => Promise<T>): Promise<T> => {
    if (this.closing || this.closed) return Promise.reject(usageFailure('usageStoreClosed'))
    const next = this.queued.then(async () => {
      if (this.closing || this.closed) throw usageFailure('usageStoreClosed')
      this.signal.throwIfAborted()
      return action()
    })
    this.queued = next.then(
      () => {},
      () => {},
    )
    return next
  }
  put = (record: ObserverUsageRecord): Promise<UsagePair> => {
    return this.run(async () => {
      if (this.failed) throw usageFailure('storageBlocked')
      const encoded = this.options.encode(record)
      if (encoded.byteLength > 16 * 1024) throw usageFailure('usageRecordTooLarge')
      const bytes = new Uint8Array(encoded),
        normalized = this.decode(bytes)
      const existing = this.entry(normalized.recordId)
      if (existing) {
        if (existing.digest !== usageDigest(bytes)) throw usageFailure('projectionConflict')
        return { recordId: existing.recordId, digest: existing.digest }
      }
      const origin = await this.options.origin(normalized.recordId, this.signal)
      this.signal.throwIfAborted()
      if (!origin) throw usageFailure('observerOriginUnavailable')
      if (
        origin.streamId !== normalized.streamId ||
        origin.sourceCut !== normalized.sourceCut ||
        origin.rulesDigest !== normalized.rulesDigest
      )
        throw usageFailure('observerOriginConflict')
      await this.options.retainSource(origin, normalized.recordId, this.signal)
      this.signal.throwIfAborted()
      await this.reconcileMetadata()
      try {
        return await this.indexed(
          false,
          bytes.length,
          () => this.remember(normalized, bytes, this.segments.nextLocation(bytes)),
          async (writing) => {
            await this.segments.append(bytes, writing)
          },
        )
      } catch (error) {
        if ((error as Error).message !== 'storageBlocked') this.failed = true
        throw error
      }
    })
  }
  maintain = (): Promise<boolean> => this.run(() => this.retainExpired())
  discard = (id: string): Promise<boolean> =>
    this.run(async () => {
      if (this.indexUncertain) return false
      const entry = this.entry(id)
      if (!entry) return true
      // Unknown evidence keeps the record.
      const evidence = await this.options.retention?.(id, this.signal)
      if (evidence?.state !== 'neverAuthorized') return false
      const prefix = `o|${basename(entry.file)}|`,
        parts: Uint8Array[] = [],
        entries: UsageIndexEntry[] = []
      let cursor: string | undefined,
        offset = 0
      for (;;) {
        const next = await this.metadata.next<string>(prefix, cursor)
        if (!next) break
        cursor = next[0]
        const original = this.entry(next[1])
        if (!original) throw usageFailure('usageIndexCorrupt')
        entries.push(original)
        if (original.recordId !== id) {
          const bytes = readUsageLocation(original)
          if (usageDigest(bytes) !== original.digest) throw usageFailure('projectionConflict')
          parts.push(bytes)
        }
      }
      const bytes = Buffer.concat(parts)
      try {
        await this.indexed(
          false,
          bytes.length,
          async () => {
            for (const original of entries) {
              await this.metadata.set(original.order, null)
              await this.metadata.set(`r|${original.recordId}`, null)
            }
            for (const part of parts) {
              const record = this.decode(part)
              await this.remember(record, part, { file: entry.file, offset, length: part.length })
              offset += part.length
            }
          },
          (writing) => this.segments.rewrite(entry.file, bytes, writing),
        )
        this.used = await this.measureBytes()
        return true
      } catch (error) {
        this.failed = true
        throw error
      }
    })
  read = (id: string): Promise<Uint8Array> => {
    return this.run(async () => {
      const entry = this.entry(id)
      if (!entry) throw usageFailure('usageRecordMissing')
      const bytes = readUsageLocation(entry)
      if (usageDigest(bytes) !== entry.digest) throw usageFailure('projectionConflict')
      return bytes
    })
  }
  close = (): Promise<void> => {
    if (this.closeWork) return this.closeWork
    this.closing = true
    this.lifetime.abort()
    this.closeWork = (async () => {
      await this.queued
      try {
        await this.metadata.drainCleanup()
      } finally {
        this.closed = true
        try {
          this.closeJournals()
        } finally {
          this.unlock()
        }
      }
    })()
    return this.closeWork
  }
}

export async function openUsageStore(options: UsageStoreOptions): Promise<UsageStore> {
  return FileUsageStore.open(options)
}
