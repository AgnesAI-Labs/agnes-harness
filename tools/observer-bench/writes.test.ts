import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { installWriteProbe } from './writes.js'

it('counts successful sync append, rewrite, partial writes and copies without changing errors; native SQLite remains uncovered', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'observer-writes-'))
  const probe = installWriteProbe(root)
  try {
    const a = join(root, 'a'),
      b = join(root, 'b')
    fs.writeFileSync(a, 'abcd')
    fs.appendFileSync(a, 'ef')
    fs.writeFileSync(a, 'xy')
    const fd = fs.openSync(a, 'a')
    expect(fs.writeSync(fd, Buffer.from('zzzz'), 0, 2)).toBe(2)
    expect(() => fs.writeSync(fd, Buffer.from('z'), 2, 1)).toThrow()
    fs.closeSync(fd)
    fs.copyFileSync(a, b)
    fs.renameSync(b, join(root, 'c'))
    expect(fs.readFileSync(a, 'utf8')).toBe('xyzz')
    expect(probe.snapshot()).toMatchObject({
      logicalBytes: 14,
      copies: 1,
      renames: 1,
      errors: 1,
      status: 'unverified',
    })
    const before = probe.snapshot().logicalBytes
    const db = new DatabaseSync(join(root, 'native.db'))
    db.exec('CREATE TABLE t(v); INSERT INTO t VALUES (42)')
    db.close()
    expect(fs.statSync(join(root, 'native.db')).size).toBeGreaterThan(0)
    expect(probe.snapshot().logicalBytes).toBe(before)
    expect(probe.snapshot().gaps).toContain(
      'native SQLite/VFS, mmap and filesystem metadata writes not observed',
    )
    const descriptors = Array.from({ length: 65 }, () => fs.openSync(a, 'r'))
    try {
      expect(probe.snapshot()).toMatchObject({
        trackedDescriptors: 64,
        droppedDescriptors: 1,
        status: 'unverified',
      })
    } finally {
      for (const descriptor of descriptors) fs.closeSync(descriptor)
    }
  } finally {
    probe.restore()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
