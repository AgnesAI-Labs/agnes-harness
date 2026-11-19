import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PrivateTail } from './private-stream.js'
import { ProbeOutput } from './probe-output.js'

const start = { pid: 42, generation: 'g', tick: 0, kind: 'start', lostRecords: 0 }
it('reads complete private LF frames once, retains partial evidence and requires actual publication', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'control-tail-')),
    path = join(root, 'p.jsonl')
  try {
    fs.writeFileSync(`${path}.pending`, `${JSON.stringify(start)}\n{"pid":42`, { mode: 0o600 })
    const tail = new PrivateTail({ path, maxBytes: 81920, maxRecordBytes: 4096 })
    const rows: unknown[] = [],
      buffer = Buffer.alloc(65536)
    expect(
      tail.scan(buffer, (r) => {
        rows.push(r)
      }).status,
    ).toBe('ok')
    expect(rows).toEqual([start])
    expect(tail.sealed()).toBe(false)
    fs.appendFileSync(
      `${path}.pending`,
      ',"generation":"g","tick":1,"kind":"final","lostRecords":0}\n' +
        JSON.stringify({ ...start, tick: 2, kind: 'footer', records: 2, coverage: 'measured' }) +
        '\n',
    )
    tail.scan(buffer, (r) => {
      rows.push(r)
    })
    expect(rows).toHaveLength(3)
    expect(tail.sealed()).toBe(false)
    fs.renameSync(`${path}.pending`, path)
    expect(tail.sealed()).toBe(true)
    tail.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
it('refuses descriptor replacement without closing a reused product FD', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'control-fd-')),
    path = join(root, 'p.jsonl')
  let fd: number | undefined
  try {
    fs.writeFileSync(`${path}.pending`, `${JSON.stringify(start)}\n`, { mode: 0o600 })
    const tail = new PrivateTail(
      { path, maxBytes: 81920, maxRecordBytes: 4096 },
      {
        ...fs,
        openSync(...args) {
          fd = fs.openSync(...args)
          return fd
        },
      },
    )
    tail.scan(Buffer.alloc(65536), () => {})
    const old = fd as number
    fs.closeSync(old)
    fd = fs.openSync(join(root, 'product'), 'wx', 0o600)
    expect(fd).toBe(old)
    expect(tail.scan(Buffer.alloc(65536), () => {}).status).toBe('unverified')
    tail.close()
    expect(fs.writeSync(fd, 'retained')).toBe(8)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
it('rejects trailing/oversized/wrong generation records rather than treating them as zero loss', () => {
  for (const bad of [
    { ...start, tick: 1 },
    { ...start, body: 'x'.repeat(4096) },
  ]) {
    const root = fs.mkdtempSync(join(tmpdir(), 'control-invalid-')),
      path = join(root, 'p.jsonl')
    try {
      fs.writeFileSync(`${path}.pending`, `${JSON.stringify(bad)}\n`, { mode: 0o600 })
      const tail = new PrivateTail({ path, maxBytes: 81920, maxRecordBytes: 4096 })
      expect(tail.scan(Buffer.alloc(65536), () => {}).status).toBe('unverified')
      tail.close()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})
it('observes a normal ProbeOutput seal without trusting a pending footer alone', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'control-seal-')),
    path = join(root, 'p.jsonl')
  try {
    const output = new ProbeOutput(path, 42, 'g')
    output.write(start)
    const tail = new PrivateTail({ path, maxBytes: 81920, maxRecordBytes: 4096 })
    tail.scan(Buffer.alloc(65536), () => {})
    expect(tail.sealed()).toBe(false)
    output.finish({ ...start, kind: 'final', tick: 1 })
    tail.scan(Buffer.alloc(65536), () => {})
    expect(tail.sealed()).toBe(true)
    tail.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

import { createHistogram } from 'node:perf_hooks'
import { attachControl } from './probe-control.js'

const nonce = 'a'.repeat(32)
it('applies actual boundaries once and exports only the frozen bracket diagnostic', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'control-source-')),
    path = join(root, 'control.jsonl'),
    h = createHistogram()
  const writer = new ProbeOutput(path, 42, 'control', undefined, {
    maxRecordBytes: 4096,
    maxRecords: 19,
    maxBytes: 81920,
  })
  let tick = 0
  const put = (seq: number, op: string, foregroundClosed?: boolean) =>
    writer.write({
      pid: 42,
      generation: 'control',
      kind: 'sample',
      tick: tick++,
      lostRecords: 0,
      command: {
        v: 1,
        nonce,
        windowId: nonce,
        seq,
        op,
        sentMs: seq,
        ...(foregroundClosed === undefined ? {} : { foregroundClosed }),
      },
    } as Parameters<typeof writer.write>[0])
  try {
    writer.write({
      pid: 42,
      generation: 'control',
      kind: 'start',
      tick: tick++,
      lostRecords: 0,
      controlHeader: { nonce, windowId: nonce },
    } as Parameters<typeof writer.write>[0])
    const stat = fs.statSync(`${path}.pending`),
      acks: Record<string, unknown>[] = []
    const original = Object.assign(h, {
      disable() {
        return true
      },
    })
    const control = attachControl({
      path,
      nonce,
      windowId: nonce,
      expected: { dev: String(stat.dev), ino: String(stat.ino) },
      originalHistogram: original,
      snapshot: () => ({ beforeMs: 1, afterMs: 2, cpuUs: 1, rssBytes: 2, heapBytes: 1 }),
      emit: (ack) => {
        acks.push(ack)
        return true
      },
    })
    h.record(100)
    expect(put(1, 'begin')).toBe(true)
    control.tick()
    expect(h.count).toBe(0)
    h.record(5000000)
    put(2, 'end')
    control.tick()
    const count = h.count
    put(3, 'export', true)
    control.tick()
    expect(acks.map((a) => a.op)).toEqual(['begin', 'end', 'export'])
    expect(acks[2]).toMatchObject({
      population: 'begin-end-bracket',
      exactWindowP99: { status: 'unverified', value: null },
      histogram: { status: 'complete' },
    })
    put(4, 'begin')
    control.tick()
    expect(control.state().phase).toBe('REFUSED')
    expect(h.count).toBe(count)
    control.dispose()
  } finally {
    writer.finish({ pid: 42, generation: 'control', kind: 'final', tick: tick++, lostRecords: 0 })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
it('replay reconstructs phase without old ACKs or reset and Boolean recording failure refuses', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'control-replay-')),
    path = join(root, 'c.jsonl'),
    writer = new ProbeOutput(path, 42, 'control')
  try {
    writer.write({ ...start, generation: 'control', controlHeader: { nonce, windowId: nonce } } as Parameters<
      typeof writer.write
    >[0])
    writer.write({
      ...start,
      generation: 'control',
      tick: 1,
      kind: 'sample',
      command: { v: 1, nonce, windowId: nonce, seq: 1, op: 'begin', sentMs: 1 },
    } as Parameters<typeof writer.write>[0])
    const h = Object.assign(createHistogram(), {
      disable() {
        return true
      },
    })
    h.record(5)
    let acks = 0
    const c = attachControl({
      path,
      nonce,
      windowId: nonce,
      originalHistogram: h,
      snapshot: () => ({ beforeMs: 1, afterMs: 2, cpuUs: 1, rssBytes: 2, heapBytes: 1 }),
      emit: () => {
        acks++
        return false
      },
    })
    expect(c.state()).toMatchObject({ phase: 'ACTIVE', realBegin: false })
    expect(h.count).toBe(1)
    expect(acks).toBe(0)
    writer.write({
      ...start,
      generation: 'control',
      tick: 2,
      kind: 'sample',
      command: { v: 1, nonce, windowId: nonce, seq: 2, op: 'end', sentMs: 2 },
    } as Parameters<typeof writer.write>[0])
    c.tick()
    expect(c.state().phase).toBe('REFUSED')
    c.dispose()
  } finally {
    writer.finish({ ...start, generation: 'control', kind: 'final', tick: 3 })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// PrivateTail admits a file by POSIX owner and mode bits. Windows has neither (no getuid), so a
// 0644 file is not a distinct case there.
const readerFailures = ['read', 'path-change', 'wrong-inode', 'unsafe-file', 'bad-options'].filter(
  (failure) => failure !== 'unsafe-file' || process.platform !== 'win32',
)
it.each(readerFailures)(
  'invalidates private reader evidence for %s and closes only its original descriptor',
  (failure) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'control-failure-')),
      path = join(root, 'p.jsonl')
    let opened: number | undefined
    try {
      fs.writeFileSync(`${path}.pending`, `${JSON.stringify(start)}\n`, {
        mode: failure === 'unsafe-file' ? 0o644 : 0o600,
      })
      const io = {
        ...fs,
        openSync(...args: Parameters<typeof fs.openSync>) {
          opened = fs.openSync(...args)
          return opened
        },
        readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
          if (failure === 'read') throw new Error('controlled secret error')
          return fs.readSync(fd, buffer, offset, length, position)
        },
      }
      const tail = new PrivateTail(
        {
          path,
          maxBytes: failure === 'bad-options' ? Infinity : 81920,
          maxRecordBytes: 4096,
          ...(failure === 'wrong-inode' ? { expected: { dev: '0', ino: '0' } } : {}),
        },
        io,
      )
      if (failure === 'path-change') {
        expect(tail.scan(Buffer.alloc(65536), () => {}).status).toBe('ok')
        fs.renameSync(`${path}.pending`, join(root, 'old'))
        fs.writeFileSync(`${path}.pending`, `${JSON.stringify(start)}\n`, { mode: 0o600 })
      }
      const result = tail.scan(Buffer.alloc(65536), () => {})
      expect(result.status).toBe('unverified')
      expect(JSON.stringify(result)).not.toContain('secret')
      tail.close()
      if (opened !== undefined) expect(() => fs.fstatSync(opened as number)).toThrow()
      expect(tail.sealed()).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)
