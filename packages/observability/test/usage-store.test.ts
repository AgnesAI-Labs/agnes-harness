import { createHash } from 'node:crypto'
import { appendFile, chmod, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { observerRecordBytes } from '@agnes/core-ledger/project/observer-usage'
import type { ObserverUsageRecord } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { UsageStoreOptions } from '../src/usage-store.js'
import { replaceWithOrdinaryFileSync, writePrivateFileSync } from './fixtures/private-temp.js'
import { cleanupUsageFixtures, fixture, grant, hash, record, spilledPages } from './usage-store-fixtures.js'

const recoverySyncFault = vi.hoisted(() => ({ file: undefined as string | undefined }))
const quotaProbe = vi.hoisted(() => ({ measure: undefined as (() => number) | undefined, peak: 0 }))
/** Refuses writes to the resident index's spill files; its descriptors are recorded at creation. */
const spillFault = vi.hoisted(() => ({ enabled: false, fds: new Set<number>() }))
/**
 * Fails the durability barrier of an authoritative journal append after its bytes were written: the
 * POSIX fsync, or the Windows native append that writes and flushes in one call. Both report the
 * synced file's identity here, so one check decides on every platform.
 */
const journalSyncFault = vi.hoisted(() => {
  type Identity = { dev: number; ino: number; size: number }
  const fault = {
    directory: undefined as string | undefined,
    prefix: '',
    check(opened: Identity, list: (directory: string) => string[], stat: (path: string) => Identity) {
      const directory = fault.directory
      if (!directory || opened.size === 0) return
      for (const name of list(directory)) {
        if (!name.startsWith(fault.prefix)) continue
        const target = stat(`${directory}/${name}`)
        if (target.dev === opened.dev && target.ino === opened.ino)
          throw Object.assign(new Error('journalSyncUnavailable'), { code: 'EIO' })
      }
    },
  }
  return fault
})
/** A forced resident bound makes every transaction spill its pages; indexes are kept per directory. */
const resident = vi.hoisted(() => ({
  limit: undefined as number | undefined,
  indexes: new Map<string, { begin(control?: boolean): Promise<void>; rollback(): Promise<void> }>(),
}))
vi.mock('../src/usage-resident-index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/usage-resident-index.js')>()
  class ForcedSpill extends actual.ResidentUsageIndex {
    constructor(
      ...[directory, reserve, release, signal, limit]: ConstructorParameters<typeof actual.ResidentUsageIndex>
    ) {
      super(directory, reserve, release, signal, resident.limit ?? limit)
      resident.indexes.set(directory, this)
    }
  }
  return { ...actual, ResidentUsageIndex: ForcedSpill }
})
/** Spills and forgets every resident page, as the next transaction does under the forced bound. */
async function spillAll(directory: string) {
  const index = resident.indexes.get(directory)
  if (!index) throw new Error('no resident index for directory')
  await index.begin()
  await index.rollback()
}
const listingFault = vi.hoisted(() => ({ directory: undefined as string | undefined }))
const cleanupFault = vi.hoisted(() => ({
  kind: undefined as 'unlink' | undefined,
  directory: '',
  armed: false,
  remaining: 0,
  measurementArmed: false,
  measurementRemaining: 0,
}))
const cleanupHold = vi.hoisted(() => ({
  directory: '',
  entered: undefined as (() => void) | undefined,
  promise: undefined as Promise<void> | undefined,
}))
vi.mock('@agnes/system-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agnes/system-node')>()
  const { existsSync, readdirSync, statSync } = await import('node:fs')
  return {
    ...actual,
    // Windows flushes (and appends) through one native call instead of a Node fsync.
    windowsAppendPrivateFileSync: (...args: Parameters<typeof actual.windowsAppendPrivateFileSync>) => {
      if (recoverySyncFault.file && existsSync(recoverySyncFault.file)) {
        const target = statSync(recoverySyncFault.file),
          opened = statSync(args[0])
        if (target.dev === opened.dev && target.ino === opened.ino) {
          cleanupFault.armed = cleanupFault.remaining > 0
          throw Object.assign(new Error('recoverySyncUnavailable'), { code: 'EIO' })
        }
      }
      actual.windowsAppendPrivateFileSync(...args)
      // The bytes are in the file; only the barrier of this one native call is reported failed.
      if (args[1].byteLength) journalSyncFault.check(statSync(args[0]), readdirSync, statSync)
    },
    createPrivateFileSync: (...args: Parameters<typeof actual.createPrivateFileSync>) => {
      const fd = actual.createPrivateFileSync(...args)
      if (/projection-v1-\d{10}\.page$/.test(args[0])) spillFault.fds.add(fd)
      return fd
    },
  }
})
/** Holds removal of derived index files in one directory until the test releases it. */
vi.mock('../src/usage-journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/usage-journal.js')>()
  return {
    ...actual,
    removeUsageFiles: async (...args: Parameters<typeof actual.removeUsageFiles>) => {
      if (cleanupHold.promise && args[0][0] && dirname(args[0][0]) === cleanupHold.directory) {
        const held = cleanupHold.promise
        cleanupHold.promise = undefined
        cleanupHold.entered?.()
        await held
      }
      await actual.removeUsageFiles(...args)
    },
  }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    writeSync: (...args: Parameters<typeof actual.writeSync>) => {
      if (spillFault.enabled && spillFault.fds.has(args[0])) {
        // The created spill file stays behind as an owned interrupted write for cleanup.
        cleanupFault.armed = cleanupFault.remaining > 0
        throw Object.assign(new Error('spillWriteUnavailable'), { code: 'EIO' })
      }
      const result = actual.writeSync(...args)
      if (quotaProbe.measure) quotaProbe.peak = Math.max(quotaProbe.peak, quotaProbe.measure())
      return result
    },
    opendirSync: (...args: Parameters<typeof actual.opendirSync>) => {
      if (
        cleanupFault.measurementArmed &&
        cleanupFault.measurementRemaining &&
        args[0] === cleanupFault.directory
      ) {
        cleanupFault.measurementRemaining--
        throw Object.assign(new Error('accountingMeasurementUnavailable'), { code: 'EIO' })
      }
      return actual.opendirSync(...args)
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (
        cleanupFault.armed &&
        cleanupFault.kind === 'unlink' &&
        /projection-v1-\d{10}\.page$/.test(String(args[0]))
      ) {
        if (--cleanupFault.remaining === 0) cleanupFault.armed = false
        cleanupFault.measurementArmed = true
        throw Object.assign(new Error('cleanupUnlinkUnavailable'), { code: 'EIO' })
      }
      return actual.unlinkSync(...args)
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (args[0] === listingFault.directory) throw new Error('unboundedDirectoryListing')
      return actual.readdirSync(...args)
    },
    closeSync: (fd: number) => {
      spillFault.fds.delete(fd)
      actual.closeSync(fd)
    },
    fsyncSync: (fd: number) => {
      syncFault(fd)
      actual.fsyncSync(fd)
    },
    // Journal tails append and sync through the asynchronous calls.
    write: (...args: unknown[]) => {
      const callback = args.at(-1) as (error: NodeJS.ErrnoException | null, ...rest: unknown[]) => void
      ;(actual.write as (...values: unknown[]) => void)(
        ...args.slice(0, -1),
        (error: NodeJS.ErrnoException | null, ...rest: unknown[]) => {
          if (!error && quotaProbe.measure) quotaProbe.peak = Math.max(quotaProbe.peak, quotaProbe.measure())
          callback(error, ...rest)
        },
      )
    },
    fsync: (fd: number, callback: (error: NodeJS.ErrnoException | null) => void) => {
      try {
        syncFault(fd)
      } catch (error) {
        process.nextTick(callback, error)
        return
      }
      actual.fsync(fd, callback)
    },
  }
  function syncFault(fd: number) {
    journalSyncFault.check(actual.fstatSync(fd), actual.readdirSync, actual.statSync)
    if (recoverySyncFault.file && actual.existsSync(recoverySyncFault.file)) {
      const target = actual.statSync(recoverySyncFault.file),
        opened = actual.fstatSync(fd)
      if (target.dev === opened.dev && target.ino === opened.ino) {
        cleanupFault.armed = cleanupFault.remaining > 0
        throw Object.assign(new Error('recoverySyncUnavailable'), { code: 'EIO' })
      }
    }
  }
})
afterEach(async () => {
  quotaProbe.measure = undefined
  quotaProbe.peak = 0
  recoverySyncFault.file = undefined
  spillFault.enabled = false
  journalSyncFault.directory = undefined
  resident.limit = undefined
  resident.indexes.clear()
  listingFault.directory = undefined
  cleanupFault.kind = undefined
  cleanupFault.armed = false
  cleanupFault.remaining = 0
  cleanupFault.measurementArmed = false
  cleanupFault.measurementRemaining = 0
  cleanupHold.promise = undefined
  await cleanupUsageFixtures()
})

it('retains canonical LF bytes, deduplicates replay, and never authorizes an old logical turn revision', async () => {
  // Every transaction spills its metadata pages, so derived files exist and are read back.
  resident.limit = 1
  const f = await fixture(),
    store = await f.open(),
    value = record()
  const sentBytes = observerRecordBytes(value)
  const { put, read } = store
  const pair = await put(value)
  expect(await read(value.recordId)).toEqual(sentBytes)
  expect(pair).toEqual({ recordId: value.recordId, digest: hash(sentBytes) })
  expect(await store.put(value)).toEqual(pair)
  await store.put(record(2))
  expect(await store.pending(grant, 64)).toEqual([pair])
  await expect(store.put({ ...value, elapsedMs: 2000 })).rejects.toThrow('projectionConflict')
  await store.prepare(grant, [pair])
  const preparedLine = (
    await readFile(join(f.options.directory, 'prepared-v1-0000000001.jsonl'), 'utf8')
  ).split('\n')[0]
  const journalId = JSON.parse(preparedLine as string).payload.journalId
  expect(preparedLine).toBe(
    `{"version":1,"sequence":1,"previous":"${'0'.repeat(64)}","payload":{"kind":"enrollment","namespace":"fixture-home/usage","journalId":"${journalId}"}}`,
  )
  await spillAll(f.options.directory)
  await store.close()
  const metadata = (await readdir(f.options.directory)).filter((name) => /^projection-v1-/.test(name))
  expect(metadata.length).toBeGreaterThan(0)
  const unknown = join(f.options.directory, 'metadata-v2-root')
  writePrivateFileSync(unknown, 'unrecognized version\n')
  // Neither a stale derived page nor an interrupted private replacement is delivery evidence.
  for (const name of metadata) await writeFile(join(f.options.directory, name), 'corrupt derived index\n')
  writePrivateFileSync(join(f.options.directory, 'metadata-v1-0000000001.page.tmp'), 'interrupted')
  await truncate(join(f.options.directory, 'metadata-v1-0000000001.page.tmp'), 1024 * 1024 + 1)
  f.advance(2)
  // A full directory snapshot is unavailable; recovery must enumerate bounded entries instead.
  listingFault.directory = f.options.directory
  const repaired = await f.open()
  expect(await repaired.read(pair.recordId)).toEqual(sentBytes)
  expect(await repaired.put(value)).toEqual(pair)
  expect(await repaired.prepare(grant, [pair])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
  expect(await repaired.pending(grant, 64)).toEqual([pair])
  await expect(repaired.put({ ...value, elapsedMs: 2000 })).rejects.toThrow('projectionConflict')
  expect(await readFile(unknown, 'utf8')).toBe('unrecognized version\n')
  let current = repaired
  // A spilled page is accepted back only as the exact bytes this process wrote: damaged bytes and a
  // self-consistent rewritten payload both fail, and reopening rebuilds from the journals.
  for (const edit of ['damaged bytes', 'rewritten payload'] as const) {
    await spillAll(f.options.directory)
    const target = (await spilledPages(f.options.directory)).find(({ page }) =>
      page.rows.some(([key]) => key.startsWith(`p|${pair.recordId}|`)),
    )
    if (!target) throw new Error('Prepared fixture page missing')
    if (edit === 'damaged bytes') {
      const bytes = await readFile(target.path)
      bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] as number) ^ 0xff
      await writeFile(target.path, bytes)
    } else {
      const prepared = target.page.rows.find(([key]) => key.startsWith(`p|${pair.recordId}|`)) as [
        string,
        { firstPreparedAt: string },
      ]
      prepared[1].firstPreparedAt = '2026-11-03T00:00:00.000Z'
      await writeFile(target.path, deflateRawSync(Buffer.from(JSON.stringify(target.page))))
    }
    await expect(current.prepare(grant, [pair])).rejects.toThrow('usageIndexCorrupt')
    await current.close()
    current = await f.open()
    expect(await current.prepare(grant, [pair])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
  }
})

it('recovers synced source bytes before any cursor, repairs only final partial lines, and rejects complete corruption', async () => {
  const f = await fixture(),
    store = await f.open(),
    pair = await store.put(record())
  await store.close()
  const file = join(
    f.options.directory,
    (await readdir(f.options.directory)).find((name) => name.startsWith('records-')) ?? '',
  )
  await appendFile(file, '{"interrupted":')
  const recovered = await f.open()
  expect(await recovered.pending(grant, 1)).toEqual([pair])
  expect(await recovered.read(pair.recordId)).toEqual(observerRecordBytes(record()))
  await recovered.close()
  await appendFile(file, '{}\n')
  await expect(f.open()).rejects.toThrow('observerRecordInvalid')
})

it.each(['records', 'prepared', 'accepted'] as const)(
  'requires a content durability barrier for complete recovered %s lines',
  async (prefix) => {
    const f = await fixture(),
      store = await f.open()
    const a = await store.put(record()),
      b = await store.put(record(3))
    await store.prepare(grant, [a])
    if (prefix === 'accepted') {
      await store.prepare(grant, [b])
      await store.accept(grant, [a])
    }
    await store.close()
    const file = join(
      f.options.directory,
      (await readdir(f.options.directory)).find((name) => name.startsWith(`${prefix}-`)) ?? '',
    )
    let tail: Uint8Array
    if (prefix === 'records') tail = observerRecordBytes(record(4))
    else {
      const payload = { version: 1, grant, pairs: [b], at: '2026-11-02T00:00:00.000Z' }
      if (prefix === 'prepared') {
        const lastLine = (await readFile(file, 'utf8')).trimEnd().split('\n').at(-1) ?? ''
        tail = Buffer.from(
          `${JSON.stringify({ version: 1, sequence: JSON.parse(lastLine).sequence + 1, previous: hash(Buffer.from(`${lastLine}\n`)), payload })}\n`,
        )
      } else tail = Buffer.from(`${JSON.stringify(payload)}\n`)
    }
    // A full LF-terminated write can survive in the OS cache before the original writer syncs it.
    await appendFile(file, tail)
    const image = await readFile(file),
      witness = await readFile(join(f.root, 'witness.json'))
    recoverySyncFault.file = file
    if (prefix === 'records') await expect(f.open()).rejects.toThrow('recoverySyncUnavailable')
    else {
      const blocked = await f.open()
      expect(await blocked.read(a.recordId)).toEqual(observerRecordBytes(record()))
      const local = await blocked.put(record(4))
      expect(await blocked.read(local.recordId)).toEqual(observerRecordBytes(record(4)))
      const reason = prefix === 'prepared' ? 'replayWindowUnknown' : 'usageJournalCorrupt'
      await expect(blocked.pending(grant, 64)).rejects.toThrow(reason)
      await expect(blocked.prepare(grant, [b])).rejects.toThrow(reason)
      await expect(blocked.accept(grant, [b])).rejects.toThrow(reason)
      await blocked.close()
    }
    expect(await readFile(file)).toEqual(image)
    expect(await readFile(join(f.root, 'witness.json'))).toEqual(witness)
    recoverySyncFault.file = undefined
    f.advance(3)
    const recovered = await f.open()
    expect(await recovered.read(record(4).recordId)).toEqual(observerRecordBytes(record(4)))
    if (prefix === 'prepared')
      expect(await recovered.prepare(grant, [b])).toEqual({ firstPreparedAt: '2026-11-02T00:00:00.000Z' })
    if (prefix === 'accepted')
      expect(await recovered.pending(grant, 64)).toEqual([
        { recordId: record(4).recordId, digest: hash(observerRecordBytes(record(4))) },
      ])
  },
)

it('persists preparation before requests, retains per-record first times across batches and ack loss, and binds accepted subsets', async () => {
  const f = await fixture(),
    store = await f.open()
  const a = await store.put(record()),
    b = await store.put(record(3))
  expect(await store.prepare(grant, [a])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
  f.advance(2)
  expect(await store.prepare(grant, [b])).toEqual({ firstPreparedAt: '2026-11-03T00:00:00.000Z' })
  expect(await store.prepare(grant, [b, a])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
  await expect(store.accept(grant, [a, { ...b, digest: 'c'.repeat(64) }])).rejects.toThrow('usagePairInvalid')
  expect(await store.pending(grant, 64)).toEqual([a, b])
  await store.accept(grant, [a])
  await store.close()
  const recovered = await f.open()
  expect(await recovered.pending(grant, 64)).toEqual([b])
  await recovered.close()
  for (const name of await readdir(f.options.directory))
    if (name.startsWith('accepted-')) await rm(join(f.options.directory, name))
  const lostAck = await f.open()
  expect(await lostAck.prepare(grant, [a])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
  expect(await lostAck.pending(grant, 64)).toEqual([a, b])
})

it('blocks enrolled preparation loss and truncation instead of extending the replay window', async () => {
  const f = await fixture(),
    store = await f.open(),
    a = await store.put(record())
  await store.prepare(grant, [a])
  await store.close()
  const file = join(
    f.options.directory,
    (await readdir(f.options.directory)).find((name) => name.startsWith('prepared-')) ?? '',
  )
  const bytes = await readFile(file)
  const rows = bytes.toString('utf8').trimEnd().split('\n')
  const contradicted = JSON.parse(rows[1] ?? '{}')
  contradicted.payload.pairs[0].digest = 'c'.repeat(64)
  const corrupt = Buffer.from(`${rows[0]}\n${JSON.stringify(contradicted)}\n`)
  const witness = await readFile(join(f.root, 'witness.json'))
  for (const image of [corrupt, bytes.subarray(0, bytes.indexOf(10) + 1), null]) {
    if (image) await writeFile(file, image)
    else await rm(file)
    const blocked = await f.open()
    expect(await blocked.read(a.recordId)).toEqual(observerRecordBytes(record()))
    const local = await blocked.put(record(3))
    expect(await blocked.read(local.recordId)).toEqual(observerRecordBytes(record(3)))
    await expect(blocked.pending(grant, 64)).rejects.toThrow('replayWindowUnknown')
    await expect(blocked.prepare(grant, [a])).rejects.toThrow('replayWindowUnknown')
    await expect(blocked.accept(grant, [a])).rejects.toThrow('replayWindowUnknown')
    await blocked.close()
    expect(await readFile(join(f.root, 'witness.json'))).toEqual(witness)
    if (image) expect(await readFile(file)).toEqual(image)
  }
})

it('blocks retries after 90 days or a clock regression over five minutes, preserving local bytes', async () => {
  const f = await fixture(),
    store = await f.open(),
    pair = await store.put(record())
  await store.prepare(grant, [pair])
  f.advance(-1)
  await expect(store.prepare(grant, [pair])).rejects.toThrow('observerClockRegression')
  f.advance(92)
  await expect(store.prepare(grant, [pair])).rejects.toThrow('replayWindowExpired')
  expect(await store.read(pair.recordId)).toEqual(observerRecordBytes(record()))
  const restart = await fixture(),
    original = await restart.open()
  const a = await original.put(record()),
    b = await original.put(record(3))
  await original.prepare(grant, [a, b])
  restart.advance(2)
  await original.accept(grant, [a])
  await original.close()
  restart.advance(-1)
  const regressed = await restart.open()
  await expect(regressed.prepare(grant, [b])).rejects.toThrow('observerClockRegression')
})

it('fails closed on missing origins, grants, malformed records, nested fields, unknown format and concurrent writers', async () => {
  const f = await fixture(),
    store = await f.open()
  await expect(f.open()).rejects.toThrow('usageWriterBusy')
  const value = record() as ObserverUsageRecord & { private: unknown }
  value.private = { secret: 'discard' }
  ;(value.tokens.input as unknown as Record<string, unknown>).private = { path: '/synthetic' }
  const pair = await store.put(value)
  expect(new TextDecoder().decode(await store.read(pair.recordId))).not.toContain('private')
  await expect(
    store.put({ ...record(3), schemaVersion: 2 } as unknown as ObserverUsageRecord),
  ).rejects.toThrow('observerRecordInvalid')
  await expect(store.prepare({ ...grant, epoch: 2 }, [pair])).rejects.toThrow('observerNotEligible')
  await expect(store.accept(grant, [pair])).rejects.toThrow('usageNotPrepared')
  await store.close()
  const unavailable = await f.open({ origin: async () => undefined })
  await expect(unavailable.pending(grant, 64)).rejects.toThrow('observerOriginUnavailable')
  await unavailable.close()
  const future = join(f.options.directory, 'records-v2-0000000001.jsonl')
  writePrivateFileSync(future, '{}\n')
  await expect(f.open()).rejects.toThrow('usageFormatUnsupported')
  await rm(future)
  await writeFile(join(f.options.directory, 'format.json'), '{"version":99}\n', { mode: 0o600 })
  await expect(f.open()).rejects.toThrow('usageFormatUnsupported')
})

it('retains a source pin on quota refusal while existing records can still prepare and accept in reserved control space', async () => {
  const f = await fixture(),
    store = await f.open({ quotaBytes: 16 * 1024 * 1024 })
  const a = await store.put(record())
  await store.close()
  const filler = join(f.options.directory, 'in-progress.tmp')
  const names = (await readdir(f.options.directory)).filter((name) => name.startsWith('records-'))
  const images = await Promise.all(names.map((name) => readFile(join(f.options.directory, name))))
  const used = (
    await Promise.all(
      (
        await readdir(f.options.directory)
      ).map(async (name) => (await readFile(join(f.options.directory, name))).length),
    )
  ).reduce((sum, bytes) => sum + bytes, 0)
  writePrivateFileSync(filler, '')
  // There is room for the canonical append alone, but not for the private index pages it must
  // spill first: index bytes are charged before any authoritative byte is written.
  await truncate(filler, 15 * 1024 * 1024 - used - observerRecordBytes(record(3)).length - 128)
  resident.limit = 1
  const full = await f.open({ quotaBytes: 16 * 1024 * 1024 })
  await expect(full.put(record(3))).rejects.toThrow('storageBlocked')
  expect(await Promise.all(names.map((name) => readFile(join(f.options.directory, name))))).toEqual(images)
  expect(
    (await readdir(f.options.directory)).filter((name) => /^(?:metadata|projection)-v1-.*\.tmp$/.test(name)),
  ).toEqual([])
  expect(await full.read(a.recordId)).toEqual(observerRecordBytes(record()))
  expect(await full.pending(grant, 64)).toEqual([a])
  await full.prepare(grant, [a])
  await full.accept(grant, [a])
  expect(await full.pending(grant, 64)).toEqual([])
  expect(await readFile(join(f.root, 'source-pins.jsonl'), 'utf8')).toContain(record(3).recordId)
  await full.close()
  await rm(filler)
  const resumed = await f.open({ quotaBytes: 16 * 1024 * 1024 })
  await resumed.put(record(3))
  expect(await resumed.pending(grant, 64)).toHaveLength(1)
})

it('recovers a synced preparation after owner-checkpoint failure without granting a fresh timestamp', async () => {
  const f = await fixture()
  let fail = false
  const store = await f.open({
    preparation: {
      ...f.options.preparation,
      commit: async (checkpoint, signal) => {
        if (fail) throw new Error('witnessUnavailable')
        await f.options.preparation.commit(checkpoint, signal)
      },
    },
  })
  const pair = await store.put(record())
  fail = true
  await expect(store.prepare(grant, [pair])).rejects.toThrow('witnessUnavailable')
  await expect(store.accept(grant, [pair])).rejects.toThrow('witnessUnavailable')
  expect(await store.pending(grant, 64)).toEqual([pair])
  await store.close()
  f.advance(10)
  const recovered = await f.open()
  expect(await recovered.prepare(grant, [pair])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
})

it('repairs a torn acknowledgement without treating omitted records as delivered', async () => {
  const f = await fixture(),
    store = await f.open(),
    a = await store.put(record()),
    b = await store.put(record(3))
  await store.prepare(grant, [a, b])
  await store.accept(grant, [a])
  await store.close()
  const file = join(
    f.options.directory,
    (await readdir(f.options.directory)).find((name) => name.startsWith('accepted-')) ?? '',
  )
  await appendFile(file, '{"version":1,"grant":')
  const recovered = await f.open()
  expect(await recovered.pending(grant, 64)).toEqual([b])
  await recovered.close()
  await appendFile(file, '{"version":99}\n')
  const corrupt = await f.open()
  expect(await corrupt.read(b.recordId)).toEqual(observerRecordBytes(record(3)))
  const local = await corrupt.put(record(4))
  expect(await corrupt.read(local.recordId)).toEqual(observerRecordBytes(record(4)))
  await expect(corrupt.pending(grant, 64)).rejects.toThrow('usageJournalCorrupt')
  await expect(corrupt.prepare(grant, [b])).rejects.toThrow('usageJournalCorrupt')
  await expect(corrupt.accept(grant, [b])).rejects.toThrow('usageJournalCorrupt')
})

it('rebuilds removed projection bytes under original rules and refuses unavailable or changed implementations', async () => {
  const f = await fixture(),
    store = await f.open(),
    value = record(),
    pair = await store.put(value)
  const bytes = await store.read(pair.recordId)
  await store.prepare(grant, [pair])
  await store.close()
  for (const name of await readdir(f.options.directory))
    if (name.startsWith('records-')) await rm(join(f.options.directory, name))
  const unavailable = await f.open({
    encode: () => {
      throw new Error('projectionRulesUnavailable')
    },
  })
  await expect(unavailable.put(value)).rejects.toThrow('projectionRulesUnavailable')
  await unavailable.close()
  const conflicting = await f.open()
  await expect(
    conflicting.put({ ...value, tools: { ...value.tools, other: { calls: 1, errors: 0, durationMs: 10 } } }),
  ).rejects.toThrow('projectionConflict')
  expect(await conflicting.put(value)).toEqual(pair)
  expect(await conflicting.read(pair.recordId)).toEqual(bytes)
  f.advance(2)
  expect(await conflicting.prepare(grant, [pair])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
})

it('retains pending segments after 30 days and prunes only owner-proven accepted or never-authorized segments', async () => {
  const f = await fixture(),
    store = await f.open(),
    a = await store.put(record()),
    b = await store.put(record(3))
  await store.prepare(grant, [a, b])
  await store.accept(grant, [a])
  await store.close()
  f.advance(31)
  const retention: UsageStoreOptions['retention'] = async () => ({
    state: 'accepted',
    at: '2026-11-01T00:00:00.000Z',
  })
  const pending = await f.open({ retention })
  expect(await pending.read(a.recordId)).toEqual(observerRecordBytes(record()))
  expect(await pending.read(b.recordId)).toEqual(observerRecordBytes(record(3)))
  await pending.accept(grant, [b])
  await pending.close()
  const recent = await f.open({ retention })
  expect(await recent.read(b.recordId)).toEqual(observerRecordBytes(record(3)))
  await recent.close()
  f.advance(31)
  const retained = await f.open({ retention })
  await expect(retained.read(a.recordId)).rejects.toThrow('usageRecordMissing')
  await retained.close()
  const local = await fixture(),
    localStore = await local.open()
  const localPair = await localStore.put(record(2))
  await localStore.close()
  const invalidClock = await local.open({
    retention: async () => ({ state: 'neverAuthorized', at: '2026-11-01T00:00:00.000Z' }),
    now: () => new Date(Number.NaN),
  })
  expect(await invalidClock.read(localPair.recordId)).toEqual(observerRecordBytes(record(2)))
  await invalidClock.close()
  local.advance(29)
  const young = await local.open({
    retention: async () => ({ state: 'neverAuthorized', at: '2026-11-01T00:00:00.000Z' }),
  })
  expect(await young.read(localPair.recordId)).toEqual(observerRecordBytes(record(2)))
  await young.close()
  local.advance(2)
  const old = await local.open({
    retention: async () => ({ state: 'neverAuthorized', at: '2026-11-01T00:00:00.000Z' }),
  })
  await expect(old.read(localPair.recordId)).rejects.toThrow('usageRecordMissing')
})

it('refuses unknown proof and invalid grants even when the local projection is empty', async () => {
  const f = await fixture(),
    empty = await f.open()
  await expect(empty.pending({ ...grant, channel: 'trajectory' }, 64)).rejects.toThrow('observerGrantInvalid')
  await empty.put(record())
  await empty.close()
  const unknown = await f.open({ eligible: async () => undefined })
  await expect(unknown.pending(grant, 64)).rejects.toThrow('observerEligibilityUnavailable')
})

it('rejects all invalid pair commands atomically and fences methods after close', async () => {
  const f = await fixture(),
    store = await f.open(),
    pair = await store.put(record())
  for (const pairs of [[pair, pair], [{ ...pair, recordId: 'f'.repeat(64) }], [null]]) {
    await expect(store.prepare(grant, pairs as (typeof pair)[])).rejects.toThrow('usagePairInvalid')
  }
  await store.prepare(grant, [pair])
  await expect(store.accept({ ...grant, destinationId: 'unrelated' }, [pair])).rejects.toThrow(
    'observerNotEligible',
  )
  expect(await store.pending(grant, 64)).toEqual([pair])
  await store.close()
  await expect(store.read(pair.recordId)).rejects.toThrow('usageStoreClosed')
  await expect(store.put(record(3))).rejects.toThrow('usageStoreClosed')
})

it('retains exact bytes and source evidence when filesystem writes are refused', async () => {
  const f = await fixture(),
    store = await f.open(),
    a = await store.put(record())
  const file = join(
    f.options.directory,
    (await readdir(f.options.directory)).find((name) => name.startsWith('records-')) ?? '',
  )
  await chmod(file, 0o400)
  await expect(store.put(record(3))).rejects.toThrow()
  expect(await store.read(a.recordId)).toEqual(observerRecordBytes(record()))
  expect(await store.pending(grant, 64)).toEqual([a])
  expect(await readFile(join(f.root, 'source-pins.jsonl'), 'utf8')).toContain(record(3).recordId)
  await store.close()
  await chmod(file, 0o600)
  const recovered = await f.open()
  expect(await recovered.pending(grant, 64)).toEqual([a])
  await recovered.put(record(4))
  const appended = await readFile(file)
  // POSIX keeps the tail's descriptor open, so a tail whose name now resolves to an ordinary file
  // is refused, not appended through. Windows reopens by name on every append, and a file created
  // in the private directory inherits its private DACL, which the native append adopts by design.
  if (process.platform !== 'win32') {
    // guards-allow-platform: POSIX held journal descriptor re-admission.
    replaceWithOrdinaryFileSync(file)
    await expect(recovered.put(record(5))).rejects.toThrow()
    expect(await readFile(file)).toEqual(appended)
  }
  await recovered.close()
  await rm(file)
  writePrivateFileSync(file, appended)
  const image = await readFile(file)
  replaceWithOrdinaryFileSync(file)
  await expect(f.open()).rejects.toThrow('usageFileUnsafe')
  await rm(file)
  writePrivateFileSync(file, image)
  const unsafe = join(f.options.directory, 'metadata-v1-9999999999.page')
  await symlink(file, unsafe)
  await expect(f.open()).rejects.toThrow()
  expect(await readFile(file)).toEqual(image)
  await rm(unsafe)
  await writeFile(unsafe, '{}\n', { mode: 0o644 })
  await expect(f.open()).rejects.toThrow('usageFileUnsafe')
  expect(await readFile(unsafe, 'utf8')).toBe('{}\n')
})

it.each(['none', 'unlink'] as const)(
  'drains a failed index spill with %s cleanup failure without appending canonical bytes or granting preparation',
  async (cleanup) => {
    // The resident index writes only when it spills, inside begin and before any mutation.
    resident.limit = 1
    const f = await fixture(),
      store = await f.open(),
      pair = await store.put(record())
    const canonical = join(
      f.options.directory,
      (await readdir(f.options.directory)).find((name) => name.startsWith('records-')) ?? '',
    )
    const prepared = join(f.options.directory, 'prepared-v1-0000000001.jsonl')
    const image = await readFile(canonical),
      preparedImage = await readFile(prepared)
    cleanupFault.kind = cleanup === 'none' ? undefined : cleanup
    cleanupFault.directory = f.options.directory
    cleanupFault.remaining = 2
    cleanupFault.measurementRemaining = cleanup === 'none' ? 0 : 1
    f.advance(2)
    spillFault.enabled = true
    const failure = await store.prepare(grant, [pair]).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    spillFault.enabled = false
    expect(await readFile(prepared)).toEqual(preparedImage)
    expect(await store.read(pair.recordId)).toEqual(observerRecordBytes(record()))
    await expect(store.accept(grant, [pair])).rejects.toThrow('usageNotPrepared')
    f.advance(-2)
    // The interrupted spill file is still owed: work is refused until its cleanup succeeds.
    if (cleanup !== 'none') await expect(store.prepare(grant, [pair])).rejects.toThrow('cleanup')
    expect(await store.prepare(grant, [pair])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
    if (cleanup !== 'none') {
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ message: 'spillWriteUnavailable' }),
          expect.objectContaining({ message: 'cleanupUnlinkUnavailable' }),
          expect.objectContaining({ message: 'accountingMeasurementUnavailable' }),
        ]),
      )
    } else expect(failure).toMatchObject({ message: 'spillWriteUnavailable' })
    spillFault.enabled = true
    await expect(store.put(record(3))).rejects.toThrow('spillWriteUnavailable')
    spillFault.enabled = false
    expect(await readFile(canonical)).toEqual(image)
    await expect(store.read(record(3).recordId)).rejects.toThrow('usageRecordMissing')
    await store.close()
    // Close drained every interrupted spill: each remaining page file holds a complete page.
    for (const { page } of await spilledPages(f.options.directory))
      expect(page.rows.length).toBeGreaterThan(0)
    f.advance(2)
    const recovered = await f.open()
    expect(await recovered.pending(grant, 64)).toEqual([pair])
    expect(await recovered.prepare(grant, [pair])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
  },
)

it.each(
  ['preparation', 'acceptance'].flatMap((boundary) =>
    ['none', 'measurement'].map((accounting) => ({ boundary, accounting })),
  ),
)(
  'quarantines delivery when the $boundary append fails after writing, with $accounting accounting failure, and recovers the original retry time',
  async ({ boundary, accounting }) => {
    const f = await fixture(),
      store = await f.open(),
      pair = await store.put(record())
    if (boundary === 'acceptance') await store.prepare(grant, [pair])
    cleanupFault.directory = f.options.directory
    cleanupFault.measurementArmed = accounting === 'measurement'
    cleanupFault.measurementRemaining = accounting === 'measurement' ? 2 : 0
    // The journal bytes are written but their barrier fails: the row may or may not be durable.
    journalSyncFault.directory = f.options.directory
    journalSyncFault.prefix = boundary === 'preparation' ? 'prepared-' : 'accepted-'
    const failure = await (boundary === 'preparation'
      ? store.prepare(grant, [pair])
      : store.accept(grant, [pair])
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    journalSyncFault.directory = undefined
    expect(await store.read(pair.recordId)).toEqual(observerRecordBytes(record()))
    f.advance(2)
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(store.prepare(grant, [pair])).rejects.toThrow('replayWindowUnknown')
      await expect(store.accept(grant, [pair])).rejects.toThrow('replayWindowUnknown')
      await expect(store.pending(grant, 64)).rejects.toThrow('replayWindowUnknown')
    }
    if (accounting !== 'none') {
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ message: 'journalSyncUnavailable' }),
          expect.objectContaining({ message: 'accountingMeasurementUnavailable' }),
        ]),
      )
      // Local writes wait until accounting is reconciled again.
      await expect(store.put(record(3))).rejects.toThrow('accountingMeasurementUnavailable')
      await expect(store.read(record(3).recordId)).rejects.toThrow('usageRecordMissing')
      expect(await store.read(pair.recordId)).toEqual(observerRecordBytes(record()))
    } else expect(failure).toMatchObject({ message: 'journalSyncUnavailable' })
    const local = await store.put(record(3))
    expect(await store.read(local.recordId)).toEqual(observerRecordBytes(record(3)))
    await store.close()
    expect((await readdir(f.options.directory)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    const recovered = await f.open()
    expect(await recovered.pending(grant, 64)).toEqual(boundary === 'acceptance' ? [local] : [pair, local])
    expect(await recovered.prepare(grant, [pair])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
  },
)

it('cancels cooperating owner work before close releases its writer and publishes no late record', async () => {
  const f = await fixture()
  let entered!: () => void
  const ready = new Promise<void>((resolve) => {
    entered = resolve
  })
  const store = await f.open({
    origin: async (_id, signal) => {
      entered()
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      return undefined
    },
  })
  const writing = store.put(record())
  const refused = expect(writing).rejects.toMatchObject({ name: 'AbortError' })
  await ready
  const fenced = expect(store.put(record(3))).rejects.toThrow('usageStoreClosed')
  const closing = store.close()
  await expect(store.put(record(3))).rejects.toThrow('usageStoreClosed')
  await closing
  await refused
  await fenced
  const recovered = await f.open()
  expect(await recovered.pending(grant, 64)).toEqual([])
  await expect(recovered.read(record().recordId)).rejects.toThrow('usageRecordMissing')
  await recovered.close()
  const cancelled = new AbortController()
  cancelled.abort()
  await expect(f.open({ signal: cancelled.signal })).rejects.toMatchObject({ name: 'AbortError' })

  let release!: () => void, began!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    began = resolve
  })
  const draining = await f.open({
    retainSource: async (origin, id, signal) => {
      began()
      await held // Deliberately uncooperative: close must keep the writer lock until this finishes.
      await f.options.retainSource(origin, id, signal)
    },
  })
  const refusedWrite = expect(draining.put(record())).rejects.toMatchObject({ name: 'AbortError' })
  await started
  const drained = draining.close()
  try {
    await expect(f.open()).rejects.toThrow('usageWriterBusy')
  } finally {
    release()
  }
  await drained
  await refusedWrite
  const afterDrain = await f.open()
  expect(await afterDrain.pending(grant, 64)).toEqual([])
  await afterDrain.close()

  // An interrupted spill whose removal failed is still owed when close starts.
  resident.limit = 1
  const cleanupFixture = await fixture(),
    cleaning = await cleanupFixture.open()
  const pair = await cleaning.put(record())
  cleanupFault.kind = 'unlink'
  cleanupFault.directory = cleanupFixture.options.directory
  cleanupFault.remaining = 1
  spillFault.enabled = true
  await expect(cleaning.prepare(grant, [pair])).rejects.toThrow('usageIndexRecoveryFailed')
  spillFault.enabled = false
  let releaseCleanup!: () => void, enteredCleanup!: () => void
  cleanupHold.directory = cleanupFixture.options.directory
  cleanupHold.promise = new Promise<void>((resolve) => {
    releaseCleanup = resolve
  })
  const cleanupStarted = new Promise<void>((resolve) => {
    enteredCleanup = resolve
  })
  cleanupHold.entered = enteredCleanup
  const cleanupClosing = cleaning.close()
  let secondFinished = false
  const secondClose = cleaning.close().then(() => {
    secondFinished = true
  })
  await cleanupStarted
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(secondFinished).toBe(false)
    await expect(cleanupFixture.open()).rejects.toThrow('usageWriterBusy')
  } finally {
    releaseCleanup()
    await Promise.all([cleanupClosing, secondClose])
  }
  const cleanupRecovered = await cleanupFixture.open()
  expect(await cleanupRecovered.prepare(grant, [pair])).toEqual({
    firstPreparedAt: '2026-11-01T00:00:00.000Z',
  })
})

it('shares canonical and transactional projection quota and rolls back interrupted event state', async () => {
  const { createUsageStorageBudget, openUsageProjection } = await import('../src/observer.js')
  const f = await fixture()
  const budget = createUsageStorageBudget(16 * 1024 * 1024)
  const index = await openUsageProjection({ directory: join(f.root, 'projection'), budget })
  const store = await f.open({ budget })
  try {
    await index.transaction(async () => {
      for (let i = 0; i < 70; i++) await index.set(`event/${String(i).padStart(3, '0')}`, { i })
    })
    expect(await index.floor('event/', 'event/035')).toEqual(['event/035', { i: 35 }])
    await expect(
      index.transaction(async () => {
        await index.set('cursor', 70)
        await index.set('event/070', { i: 70 })
        throw Error('interrupted')
      }),
    ).rejects.toThrow('interrupted')
    expect(await index.get('cursor')).toBeUndefined()
    expect(await index.get('event/070')).toBeUndefined()
    const occupied = budget.account('synthetic-other-channel-part')
    occupied.replace(15 * 1024 * 1024 - budget.used - 64)
    await expect(store.put(record())).rejects.toThrow('storageBlocked')
    expect(await readFile(join(f.root, 'source-pins.jsonl'), 'utf8')).toContain(record().recordId)
    occupied.replace(0)
    await store.put(record())
    expect(await store.read(record().recordId)).toEqual(observerRecordBytes(record()))
    expect(await store.discard(record().recordId)).toBe(false)
  } finally {
    await index.close()
    await store.close()
  }
})

it('inventories all reopened component bytes before control reconstruction can reserve space', async () => {
  const api = await import('../src/observer.js')
  const { lstatSync, readdirSync } = await import('node:fs')
  const f = await fixture(),
    signal = new AbortController().signal
  const directories = [f.options.directory, join(f.root, 'projection'), join(f.root, 'control')] as const
  const budget = api.createUsageStorageBudget(16 * 1024 * 1024)
  const store = await f.open({ budget })
  await store.put(record())
  await store.close()
  const projection = await api.openUsageProjection({ directory: directories[1], budget })
  await projection.transaction(() => projection.set('existing', { value: 'retained' }))
  await projection.close()
  // Hex values barely compress, so rebuilding the control index needs real spill space.
  const value = (i: number) =>
    Array.from({ length: 8 }, (_, part) => createHash('sha256').update(`${i}/${part}`).digest('hex')).join('')
  const control = await api.openUsageControl({ directory: directories[2], budget, signal })
  for (let i = 0; i < 80; i++) await control.set(`hold/${i}`, { value: value(i) })
  await control.close()
  for (const name of await readdir(directories[2]))
    if (/^(?:metadata|projection)-v1-/.test(name)) await rm(join(directories[2], name))
  const checkpoint = join(f.root, 'checkpoint.json')
  const orphan = join(f.root, '.pending-00000000-0000-0000-0000-000000000000')
  writePrivateFileSync(orphan, 'x'.repeat(256))
  writePrivateFileSync(checkpoint, JSON.stringify({ evidence: 'x'.repeat(2048) }))
  const physical = () =>
    directories.reduce(
      (sum, dir) => sum + readdirSync(dir).reduce((n, name) => n + lstatSync(join(dir, name)).size, 0),
      lstatSync(checkpoint).size + lstatSync(orphan).size,
    )
  const padding = join(directories[0], 'quota-fixture')
  writePrivateFileSync(padding, '')
  await truncate(padding, budget.quota - physical() - 4096)
  const reopened = api.createUsageStorageBudget(budget.quota)
  let peak = physical()
  const tracked: typeof reopened = {
    get quota() {
      return reopened.quota
    },
    get used() {
      return reopened.used
    },
    account(name) {
      const account = reopened.account(name)
      return {
        get used() {
          return account.used
        },
        replace: account.replace,
        release: account.release,
        quarantine: account.quarantine,
        reserve(bytes, isControl) {
          account.reserve(bytes, isControl)
          peak = Math.max(peak, physical(), reopened.used)
        },
      }
    },
  }
  await api.inventoryUsageStorage({
    budget: tracked,
    directories,
    files: [{ account: 'outside-preparation-checkpoint', path: checkpoint, pendingDirectory: f.root }],
    signal,
  })
  expect(reopened.used).toBe(physical())
  reopened.account('outside-preparation-checkpoint').replace(lstatSync(checkpoint).size)
  expect(reopened.used).toBe(physical())
  // Under a forced resident bound the rebuilt index must spill, which these 4 KiB cannot hold.
  resident.limit = 1
  await expect(api.openUsageControl({ directory: directories[2], budget: tracked, signal })).rejects.toThrow(
    'storageBlocked',
  )
  expect(peak).toBeLessThanOrEqual(budget.quota)
  expect(physical()).toBeLessThanOrEqual(budget.quota)
  // A full reopened budget must refuse even the writer-lock publication before any file grows.
  await truncate(padding, lstatSync(padding).size + budget.quota - physical())
  const full = api.createUsageStorageBudget(budget.quota)
  await api.inventoryUsageStorage({
    budget: full,
    directories,
    files: [{ account: 'outside-preparation-checkpoint', path: checkpoint, pendingDirectory: f.root }],
    signal,
  })
  quotaProbe.measure = physical
  quotaProbe.peak = physical()
  await expect(api.openUsageControl({ directory: directories[2], budget: full, signal })).rejects.toThrow(
    'storageBlocked',
  )
  expect(quotaProbe.peak).toBeLessThanOrEqual(budget.quota)
  const refused = join(f.root, 'refused-checkpoint')
  await symlink(checkpoint, refused)
  const unknown = api.createUsageStorageBudget(budget.quota)
  await expect(
    api.inventoryUsageStorage({
      budget: unknown,
      directories,
      files: [{ account: 'outside', path: refused }],
      signal,
    }),
  ).rejects.toThrow('usageDirectoryUnsafe')
  expect(() => unknown.account(directories[2]).reserve(1, true)).toThrow('storageBlocked')
  await truncate(padding, lstatSync(padding).size - 1024 * 1024)
  writePrivateFileSync(
    join(directories[2], 'writer.lock'),
    JSON.stringify({ pid: 2147483647, token: 'dead-owner' }),
  )
  const recoveredBudget = api.createUsageStorageBudget(budget.quota)
  await api.inventoryUsageStorage({
    budget: recoveredBudget,
    directories,
    files: [{ account: 'outside-preparation-checkpoint', path: checkpoint, pendingDirectory: f.root }],
    signal,
  })
  const recovered = await api.openUsageControl({ directory: directories[2], budget: recoveredBudget, signal })
  expect(await recovered.get('hold/79')).toEqual({ value: value(79) })
  await recovered.close()
  expect(quotaProbe.peak).toBeLessThanOrEqual(budget.quota)
})

it('physically discards only verified never-authorized local bytes and preserves a neighboring prepared record', async () => {
  const f = await fixture(),
    store = await f.open({
      retention: async () => ({ state: 'neverAuthorized', at: '2026-11-01T00:00:00.000Z' }),
    })
  const first = await store.put(record()),
    second = await store.put(record(3))
  await store.prepare(grant, [second])
  expect(await store.discard(second.recordId)).toBe(false)
  expect(await store.discard(first.recordId)).toBe(true)
  await expect(store.read(first.recordId)).rejects.toThrow('usageRecordMissing')
  expect(await store.read(second.recordId)).toEqual(observerRecordBytes(record(3)))
  await store.close()
  const orphan = join(f.options.directory, '.rewrite-00000000-0000-4000-8000-000000000000')
  writePrivateFileSync(orphan, observerRecordBytes(record()))
  const reopened = await f.open()
  expect((await readdir(f.options.directory)).some((name) => name.startsWith('.rewrite-'))).toBe(false)
  await expect(reopened.read(first.recordId)).rejects.toThrow('usageRecordMissing')
  expect(await reopened.read(second.recordId)).toEqual(observerRecordBytes(record(3)))
  expect(await reopened.prepare(grant, [second])).toEqual({ firstPreparedAt: '2026-11-01T00:00:00.000Z' })
})

it('recovers original ordered selections before newer pending records without extending preparation time', async () => {
  const f = await fixture()
  let store = await f.open()
  const first = await store.put(record(1)),
    second = await store.put(record(3))
  const original = [second, first]
  const prepared = await store.prepare(grant, original)
  f.advance(1)
  await store.prepare(grant, original)
  await store.put(record(4))
  await store.close()
  store = await f.open()
  const page = await store.preparationPage(grant)
  expect(page.selection).toEqual({ pairs: original, firstPreparedAt: prepared.firstPreparedAt, accepted: [] })
  expect(page.checkpoint).toEqual(await f.options.preparation.read(new AbortController().signal))
  expect((await store.preparationPage(grant, page.cursor)).selection).toBeUndefined()
  await store.accept(grant, [second])
  expect((await store.preparationPage(grant)).selection?.accepted).toEqual([second])
})

it('does not expose a preparation checkpoint whose outside witness commit failed', async () => {
  const f = await fixture()
  let fail = false
  const store = await f.open({
    preparation: {
      ...f.options.preparation,
      commit: async (checkpoint, signal) => {
        if (fail) throw Error('witness failed')
        await f.options.preparation.commit(checkpoint, signal)
      },
    },
  })
  const pair = await store.put(record(1))
  fail = true
  await expect(store.prepare(grant, [pair])).rejects.toThrow('witness failed')
  await expect(store.preparationPage(grant)).rejects.toThrow('replayWindowUnknown')
})
