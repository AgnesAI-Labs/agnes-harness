import { join } from 'node:path'
import {
  appendUsageFile,
  createUsageFile,
  readUsageFile,
  removeEmptyUsageFile,
  USAGE_SEGMENT_BYTES,
  type UsageFileIdentity,
  usageFailure,
  usageNames,
} from './usage-journal.js'

export const CATALOG_RECORD_BYTES = 32 * 1024
export type NumericPosition = Readonly<{ segment: number; endOffset: number }>

/** Catalog-only ordered extension of the shared admitted segment I/O. No filename collection. */
export class UsageNumericSegments {
  private segment = 0
  private size = 0
  constructor(
    private readonly directory: string,
    private readonly quota: number,
    private readonly reserve: (bytes: number, control: boolean) => void,
    private readonly signal: AbortSignal,
  ) {}
  private path(segment: number) {
    return join(this.directory, `catalog-v1-${String(segment).padStart(10, '0')}.jsonl`)
  }
  validate(position: NumericPosition): void {
    if (
      !Number.isSafeInteger(position.segment) ||
      position.segment < 1 ||
      position.segment > Math.ceil(this.quota / (USAGE_SEGMENT_BYTES - CATALOG_RECORD_BYTES)) + 1 ||
      !Number.isSafeInteger(position.endOffset) ||
      position.endOffset < 1 ||
      position.endOffset > USAGE_SEGMENT_BYTES
    )
      throw usageFailure('replayWindowUnknown')
  }
  async inventory(end: NumericPosition | null): Promise<void> {
    if (end) this.validate(end)
    for await (const name of usageNames(this.directory, this.signal)) {
      if (!name.startsWith('catalog-')) continue
      const match = /^catalog-v1-([0-9]{10})\.jsonl$/.exec(name)
      if (!match || !end || Number(match[1]) < 1 || Number(match[1]) > end.segment)
        throw usageFailure('replayWindowUnknown')
    }
  }
  async recover(
    end: NumericPosition,
    consume: (bytes: Buffer, at: NumericPosition) => Promise<void>,
  ): Promise<void> {
    this.validate(end)
    await this.inventory(end)
    for (let segment = 1; segment <= end.segment; segment++) {
      this.signal.throwIfAborted()
      const bytes = readUsageFile(this.path(segment), USAGE_SEGMENT_BYTES, true)
      if (
        (segment === end.segment && bytes.length !== end.endOffset) ||
        (segment < end.segment && bytes.length <= USAGE_SEGMENT_BYTES - CATALOG_RECORD_BYTES)
      )
        throw usageFailure('replayWindowUnknown')
      let offset = 0,
        yielded = performance.now()
      while (offset < bytes.length) {
        this.signal.throwIfAborted()
        const next = bytes.indexOf(10, offset) + 1
        if (next <= offset || next - offset > CATALOG_RECORD_BYTES) throw usageFailure('replayWindowUnknown')
        await consume(bytes.subarray(offset, next), { segment, endOffset: next })
        offset = next
        if (performance.now() - yielded >= 5) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          yielded = performance.now()
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    this.segment = end.segment
    this.size = end.endOffset
  }
  async append(bytes: Buffer, caller: AbortSignal): Promise<NumericPosition> {
    const joined = AbortSignal.any([this.signal, caller])
    joined.throwIfAborted()
    if (!bytes.length || bytes.length > CATALOG_RECORD_BYTES || bytes.at(-1) !== 10)
      throw usageFailure('usageControlInvalid')
    const segment =
      this.segment === 0 || this.size + bytes.length > USAGE_SEGMENT_BYTES ? this.segment + 1 : this.segment
    const endOffset = (segment === this.segment ? this.size : 0) + bytes.length
    this.validate({ segment, endOffset })
    this.reserve(bytes.length, true)
    if (segment !== this.segment) {
      const file = this.path(segment)
      let identity: UsageFileIdentity | undefined
      await createUsageFile(file, (created) => {
        identity = created
      })
      if (!identity) throw usageFailure('usageFileChanged')
      if (joined.aborted) {
        await removeEmptyUsageFile(file, identity)
        joined.throwIfAborted()
      }
    }
    joined.throwIfAborted()
    await appendUsageFile(this.path(segment), bytes)
    this.segment = segment
    this.size = endOffset
    // Successful original append must deliver its position for the recovery descriptor.
    return { segment, endOffset }
  }
}
