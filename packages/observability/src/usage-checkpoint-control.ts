import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { jcs } from '@agnes/protocol'
import { renameWriteThrough, syncDirectory } from '@agnes/system-node'
import { parseIngestJson } from './ingest-contract.js'
import { usageChainBytes, usageChainRow } from './usage-chain.js'
import type {
  CatalogPrefix,
  CheckpointedControl,
  CheckpointedControlOptions,
  ControlChange,
  PreparedCatalog,
} from './usage-checkpoint-contract.js'
import { UsageMetadataIndex } from './usage-index.js'
import { inventoryUsageStorage } from './usage-inventory.js'
import {
  appendUsageFile,
  createUsageFile,
  isMissing,
  lockUsageDirectory,
  readUsageFile,
  readUsageLocation,
  removeUsageFile,
  usageDigest,
  usageDirectory,
  usageFailure,
  usageNames,
} from './usage-journal.js'
import { CATALOG_RECORD_BYTES, UsageNumericSegments } from './usage-numeric-segments.js'

type Slot = {
  version: 1
  namespace: string
  previous: CatalogPrefix | null
  next: CatalogPrefix
  state: 'candidate' | 'published'
}
const ZERO = '0'.repeat(64)
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
const same = (a: unknown, b: unknown) => jcs(a) === jcs(b)
function unknown(): never {
  throw usageFailure('replayWindowUnknown')
}
function changes(value: unknown): readonly ControlChange[] {
  const snapshot = parseIngestJson(value, CATALOG_RECORD_BYTES)
  if (!Array.isArray(snapshot) || !snapshot.length || snapshot.length > 3)
    throw usageFailure('usageControlInvalid')
  const keys = new Set<string>()
  for (const change of snapshot) {
    if (
      !change ||
      Object.keys(change).sort().join() !== 'key,value' ||
      typeof change.key !== 'string' ||
      !change.key.length ||
      change.key.length > 2048 ||
      keys.has(change.key)
    )
      throw usageFailure('usageControlInvalid')
    keys.add(change.key)
  }
  return snapshot
}

/** Private checkpointed mode; caller supplies verified outside state, never inferred freshness. */
export async function openCheckpointedControl(
  options: CheckpointedControlOptions,
): Promise<CheckpointedControl> {
  options = { ...options }
  const lifetime = new AbortController(),
    signal = AbortSignal.any([options.signal, lifetime.signal])
  signal.throwIfAborted()
  if (!/^[0-9a-f]{64}$/.test(options.namespace)) unknown()
  const quota = options.budget.quota
  if (!Number.isSafeInteger(quota) || quota < 16 * 1024 * 1024 || quota > 1024 * 1024 * 1024) unknown()
  const account = options.budget.account(options.directory)
  const reserve = (bytes: number, control: boolean) => account.reserve(bytes, control)
  const segments = new UsageNumericSegments(options.directory, quota, reserve, signal)
  const validate = (value: unknown): CatalogPrefix => {
    const p = parseIngestJson(value, 16384) as CatalogPrefix
    if (
      !p ||
      Object.keys(p).sort().join() !== 'digest,endOffset,id,segment,sequence' ||
      !uuid(p.id) ||
      !/^[0-9a-f]{64}$/.test(p.digest) ||
      !Number.isSafeInteger(p.sequence) ||
      p.sequence < 1 ||
      p.sequence > Math.floor(quota / usageChainBytes(null, 1, ZERO, true).length)
    )
      unknown()
    segments.validate(p)
    return Object.freeze(p)
  }
  let prefix = options.prefix === null ? null : validate(options.prefix)
  if (!options.budget.used)
    await inventoryUsageStorage({
      budget: options.budget,
      directories: [options.directory],
      files: [],
      signal,
    })
  const measure = async () => {
    let size = 0
    try {
      lstatSync(options.directory)
    } catch (error) {
      if (isMissing(error)) return 0
      account.quarantine()
      throw error
    }
    try {
      for await (const name of usageNames(options.directory)) {
        const file = join(options.directory, name)
        readUsageLocation({ file, offset: 0, length: 0 })
        size += lstatSync(file).size
      }
    } catch (error) {
      account.quarantine()
      throw error
    }
    return size
  }
  if (account.used !== (await measure())) {
    account.quarantine()
    throw usageFailure('usageInventoryRequired')
  }
  await usageDirectory(options.directory)
  const unlock = await lockUsageDirectory(options.directory, account)
  const lockBytes = lstatSync(join(options.directory, 'writer.lock')).size
  let retiredBytes = 0
  const index = new UsageMetadataIndex(
    options.directory,
    reserve,
    (bytes) => {
      retiredBytes += bytes
    },
    signal,
  )
  const releaseRetired = async () => {
    if (retiredBytes) {
      await syncDirectory(options.directory)
      account.release(retiredBytes)
      retiredBytes = 0
    }
  }
  let pending: PreparedCatalog | undefined,
    preparing = false,
    publishing = false,
    failed = false,
    closed = false
  let tail = Promise.resolve(),
    closing: Promise<void> | undefined
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(() => {
      signal.throwIfAborted()
      if (closed || failed) throw usageFailure('usageControlUnavailable')
      return work()
    })
    tail = next.then(
      () => {},
      () => {},
    )
    return next
  }
  const fence = () => {
    signal.throwIfAborted()
    if (closed || failed) throw usageFailure('usageControlUnavailable')
    if (pending || preparing) throw usageFailure('publicationPending')
  }
  const slotValue = (bytes: Buffer): Slot => {
    const value = parseIngestJson(bytes, 16384) as Slot
    if (
      !value ||
      Object.keys(value).sort().join() !== 'namespace,next,previous,state,version' ||
      value.version !== 1 ||
      value.namespace !== options.namespace ||
      !['candidate', 'published'].includes(value.state) ||
      bytes.toString('utf8') !== `${jcs(value)}\n`
    )
      unknown()
    value.next = validate(value.next)
    if (value.previous !== null) value.previous = validate(value.previous)
    if (
      value.next.sequence !== (value.previous?.sequence ?? 0) + 1 ||
      (value.previous && value.previous.id !== value.next.id)
    )
      unknown()
    return value
  }
  const readSlot = (file: string): Slot | undefined => {
    try {
      return slotValue(readUsageFile(file, 16384))
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  const saveSlot = async (slot: Slot) => {
    const file = join(options.directory, `publication-${slot.next.sequence % 2 ? 'b' : 'a'}.json`),
      temp = `${file}.tmp`
    const old = readSlot(file),
      previousTemp = readSlot(temp)
    if (previousTemp && !(same(previousTemp.previous, slot.previous) && same(previousTemp.next, slot.next))) {
      if (!prefix || previousTemp.next.id !== prefix.id || previousTemp.next.sequence > prefix.sequence)
        unknown()
      const bytes = lstatSync(temp).size
      await removeUsageFile(temp)
      account.release(bytes)
    }
    if (!readSlot(temp)) {
      const bytes = Buffer.from(`${jcs(slot, 16383)}\n`)
      reserve(bytes.length, true)
      await createUsageFile(temp)
      await appendUsageFile(temp, bytes)
    }
    const replaced = old ? lstatSync(file).size : 0
    await renameWriteThrough(temp, file, { noFollow: true })
    account.release(replaced)
  }
  const apply = async (items: readonly ControlChange[], caller = signal) => {
    for (const item of items) {
      caller.throwIfAborted()
      await index.set(item.key, item.value)
    }
  }
  const handle = (next: CatalogPrefix): PreparedCatalog =>
    Object.freeze({ previous: prefix, next: Object.freeze(next) })
  const stage = async (payload: unknown, id: string, items: readonly ControlChange[], caller = signal) => {
    const joined = AbortSignal.any([signal, caller])
    joined.throwIfAborted()
    const bytes = usageChainBytes(payload, (prefix?.sequence ?? 0) + 1, prefix?.digest ?? ZERO, true)
    index.begin()
    try {
      await apply(items, joined)
      joined.throwIfAborted()
      await index.seal(true)
      joined.throwIfAborted()
      const position = await segments.append(bytes, joined)
      const candidate = handle({
        id,
        sequence: (prefix?.sequence ?? 0) + 1,
        digest: usageDigest(bytes),
        ...position,
      })
      // Once append is durable, finish its recovery descriptor before reporting caller abort.
      await saveSlot({
        version: 1,
        namespace: options.namespace,
        previous: prefix,
        next: candidate.next,
        state: 'candidate',
      })
      pending = candidate
      return candidate
    } catch (error) {
      failed = true
      account.quarantine()
      try {
        await index.rollback()
        await releaseRetired()
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'usageControlUnavailable')
      }
      throw error
    }
  }
  try {
    account.replace(await measure())
    const slots: Slot[] = []
    for (const name of [
      'publication-a.json',
      'publication-b.json',
      'publication-a.json.tmp',
      'publication-b.json.tmp',
    ]) {
      const slot = readSlot(join(options.directory, name))
      if (slot) slots.push(slot)
    }
    let ahead: Slot | undefined
    for (const slot of slots) {
      if (slot.next.sequence === prefix?.sequence && !same(slot.next, prefix)) unknown()
      if (slot.next.sequence <= (prefix?.sequence ?? 0)) continue
      if (
        slot.state !== 'candidate' ||
        !same(slot.previous, prefix) ||
        (ahead && !same(ahead.next, slot.next))
      )
        unknown()
      ahead = slot
    }
    const end = ahead?.next ?? prefix
    await segments.inventory(end)
    await index.reset()
    await releaseRetired()
    if (!end) {
      const id = randomUUID()
      await stage({ kind: 'enrollment', namespace: options.namespace, journalId: id }, id, [])
    } else {
      let sequence = 0,
        previous = ZERO,
        id = '',
        matched = prefix === null
      await segments.recover(end, async (bytes, at) => {
        let row: ReturnType<typeof usageChainRow>
        try {
          row = usageChainRow(parseIngestJson(bytes, CATALOG_RECORD_BYTES), sequence + 1, previous)
        } catch {
          unknown()
        }
        if (bytes.toString('utf8') !== `${jcs(row)}\n`) unknown()
        sequence = row.sequence
        previous = usageDigest(bytes)
        let items: readonly ControlChange[] = []
        if (sequence === 1) {
          const header = row.payload as { kind: string; namespace: string; journalId: string }
          if (
            !header ||
            Object.keys(header).sort().join() !== 'journalId,kind,namespace' ||
            header.kind !== 'enrollment' ||
            header.namespace !== options.namespace ||
            !uuid(header.journalId)
          )
            unknown()
          id = header.journalId
        } else {
          const payload = row.payload as { kind: string; changes: unknown }
          if (
            !payload ||
            Object.keys(payload).sort().join() !== 'changes,kind' ||
            payload.kind !== 'transaction'
          )
            unknown()
          items = changes(payload.changes)
        }
        const current: CatalogPrefix = { id, sequence, digest: previous, ...at }
        if (sequence === prefix?.sequence) {
          if (!same(current, prefix)) unknown()
          matched = true
        }
        if (sequence > (prefix?.sequence ?? 0)) {
          if (!ahead || !same(current, ahead.next)) unknown()
          index.begin()
          await apply(items)
          await index.seal(true)
          pending = handle(current)
        } else if (items.length) {
          index.begin()
          await apply(items)
          await index.commit(false)
          await releaseRetired()
        }
      })
      if (!matched || (prefix && prefix.id !== id) || !same(pending?.next ?? prefix, end)) unknown()
    }
    signal.throwIfAborted()
  } catch (error) {
    account.quarantine()
    try {
      await index.rollback()
      await releaseRetired()
    } finally {
      unlock()
      await syncDirectory(options.directory)
    }
    throw error
  }
  return {
    get prefix() {
      return prefix
    },
    get pending() {
      return pending
    },
    async get<T>(key: string) {
      fence()
      return serial(async () => index.get<T>(key))
    },
    async next<T>(start: string, after?: string) {
      fence()
      return serial(() => index.next<T>(start, after))
    },
    async prepare(input, expected, caller) {
      fence()
      caller.throwIfAborted()
      const items = changes(input)
      if (!prefix || !same(validate(expected), prefix)) throw usageFailure('catalogPrefixConflict')
      // Complete validation before fencing the reader or touching a file.
      const payload = { kind: 'transaction', changes: items }
      usageChainBytes(payload, prefix.sequence + 1, prefix.digest, true)
      const current = prefix
      preparing = true
      try {
        const candidate = await serial(() => stage(payload, current.id, items, caller))
        caller.throwIfAborted()
        signal.throwIfAborted()
        return candidate
      } finally {
        preparing = false
      }
    },
    async publish(candidate, commit, caller) {
      if (candidate !== pending || publishing) throw usageFailure('candidateInvalid')
      const joined = AbortSignal.any([signal, caller])
      publishing = true
      try {
        await serial(async () => {
          joined.throwIfAborted()
          await commit(candidate.next, joined)
          prefix = candidate.next
          await index.commit()
          await releaseRetired()
          await saveSlot({
            version: 1,
            namespace: options.namespace,
            previous: candidate.previous,
            next: candidate.next,
            state: 'published',
          })
          pending = undefined
          joined.throwIfAborted()
        })
      } catch (error) {
        failed = true
        account.quarantine()
        throw error
      } finally {
        publishing = false
      }
    },
    close() {
      if (!closing) {
        closed = true
        lifetime.abort(Error('usageControlClosed'))
        closing = (async () => {
          await tail
          try {
            await index.rollback()
            await index.drainCleanup()
            await releaseRetired()
          } finally {
            unlock()
            await syncDirectory(options.directory)
          }
          account.release(lockBytes)
        })().catch((error) => {
          account.quarantine()
          throw error
        })
      }
      return closing
    },
  }
}
