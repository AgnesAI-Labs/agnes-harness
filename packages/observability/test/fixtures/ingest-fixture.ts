import { mkdir, open, truncate } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  IncrementalSha256,
  jcs,
  type ObserverReceipt,
  type ObserverUsageRecord,
  validateAgainst,
} from '@agnes/protocol'
import { ObserverUsageRecord as RecordSchema } from '@agnes/protocol/gen/session-v1'
import { syncDirectory } from '@agnes/system-node'
import {
  decodeIngestManifest,
  INGEST_LIMITS,
  type IngestManifest,
  parseIngestJson,
  validateIngestAck,
} from '../../src/ingest-contract.js'

type UsageManifest = Extract<IngestManifest, { channel: 'usage' }>
type UsageAck = Extract<ObserverReceipt, { channel: 'usage' }>
type Retained = { bytes: Uint8Array; recordDigest: string; lastAcceptedAt: number }
type ParsedRecord = { record: ObserverUsageRecord; bytes: Uint8Array; recordDigest: string }
type Transaction = { header: string; body: string; ack: UsageAck; acceptedAt: number }
export type FixtureOptions = {
  now?: () => number
  /** Fault/gate injection runs before the real sync, never replaces it. */
  beforeSync?: (phase: 'recover' | 'accept') => Promise<void>
}
const journalLineBytes = 2 * INGEST_LIMITS.usageBodyBytes
const recordKey = (destination: string, stream: string, id: string) => jcs([destination, stream, id])
const currentKey = (record: ObserverUsageRecord) =>
  jcs([record.streamId, record.turnId, record.schemaVersion])
const batchKey = (manifest: UsageManifest) =>
  jcs([manifest.destinationId, manifest.streamId, manifest.epoch, manifest.batchId])
function invalid(): never {
  throw new Error('invalidUsageRequest')
}

function parseBody(manifest: UsageManifest, body: Uint8Array): ParsedRecord[] {
  try {
    if (body.byteLength > INGEST_LIMITS.usageBodyBytes) invalid()
    const records: ParsedRecord[] = []
    let start = 0
    for (let index = 0; index < body.byteLength; index++) {
      if (index - start + 1 > INGEST_LIMITS.recordBytes) invalid()
      if (body[index] !== 10) continue
      if (records.length >= INGEST_LIMITS.usageRecords) invalid()
      const bytes = body.slice(start, index + 1)
      // Preserve a leading BOM so canonical validation rejects it instead of erasing retained bytes.
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      const checked = validateAgainst<ObserverUsageRecord>(
        RecordSchema,
        parseIngestJson(text, INGEST_LIMITS.recordBytes),
      )
      if (!checked.ok) invalid()
      const record = checked.value
      const pair = manifest.records[records.length]
      const recordDigest = new IncrementalSha256().update(bytes).digest()
      if (
        `${jcs(record)}\n` !== text ||
        record.streamId !== manifest.streamId ||
        record.rulesDigest !== manifest.rulesDigest ||
        pair?.recordId !== record.recordId ||
        pair.recordDigest !== recordDigest
      )
        invalid()
      records.push({ record, bytes, recordDigest })
      start = index + 1
    }
    if (start !== body.byteLength || records.length !== manifest.records.length) invalid()
    return records
  } catch {
    throw new Error('invalidUsageRequest')
  }
}

/** Synthetic local conformance receiver. It supplies no authenticated production receiver authority. */
export async function openUsageReceiverFixture(directory: string, options: FixtureOptions = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'accepted.jsonl')
  const file = await open(path, 'a+', 0o600)
  const retained = new Map<string, Retained>()
  const current = new Map<string, ObserverUsageRecord>()
  const batches = new Map<string, UsageAck>()
  let closed = false,
    poisoned = false
  let queue = Promise.resolve()
  const sync = async (phase: 'recover' | 'accept') => {
    await options.beforeSync?.(phase)
    await file.sync()
    await syncDirectory(directory)
    if (phase === 'recover') await syncDirectory(dirname(directory))
  }
  const conflict = (manifest: UsageManifest, records: ParsedRecord[]) =>
    records.some(({ record, recordDigest }) => {
      const old = retained.get(recordKey(manifest.destinationId, manifest.streamId, record.recordId))
      return old && old.recordDigest !== recordDigest
    })
  const apply = (manifest: UsageManifest, records: ParsedRecord[], ack: UsageAck, acceptedAt: number) => {
    for (const pair of ack.accepted) {
      const parsed = records.find(({ record }) => record.recordId === pair.recordId)
      if (!parsed) invalid()
      retained.set(recordKey(manifest.destinationId, manifest.streamId, pair.recordId), {
        bytes: parsed.bytes,
        recordDigest: parsed.recordDigest,
        lastAcceptedAt: acceptedAt,
      })
      const previous = current.get(currentKey(parsed.record))
      if (!previous || parsed.record.revision > previous.revision)
        current.set(currentKey(parsed.record), parsed.record)
    }
    batches.set(batchKey(manifest), ack)
  }
  const recover = (line: Uint8Array) => {
    const value = parseIngestJson(line, journalLineBytes) as Transaction
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).sort().join(',') !== 'acceptedAt,ack,body,header' ||
      typeof value.header !== 'string' ||
      typeof value.body !== 'string' ||
      !Number.isSafeInteger(value.acceptedAt) ||
      value.acceptedAt < 0
    )
      invalid()
    const manifest = decodeIngestManifest(value.header)
    if (manifest.channel !== 'usage') invalid()
    const body = Buffer.from(value.body, 'base64url')
    if (body.toString('base64url') !== value.body) invalid()
    const records = parseBody(manifest, body)
    const ack = validateIngestAck(manifest, value.ack)
    if (ack.channel !== 'usage' || conflict(manifest, records)) invalid()
    const previous = batches.get(batchKey(manifest))
    if (previous && jcs(previous) !== jcs(ack)) invalid()
    apply(manifest, records, ack, value.acceptedAt)
  }
  try {
    let offset = 0,
      complete = 0,
      pending = Buffer.alloc(0)
    const chunk = Buffer.alloc(16 * 1024)
    while (true) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset)
      if (!bytesRead) break
      offset += bytesRead
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)])
      let newline = pending.indexOf(10)
      while (newline !== -1) {
        if (newline + 1 > journalLineBytes) invalid()
        recover(pending.subarray(0, newline))
        complete += newline + 1
        pending = pending.subarray(newline + 1)
        newline = pending.indexOf(10)
      }
      if (pending.byteLength > journalLineBytes) invalid()
    }
    // Windows opens an append handle without write-data access, so it cannot set the end of file.
    if (pending.byteLength) await truncate(path, complete)
    // Complete recovered lines may have been written before a failed sync. Fence all reuse on sync.
    await sync('recover')
  } catch (error) {
    await file.close()
    throw error
  }

  async function receive(
    header: string,
    body: Uint8Array,
    settings: { acceptIndices?: readonly number[]; loseResponse?: boolean } = {},
  ) {
    // Snapshot caller bytes before queueing; later mutation cannot change the retained request.
    if (body.byteLength > INGEST_LIMITS.usageBodyBytes) invalid()
    const bytes = Uint8Array.from(body)
    const indices = settings.acceptIndices?.slice()
    const loseResponse = settings.loseResponse
    const task = queue.then(async () => {
      if (closed || poisoned) throw new Error('fixtureUnavailable')
      let manifest: IngestManifest
      try {
        manifest = decodeIngestManifest(header)
      } catch {
        return invalid()
      }
      if (manifest.channel !== 'usage') invalid()
      const records = parseBody(manifest, bytes)
      if (conflict(manifest, records))
        return { status: 409 as const, body: { reason: 'identityConflict' as const } }
      const selected = indices ?? records.map((_record, index) => index)
      if (
        selected.some(
          (index, at) =>
            !Number.isInteger(index) ||
            index < 0 ||
            index >= records.length ||
            (at > 0 && index <= (selected[at - 1] ?? -1)),
        )
      )
        invalid()
      const ack: UsageAck = batches.get(batchKey(manifest)) ?? {
        version: manifest.version,
        channel: 'usage',
        destinationId: manifest.destinationId,
        streamId: manifest.streamId,
        epoch: manifest.epoch,
        batchId: manifest.batchId,
        durable: true,
        accepted: selected.map((index) => ({
          ...(manifest.records[index] as UsageManifest['records'][number]),
        })),
      }
      const acceptedAt = (options.now ?? Date.now)()
      if (!Number.isSafeInteger(acceptedAt) || acceptedAt < 0) invalid()
      const line = Buffer.from(
        `${jcs(
          { header, body: Buffer.from(bytes).toString('base64url'), ack, acceptedAt },
          journalLineBytes - 1,
        )}\n`,
      )
      try {
        await file.writeFile(line)
        await sync('accept')
      } catch (error) {
        poisoned = true
        throw error
      }
      apply(manifest, records, ack, acceptedAt)
      if (loseResponse) throw new Error('responseLost')
      return { status: 200 as const, body: structuredClone(ack) }
    })
    queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }
  return {
    receive,
    retained(destination: string, stream: string, id: string): Retained | undefined {
      const value = retained.get(recordKey(destination, stream, id))
      return value ? { ...value, bytes: value.bytes.slice() } : undefined
    },
    current(stream: string, turn: string, schema: number): ObserverUsageRecord | undefined {
      const value = current.get(jcs([stream, turn, schema]))
      return value ? structuredClone(value) : undefined
    },
    async close() {
      await queue
      if (!closed) {
        closed = true
        await file.close()
      }
    },
  }
}
