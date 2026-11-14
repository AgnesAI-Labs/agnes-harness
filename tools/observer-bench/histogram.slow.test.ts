import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { expect, it } from 'vitest'
import { exportHistogram, quantileBounds } from './histogram.js'

it('exports one stopped original 1ms monitor without resetting its actual distribution', async () => {
  const original = monitorEventLoopDelay({ resolution: 1 })
  original.enable()
  try {
    await new Promise((resolve) => setTimeout(resolve, 80))
    const until = performance.now() + 10
    while (performance.now() < until) {
      /* Controlled blocking, not a delay measurement source. */
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
    original.disable()
    const count = original.countBigInt,
      exceeds = original.exceedsBigInt,
      p99 = original.percentileBigInt(99)
    expect(count).toBeGreaterThan(0n)
    const result = exportHistogram(original, { frozen: true })
    expect(result.status).toBe('complete')
    if (result.status !== 'complete') throw new Error(result.reason)
    expect(result.bins.reduce((a, b) => a + b, 0)).toBe(Number(count))
    expect(result.maxNs).toBe(original.maxBigInt.toString())
    expect(result.minNs).toBe(original.minBigInt.toString())
    expect(result.p99Ns).toBe(p99.toString())
    expect(original.countBigInt).toBe(count)
    expect(original.exceedsBigInt).toBe(exceeds)
    const bound = quantileBounds(result)
    expect(bound.status).toBe('bounded')
    if (bound.status !== 'bounded') throw new Error(bound.reason)
    expect(BigInt(bound.lowerNs)).toBeLessThanOrEqual(p99)
    expect(BigInt(bound.upperNs)).toBeGreaterThanOrEqual(p99)
  } finally {
    original.disable()
  }
})
