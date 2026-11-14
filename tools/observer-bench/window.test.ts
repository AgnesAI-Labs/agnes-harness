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
  const fake = {
    owner: () => ({ pid: 42, startId: 'synthetic', beforeSpawnMs: 1, spawnSeenMs: 2, identitySeenMs: 3 }),
    drain: async () => {},
    closed: () => undefined,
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
    await controller.finish({ T0: 10, T1: 20 })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
