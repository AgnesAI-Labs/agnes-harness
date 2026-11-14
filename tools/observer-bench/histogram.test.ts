import { createHistogram } from 'node:perf_hooks'
import { expect, it } from 'vitest'
import {
  exportHistogram,
  type HistogramReader,
  mergeHistograms,
  quantileBounds,
  subtractBounds,
} from './histogram.js'

function population(values: number[]) {
  const h = createHistogram()
  for (const value of values) h.record(value)
  return h
}
function exported(values: number[]) {
  const h = population(values)
  const result = exportHistogram(h, { frozen: true })
  expect(result.status).toBe('complete')
  if (result.status !== 'complete') throw new Error(result.reason)
  return { h, result }
}
it.each([
  { name: 'empty', values: [] },
  { name: 'one', values: [1] },
  { name: 'equal', values: [1100000, 1100000, 1100000] },
  { name: 'Hdr edges', values: [999999, 1000000, 1000001, 1999999, 2000000, 2000001, 9999000] },
  { name: 'tail', values: [...Array<number>(100).fill(1100000), 100100000] },
])('exports $name actual public Hdr distribution into conservative bins', ({ values }) => {
  const { h, result } = exported(values)
  // Independent oracle: one original public histogram per inserted value, no rank inversion.
  const endpoints = values.map((value) => population([value]).percentileBigInt(100))
  const expected = Array<number>(
    endpoints.length ? Number((endpoints.reduce((a, b) => (a > b ? a : b)) + 999999n) / 1000000n) : 0,
  ).fill(0)
  for (const value of endpoints) {
    const index = Number((value + 999999n) / 1000000n) - 1
    expected[index] = (expected[index] ?? 0) + 1
  }
  expect(result.bins).toEqual(expected)
  expect(result.count).toBe(values.length)
  expect(result.minNs).toBe(h.minBigInt.toString())
  expect(result.maxNs).toBe(h.maxBigInt.toString())
  expect(result.p99Ns).toBe(values.length ? h.percentileBigInt(99).toString() : null)
  const bounds = quantileBounds(result)
  if (!values.length) expect(bounds).toMatchObject({ status: 'unverified', reason: 'empty-population' })
  else {
    expect(bounds.status).toBe('bounded')
    if (bounds.status !== 'bounded') throw new Error(bounds.reason)
    expect(bounds.lowerNs).toBeLessThanOrEqual(Number(h.percentileBigInt(99)))
    expect(bounds.upperNs).toBeGreaterThanOrEqual(Number(h.percentileBigInt(99)))
    expect(bounds.upperNs - bounds.lowerNs).toBeLessThanOrEqual(1000000)
    expect(result.queries).toBeLessThanOrEqual(131072)
  }
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65536)
})
it('weights unequal populations and preserves the last rank instead of averaging p99s', () => {
  const a = exported(Array<number>(99).fill(1100000)).result,
    b = exported([20100000]).result
  const merged = mergeHistograms(
    [
      { generation: 'a', histogram: a },
      { generation: 'b', histogram: b },
    ],
    ['a', 'b'],
  )
  expect(merged.status).toBe('complete')
  expect(quantileBounds(merged)).toMatchObject({ status: 'bounded', upperNs: 2000000 })
  expect(quantileBounds(merged, 100)).toMatchObject({ status: 'bounded', upperNs: 21000000 })
})
it('retains uncertainty when upper-minus-upper would incorrectly settle a 5ms regression', () => {
  const baseline = quantileBounds(exported([4000001]).result)
  const candidate = quantileBounds(exported([9500000]).result)
  expect(baseline).toMatchObject({ status: 'bounded', lowerNs: 4000000, upperNs: 5000000 })
  expect(candidate).toMatchObject({ status: 'bounded', lowerNs: 9000000, upperNs: 10000000 })
  const difference = subtractBounds(candidate, baseline)
  expect(difference).toMatchObject({ status: 'bounded', lowerNs: 4000000, upperNs: 6000000 })
  if (candidate.status === 'bounded' && baseline.status === 'bounded')
    expect(candidate.upperNs - baseline.upperNs).toBe(5000000)
})
const one = (): HistogramReader => ({
  countBigInt: 1n,
  exceedsBigInt: 0n,
  minBigInt: 1n,
  maxBigInt: 1n,
  percentileBigInt: () => 1n,
})
it.each([
  ['count-bound', { countBigInt: 2147483648n }],
  ['count-bound', { countBigInt: 10n ** 100n }],
  ['invalid-count', { countBigInt: -1n }],
  ['exceeds', { exceedsBigInt: 1n }],
  ['invalid-range', { minBigInt: 0n, maxBigInt: 0n }],
  ['invalid-range', { minBigInt: -1n }],
  ['invalid-range', { minBigInt: 10n ** 100n, countBigInt: 0n, maxBigInt: 0n }],
  ['invalid-range', { minBigInt: Number.NaN as unknown as bigint }],
  ['invalid-exceeds', { exceedsBigInt: -1n }],
  ['range-bound', { maxBigInt: 4096000001n }],
  ['invalid-quantile', { percentileBigInt: (): bigint => 0n }],
  [
    'source-error',
    {
      percentileBigInt: (): never => {
        throw new Error('controlled')
      },
    },
  ],
] as const)('refuses %s without exposing complete bins', (reason, overrides) => {
  expect(exportHistogram({ ...one(), ...overrides }, { frozen: true })).toMatchObject({
    status: 'unverified',
    reason,
    bins: null,
  })
})
it('requires caller freeze, stable counters and respects cancellation/query ceilings', () => {
  expect(exportHistogram(one(), { frozen: false })).toMatchObject({
    status: 'unverified',
    reason: 'not-frozen',
  })
  const changing = one()
  let reads = 0
  Object.defineProperty(changing, 'countBigInt', { get: () => (++reads === 1 ? 1n : 2n) })
  expect(exportHistogram(changing, { frozen: true })).toMatchObject({
    status: 'unverified',
    reason: 'source-changed',
  })
  const aborted = new AbortController()
  aborted.abort()
  expect(exportHistogram(one(), { frozen: true, signal: aborted.signal })).toMatchObject({
    status: 'unverified',
    reason: 'cancelled',
  })
  let calls = 0
  const limited = {
    ...one(),
    percentileBigInt: () => {
      calls++
      return 1n
    },
  }
  expect(exportHistogram(limited, { frozen: true, maxQueries: 2 })).toMatchObject({
    status: 'unverified',
    reason: 'query-bound',
  })
  expect(calls).toBeLessThanOrEqual(2)
})
it('rejects malformed merge inputs and missing/duplicate generations', () => {
  const h = exported([1100000, 2100000]).result
  for (const invalid of [
    { ...h, bins: h.bins.slice(0, -1) },
    { ...h, bins: [-1, 1, 2] },
    { ...h, bins: [0, 1.5, 0.5] },
    { ...h, bins: [0, 1, 2] },
    { ...h, format: 'foreign' },
    { ...h, binWidthNs: 2 },
    { ...h, semantics: 'foreign' },
    { ...h, saturated: true },
    { ...h, count: 2147483648 },
    { ...h, p99Ns: '2000000' },
  ])
    expect(mergeHistograms([{ generation: 'a', histogram: invalid as typeof h }], ['a'])).toMatchObject({
      status: 'unverified',
      bins: null,
    })
  expect(mergeHistograms([{ generation: 'a', histogram: h }], ['a', 'missing'])).toMatchObject({
    status: 'unverified',
    reason: 'missing-generation',
  })
  expect(
    mergeHistograms(
      [
        { generation: 'a', histogram: h },
        { generation: 'a', histogram: h },
      ],
      ['a'],
    ),
  ).toMatchObject({ status: 'unverified', reason: 'unexpected-generation' })
  expect(
    mergeHistograms(
      [],
      Array.from({ length: 2049 }, (_, n) => String(n)),
    ),
  ).toMatchObject({ status: 'unverified', reason: 'generation-bound' })
})

it('refuses a publicly observable nonmonotone rank contradiction across bin searches', () => {
  const source: HistogramReader = {
    countBigInt: 4n,
    exceedsBigInt: 0n,
    minBigInt: 1n,
    maxBigInt: 4000000n,
    percentileBigInt(p) {
      const rank = Math.max(1, Math.floor((p / 100) * 4 + 0.5))
      return [1n, 2000001n, 1n, 4000000n][rank - 1] as bigint
    },
  }
  expect(exportHistogram(source, { frozen: true })).toMatchObject({
    status: 'unverified',
    reason: 'nonmonotone-quantile',
    bins: null,
  })
})

it('refuses a last-rank p99 contradiction even within one millisecond bin', () => {
  const source: HistogramReader = {
    countBigInt: 2n,
    exceedsBigInt: 0n,
    minBigInt: 1n,
    maxBigInt: 2n,
    percentileBigInt: (p) => (p === 100 ? 2n : 1n),
  }
  expect(exportHistogram(source, { frozen: true })).toMatchObject({
    status: 'unverified',
    reason: 'invalid-quantiles',
    bins: null,
  })
})
it('keeps original method receiver/capture and rejects cancellation during export', () => {
  const original = one()
  original.percentileBigInt = function () {
    if (this !== original) throw new Error('wrong receiver')
    original.percentileBigInt = () => {
      throw new Error('later method lookup')
    }
    return 1n
  }
  expect(exportHistogram(original, { frozen: true }).status).toBe('complete')
  const abort = new AbortController()
  const source = {
    ...one(),
    percentileBigInt: () => {
      abort.abort()
      return 1n
    },
  }
  expect(exportHistogram(source, { frozen: true, signal: abort.signal })).toMatchObject({
    status: 'unverified',
    reason: 'cancelled',
    bins: null,
  })
})
it('bounds maximal source count, bin count, public queries and exact 2048-source sums', () => {
  let calls = 0
  const n = 2147483647n,
    ceiling = 4096000000n
  const source: HistogramReader = {
    countBigInt: n,
    exceedsBigInt: 0n,
    minBigInt: 1n,
    maxBigInt: ceiling,
    percentileBigInt(p) {
      calls++
      const rank = BigInt(Math.max(1, Math.floor((p / 100) * Number(n) + 0.5)))
      return (rank * ceiling + n - 1n) / n
    },
  }
  const output = exportHistogram(source, { frozen: true })
  expect(output.status).toBe('complete')
  if (output.status !== 'complete') throw new Error(output.reason)
  expect(output.bins).toHaveLength(4096)
  expect(output.bins.reduce((a, b) => a + b, 0)).toBe(2147483647)
  expect(calls).toBeLessThanOrEqual(131072)
  expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(65536)
  const oneBin = exportHistogram({ ...one(), countBigInt: n }, { frozen: true })
  const generations = Array.from({ length: 2048 }, (_, n) => String(n))
  const merged = mergeHistograms(
    generations.map((generation) => ({ generation, histogram: oneBin })),
    generations,
  )
  expect(merged).toMatchObject({
    status: 'complete',
    count: 4398046509056,
    bins: [4398046509056],
    sourceCount: 2048,
  })
  expect(quantileBounds(merged)).toMatchObject({ status: 'bounded', lowerNs: 0, upperNs: 1000000 })
})

it('refuses invalid query/percentile bounds and leaves empty merged p99 unavailable', () => {
  for (const maxQueries of [0, Number.NaN, 131073])
    expect(exportHistogram(one(), { frozen: true, maxQueries })).toMatchObject({
      status: 'unverified',
      reason: 'invalid-query-bound',
      bins: null,
    })
  const h = exported([1]).result
  for (const p of [0, Number.NaN, 101])
    expect(quantileBounds(h, p)).toMatchObject({ status: 'unverified', reason: 'invalid-percentile' })
  const merged = mergeHistograms([], [])
  expect(merged).toMatchObject({ status: 'complete', count: 0, bins: [] })
  expect(quantileBounds(merged)).toMatchObject({ status: 'unverified', reason: 'empty-population' })
  expect(subtractBounds({ status: 'unverified', reason: 'empty' }, quantileBounds(h))).toMatchObject({
    status: 'unverified',
    reason: 'missing-bounds',
  })
  expect(
    subtractBounds({ status: 'bounded', lowerNs: Number.NaN, upperNs: 10 }, quantileBounds(h)),
  ).toMatchObject({ status: 'unverified', reason: 'invalid-bounds' })
})
