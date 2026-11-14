/** Independent capability only. Caller must stop the original source and keep it frozen throughout.
 * Structural validation cannot authenticate a production source or a complete process inventory.
 * Rank rounding is pinned to Node v24.20.0's public Histogram/Hdr implementation. */
export type HistogramReader = {
  readonly countBigInt: bigint
  readonly exceedsBigInt: bigint
  readonly minBigInt: bigint
  // Installed Node typings say number; the runtime boundary still requires an actual bigint.
  readonly maxBigInt: number | bigint
  percentileBigInt(p: number): bigint
}
const WIDTH = 1000000,
  MAX_BINS = 4096,
  MAX_N = 2147483647,
  MAX_QUERIES = 131072,
  MAX_SOURCES = 2048
const FORMAT = 'agh-observer-hdr-upper-ms-v1',
  SEMANTICS = 'node24.20.0-hdr-nearest-rank-v1'
type Refusal = { status: 'unverified'; reason: string; bins: null }
export type CompleteHistogram = {
  status: 'complete'
  kind: 'source' | 'merged'
  format: string
  semantics: string
  binWidthNs: number
  coverage: 'caller-frozen-source-only' | 'declared-inventory-only'
  saturated: false
  exceeds: 0
  count: number
  sourceCount: number
  bins: number[]
  minNs: string
  maxNs: string
  firstNs: string | null
  p99Ns: string | null
  queries: number
}
export type HistogramEvidence = CompleteHistogram | Refusal
export type Bounds =
  | { status: 'bounded'; lowerNs: number; upperNs: number }
  | { status: 'unverified'; reason: string }
class Refused extends Error {}
function requireEvidence(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refused(reason)
}
function refusal(error: unknown): Refusal {
  return {
    status: 'unverified',
    reason: error instanceof Refused ? error.message : 'source-error',
    bins: null,
  }
}
function rankAt(p: number, n: number) {
  return Math.max(1, Math.floor((p / 100) * n + 0.5))
}
function bigint(value: unknown, reason: string): asserts value is bigint {
  requireEvidence(typeof value === 'bigint' && value >= 0n, reason)
}
function decimal(value: string) {
  requireEvidence(
    typeof value === 'string' && value.length <= 19 && /^(0|[1-9][0-9]{0,18})$/.test(value),
    'invalid-metadata',
  )
  return BigInt(value)
}
function interval(bins: number[], count: number, p: number) {
  requireEvidence(Number.isFinite(p) && p > 0 && p <= 100, 'invalid-percentile')
  requireEvidence(count > 0, 'empty-population')
  const rank = rankAt(p, count)
  requireEvidence(Number.isSafeInteger(rank) && rank <= count, 'percentile-precision')
  let sum = 0
  for (let i = 0; i < bins.length; i++) {
    sum += bins[i] as number
    if (sum >= rank) return { status: 'bounded' as const, lowerNs: i * WIDTH, upperNs: (i + 1) * WIDTH }
  }
  throw new Refused('invalid-bin-total')
}
function validate(h: HistogramEvidence): asserts h is CompleteHistogram {
  requireEvidence(h.status === 'complete', 'incomplete-evidence')
  requireEvidence(
    h.format === FORMAT && h.semantics === SEMANTICS && h.binWidthNs === WIDTH,
    'incompatible-format',
  )
  requireEvidence(h.saturated === false && h.exceeds === 0, 'incomplete-coverage')
  requireEvidence(
    (h.kind === 'source' && h.coverage === 'caller-frozen-source-only' && h.sourceCount === 1) ||
      (h.kind === 'merged' &&
        h.coverage === 'declared-inventory-only' &&
        Number.isSafeInteger(h.sourceCount) &&
        h.sourceCount >= 0 &&
        h.sourceCount <= MAX_SOURCES),
    'invalid-source-count',
  )
  requireEvidence(
    Number.isSafeInteger(h.count) && h.count >= 0 && h.count <= h.sourceCount * MAX_N,
    'count-bound',
  )
  requireEvidence(
    Number.isSafeInteger(h.queries) && h.queries >= 0 && h.queries <= h.sourceCount * MAX_QUERIES,
    'query-bound',
  )
  requireEvidence(Array.isArray(h.bins) && h.bins.length <= MAX_BINS, 'bin-bound')
  let sum = 0,
    first = -1
  for (let i = 0; i < h.bins.length; i++) {
    const bin = h.bins[i]
    requireEvidence(Number.isSafeInteger(bin) && (bin as number) >= 0, 'invalid-bin')
    if ((bin as number) > 0 && first < 0) first = i
    sum += bin as number
    requireEvidence(Number.isSafeInteger(sum) && sum <= h.count, 'invalid-bin-total')
  }
  requireEvidence(sum === h.count, 'invalid-bin-total')
  const min = decimal(h.minNs),
    max = decimal(h.maxNs)
  if (h.count === 0) {
    requireEvidence(
      h.bins.length === 0 && max === 0n && h.firstNs === null && h.p99Ns === null,
      'invalid-empty',
    )
    return
  }
  requireEvidence(min > 0n && max >= min && max <= BigInt(MAX_BINS * WIDTH), 'invalid-range')
  requireEvidence(
    h.bins.length === Math.ceil(Number(max) / WIDTH) && (h.bins.at(-1) ?? 0) > 0,
    'invalid-bin-range',
  )
  if (h.kind === 'source') {
    requireEvidence(h.firstNs !== null && h.p99Ns !== null, 'missing-quantiles')
    const low = decimal(h.firstNs),
      p99 = decimal(h.p99Ns),
      bound = interval(h.bins, h.count, 99)
    requireEvidence(
      low >= min &&
        low <= p99 &&
        p99 <= max &&
        low > 0n &&
        Math.ceil(Number(low) / WIDTH) === first + 1 &&
        Math.ceil(Number(p99) / WIDTH) === bound.upperNs / WIDTH &&
        (rankAt(99, h.count) !== 1 || p99 === low) &&
        (rankAt(99, h.count) !== h.count || p99 === max),
      'invalid-quantiles',
    )
  } else requireEvidence(h.firstNs === null && h.p99Ns === null, 'invalid-merged-summary')
}

/** maxQueries may lower, never raise, the finite public-query ceiling. No timer/deadline is claimed. */
export function exportHistogram(
  source: HistogramReader,
  options: { frozen: boolean; signal?: AbortSignal; maxQueries?: number },
): HistogramEvidence {
  try {
    requireEvidence(process.version === 'v24.20.0', 'unsupported-runtime')
    requireEvidence(options.frozen === true, 'not-frozen')
    const limit = options.maxQueries ?? MAX_QUERIES
    requireEvidence(Number.isSafeInteger(limit) && limit > 0 && limit <= MAX_QUERIES, 'invalid-query-bound')
    const cancelled = () => requireEvidence(!options.signal?.aborted, 'cancelled')
    cancelled()
    const n = source.countBigInt,
      exceeds = source.exceedsBigInt
    bigint(n, 'invalid-count')
    requireEvidence(n <= BigInt(MAX_N), 'count-bound')
    bigint(exceeds, 'invalid-exceeds')
    requireEvidence(exceeds === 0n, 'exceeds')
    const min = source.minBigInt,
      max = source.maxBigInt
    bigint(min, 'invalid-range')
    bigint(max, 'invalid-range')
    requireEvidence(min <= 9223372036854775807n && max <= 9223372036854775807n, 'invalid-range')
    const count = Number(n),
      method = source.percentileBigInt
    let queries = 0
    const query = (p: number) => {
      if ((queries & 15) === 0) cancelled()
      requireEvidence(queries < limit, 'query-bound')
      queries++
      const value: unknown = Reflect.apply(method, source, [p])
      bigint(value, 'invalid-quantile')
      requireEvidence(value > 0n && value >= min && value <= max, 'invalid-quantile')
      return value
    }
    const rankQuery = (rank: number) => {
      const p = 100 * (rank / count)
      requireEvidence(
        Number.isSafeInteger(rank) &&
          rank >= 1 &&
          rank <= count &&
          Number.isFinite(p) &&
          p > 0 &&
          p <= 100 &&
          rankAt(p, count) === rank,
        'percentile-precision',
      )
      return query(p)
    }
    let first: bigint | null = null,
      p99: bigint | null = null
    const bins: number[] = []
    if (count > 0) {
      requireEvidence(min > 0n && max >= min, 'invalid-range')
      requireEvidence(max <= BigInt(MAX_BINS * WIDTH), 'range-bound')
      first = rankQuery(1)
      p99 = query(99)
      requireEvidence(
        first <= p99 &&
          rankQuery(count) === max &&
          (rankAt(99, count) !== 1 || p99 === first) &&
          (rankAt(99, count) !== count || p99 === max),
        'invalid-quantiles',
      )
      const checkedRank = (rank: number) => {
        const value = rankQuery(rank),
          p99Rank = rankAt(99, count)
        requireEvidence(
          value >= (first as bigint) &&
            (rank === 1 ? value === first : true) &&
            (rank === count ? value === max : true) &&
            (rank === p99Rank
              ? value === p99
              : rank < p99Rank
                ? value <= (p99 as bigint)
                : value >= (p99 as bigint)),
          'nonmonotone-quantile',
        )
        return value
      }
      const lastRank = (edge: bigint, start: number, lower: bigint, floor: bigint) => {
        let lo = start,
          hi = count,
          low = lower,
          high = max
        while (lo < hi) {
          const rank = lo + Math.floor((hi - lo + 1) / 2),
            value = checkedRank(rank)
          requireEvidence(value >= low && value >= floor && value <= high, 'nonmonotone-quantile')
          if (value <= edge) {
            lo = rank
            low = value
          } else {
            hi = rank - 1
            high = value
          }
        }
        return { rank: lo, value: low }
      }
      let prior = 0,
        lower = 0n,
        nextFloor = first
      const length = Math.ceil(Number(max) / WIDTH)
      for (let b = 1; b <= length; b++) {
        // The final edge contains the already checked maximum; reserve queries for boundary witnesses.
        if (b === length) {
          bins.push(count - prior)
          prior = count
          break
        }
        const edge = BigInt(b * WIDTH),
          next = lastRank(edge, prior, lower, nextFloor)
        requireEvidence(next.rank < count, 'nonmonotone-quantile')
        const above = checkedRank(next.rank + 1)
        requireEvidence(above > edge && above >= next.value && above >= nextFloor, 'nonmonotone-quantile')
        bins.push(next.rank - prior)
        prior = next.rank
        lower = next.value
        nextFloor = above
      }
      requireEvidence(
        prior === count && rankQuery(1) === first && query(99) === p99 && rankQuery(count) === max,
        'source-changed',
      )
    } else requireEvidence(max === 0n, 'invalid-empty')
    cancelled()
    requireEvidence(
      source.countBigInt === n &&
        source.exceedsBigInt === exceeds &&
        source.minBigInt === min &&
        source.maxBigInt === max,
      'source-changed',
    )
    const result: CompleteHistogram = {
      status: 'complete',
      kind: 'source',
      format: FORMAT,
      semantics: SEMANTICS,
      binWidthNs: WIDTH,
      coverage: 'caller-frozen-source-only',
      saturated: false,
      exceeds: 0,
      count,
      sourceCount: 1,
      bins,
      minNs: min.toString(),
      maxNs: max.toString(),
      firstNs: first?.toString() ?? null,
      p99Ns: p99?.toString() ?? null,
      queries,
    }
    validate(result)
    requireEvidence(Buffer.byteLength(JSON.stringify(result)) <= 65536, 'record-bound')
    return result
  } catch (error) {
    return refusal(error)
  }
}

/** Completeness applies only to the caller-declared inventory, never to actual process ownership. */
export function mergeHistograms(
  sources: Iterable<{ generation: string; histogram: HistogramEvidence }>,
  expected: Iterable<string>,
): HistogramEvidence {
  try {
    const remaining = new Set<string>()
    for (const generation of expected) {
      requireEvidence(
        typeof generation === 'string' &&
          generation.length > 0 &&
          generation.length <= 256 &&
          !remaining.has(generation),
        'invalid-generation',
      )
      requireEvidence(remaining.size < MAX_SOURCES, 'generation-bound')
      remaining.add(generation)
    }
    const bins = Array<number>(MAX_BINS).fill(0)
    let count = 0,
      sourceCount = 0,
      queries = 0,
      min = 0n,
      max = 0n
    for (const { generation, histogram } of sources) {
      requireEvidence(++sourceCount <= MAX_SOURCES, 'generation-bound')
      requireEvidence(remaining.delete(generation), 'unexpected-generation')
      validate(histogram)
      requireEvidence(histogram.kind === 'source', 'not-source-evidence')
      count += histogram.count
      queries += histogram.queries
      requireEvidence(Number.isSafeInteger(count) && count <= MAX_SOURCES * MAX_N, 'count-bound')
      for (let i = 0; i < histogram.bins.length; i++)
        bins[i] = (bins[i] as number) + (histogram.bins[i] as number)
      if (histogram.count) {
        const low = decimal(histogram.minNs),
          high = decimal(histogram.maxNs)
        if (min === 0n || low < min) min = low
        if (high > max) max = high
      }
    }
    requireEvidence(remaining.size === 0, 'missing-generation')
    bins.length = Math.ceil(Number(max) / WIDTH)
    const result: CompleteHistogram = {
      status: 'complete',
      kind: 'merged',
      format: FORMAT,
      semantics: SEMANTICS,
      binWidthNs: WIDTH,
      coverage: 'declared-inventory-only',
      saturated: false,
      exceeds: 0,
      count,
      sourceCount,
      bins,
      minNs: min.toString(),
      maxNs: max.toString(),
      firstNs: null,
      p99Ns: null,
      queries,
    }
    validate(result)
    requireEvidence(Buffer.byteLength(JSON.stringify(result)) <= 65536, 'record-bound')
    return result
  } catch (error) {
    return refusal(error)
  }
}

/** Bounds contain the public Hdr endpoint; their lower edge is not a lower bound on raw samples. */
export function quantileBounds(histogram: HistogramEvidence, p = 99): Bounds {
  try {
    validate(histogram)
    return interval(histogram.bins, histogram.count, p)
  } catch (error) {
    const result = refusal(error)
    return { status: 'unverified', reason: result.reason }
  }
}
/** Mathematical difference only. There is no performance-pass/failure path in this module. */
export function subtractBounds(candidate: Bounds, baseline: Bounds): Bounds {
  try {
    requireEvidence(candidate.status === 'bounded' && baseline.status === 'bounded', 'missing-bounds')
    for (const bound of [candidate, baseline])
      requireEvidence(
        Number.isFinite(bound.lowerNs) &&
          Number.isFinite(bound.upperNs) &&
          bound.lowerNs >= 0 &&
          bound.upperNs >= bound.lowerNs &&
          bound.upperNs - bound.lowerNs <= WIDTH,
        'invalid-bounds',
      )
    return {
      status: 'bounded',
      lowerNs: candidate.lowerNs - baseline.upperNs,
      upperNs: candidate.upperNs - baseline.lowerNs,
    }
  } catch (error) {
    const result = refusal(error)
    return { status: 'unverified', reason: result.reason }
  }
}
