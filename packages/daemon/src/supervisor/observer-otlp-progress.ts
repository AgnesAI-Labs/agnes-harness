import { randomBytes } from 'node:crypto'
import type { UsageProjection } from '@agnes/observability/observer'
import { inspectJsonData, jcs } from '@agnes/protocol'
import { type OtlpFrontier, otlpNativeReservation, validOtlpFrontier } from './observer-otlp-frontier.js'
import {
  type OtlpIndexedDelivery,
  otlpDeliveryReservation,
  sameLiveOtlpBinding,
  validOtlpDelivery,
} from './observer-otlp-job.js'

type Proof = { throughSeq: number; integrityDigest: string }
type Header = {
  version: 1
  frontier?: OtlpFrontier
  sourceBinding: string
  projectionGeneration: string
  A: number
  D: number
  scanThrough: number
  proofThrough: number
  digest: string
}
type Change = { changeDigest: string; cut: unknown }
type Job = Change & {
  id: string
  sourceSeq: number
  drained: boolean
  semanticThrough: number
  firstSourceSeq: number
  completed: boolean
  delivery?: OtlpIndexedDelivery
}
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
function refused(reason = 'observerOtlpProgressUnknown'): never {
  throw Error(reason)
}

/** All OTLP descriptors, including held unknown work, share this one home-owner reservation. */
export class OtlpRecordCapacity extends Error {
  constructor() {
    super('observerOtlpCapacity')
  }
}
export function createOtlpRecordBudget() {
  let records = 0,
    bytes = 0
  return {
    reserve(value: unknown, count = 1, additionalBytes = 0) {
      const checked = inspectJsonData(value, 16 * 1024)
      if (
        !checked.ok ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        !Number.isSafeInteger(additionalBytes) ||
        additionalBytes < 0 ||
        additionalBytes > 1024 * 1024
      )
        throw new OtlpRecordCapacity()
      const size = Buffer.byteLength(jcs(checked.value)) + additionalBytes
      if (records + count > 512 || bytes + size > 1024 * 1024) throw new OtlpRecordCapacity()
      records += count
      bytes += size
      let held = true
      return () => {
        if (held) {
          held = false
          records -= count
          bytes -= size
        }
      }
    },
    health: () => ({ records, bytes }),
  }
}

type ProgressOptions = {
  index: Pick<UsageProjection, 'get' | 'set' | 'transaction' | 'next'>
  budget: ReturnType<typeof createOtlpRecordBudget>
  key: string
  sourceBinding: string
  projectionGeneration: string
  frontier?: OtlpFrontier
}
/** Disposable-generation progress only. One original queue, index and reservation owner. */
export function createOtlpProgress(options: ProgressOptions) {
  return new OtlpProgress(options)
}
class OtlpProgress {
  private readonly name: string
  private readonly jobs = new Map<string, Job>()
  private readonly releases = new Map<string, () => void>()
  private header: Header | undefined
  private releaseHeader: (() => void) | undefined
  private fenced = false
  private failed = false
  private verified = false
  private retired = false
  private quarantine: { job: Job; release(): void } | undefined
  private tail = Promise.resolve()
  private readonly options: ProgressOptions
  constructor(options: ProgressOptions) {
    if (
      options.frontier &&
      (!validOtlpFrontier(options.frontier) || options.frontier.root.sourceBinding !== options.sourceBinding)
    )
      refused()
    this.options = {
      ...options,
      ...(options.frontier ? { frontier: structuredClone(options.frontier) } : {}),
    }
    this.name = `otlp/progress/${options.key}`
    if (this.options.frontier) {
      const root = this.options.frontier.root
      this.reserveHeader({
        version: 1,
        frontier: this.options.frontier,
        sourceBinding: options.sourceBinding,
        projectionGeneration: options.projectionGeneration,
        A: root.throughSeq,
        D: root.throughSeq,
        scanThrough: root.throughSeq,
        proofThrough: root.throughSeq,
        digest: root.integrityDigest,
      })
    }
  }
  private serial<T>(work: () => Promise<T>) {
    const result = this.tail.then(work)
    this.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  private valid(value: Header | undefined): value is Header {
    return (
      !!value &&
      Object.keys(value).sort().join() ===
        (value.frontier === undefined
          ? 'A,D,digest,projectionGeneration,proofThrough,scanThrough,sourceBinding,version'
          : 'A,D,digest,frontier,projectionGeneration,proofThrough,scanThrough,sourceBinding,version') &&
      value.version === 1 &&
      (this.options.frontier === undefined
        ? value.frontier === undefined
        : validOtlpFrontier(value.frontier) && jcs(value.frontier) === jcs(this.options.frontier)) &&
      value.sourceBinding === this.options.sourceBinding &&
      value.projectionGeneration === this.options.projectionGeneration &&
      hash(value.digest) &&
      [value.A, value.D, value.scanThrough, value.proofThrough].every(integer) &&
      value.D <= value.A &&
      value.A <= value.scanThrough &&
      value.scanThrough <= value.proofThrough
    )
  }
  private requireHeader() {
    if (this.fenced || this.failed || !this.valid(this.header)) refused()
    return this.header
  }
  private reserveHeader(value: Header) {
    if (!this.releaseHeader)
      this.releaseHeader = this.options.budget.reserve(
        {
          ...value,
          ...(value.frontier ? { retainedSession: value.frontier, publication: value.frontier } : {}),
          A: Number.MAX_SAFE_INTEGER,
          D: Number.MAX_SAFE_INTEGER,
          scanThrough: Number.MAX_SAFE_INTEGER,
          proofThrough: Number.MAX_SAFE_INTEGER,
        },
        1,
        value.frontier ? otlpNativeReservation(value.frontier) : 0,
      )
  }
  private async persist(next: Header, job?: Job) {
    this.verified = false
    try {
      await this.options.index.transaction(async () => {
        await this.options.index.set(this.name, next)
        if (job) await this.options.index.set(`${this.name}/job/${job.id}`, job)
      })
    } catch (error) {
      this.failed = true
      throw error
    }
    this.header = next
  }
  /** Only an owning verified H after old original obligations drain may call this trusted port. */
  baseline(h: number, proof: Proof) {
    return this.serial(async () => {
      if (
        this.header ||
        this.jobs.size ||
        this.fenced ||
        this.failed ||
        !integer(h) ||
        !integer(proof.throughSeq) ||
        proof.throughSeq < h ||
        !hash(proof.integrityDigest)
      )
        refused()
      if (this.options.frontier && !validOtlpFrontier(this.options.frontier)) refused()
      const value: Header = {
        version: 1,
        ...(this.options.frontier ? { frontier: structuredClone(this.options.frontier) } : {}),
        sourceBinding: this.options.sourceBinding,
        projectionGeneration: this.options.projectionGeneration,
        A: h,
        D: h,
        scanThrough: h,
        proofThrough: proof.throughSeq,
        digest: proof.integrityDigest,
      }
      if (!this.valid(value)) refused()
      this.reserveHeader(value)
      await this.persist(value)
    })
  }
  load(proof: Proof) {
    return this.serial(async () => {
      if (this.fenced || this.failed || this.header) refused()
      const saved = await this.options.index.get<Header>(this.name)
      // Pending former-owner work cannot be reconstructed from this disposable index.
      if (
        !this.valid(saved) ||
        saved.A !== saved.D ||
        (await this.options.index.next(`${this.name}/job/`)) ||
        !proof ||
        proof.throughSeq !== saved.proofThrough ||
        proof.integrityDigest !== saved.digest
      )
        refused()
      this.reserveHeader(saved)
      this.header = saved
    })
  }
  scan(
    sourceSeq: number,
    change: Change | undefined,
    proof: Proof,
    delivery?: OtlpIndexedDelivery,
  ): Promise<string | undefined> {
    return this.serial(async () => {
      const old = this.requireHeader()
      if (
        !integer(sourceSeq) ||
        sourceSeq !== old.scanThrough + 1 ||
        !integer(proof.throughSeq) ||
        proof.throughSeq < sourceSeq ||
        proof.throughSeq < old.proofThrough ||
        !hash(proof.integrityDigest)
      )
        refused()
      if (change && (!hash(change.changeDigest) || !inspectJsonData(change.cut, 16 * 1024).ok)) refused()
      if (
        delivery &&
        (!validOtlpDelivery(delivery) ||
          delivery.ordinal !== 0 ||
          delivery.cursor !== null ||
          delivery.job.sourceSeq !== sourceSeq ||
          delivery.descriptor.sourceBinding !== this.options.sourceBinding ||
          delivery.job.projectionGeneration !== this.options.projectionGeneration ||
          jcs(delivery.job.sourceProof) !== jcs(proof) ||
          (delivery.job.completion === 'revision' && !change) ||
          (change &&
            (change.changeDigest !== delivery.job.changeDigest || jcs(change.cut) !== jcs(delivery.cut))))
      )
        refused()
      const next = {
        ...old,
        scanThrough: sourceSeq,
        proofThrough: proof.throughSeq,
        digest: proof.integrityDigest,
      }
      let job: Job | undefined, release: (() => void) | undefined
      const previous = [...this.jobs.values()].at(-1)
      const merge =
        delivery &&
        previous?.delivery &&
        previous.completed &&
        !previous.drained &&
        previous.sourceSeq === old.scanThrough &&
        sameLiveOtlpBinding(previous.delivery, delivery)
          ? previous
          : undefined
      if (
        delivery &&
        previous?.delivery?.job.scopeId === delivery.job.scopeId &&
        jcs(previous.delivery.descriptor) !== jcs(delivery.descriptor)
      )
        refused()
      if (change || delivery) {
        const metadata = change ?? { cut: delivery!.cut, changeDigest: delivery!.job.changeDigest }
        job = {
          ...structuredClone(metadata),
          id: merge?.id ?? delivery?.job.jobId ?? randomBytes(32).toString('hex'),
          sourceSeq,
          firstSourceSeq: merge?.firstSourceSeq ?? sourceSeq,
          semanticThrough: change ? sourceSeq : (merge?.semanticThrough ?? 0),
          drained: false,
          completed: false,
          ...(delivery ? { delivery: structuredClone(delivery) } : {}),
        }
        if (this.jobs.has(job.id) && !merge) refused()
        const maximum = {
          ...job,
          sourceSeq: Number.MAX_SAFE_INTEGER,
          firstSourceSeq: Number.MAX_SAFE_INTEGER,
          semanticThrough: Number.MAX_SAFE_INTEGER,
          ...(delivery
            ? {
                delivery: otlpDeliveryReservation(delivery),
                publication: otlpDeliveryReservation(delivery),
              }
            : {}),
        }
        release = this.options.budget.reserve(maximum)
        if (change) next.A = sourceSeq
      }
      // A replacement is individually funded before publication. Unknown outcomes retain BOTH originals.
      try {
        await this.persist(next, job)
      } catch (error) {
        if (job && release) this.quarantine = { job, release }
        throw error
      }
      if (job && release) {
        const oldRelease = merge ? this.releases.get(merge.id) : undefined
        this.jobs.set(job.id, job)
        this.releases.set(job.id, release)
        oldRelease?.()
      }
      return job?.id
    })
  }
  page(
    id: string,
    expected: { jobId: string; ordinal: number; cursor: string | undefined },
    nextCursor: string | undefined,
  ) {
    return this.serial(async () => {
      this.requireHeader()
      const job = this.jobs.get(id),
        delivery = job?.delivery
      if (
        !job ||
        !delivery ||
        job.drained ||
        job.completed ||
        delivery.job.jobId !== expected.jobId ||
        delivery.ordinal !== expected.ordinal ||
        delivery.cursor !== (expected.cursor ?? null) ||
        !Number.isSafeInteger(delivery.ordinal + 1) ||
        (nextCursor !== undefined &&
          (typeof nextCursor !== 'string' ||
            Buffer.byteLength(nextCursor) > 4096 ||
            nextCursor === expected.cursor))
      )
        refused()
      const next = { ...delivery, ordinal: delivery.ordinal + 1, cursor: nextCursor ?? null }
      if (!validOtlpDelivery(next)) refused()
      try {
        await this.options.index.transaction(() =>
          this.options.index.set(`${this.name}/job/${id}`, { ...job, drained: false, delivery: next }),
        )
      } catch (error) {
        this.failed = true
        throw error
      }
      job.delivery = next
    })
  }
  complete(id: string, jobId: string) {
    return this.serial(async () => {
      this.requireHeader()
      const job = this.jobs.get(id),
        delivery = job?.delivery
      if (
        !job ||
        !delivery ||
        job.completed ||
        job.drained ||
        delivery.job.jobId !== jobId ||
        delivery.ordinal < 1 ||
        delivery.cursor !== null
      )
        refused()
      try {
        await this.options.index.transaction(() =>
          this.options.index.set(`${this.name}/job/${id}`, { ...job, drained: false, completed: true }),
        )
      } catch (error) {
        this.failed = true
        throw error
      }
      job.completed = true
    })
  }
  drained(id: string) {
    return this.serial(async () => {
      const job = this.jobs.get(id)
      if (!job) refused()
      job.drained = true
      if (this.fenced) {
        if (this.failed) refused()
        // A drained old job is still counted until verified frontier exclusion and original index close.
        return
      }
      const old = this.requireHeader(),
        prefix: Job[] = []
      for (const item of this.jobs.values()) {
        if (!item.drained) break
        prefix.push(item)
      }
      if (!prefix.length) return
      const next = { ...old, D: Math.max(old.D, ...prefix.map((item) => item.semanticThrough)) }
      try {
        await this.options.index.transaction(async () => {
          await this.options.index.set(this.name, next)
          for (const item of prefix) await this.options.index.set(`${this.name}/job/${item.id}`, null)
        })
      } catch (error) {
        this.failed = true
        throw error
      }
      this.header = next
      for (const item of prefix) {
        this.jobs.delete(item.id)
        this.releases.get(item.id)?.()
        this.releases.delete(item.id)
      }
    })
  }
  fence() {
    this.fenced = true
  }
  verify() {
    return this.serial(async () => {
      if (!this.valid(this.header) || this.failed || this.quarantine) refused()
      try {
        if (jcs(await this.options.index.get(this.name)) !== jcs(this.header)) refused()
        let cursor: string | undefined,
          seen = 0
        for (;;) {
          const row = await this.options.index.next<Job>(`${this.name}/job/`, cursor)
          if (!row) break
          if (++seen > this.jobs.size || row[0] === cursor) refused()
          const job = this.jobs.get(row[1]?.id)
          if (
            !job ||
            row[0] !== `${this.name}/job/${job.id}` ||
            jcs(row[1]) !== jcs({ ...job, drained: false })
          )
            refused()
          cursor = row[0]
        }
        if (seen !== this.jobs.size) refused()
        this.verified = true
      } catch (error) {
        this.failed = true
        throw error
      }
    })
  }
  retire(proof: Proof) {
    return this.serial(async () => {
      if (
        !this.fenced ||
        !this.verified ||
        this.failed ||
        this.quarantine ||
        !this.valid(this.header) ||
        [...this.jobs.values()].some((job) => !job.drained) ||
        !proof ||
        !integer(proof.throughSeq) ||
        proof.throughSeq < this.header.proofThrough ||
        !hash(proof.integrityDigest)
      )
        refused()
      for (const release of this.releases.values()) release()
      this.jobs.clear()
      this.releases.clear()
      this.retired = true
      if (!this.options.frontier) this.releaseFrontier()
    })
  }
  /** The manager first removes the drained/fenced original Session from its owning map. */
  releaseFrontier() {
    if (!this.retired || this.jobs.size || this.quarantine) refused()
    this.header = undefined
    this.releaseHeader?.()
    this.releaseHeader = undefined
  }
  current() {
    return !this.fenced && !this.failed && !this.quarantine && this.valid(this.header)
  }
  snapshot() {
    return this.header ? structuredClone(this.header) : undefined
  }
}
