import { createHistogram } from 'node:perf_hooks'
import { expect, it } from 'vitest'
import { exportHistogram, quantileBounds } from './histogram.js'
import { qualifyControl } from './window.js'
import { clockEnvelope, normalizeCpu, rssEpoch } from './window-math.js'
import { WindowProtocol } from './window-protocol.js'

const nonce = 'a'.repeat(32)
const request = (seq: number, op: string, foregroundClosed?: boolean) => ({
  v: 1,
  nonce,
  windowId: nonce,
  seq,
  op,
  sentMs: seq,
  ...(foregroundClosed === undefined ? {} : { foregroundClosed }),
})
it('allows one window and refuses replay/second BEGIN without resetting a frozen population', () => {
  const p = new WindowProtocol(nonce, nonce)
  expect(p.apply(request(1, 'ping')).effect).toBe('ping')
  expect(p.apply(request(2, 'begin')).effect).toBe('begin')
  expect(p.apply(request(3, 'end')).effect).toBe('end')
  expect(p.apply(request(4, 'ping', true)).effect).toBe('ping')
  expect(p.apply(request(5, 'export', true)).effect).toBe('export')
  expect(p.snapshot()).toMatchObject({ phase: 'EXPORTED', realBegin: true, realEnd: true })
  expect(p.apply(request(6, 'begin'))).toMatchObject({ accepted: false, effect: 'none' })
  expect(p.snapshot().phase).toBe('REFUSED')
  const replay = new WindowProtocol(nonce, nonce)
  expect(replay.apply(request(1, 'begin'), true)).toMatchObject({
    accepted: true,
    effect: 'none',
    ack: false,
  })
  expect(replay.apply(request(2, 'end'), true)).toMatchObject({ ack: false })
  expect(replay.apply(request(3, 'export', true)).accepted).toBe(false)
})
it.each(['ping', 'begin', 'export'])(
  'refuses %s while ACTIVE and never ACKs duplicate/foreign/gapped commands',
  (op) => {
    const p = new WindowProtocol(nonce, nonce)
    p.apply(request(1, 'begin'))
    expect(p.apply(request(2, op, true))).toMatchObject({ accepted: false, ack: false })
    for (const bad of [
      request(1, 'begin'),
      request(3, 'end'),
      { ...request(2, 'end'), nonce: 'b'.repeat(32) },
      { ...request(2, 'end'), body: 'foreign' },
    ]) {
      const q = new WindowProtocol(nonce, nonce)
      q.apply(request(1, 'begin'))
      expect(q.apply(bad).accepted).toBe(false)
    }
  },
)
it('limits both calibration phases and requires foreground closure before post PING/export', () => {
  const p = new WindowProtocol(nonce, nonce)
  for (let i = 1; i <= 4; i++) expect(p.apply(request(i, 'ping')).accepted).toBe(true)
  expect(p.apply(request(5, 'ping')).accepted).toBe(false)
  const q = new WindowProtocol(nonce, nonce)
  q.apply(request(1, 'begin'))
  q.apply(request(2, 'end'))
  expect(q.apply(request(3, 'export')).accepted).toBe(false)
})
const point = (beforeMs: number, cpuUs: number, afterMs = beforeMs) => ({
  beforeMs,
  afterMs,
  cpuUs,
  rssBytes: 20,
  heapBytes: 10,
})
it('subtracts pre-window CPU and retains conservative inside/outer bounds without lifetime credit', () => {
  const result = normalizeCpu(
    {
      begin: { ...point(8, 100), sentMs: 7, receivedMs: 9 },
      end: { ...point(22, 180), sentMs: 21, receivedMs: 23 },
      points: [point(12, 120), point(18, 160)],
      offset: { lo: 0, hi: 0 },
    },
    { T0: 10, T1: 20 },
  )
  expect(result).toMatchObject({ lowerCpuUs: 40, upperCpuUs: 80, completeProductUpperCpuUs: null })
  expect(
    normalizeCpu(
      { points: [point(12, 20), point(18, 60)], offset: { lo: 0, hi: 0 }, closedMs: 19 },
      { T0: 10, T1: 20 },
    ),
  ).toMatchObject({ upperCpuUs: null, lowerCpuUs: 40 })
  expect(
    normalizeCpu(
      {
        end: { ...point(22, 50), sentMs: 21, receivedMs: 23 },
        beforeSpawnMs: 11,
        points: [point(15, 30)],
        offset: { lo: 0, hi: 0 },
      },
      { T0: 10, T1: 20 },
    ),
  ).toMatchObject({ lowerCpuUs: 30, upperCpuUs: 50 })
  expect(
    normalizeCpu(
      { end: { ...point(22, 50), sentMs: 21, receivedMs: 23 }, beforeSpawnMs: 10, points: [] },
      { T0: 10, T1: 20 },
    ).upperCpuUs,
  ).toBe(null)
})
it('refuses counter rollback and uses full clock/read uncertainty for sampled memory', () => {
  expect(normalizeCpu({ points: [point(12, 20), point(18, 10)] }, { T0: 10, T1: 20 }).status).toBe(
    'unverified',
  )
  expect(clockEnvelope(1, 3, 4, 7)).toEqual({ lo: -3, hi: 4 })
  const sources = [
    { generation: 'a', point: point(0, 0, 12), offset: { lo: 0, hi: 0 }, aliveFromMs: 0, aliveThroughMs: 20 },
    { generation: 'b', point: point(5, 0, 7), offset: { lo: 0, hi: 0 }, aliveFromMs: 0, aliveThroughMs: 20 },
  ]
  expect(rssEpoch(sources, ['a', 'b'], { startMs: 0, endMs: 20 })).toMatchObject({
    status: 'unverified',
    rssBytes: null,
  })
  expect(rssEpoch(sources.slice(1), ['b'], { startMs: 0, endMs: 20 })).toMatchObject({
    status: 'sampled-epoch',
    rssBytes: 20,
    heapBytes: 10,
    hullMs: 2,
  })
  expect(rssEpoch(sources.slice(1), ['a', 'b'], { startMs: 0, endMs: 20 }).status).toBe('unverified')
})
it('does not let low bracket margins qualify exact foreground p99', () => {
  const inside = createHistogram(),
    bracket = createHistogram()
  for (let i = 0; i < 100; i++) {
    inside.record(i < 98 ? 1000000 : 100000000)
    bracket.record(i < 98 ? 1000000 : 100000000)
  }
  for (let i = 0; i < 200; i++) bracket.record(1000000)
  expect(inside.percentileBigInt(99)).toBeGreaterThan(30000000n)
  const diagnostic = quantileBounds(exportHistogram(bracket, { frozen: true }))
  expect(diagnostic).toMatchObject({ status: 'bounded', upperNs: 2000000 })
})

it('requires controller seal and real boundaries even when source footers are valid', () => {
  expect(
    qualifyControl({ exported: true, controllerSealed: false, sourceSeals: true, boundaries: true, gaps: 0 }),
  ).toMatchObject({ status: 'unverified', exactForegroundP99: { value: null, status: 'unverified' } })
  expect(
    qualifyControl({ exported: true, controllerSealed: true, sourceSeals: true, boundaries: false, gaps: 0 })
      .status,
  ).toBe('unverified')
})

import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OwnedProcess } from './processes.js'
import { createWindowController } from './window.js'

it('records an admitted synthetic source without replacing the controller manifest identity', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'window-envelope-'))
  const controller = createWindowController({
    directory: root,
    nonce,
    readIdentity: async () => ({ state: 'alive', startId: 'synthetic' }),
  })
  let fixtureClosed = false
  const fake = {
    owner: () => ({ pid: 42, startId: 'synthetic', beforeSpawnMs: 1, spawnSeenMs: 2, identitySeenMs: 3 }),
    drain: async () => {},
    closed: () => (fixtureClosed ? { code: 0, signal: null, observedMs: 0 } : undefined),
  } as unknown as OwnedProcess
  try {
    const row = {
      pid: 42,
      generation: 'synthetic-source',
      kind: 'start',
      tick: 0,
      lostRecords: 0,
      ...point(1, 1),
      controlState: { nonce, windowId: nonce, phase: 'IDLE' },
    }
    fs.writeFileSync(join(root, `42-${nonce}.jsonl.pending`), `${JSON.stringify(row)}\n`, { mode: 0o600 })
    expect(await controller.admit(fake, 'fixture')).toBe('synthetic-source')
    expect(controller.request('begin')).toMatchObject({ op: 'begin' })
    const records = fs
      .readFileSync(join(root, 'window-manifest.jsonl.pending'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
    expect(records[1]).toMatchObject({
      pid: process.pid,
      sourcePid: 42,
      sourceGeneration: 'synthetic-source',
    })
  } finally {
    fixtureClosed = true
    await controller.finish({ T0: 10, T1: 20 })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

import { performance } from 'node:perf_hooks'
import { ProbeOutput } from './probe-output.js'
import type { Request } from './window-protocol.js'

/** Pure serialized-source fixture: no real child or performance workload. */
async function serializedWindow(root: string, count: number) {
  const controller = createWindowController({
    directory: root,
    nonce,
    readIdentity: async () => ({ state: 'alive', startId: 'synthetic' }),
  })
  const histogram = exportHistogram(createHistogram(), { frozen: true })
  const sources: Array<{ ack(request: Request): void; seal(): void }> = []
  for (let index = 0; index < count; index++) {
    const pid = 100 + index,
      generation = `synthetic-${index}`,
      writer = new ProbeOutput(join(root, `${pid}-${nonce}.jsonl`), pid, generation)
    let tick = 0,
      cpu = 0,
      closed = false,
      phase = 'IDLE'
    const base = (kind: string) => ({
      pid,
      generation,
      tick: tick++,
      kind,
      lostRecords: 0,
      ...point(performance.now(), cpu),
      controlState: { nonce, windowId: nonce, phase },
    })
    writer.write(base('start'))
    const fake = {
      owner: () =>
        closed
          ? undefined
          : { pid, startId: 'synthetic', beforeSpawnMs: 0, spawnSeenMs: 0, identitySeenMs: 0 },
      closed: () => (closed ? { code: 0, signal: null, observedMs: performance.now() } : undefined),
      drain: async () => {
        throw new Error('fixture never authorizes telemetry shutdown')
      },
    } as unknown as OwnedProcess
    expect(await controller.admit(fake, 'fixture')).toBe(generation)
    sources.push({
      ack(request: Request) {
        phase = request.op === 'begin' ? 'ACTIVE' : request.op === 'end' ? 'FROZEN' : 'EXPORTED'
        cpu += 10
        const ack = {
          v: 1,
          nonce,
          windowId: nonce,
          seq: request.seq,
          op: request.op,
          phase,
          realBegin: true,
          realEnd: request.op !== 'begin',
          ...point(performance.now(), cpu),
          ...(request.op === 'export'
            ? {
                histogram,
                population: 'begin-end-bracket',
                exactWindowP99: { status: 'unverified', value: null },
              }
            : {}),
        }
        const row = { ...base('sample'), controlAck: ack }
        expect(writer.write(row)).toBe(true)
      },
      seal() {
        cpu += 10
        expect(writer.finish(base('final'))).toBe(true)
        closed = true
      },
    })
  }
  const send = async (op: 'begin' | 'end' | 'export') => {
    const command = controller.request(op, op === 'export' ? { foregroundClosed: true } : {})
    if (!command) throw new Error('fixture command refused')
    for (const source of sources) source.ack(command)
    // Complete cycles leave every reader caught up without depending on a private cursor.
    for (let i = 0; i < count; i++) await controller.collect()
    return command
  }
  const begin = await send('begin'),
    T0 = performance.now(),
    T1 = performance.now(),
    end = await send('end')
  await send('export')
  return { controller, sources, begin, end, cuts: { T0, T1 } }
}
it.each(['valid-no-inner', 'before-begin-ack', 'after-end-send', 'negative-T0'])(
  'binds actual required boundary ACKs to supplied cuts: %s',
  async (scenario) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'window-cuts-'))
    try {
      const fixture = await serializedWindow(root, 1)
      fixture.sources[0]?.seal()
      const cuts = { ...fixture.cuts }
      if (scenario === 'before-begin-ack') cuts.T0 = fixture.begin.sentMs - 1
      if (scenario === 'after-end-send') cuts.T1 = fixture.end.sentMs + 1000
      if (scenario === 'negative-T0') cuts.T0 = -1
      const result = (await fixture.controller.finish(cuts)) as {
        status: string
        gaps: string[]
        sources: Array<{ cpu: { gaps: string[] } }>
      }
      expect(result.status).toBe(scenario === 'valid-no-inner' ? 'complete-direct-control' : 'unverified')
      if (scenario === 'valid-no-inner')
        expect(result.sources[0]?.cpu.gaps).toContain('no-proved-inner-samples')
      else
        expect(result.gaps).toContain(
          scenario === 'negative-T0' ? 'invalid-cuts' : 'foreground-cuts-not-bracketed',
        )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)
it('finishes all 17 drained sources when the first caught-up batch has no progress', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'window-sweep-'))
  try {
    const fixture = await serializedWindow(root, 17)
    for (const source of fixture.sources.slice(0, 16)) source.seal()
    for (let i = 0; i < 17; i++) await fixture.controller.collect()
    fixture.sources[16]?.seal()
    const result = (await fixture.controller.finish(fixture.cuts)) as {
      status: string
      sources: Array<{ sealed: boolean }>
    }
    expect(result.sources).toHaveLength(17)
    expect(result.sources.every((source) => source.sealed)).toBe(true)
    expect(result.status).toBe('complete-direct-control')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
