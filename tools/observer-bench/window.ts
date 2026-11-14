import fs from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { type HistogramEvidence, quantileBounds } from './histogram.js'
import { PrivateTail } from './private-stream.js'
import { ProbeOutput } from './probe-output.js'
import type { OwnedProcess, ReadIdentity } from './processes.js'
import { clockEnvelope, finite, intersectOffset, type MemorySource, rssEpoch } from './window-math.js'
import { type Operation, type Request, validNonce, WindowProtocol } from './window-protocol.js'
import { type WindowEntry as Entry, probePoint as point, summarizeSource } from './window-source.js'

export const exactForegroundP99 = () => ({
  status: 'unverified' as const,
  value: null,
  reason: 'begin-end-bracket-population',
})
export function qualifyControl(input: {
  exported: boolean
  controllerSealed: boolean
  sourceSeals: boolean
  boundaries: boolean
  gaps: number
}) {
  return {
    status:
      input.exported && input.controllerSealed && input.sourceSeals && input.boundaries && input.gaps === 0
        ? 'complete-direct-control'
        : 'unverified',
    scope: 'explicit-owned-node-controls-only',
    exactForegroundP99: exactForegroundP99(),
    completeProductCpuUs: null,
    completeProductMemoryBytes: null,
  }
}
/** Independent one-window transport. Caller owns actual workload/cuts; no release/matrix integration. */
export class WindowController {
  readonly path: string
  private readonly writer: ProbeOutput
  private readonly manifest: ProbeOutput
  private readonly protocol: WindowProtocol
  private readonly buffer = Buffer.alloc(65536)
  private readonly entries = new Map<string, Entry>()
  private readonly owned = new Set<OwnedProcess>()
  private readonly requests: Request[] = []
  private readonly gaps = new Set<string>()
  private tick = 0
  private manifestTick = 0
  private roundRobin = 0
  private finished = false
  private finalResult: unknown
  constructor(private readonly options: { directory: string; nonce: string; readIdentity: ReadIdentity }) {
    if (!validNonce(options.nonce)) throw new Error('window-identity-bound')
    this.protocol = new WindowProtocol(options.nonce, options.nonce)
    this.path = join(options.directory, `${process.pid}-${options.nonce}-control.jsonl`)
    const generation = `${process.pid}:control:${options.nonce}`
    this.writer = new ProbeOutput(this.path, process.pid, generation, undefined, {
      maxRecordBytes: 4096,
      maxRecords: 19,
      maxBytes: 81920,
    })
    try {
      this.manifest = new ProbeOutput(
        join(options.directory, 'window-manifest.jsonl'),
        process.pid,
        generation,
        undefined,
        { maxRecordBytes: 1024, maxRecords: 8192, maxBytes: 8388608 },
      )
    } catch (error) {
      this.writer.invalidate()
      this.writer.finish({ pid: process.pid, generation, kind: 'final', tick: 0, lostRecords: 1 })
      throw error
    }
    const header = { ...this.base('start'), controlHeader: { nonce: options.nonce, windowId: options.nonce } }
    if (!this.writer.write(header)) this.fail('control-start')
    const manifestStart = { ...this.manifestBase('start'), scope: 'explicit-owned-only' }
    if (!this.manifest.write(manifestStart)) this.fail('manifest-start')
  }
  private base(kind: string) {
    return {
      pid: process.pid,
      generation: `${process.pid}:control:${this.options.nonce}`,
      kind,
      tick: this.tick++,
      lostRecords: 0,
    }
  }
  private manifestBase(kind: string) {
    return {
      pid: process.pid,
      generation: `${process.pid}:control:${this.options.nonce}`,
      kind,
      tick: this.manifestTick++,
      lostRecords: 0,
    }
  }
  private fail(reason: string) {
    if (this.gaps.size < 128) this.gaps.add(reason)
    else this.gaps.add('gap-bound')
    this.protocol.refuse(reason)
  }
  private note(detail: Record<string, unknown>) {
    if (!this.manifest.write({ ...this.manifestBase('sample'), ...detail })) this.fail('manifest-bound-or-io')
  }
  environment() {
    const s = fs.lstatSync(`${this.path}.pending`)
    return {
      AGH_BENCH_CONTROL_FILE: this.path,
      AGH_BENCH_CONTROL_NONCE: this.options.nonce,
      AGH_BENCH_WINDOW_ID: this.options.nonce,
      AGH_BENCH_CONTROL_DEV: String(s.dev),
      AGH_BENCH_CONTROL_INO: String(s.ino),
      AGH_BENCH_PROBE_DIR: this.options.directory,
      AGH_BENCH_PROBE_TOKEN: this.options.nonce,
    }
  }
  private required(entry: Entry, seq: number) {
    return !entry.late && entry.admittedSeq < seq
  }
  private acknowledged(seq: number) {
    for (const e of this.entries.values())
      if (this.required(e, seq) && !(e.ackMask & (1 << (seq - 1)))) return false
    return true
  }
  request(op: Operation, options: { foregroundClosed?: boolean } = {}) {
    if (this.finished) return undefined
    const seq = this.requests.length + 1,
      last = this.requests.at(-1)
    if (op !== 'abort' && (!this.entries.size || (last && !this.acknowledged(last.seq)))) {
      this.fail('missing-prior-ack-or-source')
      return undefined
    }
    const request: Request = {
      v: 1,
      nonce: this.options.nonce,
      windowId: this.options.nonce,
      seq,
      op,
      sentMs: performance.now(),
      ...options,
    }
    const outcome = this.protocol.apply(request)
    if (!outcome.accepted) {
      this.gaps.add(outcome.reason ?? 'request-refused')
      return undefined
    }
    const row = { ...this.base('sample'), command: request }
    if (!this.writer.write(row)) {
      this.fail('request-recording')
      return undefined
    }
    this.requests.push(request)
    this.note({ event: 'request', seq, op })
    return request
  }
  async admit(owned: OwnedProcess, role: 'product' | 'fixture' = 'product') {
    if (this.finished || this.owned.size >= 2048 || this.owned.has(owned)) {
      this.fail('owner-bound-or-duplicate')
      return undefined
    }
    this.owned.add(owned)
    const before = owned.owner()
    if (!before) {
      this.fail('owner-unavailable')
      return undefined
    }
    let identity: Awaited<ReturnType<ReadIdentity>>
    try {
      identity = await this.options.readIdentity(before.pid)
    } catch {
      this.fail('owner-identity')
      return undefined
    }
    const owner = owned.owner()
    if (
      !owner ||
      identity.state !== 'alive' ||
      owner.pid !== before.pid ||
      owner.startId !== before.startId ||
      identity.startId !== owner.startId
    ) {
      this.fail('owner-admission-race')
      return undefined
    }
    const reader = new PrivateTail({
      path: join(this.options.directory, `${owner.pid}-${this.options.nonce}.jsonl`),
      maxBytes: 67108864,
      maxRecordBytes: 65536,
    })
    let hello: Record<string, unknown> | undefined
    const observed = reader.scan(this.buffer, (row) => {
      hello ??= row
    })
    reader.close()
    const state = hello?.controlState as Record<string, unknown> | undefined
    const generation = hello?.generation
    if (
      observed.status !== 'ok' ||
      !hello ||
      hello.pid !== owner.pid ||
      typeof generation !== 'string' ||
      state?.nonce !== this.options.nonce ||
      state.windowId !== this.options.nonce ||
      this.entries.has(generation) ||
      [...this.entries.values()].some((e) => e.owner.pid === owner.pid && e.owner.startId === owner.startId)
    ) {
      this.fail('hello-or-duplicate-generation')
      return undefined
    }
    const phase = this.protocol.snapshot().phase
    const entry: Entry = {
      owned,
      owner,
      generation,
      reader,
      role,
      admittedSeq: this.requests.length,
      late: !['IDLE', 'CALIBRATING'].includes(phase),
      ackMask: 0,
      offsetBad: false,
      exported: false,
    }
    this.entries.set(generation, entry)
    const first = point(hello)
    if (first) entry.last = first
    this.note({
      event: 'admitted',
      sourceGeneration: generation,
      sourcePid: owner.pid,
      startId: owner.startId,
      beforeSpawnMs: owner.beforeSpawnMs,
      role,
      late: entry.late,
    })
    return generation
  }
  private observe(e: Entry, row: Record<string, unknown>) {
    if (row.kind === 'footer') return
    const state = row.controlState as Record<string, unknown> | undefined
    if (
      !state ||
      state.nonce !== this.options.nonce ||
      state.windowId !== this.options.nonce ||
      (!e.late && ['REFUSED', 'ABORTED'].includes(String(state.phase)))
    )
      this.fail('source-control-state')
    const p = point(row)
    if (p) e.last = p
    else this.fail('invalid-snapshot')
    if (row.kind === 'final') {
      this.note({ event: 'source-final', sourceGeneration: e.generation })
      return
    }
    if (e.late) return // Fresh late-generation facts never substitute for historical boundaries.
    const ack = row.controlAck as Record<string, unknown> | undefined
    if (!ack) return
    const seq = ack.seq as number,
      request = this.requests[seq - 1],
      data = point(ack)
    if (
      !request ||
      !Number.isSafeInteger(seq) ||
      ack.nonce !== this.options.nonce ||
      ack.windowId !== this.options.nonce ||
      ack.op !== request.op ||
      !data ||
      e.ackMask & (1 << (seq - 1))
    ) {
      this.fail('invalid-ack')
      return
    }
    if (
      (request.op === 'begin' && ack.realBegin !== true) ||
      (request.op === 'end' && ack.realEnd !== true)
    ) {
      this.fail('replayed-boundary')
      return
    }
    e.ackMask |= 1 << (seq - 1)
    const receivedMs = performance.now(),
      boundary = { ...data, sentMs: request.sentMs, receivedMs }
    if (request.op === 'ping' || request.op === 'begin' || request.op === 'end') {
      const next = intersectOffset(
        e.offset,
        clockEnvelope(request.sentMs, data.beforeMs, data.afterMs, receivedMs),
      )
      if (!next) e.offsetBad = true
      else e.offset = next
    }
    if (request.op === 'begin') {
      e.begin = boundary
      this.note({ event: 'begin-ack', sourceGeneration: e.generation, seq })
    }
    if (request.op === 'end') {
      e.end = boundary
      this.note({ event: 'end-ack', sourceGeneration: e.generation, seq })
    }
    if (request.op === 'export') {
      const h = ack.histogram as HistogramEvidence
      e.bracket = quantileBounds(h)
      const exact = ack.exactWindowP99 as Record<string, unknown> | undefined
      e.exported =
        ack.phase === 'EXPORTED' &&
        ack.realBegin === true &&
        ack.realEnd === true &&
        ack.population === 'begin-end-bracket' &&
        h?.status === 'complete' &&
        (e.bracket.status === 'bounded' || e.bracket.reason === 'empty-population') &&
        exact?.status === 'unverified' &&
        exact.value === null
      if (!e.exported) this.fail('histogram-export-unavailable')
    }
  }
  async collect(epoch?: { startMs: number; endMs: number }) {
    if (this.finished) return { bytes: 0, files: 0, progress: 0, memory: undefined }
    let bytes = 0,
      progress = 0,
      files = 0
    const entries = [...this.entries.values()]
    for (let n = 0; n < Math.min(16, entries.length) && bytes < 262144; n++) {
      const e = entries[(this.roundRobin + n) % entries.length] as Entry,
        before = e.reader.cursor()
      const result = e.reader.scan(
        this.buffer,
        (row) => this.observe(e, row),
        Math.min(65536, 262144 - bytes),
      )
      bytes += result.bytes
      progress += e.reader.cursor() - before
      files++
      e.reader.close()
      if (result.status !== 'ok' || e.reader.status().status !== 'ok') this.fail('source-stream')
    }
    if (entries.length) this.roundRobin = (this.roundRobin + files) % entries.length
    let memory: ReturnType<typeof rssEpoch> | undefined
    if (epoch) {
      const sources: MemorySource[] = [],
        expected: string[] = []
      for (const e of entries) {
        expected.push(e.generation)
        const source: MemorySource = {
          generation: e.generation,
          ...(e.last ? { point: e.last } : {}),
          ...(!e.offsetBad && e.offset ? { offset: e.offset } : {}),
        }
        const closed = e.owned.closed()
        if (closed) source.closedMs = closed.observedMs
        else {
          const observedBefore = performance.now(),
            owner = e.owned.owner()
          if (owner)
            try {
              const id = await this.options.readIdentity(owner.pid)
              const after = e.owned.owner()
              if (
                after &&
                id.state === 'alive' &&
                id.startId === owner.startId &&
                after.startId === owner.startId
              ) {
                source.aliveFromMs = owner.spawnSeenMs
                source.aliveThroughMs = observedBefore
              }
            } catch {
              /* Missing liveness refuses the epoch. */
            }
        }
        sources.push(source)
      }
      memory = rssEpoch(sources, expected, epoch)
      this.note({ event: 'memory-epoch', ...memory })
    }
    return { bytes, files, progress, memory }
  }
  async waitForAcks(seq: number, options: { outsideMeasuredTurns: true }) {
    if (!Number.isSafeInteger(seq) || !this.requests[seq - 1]) {
      this.fail('unknown-request')
      return false
    }
    if (options.outsideMeasuredTurns !== true) {
      this.fail('barrier-inside-window')
      return false
    }
    const deadline = performance.now() + 5000
    while (performance.now() < deadline) {
      await this.collect()
      if (this.acknowledged(seq)) return true
      if (this.protocol.snapshot().phase === 'REFUSED') return false
      await new Promise((r) => setTimeout(r, 5))
    }
    this.fail('ack-deadline')
    return false
  }
  async finish(cuts: { T0: number; T1: number }) {
    if (this.finished) return this.finalResult
    // Actual close includes pipe drain. Finalizing telemetry never authorizes product shutdown.
    if ([...this.owned].some((owned) => !owned.closed()))
      return {
        ...qualifyControl({
          exported: false,
          controllerSealed: false,
          sourceSeals: false,
          boundaries: false,
          gaps: 1,
        }),
        gaps: [...this.gaps, 'owned-close-unobserved'],
        pending: true,
      }
    let quietFiles = 0
    for (let pass = 0; pass < Math.max(1, this.entries.size) * 1025; pass++) {
      const r = await this.collect()
      quietFiles = r.progress ? 0 : quietFiles + r.files
      if (quietFiles >= this.entries.size) break
    }
    const summaries = []
    let sourceSeals = true,
      boundaries = true
    for (const entry of this.entries.values()) {
      const source = summarizeSource(entry, cuts, this.buffer, (reason) => this.gaps.add(reason))
      sourceSeals &&= source.sealed
      boundaries &&= source.boundaries
      summaries.push(source.summary)
    }
    if (!finite(cuts.T0) || !finite(cuts.T1) || cuts.T0 < 0 || cuts.T1 <= cuts.T0) {
      this.gaps.add('invalid-cuts')
      boundaries = false
    }
    const exported = this.protocol.snapshot().phase === 'EXPORTED'
    const summary = {
      phase: this.protocol.snapshot().phase,
      outcome: exported && sourceSeals && boundaries && !this.gaps.size ? 'EXPORTED' : 'UNVERIFIED',
      ownedDrained: true,
      sourceCount: this.entries.size,
      gapCount: this.gaps.size,
    }
    const controlFinal = { ...this.base('final'), controlFinal: summary }
    const manifestFinal = { ...this.manifestBase('final'), controlFinal: summary }
    const controlSealed = this.writer.finish(controlFinal)
    const manifestSealed = this.manifest.finish(manifestFinal)
    this.finished = true
    this.finalResult = {
      ...qualifyControl({
        exported,
        controllerSealed: controlSealed && manifestSealed,
        sourceSeals,
        boundaries,
        gaps: this.gaps.size,
      }),
      gaps: [...this.gaps],
      sources: summaries,
      controllerSealed: controlSealed && manifestSealed,
      productGaps: [
        'native/descendant/OS-tail coverage unavailable',
        'exact histogram population unavailable',
        'complete logical writes unavailable',
      ],
    }
    return this.finalResult
  }
}
export const createWindowController = (options: ConstructorParameters<typeof WindowController>[0]) =>
  new WindowController(options)
