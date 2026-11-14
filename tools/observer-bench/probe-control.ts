import { performance } from 'node:perf_hooks'
import { exportHistogram, type HistogramReader } from './histogram.js'
import { PrivateTail } from './private-stream.js'
import { type Point, validPoint } from './window-math.js'
import { parseRequest, WindowProtocol } from './window-protocol.js'

type OriginalHistogram = HistogramReader & { reset(): void; disable(): unknown }
type Options = {
  path: string
  nonce: string
  windowId: string
  expected?: { dev: string; ino: string }
  originalHistogram: OriginalHistogram
  snapshot: () => Point
  emit: (ack: Record<string, unknown>) => boolean
}
/** Opt-in control bookkeeping; never refs a timer, changes product IPC or exports during exit. */
export function attachControl(options: Options) {
  const protocol = new WindowProtocol(options.nonce, options.windowId)
  const tail = new PrivateTail({
    path: options.path,
    maxBytes: 81920,
    maxRecordBytes: 4096,
    maxRecords: 19,
    ...(options.expected ? { expected: options.expected } : {}),
  })
  const buffer = Buffer.alloc(65536)
  let disposed = false,
    header = false,
    cut = 0
  const refuse = (reason: string) => {
    protocol.refuse(reason)
    tail.close()
    disposed = true
  }
  const consume = (row: Record<string, unknown>, position: { end: number }) => {
    if (row.kind === 'start') {
      const h = row.controlHeader as Record<string, unknown> | undefined
      if (!h || h.nonce !== options.nonce || h.windowId !== options.windowId) refuse('control-header')
      else header = true
      return
    }
    if (!header || row.kind !== 'sample') {
      refuse('control-seal-before-source-exit')
      return
    }
    const replay = position.end <= cut,
      request = parseRequest(row.command)
    const outcome = protocol.apply(row.command, replay)
    if (!outcome.accepted) {
      refuse(protocol.snapshot().reason ?? 'control-phase')
      return
    }
    if (outcome.effect === 'abort') {
      tail.close()
      disposed = true
      return
    }
    if (!outcome.ack || !request) return
    try {
      const before = performance.now()
      if (outcome.effect === 'begin') options.originalHistogram.reset()
      const snapshot = options.snapshot()
      if (!validPoint(snapshot)) throw new Error('invalid-snapshot')
      if (outcome.effect === 'end') options.originalHistogram.disable()
      const after = performance.now()
      const ack: Record<string, unknown> = {
        v: 1,
        nonce: options.nonce,
        windowId: options.windowId,
        op: request.op,
        ...snapshot,
        beforeMs: Math.min(before, snapshot.beforeMs),
        afterMs: Math.max(after, snapshot.afterMs),
        ...protocol.snapshot(),
      }
      if (outcome.effect === 'export') {
        const started = performance.now()
        ack.histogram = exportHistogram(options.originalHistogram, { frozen: true })
        ack.exportCostMs = performance.now() - started
        ack.population = 'begin-end-bracket'
        ack.exactWindowP99 = { status: 'unverified', value: null, reason: 'margin-population' }
      }
      if (!options.emit(ack)) refuse('ack-recording-failed')
    } catch {
      refuse('control-observation-failed')
    }
  }
  try {
    const size = tail.size()
    if (size === undefined) refuse('control-admission')
    else {
      cut = size
      for (let pass = 0; pass < 2 && !disposed && tail.cursor() < cut; pass++) {
        const before = tail.cursor(),
          r = tail.scan(buffer, consume, 65536, cut)
        if (r.status !== 'ok') {
          refuse(r.reason ?? 'control-read')
          break
        }
        if (tail.cursor() === before) break
      }
    }
  } catch {
    refuse('control-admission')
  }
  return {
    tick() {
      if (disposed) return
      try {
        const r = tail.scan(buffer, consume)
        if (r.status !== 'ok') refuse(r.reason ?? 'control-read')
      } catch {
        refuse('control-read')
      }
    },
    state() {
      return { nonce: options.nonce, windowId: options.windowId, ...protocol.snapshot() }
    },
    dispose() {
      tail.close()
      disposed = true
      if (tail.status().status !== 'ok') protocol.refuse('control-close')
    },
  }
}
