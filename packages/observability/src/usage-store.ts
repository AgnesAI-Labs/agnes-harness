import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ObserverGrant, ObserverUsageRecord } from '@agnes/protocol'
import { jcs, validateAgainst } from '@agnes/protocol'
import {
  ObserverGrant as GrantSchema,
  ObserverUsageRecord as RecordSchema,
} from '@agnes/protocol/gen/session-v1'
import {
  createUsageStorageBudget,
  type UsageStorageAccount,
  type UsageStorageBudget,
} from './usage-budget.js'
import { ResidentUsageIndex } from './usage-resident-index.js'
import { indexUsageSelection, readUsageSelection, type UsagePreparationPage } from './usage-selections.js'

export type { UsagePreparationPage, UsagePreparationSelection } from './usage-selections.js'

import {
  appendUsageFile,
  createUsageFile,
  isMissing,
  lockUsageDirectory,
  readUsageFile,
  readUsageLocation,
  removeUsageFile,
  type UsageLocation,
  UsagePreparationJournal,
  type UsagePreparationWitness,
  UsageSegments,
  usageDigest,
  usageDirectory,
  usageFailure,
  usageNames,
} from './usage-journal.js'

export type UsagePair = { recordId: string; digest: string }
export type UsageOrigin = Readonly<{
  streamId: string
  turnStartSeq: number
  sourceCut: number
  rulesDigest: string
}>
export type { UsagePreparationCheckpoint } from './usage-journal.js'
export interface UsageStoreOptions {
  directory: string
  /** Owner ports must stop their work before settling cancellation; never detach a write. */
  signal?: AbortSignal
  /** Trusted owning projection: closed normalization, validation and canonical UTF-8 plus LF. */
  encode(record: ObserverUsageRecord): Uint8Array
  /** Immutable backend evidence; the record ID itself is never authorization. */
  origin(recordId: string, signal: AbortSignal): Promise<UsageOrigin | undefined>
  eligible(grant: ObserverGrant, origin: UsageOrigin, signal: AbortSignal): Promise<boolean | undefined>
  preparation: UsagePreparationWitness
  /** Source pins belong to the owner and are never released by this projection store. */
  retainSource(origin: UsageOrigin, recordId: string, signal: AbortSignal): Promise<void>
  /** Unknown retention evidence retains bytes. Pending preparation always vetoes deletion. */
  retention?(
    recordId: string,
    signal: AbortSignal,
  ): Promise<{ state: 'accepted' | 'neverAuthorized'; at: string } | undefined>
  now?: () => Date
  quotaBytes?: number
  /** Shared home/channel budget, including projection and outside checkpoint control bytes. */
  budget?: UsageStorageBudget
}
export interface UsageStore {
  put(record: ObserverUsageRecord): Promise<UsagePair>
  read(recordId: string): Promise<Uint8Array>
  pending(grant: ObserverGrant, limit: number): Promise<readonly UsagePair[]>
  /** One original selection per page, from the existing enrolled preparation journal. */
  preparationPage(grant: ObserverGrant, cursor?: string): Promise<UsagePreparationPage>
  prepare(grant: ObserverGrant, pairs: readonly UsagePair[]): Promise<{ firstPreparedAt: string }>
  /** Trusted owner-validated durable receipt subset; HTTP status alone is never acceptance. */
  accept(grant: ObserverGrant, pairs: readonly UsagePair[]): Promise<void>
  /** Owner discard: unknown or ever-prepared records retain both bytes and source holds. */
  discard(recordId: string): Promise<boolean>
  /** Applies retention; true when it removed any canonical segment. */
  maintain(): Promise<boolean>
  close(): Promise<void>
}
type UsageIndexEntry = UsagePair &
  UsageLocation & { streamId: string; sourceCut: number; rulesDigest: string; order: string }
const grantKey = (grant: ObserverGrant): string =>
  JSON.stringify([
    grant.destinationId,
    grant.streamId,
    grant.epoch,
    grant.continuityId,
    grant.grantCut,
    grant.policyRevision,
    grant.rulesDigest,
    grant.rulesEventSeq,
  ])
const key = (grant: ObserverGrant, id: string): string => `p|${id}|${grantKey(grant)}`
type Prepared = { digest: string; firstPreparedAt: string; acceptedAt?: string }
const validPairs = (pairs: readonly UsagePair[]): boolean =>
  Array.isArray(pairs) &&
  pairs.length > 0 &&
  pairs.length <= 64 &&
  pairs.every(
    (pair) =>
      pair !== null &&
      typeof pair === 'object' &&
      Object.keys(pair).sort().join() === 'digest,recordId' &&
      /^[0-9a-f]{64}$/.test(pair.recordId) &&
      /^[0-9a-f]{64}$/.test(pair.digest),
  ) &&
  new Set(pairs.map((pair) => pair.recordId)).size === pairs.length
type JournalEntry = { version: 1; grant: ObserverGrant; pairs: readonly UsagePair[]; at: string }
const journalEntry = (input: unknown): JournalEntry => {
  const value = input as JournalEntry
  if (
    !value ||
    Object.keys(value).sort().join() !== 'at,grant,pairs,version' ||
    value.version !== 1 ||
    !validateAgainst(GrantSchema, value.grant).ok ||
    value.grant.channel !== 'usage' ||
    !validPairs(value.pairs) ||
    !Number.isFinite(Date.parse(value.at)) ||
    new Date(value.at).toISOString() !== value.at
  )
    throw usageFailure('usageJournalCorrupt')
  return value
}
const assertGrant = (grant: ObserverGrant): void => {
  if (!validateAgainst(GrantSchema, grant).ok || grant.channel !== 'usage')
    throw usageFailure('observerGrantInvalid')
}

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
  private lastObservedAt = 0
  private deliveryFailure: Error | undefined
  private readonly preparation: UsagePreparationJournal
  private readonly acknowledgements: UsageSegments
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
    this.preparation = new UsagePreparationJournal(
      new UsageSegments(options.directory, 'prepared', 32 * 1024, this.reserve, true, signal),
      options.preparation,
      signal,
    )
    this.acknowledgements = new UsageSegments(
      options.directory,
      'accepted',
      32 * 1024,
      this.reserve,
      true,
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
    this.acknowledgements.close()
    this.preparation.close()
  }

  private async measureBytes(): Promise<number> {
    let bytes = 0
    for await (const name of usageNames(this.options.directory, this.signal))
      bytes += lstatSync(join(this.options.directory, name)).size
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
  private prepared = (grant: ObserverGrant, id: string): Prepared | undefined =>
    this.metadata.get(key(grant, id))
  private bindIdentity = async (pair: UsagePair): Promise<void> => {
    const prior = this.metadata.get<string>(`i|${pair.recordId}`)
    if (prior && prior !== pair.digest) throw usageFailure('projectionConflict')
    await this.metadata.set(`i|${pair.recordId}`, pair.digest)
  }
  private loadPrepared = async (input: unknown, sequence: number): Promise<void> => {
    const row = journalEntry(input)
    const time = Date.parse(row.at)
    if (time < this.lastObservedAt - 5 * 60 * 1000) throw usageFailure('observerClockRegression')
    this.lastObservedAt = Math.max(this.lastObservedAt, time)
    for (const pair of row.pairs) {
      await this.bindIdentity(pair)
      if (!this.prepared(row.grant, pair.recordId))
        await this.metadata.set(key(row.grant, pair.recordId), {
          digest: pair.digest,
          firstPreparedAt: row.at,
        })
    }
    await indexUsageSelection(
      this.metadata,
      row.grant,
      {
        pairs: row.pairs,
        firstPreparedAt: row.pairs
          .map((pair) => this.prepared(row.grant, pair.recordId)!.firstPreparedAt)
          .sort()[0]!,
      },
      sequence,
    )
  }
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
   * journal holds, so a failure from then on quarantines delivery until reopen rebuilds from it.
   */
  private async indexed<T>(
    control: boolean,
    appendBytes: number,
    stage: () => Promise<T>,
    append?: (writing: () => void) => Promise<void>,
  ): Promise<T> {
    await this.reconcileMetadata()
    const observedAt = this.lastObservedAt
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
      // Authority/clock/hold safety never depends on fallible cleanup or measurement.
      if (!written) this.lastObservedAt = observedAt
      if (written) {
        if (!control) this.failed = true
        this.deliveryFailure = usageFailure('replayWindowUnknown')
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
    const identity = this.metadata.get<string>(`i|${record.recordId}`)
    if (identity && identity !== digest) throw usageFailure('projectionConflict')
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
    try {
      await this.preparation.recover(async (input, sequence) => {
        await this.indexed(true, 0, () => this.loadPrepared(input, sequence))
      })
    } catch {
      this.signal.throwIfAborted()
      // Rejected delivery evidence cannot become an identity authority over sound local bytes.
      await this.metadata.reset()
      this.lastObservedAt = 0
      this.deliveryFailure = usageFailure('replayWindowUnknown')
    }
    if (!this.deliveryFailure)
      try {
        await this.acknowledgements.recover(async (bytes) => {
          let value: unknown
          try {
            value = JSON.parse(bytes.toString('utf8'))
          } catch {
            throw usageFailure('usageJournalCorrupt')
          }
          const row = journalEntry(value)
          this.lastObservedAt = Math.max(this.lastObservedAt, Date.parse(row.at))
          await this.indexed(true, 0, async () => {
            for (const pair of row.pairs) {
              const prior = this.prepared(row.grant, pair.recordId)
              if (prior?.digest !== pair.digest) throw usageFailure('usageJournalCorrupt')
              await this.metadata.set(key(row.grant, pair.recordId), { ...prior, acceptedAt: row.at })
            }
          })
        })
      } catch {
        this.signal.throwIfAborted()
        this.deliveryFailure = usageFailure('usageJournalCorrupt')
      }
    await this.segments.recover(async (bytes, location) => {
      await this.indexed(true, 0, () => this.remember(this.decode(bytes), bytes, location))
    })
    await this.retainExpired()
    this.used = await this.measureBytes()
  }
  private async retainExpired(): Promise<boolean> {
    if (!this.options.retention || this.deliveryFailure) return false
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
      const evidence = await this.options.retention(value.recordId, this.signal)
      this.signal.throwIfAborted()
      if (
        !evidence ||
        !['accepted', 'neverAuthorized'].includes(evidence.state) ||
        !Number.isFinite(Date.parse(evidence.at))
      ) {
        remove = false
        continue
      }
      let at = Date.parse(evidence.at),
        historyCursor: string | undefined
      for (;;) {
        const history = await this.metadata.next<Prepared>(`p|${value.recordId}|`, historyCursor)
        if (!history) break
        historyCursor = history[0]
        if (evidence.state === 'neverAuthorized' || !history[1].acceptedAt) {
          remove = false
          break
        }
        at = Math.max(at, Date.parse(history[1].acceptedAt))
      }
      if (!Number.isFinite(now) || now - at < 30 * 86400000) remove = false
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
  private eligible = async (grant: ObserverGrant, id: string): Promise<boolean> => {
    assertGrant(grant)
    const entry = this.entry(id),
      origin = await this.options.origin(id, this.signal)
    this.signal.throwIfAborted()
    if (!entry || !origin) throw usageFailure('observerOriginUnavailable')
    if (
      origin.streamId !== entry.streamId ||
      origin.sourceCut !== entry.sourceCut ||
      origin.rulesDigest !== entry.rulesDigest ||
      !Number.isSafeInteger(origin.turnStartSeq) ||
      origin.turnStartSeq < 0 ||
      origin.turnStartSeq > origin.sourceCut
    )
      throw usageFailure('observerOriginConflict')
    const proof = await this.options.eligible(grant, origin, this.signal)
    this.signal.throwIfAborted()
    if (proof === undefined) throw usageFailure('observerEligibilityUnavailable')
    return (
      grant.streamId === origin.streamId &&
      grant.rulesDigest === origin.rulesDigest &&
      origin.turnStartSeq > grant.grantCut &&
      proof === true
    )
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
      const identity = this.metadata.get<string>(`i|${normalized.recordId}`)
      if (identity && identity !== usageDigest(bytes)) throw usageFailure('projectionConflict')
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
      if (this.deliveryFailure) return false
      const entry = this.entry(id)
      if (!entry) return true
      const evidence = await this.options.retention?.(id, this.signal)
      if (evidence?.state !== 'neverAuthorized' || (await this.metadata.next(`p|${id}|`))) return false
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
  pending = (grant: ObserverGrant, limit: number): Promise<readonly UsagePair[]> => {
    return this.run(async () => {
      if (this.deliveryFailure) throw this.deliveryFailure
      assertGrant(grant)
      if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw usageFailure('usageLimitInvalid')
      const pairs: UsagePair[] = []
      let yieldedAt = performance.now()
      let cursor: string | undefined
      for (;;) {
        const item = await this.metadata.next<string>('o|', cursor)
        if (!item) break
        cursor = item[0]
        const entry = this.entry(item[1])
        if (!entry) throw usageFailure('usageIndexCorrupt')
        if ((await this.eligible(grant, entry.recordId)) && !this.prepared(grant, entry.recordId)?.acceptedAt)
          pairs.push({ recordId: entry.recordId, digest: entry.digest })
        if (pairs.length === limit) break
        if (performance.now() - yieldedAt >= 5) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          this.signal.throwIfAborted()
          yieldedAt = performance.now()
        }
      }
      return pairs
    })
  }
  preparationPage = (grant: ObserverGrant, cursor?: string): Promise<UsagePreparationPage> =>
    this.run(async () => {
      if (this.deliveryFailure) throw this.deliveryFailure
      assertGrant(grant)
      const checkpoint = this.preparation.checkpoint()
      if (jcs(await this.options.preparation.read(this.signal)) !== jcs(checkpoint))
        throw usageFailure('replayWindowUnknown')
      return readUsageSelection(
        this.metadata,
        grant,
        checkpoint,
        cursor,
        (id) => this.prepared(grant, id),
        (id) => this.eligible(grant, id),
      )
    })
  prepare = (grant: ObserverGrant, pairs: readonly UsagePair[]): Promise<{ firstPreparedAt: string }> => {
    return this.run(async () => {
      if (this.deliveryFailure) throw this.deliveryFailure
      if (!validPairs(pairs)) throw usageFailure('usagePairInvalid')
      for (const pair of pairs) {
        if (this.entry(pair.recordId)?.digest !== pair.digest) throw usageFailure('usagePairInvalid')
        if (!(await this.eligible(grant, pair.recordId))) throw usageFailure('observerNotEligible')
      }
      const at = (this.options.now?.() ?? new Date()).toISOString(),
        time = Date.parse(at)
      if (time < this.lastObservedAt - 5 * 60 * 1000) throw usageFailure('observerClockRegression')
      const timestamps = pairs.map((pair) => this.prepared(grant, pair.recordId)?.firstPreparedAt ?? at)
      if (timestamps.some((first) => time - Date.parse(first) >= 90 * 86400000))
        throw usageFailure('replayWindowExpired')
      const row: JournalEntry = { version: 1, grant, pairs, at }
      await this.indexed(
        true,
        32 * 1024,
        () => this.loadPrepared(row, this.preparation.checkpoint().sequence + 1),
        (writing) => this.preparation.append(row, writing),
      )
      // A failed owner checkpoint leaves durable bytes recoverable, but gives no request permission.
      await this.preparation.enroll()
      this.signal.throwIfAborted()
      const firstPreparedAt = timestamps.sort()[0]
      if (!firstPreparedAt) throw usageFailure('usagePairInvalid')
      return { firstPreparedAt }
    })
  }
  accept = (grant: ObserverGrant, pairs: readonly UsagePair[]): Promise<void> => {
    return this.run(async () => {
      if (this.deliveryFailure) throw this.deliveryFailure
      if (!validPairs(pairs)) throw usageFailure('usagePairInvalid')
      for (const pair of pairs) {
        if (this.entry(pair.recordId)?.digest !== pair.digest) throw usageFailure('usagePairInvalid')
        if (!(await this.eligible(grant, pair.recordId))) throw usageFailure('observerNotEligible')
        if (this.prepared(grant, pair.recordId)?.digest !== pair.digest)
          throw usageFailure('usageNotPrepared')
      }
      await this.preparation.enroll()
      this.signal.throwIfAborted()
      const at = (this.options.now?.() ?? new Date()).toISOString()
      if (Date.parse(at) < this.lastObservedAt - 5 * 60 * 1000) throw usageFailure('observerClockRegression')
      const bytes = Buffer.from(`${JSON.stringify({ version: 1, grant, pairs, at })}\n`)
      await this.indexed(
        true,
        bytes.length,
        async () => {
          for (const pair of pairs)
            await this.metadata.set(key(grant, pair.recordId), {
              ...this.prepared(grant, pair.recordId),
              acceptedAt: at,
            })
        },
        async (writing) => {
          await this.acknowledgements.append(bytes, writing)
        },
      )
      this.lastObservedAt = Math.max(this.lastObservedAt, Date.parse(at))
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
