import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { jcs } from '@agnes/protocol'
import { renameWriteThrough, syncDirectory } from '@agnes/system-node'
import { parseIngestJson } from './ingest-contract.js'
import type { TrajectoryExecutionTarget, TrajectoryFrame } from './trajectory-delivery-contract.js'
import type { OwnedBatchProjection } from './trajectory-spool-contract.js'
import type { UsageStorageBudget } from './usage-budget.js'
import {
  appendUsageFile,
  createUsageFile,
  isMissing,
  lockUsageDirectory,
  readUsageLocation,
  removeUsageFile,
  removeUsageFiles,
  usageDirectory,
  usageFailure,
  usageNames,
} from './usage-journal.js'

export type TrajectoryPayloadSummary = Readonly<{
  fromSeq: number
  toSeq: number
  sourceDigest: string
  sourceCount: number
  payloadBytes: number
  payloadDigest: string
  frameCount: number
  frameDigests: readonly string[]
}>
export async function openTrajectoryPayload(options: {
  directory: string
  budget: UsageStorageBudget
  signal: AbortSignal
}) {
  const { directory, budget, signal } = options
  const account = budget.account(directory)
  let unavailable = false
  const quarantine = () => {
    unavailable = true
    account.quarantine()
  }
  const path = (id: string, suffix: 'part' | 'bin') => {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))
      throw usageFailure('trajectoryPayloadInvalid')
    return join(directory, `payload-${id}.${suffix}`)
  }
  const size = (file: string) => {
    try {
      readUsageLocation({ file, offset: 0, length: 0 })
      return lstatSync(file).size
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }
  await usageDirectory(directory)
  const unlock = await lockUsageDirectory(directory, account)
  const lockBytes = lstatSync(join(directory, 'writer.lock')).size
  try {
    let bytes = 0
    for await (const name of usageNames(directory, signal)) {
      const n = size(join(directory, name))
      if (n === undefined) throw usageFailure('usageFileChanged')
      bytes += n
    }
    if (bytes !== account.used) throw usageFailure('usageInventoryRequired')
  } catch (error) {
    quarantine()
    unlock()
    throw error
  }
  let closed = false
  let active: Promise<unknown> | undefined, closing: Promise<void> | undefined
  let sourceDrain: (() => Promise<void>) | undefined
  const fence = () => {
    signal.throwIfAborted()
    if (closed) throw usageFailure('trajectoryPayloadClosed')
    if (sourceDrain) throw usageFailure('trajectorySourceCloseUnknown')
    if (unavailable) throw usageFailure('trajectoryPayloadUnavailable')
  }
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    fence()
    if (active) throw usageFailure('trajectoryPayloadBusy')
    const pending = work()
    active = pending
    return pending.finally(() => {
      if (active === pending) active = undefined
    })
  }
  const remove = async (file: string) => {
    try {
      const bytes = size(file)
      if (bytes !== undefined) {
        await removeUsageFile(file)
        account.release(bytes)
      }
    } catch (error) {
      quarantine()
      throw error
    }
  }
  const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
  return {
    get blocked() {
      return unavailable || sourceDrain !== undefined
    },
    present(id: string) {
      fence()
      try {
        return size(path(id, 'bin')) !== undefined
      } catch (error) {
        quarantine()
        throw error
      }
    },
    write(
      id: string,
      fromSeq: number,
      target: TrajectoryExecutionTarget,
      open: (signal: AbortSignal) => Promise<OwnedBatchProjection>,
      caller: AbortSignal,
      expected?: TrajectoryPayloadSummary,
    ): Promise<TrajectoryPayloadSummary> {
      return run(async () => {
        const joined = AbortSignal.any([signal, caller])
        joined.throwIfAborted()
        const part = path(id, 'part'),
          final = path(id, 'bin')
        await remove(part)
        joined.throwIfAborted()
        try {
          await createUsageFile(part)
        } catch (error) {
          quarantine()
          throw error
        }
        joined.throwIfAborted()
        let summary: TrajectoryPayloadSummary | undefined
        const frameDigests: string[] = [],
          payloadHash = createHash('sha256')
        let bytes = 0,
          previousLength = 262144
        const owned = await open(joined)
        sourceDrain = owned.close.bind(owned)
        let iterator: AsyncIterator<TrajectoryFrame> | undefined
        const failures: unknown[] = [] // At most producer, iterator-return and original source-close.
        try {
          iterator = owned.frames[Symbol.asyncIterator]()
          for (;;) {
            joined.throwIfAborted()
            const item = await iterator.next()
            joined.throwIfAborted()
            if (item.done) throw usageFailure('trajectoryIncomplete')
            const frame = item.value
            if (
              frame?.batchIndex !== 0 ||
              frame.index !== frameDigests.length ||
              !(frame.bytes instanceof Uint8Array) ||
              !frame.bytes.length ||
              frame.bytes.length > 262144 ||
              frameDigests.length >= 32 ||
              previousLength !== 262144 ||
              hash(frame.bytes) !== frame.digest ||
              bytes + frame.bytes.length > 8 * 1024 * 1024
            )
              throw usageFailure('trajectoryFrameInvalid')
            account.reserve(frame.bytes.length, false)
            try {
              await appendUsageFile(part, frame.bytes)
            } catch (error) {
              quarantine()
              throw error
            }
            payloadHash.update(frame.bytes)
            bytes += frame.bytes.length
            previousLength = frame.bytes.length
            frameDigests.push(frame.digest)
            if (frame.complete) {
              const done = parseIngestJson(frame.complete, 4096) as NonNullable<TrajectoryFrame['complete']>,
                digest = payloadHash.digest('hex')
              if (
                Object.keys(done).sort().join() !==
                  'frameCount,fromSeq,payloadBytes,payloadDigest,sourceCount,sourceDigest,toSeq' ||
                done.fromSeq !== fromSeq ||
                !Number.isSafeInteger(done.toSeq) ||
                done.toSeq < fromSeq ||
                done.toSeq > target.seq ||
                done.sourceCount !== done.toSeq - fromSeq + 1 ||
                done.sourceCount < 1 ||
                done.sourceCount > 64 ||
                done.payloadBytes !== bytes ||
                done.payloadDigest !== digest ||
                done.frameCount !== frameDigests.length ||
                !/^[a-f0-9]{64}$/.test(done.sourceDigest) ||
                (done.toSeq === target.seq && done.sourceDigest !== target.integrityDigest)
              )
                throw usageFailure('trajectoryCompletionInvalid')
              summary = Object.freeze({ ...done, frameDigests: Object.freeze(frameDigests) })
              break
            }
          }
        } catch (error) {
          failures.push(error)
        }
        try {
          await iterator?.return?.()
        } catch (error) {
          failures.push(error)
        }
        try {
          await sourceDrain()
          sourceDrain = undefined
        } catch (error) {
          quarantine()
          failures.push(error)
        }
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) throw new AggregateError(failures, 'trajectoryPayloadUnavailable')
        joined.throwIfAborted()
        if (!summary) throw usageFailure('trajectoryIncomplete')
        if (expected && jcs(expected) !== jcs(summary)) throw usageFailure('trajectoryPayloadConflict')
        let old = 0
        try {
          old = size(final) ?? 0
          await renameWriteThrough(part, final, { noFollow: true })
        } catch (error) {
          quarantine()
          throw error
        }
        account.release(old)
        joined.throwIfAborted()
        return summary
      })
    },
    async read(id: string, summary: TrajectoryPayloadSummary, index: number): Promise<Uint8Array> {
      fence()
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= summary.frameDigests.length ||
        summary.frameDigests.length > 32
      )
        throw usageFailure('trajectoryFrameInvalid')
      const file = path(id, 'bin')
      try {
        if (size(file) !== summary.payloadBytes) throw usageFailure('trajectoryPayloadConflict')
        const offset = index * 262144,
          length = Math.min(262144, summary.payloadBytes - offset)
        if (length < 1) throw usageFailure('trajectoryFrameInvalid')
        const bytes = readUsageLocation({ file, offset, length })
        if (hash(bytes) !== summary.frameDigests[index] || size(file) !== summary.payloadBytes)
          throw usageFailure('trajectoryPayloadConflict')
        return bytes
      } catch (error) {
        quarantine()
        throw error
      }
    },
    remove(id: string): Promise<void> {
      return run(async () => {
        try {
          const paths: string[] = []
          let retired = 0
          for (const suffix of ['part', 'bin'] as const) {
            const file = path(id, suffix),
              bytes = size(file)
            if (bytes !== undefined) {
              paths.push(file)
              retired += bytes
            }
          }
          await removeUsageFiles(paths, false)
          await syncDirectory(directory)
          account.release(retired)
        } catch (error) {
          quarantine()
          throw error
        }
      })
    },
    close() {
      if (!closing) {
        closed = true
        closing = (async () => {
          await active?.then(
            () => {},
            () => {},
          )
          if (sourceDrain) {
            await sourceDrain()
            sourceDrain = undefined
          }
          try {
            unlock()
            await syncDirectory(directory)
            account.release(lockBytes)
          } catch (error) {
            quarantine()
            throw error
          }
        })()
      }
      return closing
    },
  }
}
