import type { ProcessOutput } from '@agnes/extension-api'
import type { CaptureBounds } from '../../tools-core/src/guards/output.js'
import type { ShellJobView } from './child-jobs.js'
import type { OutputPosition } from './output-cursor.js'

type Stream = ProcessOutput['stream']

/** What a preview shows where a stream's capture left out its middle. */
export const OUTPUT_OMITTED = '\n[output omitted]\n'

class StreamWindow {
  private ring = Buffer.alloc(0)
  private head = 0
  private used = 0
  private codeUnits = 0
  prefix?: string

  constructor(readonly budget: number) {}

  private bytes() {
    const end = this.head + this.used
    return end <= this.ring.length
      ? this.ring.subarray(this.head, end)
      : Buffer.concat([this.ring.subarray(this.head), this.ring.subarray(0, end - this.ring.length)])
  }

  append(text: string) {
    const chunk = Buffer.from(text)
    if (!chunk.length) return 0
    const previous = this.used
    const total = previous + chunk.length
    if (this.prefix === undefined && total > this.budget) {
      const half = this.budget / 2
      const first = Buffer.concat([this.bytes(), chunk.subarray(0, half + 1)], half + 1)
      let end = half
      while ((first[end]! & 0xc0) === 0x80) end--
      this.prefix = first.subarray(0, end).toString()
    }
    if (this.prefix === undefined) this.codeUnits += text.length
    const capacity = this.prefix === undefined ? this.budget : this.budget / 2
    const size = Math.min(total, capacity)
    if (this.ring.length < size || this.ring.length > capacity) {
      const next = Buffer.allocUnsafe(Math.min(capacity, Math.max(256, size, this.ring.length * 2)))
      const retained = Math.max(0, size - chunk.length)
      if (retained)
        this.bytes()
          .subarray(previous - retained)
          .copy(next)
      this.ring = next
      this.used = retained
      this.head = 0
    }
    const part = chunk.subarray(Math.max(0, chunk.length - capacity))
    const evict = Math.max(0, this.used + part.length - capacity)
    this.head = (this.head + evict) % this.ring.length
    this.used -= evict
    const tail = (this.head + this.used) % this.ring.length
    const written = part.copy(this.ring, tail)
    if (written < part.length) part.copy(this.ring, 0, written)
    this.used += part.length
    while (this.used && (this.ring[this.head]! & 0xc0) === 0x80) {
      this.head = (this.head + 1) % this.ring.length
      this.used--
    }
    return total - this.used
  }

  text() {
    return this.bytes().toString()
  }

  /** A short UTF-8 tail of just the bytes produced after the last foreground preview. */
  sinceYield(count: number) {
    if (!count) return ''
    const bytes = this.bytes()
    let start = Math.max(0, bytes.length - Math.min(count, 1024))
    while (start < bytes.length && (bytes.readUInt8(start) & 0xc0) === 0x80) start++
    return (bytes.length - start < count ? OUTPUT_OMITTED : '') + bytes.subarray(start).toString()
  }

  exceedsCodeUnits(limit: number): boolean {
    if (this.prefix === undefined) return this.codeUnits > limit
    if (this.prefix.length + 18 > limit) return true
    return this.prefix.length + 18 + this.text().length > limit
  }
}

/** Retain the first diagnostic prefix and an independently pageable UTF-8 tail per stream. */
export class OutputCapture {
  private windows = { stdout: new StreamWindow(3 * 1024 * 1024), stderr: new StreamWindow(1024 * 1024) }
  private afterYield?: Record<Stream, number>

  markYield() {
    this.afterYield = { stdout: 0, stderr: 0 }
  }

  completion(view: ShellJobView): ShellJobView {
    return {
      ...view,
      stdout: this.windows.stdout.sinceYield(this.afterYield?.stdout ?? 0),
      stderr: this.windows.stderr.sinceYield(this.afterYield?.stderr ?? 0),
    }
  }

  bounds(): CaptureBounds | undefined {
    const { stdout, stderr } = this.windows
    if (stdout.prefix === undefined && stderr.prefix === undefined) return undefined
    return {
      kind: 'prefix-tail',
      ...(stdout.prefix === undefined ? {} : { stdoutLimitBytes: stdout.budget }),
      ...(stderr.prefix === undefined ? {} : { stderrLimitBytes: stderr.budget }),
    }
  }

  append(view: ShellJobView, position: OutputPosition, { stream, text }: ProcessOutput, elapsedMs = 0) {
    const bytes = Buffer.byteLength(text)
    if (this.afterYield) this.afterYield[stream] += bytes
    if (text)
      view.progressSamples = [
        ...(view.progressSamples ?? []).slice(-7),
        {
          elapsedMs: Math.max(0, elapsedMs),
          stream,
          bytes,
        },
      ]
    const lost = this.windows[stream].append(text)
    if (!lost) return
    view.truncated = true
    position[stream === 'stdout' ? 'stdoutStart' : 'stderrStart'] += lost
    position.lost += lost
  }

  tail(view: ShellJobView, stream: Stream) {
    return view[stream] || this.windows[stream].text()
  }

  summary(view: ShellJobView, outputLimit?: number): ShellJobView {
    const truncated =
      view.truncated ||
      (outputLimit !== undefined &&
        (view.stdout.length > outputLimit ||
          view.stderr.length > outputLimit ||
          this.windows.stdout.exceedsCodeUnits(outputLimit) ||
          this.windows.stderr.exceedsCodeUnits(outputLimit)))
    return { ...view, stdout: '', stderr: '', truncated }
  }

  preview(view: ShellJobView) {
    const result = { ...view }
    for (const stream of ['stdout', 'stderr'] as const) {
      const prefix = this.windows[stream].prefix
      result[stream] = (prefix === undefined ? '' : prefix + OUTPUT_OMITTED) + this.tail(view, stream)
      if (prefix !== undefined) result.omittedAt = { ...result.omittedAt, [stream]: prefix.length }
    }
    return result
  }
}
