import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ObserverGrant, ObserverUsageRecord } from '@agnes/protocol'
import { validateAgainst } from '@agnes/protocol'
import {
  ObserverGrant as GrantSchema,
  ObserverUsageRecord as RecordSchema,
} from '@agnes/protocol/gen/session-v1'
import {
  appendUsageFile,
  createUsageFile,
  isMissing,
  lockUsageDirectory,
  readUsageFile,
  readUsageLocation,
  type UsageLocation,
  UsagePreparationJournal,
  type UsagePreparationWitness,
  UsageSegments,
  usageDigest,
  usageDirectory,
  usageFailure,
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
}
export interface UsageStore {
  put(record: ObserverUsageRecord): Promise<UsagePair>
  read(recordId: string): Promise<Uint8Array>
  pending(grant: ObserverGrant, limit: number): Promise<readonly UsagePair[]>
  prepare(grant: ObserverGrant, pairs: readonly UsagePair[]): Promise<{ firstPreparedAt: string }>
  /** Trusted owner-validated durable receipt subset; HTTP status alone is never acceptance. */
  accept(grant: ObserverGrant, pairs: readonly UsagePair[]): Promise<void>
  close(): Promise<void>
}
type UsageIndexEntry = UsagePair &
  UsageLocation & { streamId: string; sourceCut: number; rulesDigest: string }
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
const key = (grant: ObserverGrant, id: string): string => JSON.stringify([grantKey(grant), id])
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
  private readonly index = new Map<string, UsageIndexEntry>()
  private readonly prepared = new Map<string, { recordId: string; digest: string; firstPreparedAt: string }>()
  private readonly accepted = new Map<string, string>()
  private readonly identities = new Map<string, string>()
  private closing = false
  private closed = false
  private failed = false
  private queued = Promise.resolve()
  private used = 0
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
    this.quota = options.quotaBytes ?? 256 * 1024 * 1024
    if (!Number.isSafeInteger(this.quota) || this.quota < 16 * 1024 * 1024 || this.quota > 1024 * 1024 * 1024)
      throw usageFailure('usageQuotaInvalid')
    this.used = this.measureBytes()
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
    const unlock = await lockUsageDirectory(options.directory)
    try {
      const store = new FileUsageStore(options, lifetime, signal, unlock)
      await store.recover()
      return store
    } catch (error) {
      unlock()
      throw error
    }
  }

  private measureBytes(): number {
    return readdirSync(this.options.directory).reduce(
      (sum, file) => sum + lstatSync(join(this.options.directory, file)).size,
      0,
    )
  }
  private reserve = (bytes: number, control: boolean) => {
    if (this.used + bytes > this.quota - (control ? 0 : 1024 * 1024)) throw usageFailure('storageBlocked')
    this.used += bytes
  }
  private bindIdentity = (pair: UsagePair) => {
    const prior = this.identities.get(pair.recordId)
    if (prior && prior !== pair.digest) throw usageFailure('projectionConflict')
    this.identities.set(pair.recordId, pair.digest)
  }
  private loadPrepared = (input: unknown) => {
    const row = journalEntry(input)
    const time = Date.parse(row.at)
    if (time < this.lastObservedAt - 5 * 60 * 1000) throw usageFailure('observerClockRegression')
    this.lastObservedAt = Math.max(this.lastObservedAt, time)
    for (const pair of row.pairs) {
      this.bindIdentity(pair)
      const id = key(row.grant, pair.recordId),
        prior = this.prepared.get(id)
      if (!prior)
        this.prepared.set(id, { recordId: pair.recordId, digest: pair.digest, firstPreparedAt: row.at })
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
  private remember = (record: ObserverUsageRecord, bytes: Uint8Array, location: UsageLocation) => {
    const digest = usageDigest(bytes),
      previous = this.index.get(record.recordId)
    if (previous && previous.digest !== digest) throw usageFailure('projectionConflict')
    if (this.identities.has(record.recordId) && this.identities.get(record.recordId) !== digest)
      throw usageFailure('projectionConflict')
    this.index.set(record.recordId, {
      recordId: record.recordId,
      digest,
      ...location,
      streamId: record.streamId,
      sourceCut: record.sourceCut,
      rulesDigest: record.rulesDigest,
    })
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
      if (readdirSync(this.options.directory).some((name) => name.endsWith('.jsonl')))
        throw usageFailure('usageFormatUnsupported')
      this.reserve(14, true)
      await createUsageFile(format)
      await appendUsageFile(format, Buffer.from('{"version":1}\n'))
    }
    try {
      await this.preparation.recover(this.loadPrepared)
    } catch {
      this.signal.throwIfAborted()
      // Rejected delivery evidence cannot become an identity authority over sound local bytes.
      this.prepared.clear()
      this.identities.clear()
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
          for (const pair of row.pairs) {
            if (this.prepared.get(key(row.grant, pair.recordId))?.digest !== pair.digest)
              throw usageFailure('usageJournalCorrupt')
            this.accepted.set(key(row.grant, pair.recordId), row.at)
          }
        })
      } catch {
        this.signal.throwIfAborted()
        this.deliveryFailure = usageFailure('usageJournalCorrupt')
      }
    await this.segments.recover(async (bytes, location) => {
      this.remember(this.decode(bytes), bytes, location)
    })
    await this.retainExpired()
    this.used = this.measureBytes()
  }
  private async retainExpired(): Promise<void> {
    if (this.options.retention && !this.deliveryFailure) {
      const now = (this.options.now?.() ?? new Date()).getTime()
      const groups = new Map<string, UsageIndexEntry[]>()
      for (const value of this.index.values()) {
        const group = groups.get(value.file) ?? []
        group.push(value)
        groups.set(value.file, group)
      }
      for (const [file, entries] of groups) {
        let remove = true
        for (const value of entries) {
          const evidence = await this.options.retention(value.recordId, this.signal)
          this.signal.throwIfAborted()
          if (
            !evidence ||
            !['accepted', 'neverAuthorized'].includes(evidence.state) ||
            !Number.isFinite(Date.parse(evidence.at))
          ) {
            remove = false
            break
          }
          let at = Date.parse(evidence.at)
          for (const [id, history] of this.prepared) {
            if (history.recordId !== value.recordId) continue
            const acceptedAt = this.accepted.get(id)
            if (evidence.state === 'neverAuthorized' || !acceptedAt) {
              remove = false
              break
            }
            at = Math.max(at, Date.parse(acceptedAt))
          }
          if (!Number.isFinite(now) || now - at < 30 * 86400000) remove = false
          if (!remove) break
        }
        if (remove) {
          await this.segments.remove(file)
          for (const value of entries) this.index.delete(value.recordId)
        }
      }
    }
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
    const entry = this.index.get(id),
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
      const existing = this.index.get(normalized.recordId)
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
      if (
        this.identities.has(normalized.recordId) &&
        this.identities.get(normalized.recordId) !== usageDigest(bytes)
      )
        throw usageFailure('projectionConflict')
      try {
        return this.remember(normalized, bytes, await this.segments.append(bytes))
      } catch (error) {
        if ((error as Error).message !== 'storageBlocked') this.failed = true
        throw error
      }
    })
  }
  read = (id: string): Promise<Uint8Array> => {
    return this.run(async () => {
      const entry = this.index.get(id)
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
      for (const entry of this.index.values()) {
        if ((await this.eligible(grant, entry.recordId)) && !this.accepted.has(key(grant, entry.recordId)))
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
  prepare = (grant: ObserverGrant, pairs: readonly UsagePair[]): Promise<{ firstPreparedAt: string }> => {
    return this.run(async () => {
      if (this.deliveryFailure) throw this.deliveryFailure
      if (!validPairs(pairs)) throw usageFailure('usagePairInvalid')
      for (const pair of pairs) {
        if (this.index.get(pair.recordId)?.digest !== pair.digest) throw usageFailure('usagePairInvalid')
        if (!(await this.eligible(grant, pair.recordId))) throw usageFailure('observerNotEligible')
      }
      const at = (this.options.now?.() ?? new Date()).toISOString(),
        time = Date.parse(at)
      if (time < this.lastObservedAt - 5 * 60 * 1000) throw usageFailure('observerClockRegression')
      const timestamps = pairs.map(
        (pair) => this.prepared.get(key(grant, pair.recordId))?.firstPreparedAt ?? at,
      )
      if (timestamps.some((first) => time - Date.parse(first) >= 90 * 86400000))
        throw usageFailure('replayWindowExpired')
      const row: JournalEntry = { version: 1, grant, pairs, at }
      await this.preparation.append(row)
      this.loadPrepared(row)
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
        if (this.index.get(pair.recordId)?.digest !== pair.digest) throw usageFailure('usagePairInvalid')
        if (!(await this.eligible(grant, pair.recordId))) throw usageFailure('observerNotEligible')
        if (this.prepared.get(key(grant, pair.recordId))?.digest !== pair.digest)
          throw usageFailure('usageNotPrepared')
      }
      await this.preparation.enroll()
      this.signal.throwIfAborted()
      const at = (this.options.now?.() ?? new Date()).toISOString()
      if (Date.parse(at) < this.lastObservedAt - 5 * 60 * 1000) throw usageFailure('observerClockRegression')
      await this.acknowledgements.append(Buffer.from(`${JSON.stringify({ version: 1, grant, pairs, at })}\n`))
      this.lastObservedAt = Math.max(this.lastObservedAt, Date.parse(at))
      for (const pair of pairs) this.accepted.set(key(grant, pair.recordId), at)
    })
  }
  close = async (): Promise<void> => {
    this.closing = true
    this.lifetime.abort()
    await this.queued
    if (!this.closed) {
      this.closed = true
      this.unlock()
    }
  }
}

export async function openUsageStore(options: UsageStoreOptions): Promise<UsageStore> {
  return FileUsageStore.open(options)
}
