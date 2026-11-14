import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ProbeOutput } from './probe-output.js'

const row = (kind: 'start' | 'sample' | 'final', tick: number) => ({
  pid: 42,
  generation: 'owned',
  kind,
  tick,
  lostRecords: 0,
})
it('publishes one private complete artifact despite actual short writes', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'probe-output-'))
  const path = join(root, 'probe.jsonl')
  try {
    const output = new ProbeOutput(path, 42, 'owned', {
      ...fs,
      writeSync(fd, bytes, offset, length) {
        return fs.writeSync(fd, bytes, offset, Math.min(length, 3))
      },
    })
    expect(output.write(row('start', 0))).toBe(true)
    expect(output.finish(row('final', 1))).toBe(true)
    expect(output.finish(row('final', 1))).toBe(true)
    const records = fs
      .readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
    expect(records).toEqual([
      row('start', 0),
      row('final', 1),
      {
        pid: 42,
        generation: 'owned',
        kind: 'footer',
        tick: 2,
        lostRecords: 0,
        records: 2,
        coverage: 'measured',
        scope: 'last Node probe observation only',
      },
    ])
    if (process.getuid) expect(fs.statSync(path).mode & 0o777).toBe(0o600)
    expect(fs.existsSync(`${path}.pending`)).toBe(false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
it.each([
  'zero',
  'partial-error',
  'close',
  'rename',
  'oversize',
  'utf8',
  'sequence',
  'generation',
  'loss',
  'records',
  'bytes',
  'identity',
  'reused-descriptor',
  'unknown-descriptor',
])('keeps %s output unpublished and coverage unverified', (failure) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'probe-output-error-'))
  const path = join(root, 'probe.jsonl')
  let openFd: number | undefined
  let partial = false
  let unknownDescriptor = false
  try {
    const output = new ProbeOutput(
      path,
      42,
      'owned',
      {
        ...fs,
        openSync(...args) {
          openFd = fs.openSync(...args)
          return openFd
        },
        fstatSync(fd) {
          if (unknownDescriptor) throw new Error('controlled identity unavailable')
          return fs.fstatSync(fd)
        },
        writeSync(fd, bytes, offset, length) {
          if (failure === 'zero') return 0
          if (failure === 'partial-error') {
            if (partial) throw new Error('controlled I/O failure')
            partial = true
            return fs.writeSync(fd, bytes, offset, 2)
          }
          return fs.writeSync(fd, bytes, offset, length)
        },
        renameSync(from, to) {
          if (failure === 'rename') throw new Error('controlled publication failure')
          fs.renameSync(from, to)
        },
        closeSync(fd) {
          if (failure === 'close') throw new Error('controlled close failure')
          fs.closeSync(fd)
          openFd = undefined
        },
      },
      {
        maxRecordBytes: 512,
        maxRecords: failure === 'records' ? 2 : 8,
        maxBytes: failure === 'bytes' ? 600 : 4096,
      },
    )
    const admittedFd = openFd as number
    if (failure === 'reused-descriptor') {
      fs.closeSync(admittedFd)
      openFd = fs.openSync(join(root, 'product'), 'wx', 0o600)
      expect(openFd).toBe(admittedFd)
    }
    const retainedFd = openFd as number
    unknownDescriptor = failure === 'unknown-descriptor'
    if (failure === 'identity') {
      fs.renameSync(`${path}.pending`, join(root, 'original'))
      fs.writeFileSync(`${path}.pending`, 'foreign')
    }
    output.write({
      ...row('start', failure === 'sequence' ? 1 : 0),
      generation: failure === 'generation' ? 'foreign' : 'owned',
      lostRecords: failure === 'loss' ? 1 : 0,
      ...(failure === 'oversize' ? { body: 'x'.repeat(513) } : {}),
      ...(failure === 'utf8' ? { body: '😀'.repeat(200) } : {}),
    })
    expect(output.finish(row('final', 1))).toBe(false)
    expect(output.coverage()).toMatchObject({ status: 'unverified' })
    expect(fs.existsSync(path)).toBe(false)
    if (failure === 'partial-error') expect(fs.readFileSync(`${path}.pending`, 'utf8')).toBe('{"')
    if (failure === 'identity') {
      expect(fs.readFileSync(`${path}.pending`, 'utf8')).toBe('foreign')
      expect(() => fs.fstatSync(admittedFd)).toThrow(expect.objectContaining({ code: 'EBADF' }))
    }
    if (failure === 'reused-descriptor' || failure === 'unknown-descriptor') {
      expect(fs.writeSync(retainedFd, 'retained')).toBe(8)
      expect(fs.fstatSync(retainedFd).size).toBeGreaterThanOrEqual(8)
    }
  } finally {
    if (openFd !== undefined) fs.closeSync(openFd)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it.each(['unknown', 'reused'])(
  'relinquishes an admitted number when constructor descriptor is %s',
  (failure) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'probe-admission-unknown-'))
    let fd: number | undefined
    let admittedFd: number | undefined
    let replaced = false
    try {
      expect(
        () =>
          new ProbeOutput(join(root, 'probe.jsonl'), 42, 'owned', {
            ...fs,
            openSync(...args) {
              fd = fs.openSync(...args)
              admittedFd = fd
              return fd
            },
            fstatSync(current) {
              if (failure === 'unknown') throw new Error('controlled identity unavailable')
              if (!replaced) {
                fs.closeSync(current)
                fd = fs.openSync(join(root, 'product'), 'wx', 0o600)
                replaced = true
              }
              return fs.fstatSync(current)
            },
          }),
      ).toThrow()
      if (failure === 'reused') expect(fd).toBe(admittedFd)
      expect(fs.writeSync(fd as number, 'retained')).toBe(8)
      expect(fs.fstatSync(fd as number).size).toBe(8)
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          /* A failing assertion may have already demonstrated that this descriptor was closed. */
        }
      }
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)
