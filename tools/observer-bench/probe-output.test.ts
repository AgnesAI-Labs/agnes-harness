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
])('keeps %s output unpublished and coverage unverified', (failure) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'probe-output-error-'))
  const path = join(root, 'probe.jsonl')
  let openFd: number | undefined
  let partial = false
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
    if (failure === 'identity') expect(fs.readFileSync(`${path}.pending`, 'utf8')).toBe('foreign')
  } finally {
    if (openFd !== undefined) fs.closeSync(openFd)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
