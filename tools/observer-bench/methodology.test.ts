import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  aggregateSamples,
  backgroundUpperBound,
  metric,
  probeCoverage,
  RawRecords,
  TurnClock,
} from './methodology.js'

describe('measurement evidence', () => {
  it('times first nonempty public main text and validates the prompted terminal sequence', () => {
    const clock = new TurnClock('s', 20)
    clock.start(100)
    clock.preview({ sessionId: 's', lane: 'main', stream: 'thinking', delta: 'secret' }, 101)
    clock.preview({ sessionId: 's', lane: 'child', stream: 'text', delta: 'child' }, 102)
    clock.preview({ sessionId: 'other', lane: 'main', stream: 'text', delta: 'other' }, 103)
    clock.preview({ sessionId: 's', lane: 'main', stream: 'text', delta: '' }, 104)
    clock.event({ seq: 21, lane: 'main', type: 'turn/start', data: { turn: 7 } })
    clock.preview({ sessionId: 's', lane: 'main', stream: 'text', delta: 'answer' }, 125)
    clock.preview({ sessionId: 's', lane: 'main', stream: 'text', delta: 'later' }, 126)
    clock.event({ seq: 24, lane: 'child', type: 'turn/end', data: { reason: 'completed' } })
    expect(() => clock.finish({ lastSeq: 24, reason: 'completed' }, 180)).toThrow(/terminal/)
    clock.event({ seq: 25, lane: 'main', type: 'turn/end', data: { reason: 'completed' } })
    expect(() => clock.finish({ lastSeq: 26, reason: 'completed' }, 180)).toThrow(/sequence/)
    expect(clock.finish({ lastSeq: 25, reason: 'completed' }, 180)).toEqual({
      ttftMs: 25,
      turnMs: 80,
      turn: 7,
      lastSeq: 25,
    })
  })

  it('does not convert absent or incomplete evidence into a measured zero or a passed gate', () => {
    expect(metric('writes', 'bytes', null, ['native SQLite writes unavailable'])).toMatchObject({
      status: 'unverified',
      value: null,
    })
    expect(metric('writes', 'bytes', 100, ['native SQLite writes unavailable'])).toMatchObject({
      status: 'unverified',
      value: 100,
    })
    expect(backgroundUpperBound(150, 1000)).toMatchObject({ status: 'pass', value: 0.15 })
    expect(backgroundUpperBound(210, 1000)).toMatchObject({ status: 'unverified', value: 0.21 })
  })

  it('sums concurrent tree samples and preserves CPU from exited generations without dividing by cores', () => {
    const report = aggregateSamples(
      [
        { tick: 0, generation: 'a', cpuUs: 1000, rssBytes: 20, heapBytes: 10 },
        { tick: 0, generation: 'b', cpuUs: 3000, rssBytes: 30, heapBytes: 15 },
        { tick: 1, generation: 'a', cpuUs: 5000, rssBytes: 40, heapBytes: 20 },
        { tick: 2, generation: 'c', cpuUs: 2000, rssBytes: 10, heapBytes: 5 },
      ],
      2,
    )
    expect(report).toEqual({ cpuMsPerTurn: 5, peakTreeRssBytes: 50, peakTreeHeapBytes: 25, generations: 3 })
    expect(() =>
      aggregateSamples(
        [
          { tick: 2, generation: 'a', cpuUs: 2, rssBytes: 1, heapBytes: 1 },
          { tick: 1, generation: 'a', cpuUs: 3, rssBytes: 1, heapBytes: 1 },
        ],
        1,
      ),
    ).toThrow(/cadence|order/)
    expect(() =>
      aggregateSamples(
        Array.from({ length: 2049 }, (_, n) => ({
          tick: n,
          generation: String(n),
          cpuUs: 1,
          rssBytes: 1,
          heapBytes: 1,
        })),
        1,
      ),
    ).toThrow(/generation.*bound/)
  })

  it('requires owned final process evidence and refuses lost or foreign probe records', () => {
    expect(probeCoverage([], 4)).toMatchObject({ status: 'unverified', finalGenerations: 0 })
    expect(probeCoverage([{ pid: 4, kind: 'final', lostRecords: 1 }], 4)).toMatchObject({
      status: 'unverified',
      lostRecords: 1,
    })
    expect(probeCoverage([{ pid: 5, kind: 'final', lostRecords: 0 }], 4)).toMatchObject({
      status: 'unverified',
    })
    const rows = ['start', 'sample', 'final', 'footer'].map((kind, tick) => ({
      pid: 4,
      generation: 'owned',
      kind,
      tick,
      lostRecords: 0,
      ...(kind === 'footer' ? { coverage: 'measured', records: 3 } : {}),
    }))
    expect(probeCoverage(rows, 4)).toMatchObject({ status: 'unverified' })
    expect(probeCoverage(rows, 4, true)).toMatchObject({
      status: 'measured',
      finalGenerations: 1,
      lostRecords: 0,
    })
    for (const invalid of [
      rows.slice(0, -1),
      rows.slice(1),
      [...rows, ...rows.slice(3)],
      rows.map((r, n) => (n === 1 ? { ...r, generation: 'foreign' } : r)),
      rows.map((r, n) => (n === 1 ? { ...r, tick: 5 } : r)),
      rows.map((r, n) => (n === 1 ? { ...r, lostRecords: 1 } : r)),
      rows.map((r, n) => (n === 3 ? { ...r, coverage: 'unverified' } : r)),
      rows.map((r, n) => (n === 3 ? { ...r, records: 2 } : r)),
    ])
      expect(probeCoverage(invalid, 4, true)).toMatchObject({ status: 'unverified' })
  })

  it('streams bounded records with backpressure, and refuses oversized or concurrent loss', async () => {
    const stream = new PassThrough({ highWaterMark: 8 })
    const raw = new RawRecords(stream, 64)
    const pending = raw.write({ n: 1 })
    expect(await stream[Symbol.asyncIterator]().next()).toMatchObject({ value: Buffer.from('{"n":1}\n') })
    await pending
    await expect(raw.write({ text: 'x'.repeat(65) })).rejects.toThrow(/record.*bound/)
    let release!: () => void
    const stalled = new RawRecords(
      new Writable({
        write(_chunk, _encoding, callback) {
          release = () => callback()
        },
      }),
      64,
    )
    const first = stalled.write({ n: 1 })
    await expect(stalled.write({ n: 2 })).rejects.toThrow(/lost|pending/)
    release()
    await first
    expect(stalled.coverage()).toMatchObject({ status: 'unverified', lostRecords: 1 })
    stream.destroy()
  })
})
