import type { Writable } from 'node:stream'

export type Metric = {
  name: string
  unit: string
  value: number | null
  status: 'measured' | 'pass' | 'fail' | 'unverified'
  gaps: string[]
}
export function metric(name: string, unit: string, value: number | null, gaps: string[] = []): Metric {
  if (value !== null && (!Number.isFinite(value) || value < 0)) throw new Error('invalid measurement')
  return { name, unit, value, status: value === null || gaps.length ? 'unverified' : 'measured', gaps }
}
/** Total CPU is an upper bound on background CPU. A larger bound cannot prove a failure. */
export function backgroundUpperBound(cpuMs: number, elapsedMs: number): Metric {
  if (!(elapsedMs > 0)) throw new Error('invalid elapsed time')
  const result = metric('backgroundCpuUpperBound', 'logical CPU', cpuMs / elapsedMs)
  result.status = (result.value ?? Infinity) <= 0.2 ? 'pass' : 'unverified'
  if (result.status === 'unverified')
    result.gaps.push('background attribution unavailable; upper bound exceeds target')
  return result
}
export type Sample = { tick: number; generation: string; cpuUs: number; rssBytes: number; heapBytes: number }
/** Ordered simultaneous tree snapshots. CPU must already exclude each generation's pre-window CPU.
 * Final rows retain exited-generation totals. Missing census/final rows invalidate caller coverage. */
export function aggregateSamples(samples: Iterable<Sample>, turns: number) {
  if (!Number.isSafeInteger(turns) || turns < 1) throw new Error('invalid measured turns')
  const generations = new Map<string, number>()
  let tick = -1,
    rss = 0,
    heap = 0,
    peakRss = 0,
    peakHeap = 0
  const seen = new Set<string>()
  for (const sample of samples) {
    for (const value of [sample.tick, sample.cpuUs, sample.rssBytes, sample.heapBytes])
      if (!Number.isFinite(value) || value < 0) throw new Error('invalid process sample')
    if (sample.tick < tick) throw new Error('sample cadence order regressed')
    if (sample.tick !== tick) {
      tick = sample.tick
      rss = 0
      heap = 0
      seen.clear()
    }
    if (seen.has(sample.generation)) throw new Error('duplicate generation in sample')
    if (!generations.has(sample.generation) && generations.size >= 2048)
      throw new Error('generation tracking bound exceeded')
    seen.add(sample.generation)
    rss += sample.rssBytes
    heap += sample.heapBytes
    peakRss = Math.max(peakRss, rss)
    peakHeap = Math.max(peakHeap, heap)
    const prior = generations.get(sample.generation) ?? 0
    if (sample.cpuUs < prior) throw new Error('CPU counter regressed within a generation')
    generations.set(sample.generation, sample.cpuUs)
  }
  let cpuUs = 0
  for (const value of generations.values()) cpuUs += value
  return {
    cpuMsPerTurn: cpuUs / 1000 / turns,
    peakTreeRssBytes: peakRss,
    peakTreeHeapBytes: peakHeap,
    generations: generations.size,
  }
}
export type Preview = { sessionId: string; lane: string; stream: string; delta: string }
export type Row = { seq: number; lane?: string; type: string; data: Record<string, unknown> }
export class TurnClock {
  private started: number | undefined
  private first: number | undefined
  private turn: number | undefined
  private terminal: { seq: number; reason: unknown } | undefined
  constructor(
    private readonly sessionId: string,
    private readonly watermark: number,
  ) {}
  start(now: number): void {
    if (this.started !== undefined || !Number.isFinite(now)) throw new Error('invalid clock start')
    this.started = now
  }
  preview(p: Preview, now: number): void {
    if (this.started === undefined || this.terminal || this.first !== undefined) return
    if (p.sessionId === this.sessionId && p.lane === 'main' && p.stream === 'text' && p.delta.length > 0)
      this.first = now
  }
  event(row: Row): void {
    if (row.seq <= this.watermark || row.lane !== 'main') return
    if (row.type === 'turn/start') {
      if (this.turn !== undefined || typeof row.data.turn !== 'number')
        throw new Error('unexpected turn start')
      this.turn = row.data.turn
    }
    if (row.type === 'turn/end' && this.turn !== undefined)
      this.terminal = { seq: row.seq, reason: row.data.reason }
  }
  finish(result: { lastSeq: number; reason: string }, now: number) {
    if (!this.terminal || this.turn === undefined) throw new Error('missing main turn terminal')
    if (result.lastSeq !== this.terminal.seq) throw new Error('prompt/terminal sequence mismatch')
    if (this.terminal.reason !== 'completed' || result.reason !== 'completed')
      throw new Error('turn did not complete')
    if (
      this.started === undefined ||
      this.first === undefined ||
      this.first < this.started ||
      now < this.first
    )
      throw new Error('missing or invalid public text clock')
    return {
      ttftMs: this.first - this.started,
      turnMs: now - this.started,
      turn: this.turn,
      lastSeq: result.lastSeq,
    }
  }
}

/** One in-flight bounded JSONL write. A missed/coincident sample invalidates coverage. */
export class RawRecords {
  private pending = false
  private lostRecords = 0
  private records = 0
  private failed = false
  constructor(
    private readonly output: Writable,
    private readonly maxBytes = 64 * 1024,
  ) {
    output.on('error', () => {
      this.failed = true
    })
  }
  async write(record: unknown): Promise<void> {
    if (this.pending) {
      this.lostRecords++
      throw new Error('lost record: previous write pending')
    }
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`)
    if (bytes.length > this.maxBytes) {
      this.lostRecords++
      throw new Error('record exceeds bound')
    }
    if (this.failed || this.output.destroyed) throw new Error('raw output unavailable')
    this.pending = true
    try {
      await new Promise<void>((resolve, reject) => {
        this.output.write(bytes, (error) => (error ? reject(error) : resolve()))
      })
      this.records++
    } catch (error) {
      this.failed = true
      throw error
    } finally {
      this.pending = false
    }
  }
  coverage() {
    return {
      status: this.failed || this.lostRecords ? ('unverified' as const) : ('measured' as const),
      records: this.records,
      lostRecords: this.lostRecords,
    }
  }
}

/** Only published .jsonl artifacts attest successful writer close. Pending data cannot qualify. */
export function probeCoverage(
  records: Iterable<{
    pid: number
    kind: string
    lostRecords: number
    generation?: string
    tick?: number
    coverage?: string
    records?: number
  }>,
  pid: number,
  published = false,
) {
  let finalGenerations = 0,
    lostRecords = 0,
    valid = published,
    count = 0,
    footer = false
  let generation: string | undefined
  let prior = ''
  for (const record of records) {
    if (++count > 64) throw new Error('functional probe record bound exceeded')
    if (
      record.pid !== pid ||
      footer ||
      record.tick !== count - 1 ||
      !record.generation ||
      (generation !== undefined && generation !== record.generation) ||
      !Number.isSafeInteger(record.lostRecords) ||
      record.lostRecords < 0
    )
      valid = false
    generation ??= record.generation
    if (Number.isSafeInteger(record.lostRecords) && record.lostRecords >= 0)
      lostRecords = Math.max(lostRecords, record.lostRecords)
    else valid = false
    if (
      count === 1
        ? record.kind !== 'start'
        : record.kind !== 'sample' && record.kind !== 'final' && record.kind !== 'footer'
    )
      valid = false
    if (record.kind === 'final') {
      if (finalGenerations > 0) valid = false
      finalGenerations++
    }
    if (record.kind === 'footer') {
      footer = true
      if (prior !== 'final' || record.coverage !== 'measured' || record.records !== count - 1) valid = false
    } else if (finalGenerations > 0 && record.kind !== 'final') valid = false
    prior = record.kind
  }
  return {
    status: valid && footer && finalGenerations === 1 && lostRecords === 0 ? 'measured' : 'unverified',
    finalGenerations,
    lostRecords,
  }
}
