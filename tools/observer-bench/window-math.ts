export type Offset = { lo: number; hi: number }
export type Point = { beforeMs: number; afterMs: number; cpuUs: number; rssBytes: number; heapBytes: number }
export type Boundary = Point & { sentMs: number; receivedMs: number }
export const finite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER
export function validPoint(p: Point) {
  return (
    finite(p.beforeMs) &&
    finite(p.afterMs) &&
    p.beforeMs >= 0 &&
    p.afterMs >= p.beforeMs &&
    [p.cpuUs, p.rssBytes, p.heapBytes].every((v) => Number.isSafeInteger(v) && v >= 0)
  )
}
export function clockEnvelope(
  send: number,
  before: number,
  after: number,
  receive: number,
): Offset | undefined {
  if (
    ![send, before, after, receive].every(finite) ||
    send < 0 ||
    before < 0 ||
    after < before ||
    receive < send
  )
    return undefined
  const offset = { lo: send - after, hi: receive - before }
  return offset.lo <= offset.hi ? offset : undefined
}
export function intersectOffset(a: Offset | undefined, b: Offset | undefined): Offset | undefined {
  if (!b || !finite(b.lo) || !finite(b.hi) || b.lo > b.hi) return undefined
  const r = a ? { lo: Math.max(a.lo, b.lo), hi: Math.min(a.hi, b.hi) } : b
  return r.lo <= r.hi ? r : undefined
}
function mapped(p: Point, o: Offset | undefined) {
  if (!validPoint(p) || !o || !finite(o.lo) || !finite(o.hi) || o.lo > o.hi) return undefined
  return { lo: p.beforeMs + o.lo, hi: p.afterMs + o.hi }
}
export type CpuInput = {
  begin?: Boundary
  end?: Boundary
  beforeSpawnMs?: number
  closedMs?: number
  points: Iterable<Point>
  offset?: Offset
}
/** Scalar fold shared by iterable fixtures and bounded raw-file streaming. */
export function cpuNormalizer(input: Omit<CpuInput, 'points'>, cuts: { T0: number; T1: number }) {
  const gaps: string[] = []
  let lower = 0,
    upper: number | null = null,
    first: Point | undefined,
    last: Point | undefined,
    prior: Point | undefined,
    count = 0,
    invalid = false
  const cutsValid = finite(cuts.T0) && finite(cuts.T1) && cuts.T0 >= 0 && cuts.T1 > cuts.T0
  return {
    observe(p: Point) {
      if (
        ++count > 65536 ||
        !validPoint(p) ||
        (prior && (p.cpuUs < prior.cpuUs || p.beforeMs < prior.beforeMs))
      ) {
        invalid = true
        return
      }
      prior = p
      const at = mapped(p, input.offset)
      if (at && at.lo >= cuts.T0 && at.hi <= cuts.T1) {
        first ??= p
        last = p
      }
    },
    invalidate() {
      invalid = true
    },
    finish() {
      if (!cutsValid) gaps.push('invalid-cuts')
      else {
        const bornInside =
          finite(input.beforeSpawnMs) && input.beforeSpawnMs > cuts.T0 && input.beforeSpawnMs <= cuts.T1
        if (last) lower = bornInside ? last.cpuUs : last.cpuUs - (first?.cpuUs ?? last.cpuUs)
        else gaps.push('no-proved-inner-samples')
        const b = input.begin,
          e = input.end
        const start =
          b && validPoint(b) && finite(b.receivedMs) && b.receivedMs <= cuts.T0
            ? b.cpuUs
            : bornInside
              ? 0
              : undefined
        if (start === undefined) gaps.push('missing-begin-or-birth-proof')
        if (!e || !validPoint(e) || !finite(e.sentMs) || e.sentMs < cuts.T1)
          gaps.push('missing-end-or-exit-tail')
        else if (start !== undefined) {
          if (e.cpuUs < start || (last && e.cpuUs < last.cpuUs)) invalid = true
          upper = e.cpuUs - start
          if (lower > upper) invalid = true
        }
        if (invalid) {
          gaps.push('invalid-counter-stream')
          lower = 0
          upper = null
        }
      }
      return {
        status: gaps.length ? 'unverified' : 'bounded-observed',
        lowerCpuUs: lower,
        upperCpuUs: upper,
        completeProductUpperCpuUs: null,
        gaps,
      }
    },
  }
}
export function normalizeCpu(input: CpuInput, cuts: { T0: number; T1: number }) {
  const fold = cpuNormalizer(input, cuts)
  try {
    for (const p of input.points) fold.observe(p)
  } catch {
    fold.invalidate()
  }
  return fold.finish()
}
export type MemorySource = {
  generation: string
  point?: Point
  offset?: Offset
  aliveFromMs?: number
  aliveThroughMs?: number
  closedMs?: number
}
export function rssEpoch(
  sources: Iterable<MemorySource>,
  expected: Iterable<string>,
  epoch: { startMs: number; endMs: number },
) {
  const refused = (reason: string) => ({
    status: 'unverified',
    reason,
    rssBytes: null,
    heapBytes: null,
    hullMs: null,
  })
  try {
    if (!finite(epoch.startMs) || !finite(epoch.endMs) || epoch.startMs < 0 || epoch.endMs < epoch.startMs)
      return refused('invalid-epoch')
    const remaining = new Set<string>()
    for (const id of expected) {
      if (!id || id.length > 256 || remaining.size >= 2048 || remaining.has(id))
        return refused('generation-bound')
      remaining.add(id)
    }
    let count = 0,
      rss = 0,
      heap = 0,
      lo = Infinity,
      hi = -Infinity
    for (const source of sources) {
      if (++count > 2048 || !remaining.delete(source.generation)) return refused('unexpected-generation')
      if (finite(source.closedMs) && source.closedMs <= epoch.startMs) continue
      if (
        !finite(source.aliveFromMs) ||
        !finite(source.aliveThroughMs) ||
        source.aliveFromMs > epoch.startMs ||
        source.aliveThroughMs < epoch.endMs ||
        !source.point
      )
        return refused('uncertain-liveness')
      const at = mapped(source.point, source.offset)
      if (!at || at.lo < epoch.startMs || at.hi > epoch.endMs) return refused('uncertain-read-interval')
      lo = Math.min(lo, at.lo)
      hi = Math.max(hi, at.hi)
      rss += source.point.rssBytes
      heap += source.point.heapBytes
      if (!Number.isSafeInteger(rss) || !Number.isSafeInteger(heap)) return refused('memory-sum-bound')
    }
    if (remaining.size || !count) return refused('missing-generation')
    const hullMs = lo === Infinity ? 0 : hi - lo
    if (hullMs > 10) return refused('full-hull-skew')
    return { status: 'sampled-epoch', rssBytes: rss, heapBytes: heap, hullMs }
  } catch {
    return refused('invalid-epoch-evidence')
  }
}
