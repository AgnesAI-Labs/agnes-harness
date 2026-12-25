/// <reference lib="es2024.promise" />

import { getEventListeners, setMaxListeners } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { chunkText, TokenBucket } from '../src/runner/throttle.js'

describe('chunkText', () => {
  it('prefers paragraph, then line, then exact hard boundaries without losing content', () => {
    for (const [text, max] of [
      ['aaa\n\nbbb\n\nccc', 8],
      ['l1\nl2\nl3', 5],
      ['x'.repeat(12), 5],
      ['\n\nleading and trailing\n\n', 7],
      ['🙂🙂🙂', 3],
      ['中\nA', 1],
    ] as const) {
      const chunks = chunkText(text, max)
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(max)
        expect(chunk).not.toMatch(/[\uD800-\uDFFF]/u)
        expect(Buffer.from(chunk).toString('utf8')).toBe(chunk)
      }
      expect(chunks.join('')).toBe(text)
    }
    expect(chunkText('a\n\nb\ncde', 6)).toEqual(['a\n\n', 'b\ncde'])
    expect(chunkText('ab\ncde', 4)).toEqual(['ab\n', 'cde'])
  })

  it('preserves short and empty text, replaces lone surrogates and rejects invalid limits', () => {
    expect(chunkText('short', 100)).toEqual(['short'])
    expect(chunkText('', 5)).toEqual([''])
    expect(() => chunkText('x', 0)).toThrow(RangeError)
    expect(() => chunkText('x', 1.5)).toThrow(RangeError)
    expect(() => chunkText('中😀结束', 1)).toThrow(RangeError)
    expect(chunkText('中\uD800', 4)).toEqual(['中\uFFFD'])
    expect(chunkText('中\uD800😀\uDC00文', 3)).toEqual(['中\uFFFD', '😀\uFFFD', '文'])
  })
})

describe('TokenBucket', () => {
  it('admits its burst and preserves FIFO pacing across queued cancellations', async () => {
    let now = 0
    const sleeps: number[] = []
    const wake = Promise.withResolvers<void>()
    const bucket = new TokenBucket({
      tokensPerSecond: 10,
      capacity: 2,
      now: () => now,
      sleep: async (delayMs) => {
        sleeps.push(delayMs)
        await wake.promise
        now += delayMs
      },
    })
    const order: number[] = []
    const send = async (value: number) => {
      await bucket.take()
      order.push(value)
    }
    const first = [1, 2, 3].map(send)
    await nextTurn()
    expect(order).toEqual([1, 2])
    expect(sleeps).toEqual([100])

    const pre = AbortSignal.abort(new Error('already stopped'))
    const stop = new AbortController()
    const reason = new Error('detached')
    const cancelled: unknown[] = []
    const wait = (signal: AbortSignal) => bucket.take(signal).catch((error) => cancelled.push(error))
    const before = wait(pre)
    setMaxListeners(1, stop.signal)
    const queued = Array.from({ length: 500 }, () => wait(stop.signal))
    expect(getEventListeners(stop.signal, 'abort').length).toBeLessThanOrEqual(1)
    stop.abort(reason)
    const last = send(4)
    await nextTurn()
    expect(cancelled).toHaveLength(501)
    expect(cancelled.includes(pre.reason)).toBe(true)
    expect(cancelled.filter((error) => error === reason)).toHaveLength(500)
    expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0)
    expect(sleeps).toEqual([100])

    wake.resolve()
    await Promise.all([...first, before, ...queued, last])
    expect(order).toEqual([1, 2, 3, 4])
    expect(sleeps).toEqual([100, 100])
  })

  it('releases a sleeping caller on abort and recovers from late and active sleep failures', async () => {
    let now = 0
    const late = Promise.withResolvers<void>()
    const failure = new Error('sleep failed')
    const sleep = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(failure)
    const bucket = new TokenBucket({ tokensPerSecond: 1, capacity: 1, now: () => now, sleep })
    const immediate = new AbortController()
    const unused = bucket.take(immediate.signal)
    immediate.abort(new Error('cancel before admission'))
    await expect(unused).rejects.toBe(immediate.signal.reason)
    await bucket.take()
    const stop = new AbortController()
    const active = new AbortController()
    const first = bucket.take(stop.signal).catch((error) => error)
    const second = bucket.take(active.signal).catch((error) => error)
    await nextTurn()
    stop.abort(new Error('stopped'))
    await nextTurn()
    expect(await Promise.race([first, 'pending'])).toBe(stop.signal.reason)
    expect(await Promise.race([second, 'pending'])).toBe(failure)
    expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(active.signal, 'abort')).toHaveLength(0)
    late.reject(new Error('late failure'))
    const sync = new AbortController()
    sleep.mockImplementationOnce(() => {
      sync.abort(new Error('aborted by sleep'))
      return Promise.reject(failure)
    })
    const aborted = await bucket.take(sync.signal).catch((error) => error)
    expect(aborted).toBe(sync.signal.reason)
    await nextTurn()
    now = 1000
    await bucket.take(active.signal)
    expect(getEventListeners(active.signal, 'abort')).toHaveLength(0)
  })

  it('clears its own timer on abort without spending the next token', async () => {
    vi.useFakeTimers()
    try {
      const bucket = new TokenBucket({ tokensPerSecond: 1, capacity: 1 })
      await bucket.take()
      const stop = new AbortController()
      const waiting = bucket.take(stop.signal)
      await vi.advanceTimersByTimeAsync(500)
      expect(vi.getTimerCount()).toBe(1)
      stop.abort()
      await expect(waiting).rejects.toBe(stop.signal.reason)
      expect(vi.getTimerCount()).toBe(0)
      const next = bucket.take()
      await vi.advanceTimersByTimeAsync(500)
      await next
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects non-positive rates and capacities', () => {
    expect(() => new TokenBucket({ tokensPerSecond: 0, capacity: 1 })).toThrow(RangeError)
    expect(() => new TokenBucket({ tokensPerSecond: 1, capacity: 0 })).toThrow(RangeError)
  })
})
