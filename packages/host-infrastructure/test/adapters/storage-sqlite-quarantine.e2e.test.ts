import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { assertCaptureComplete, ownerConnections } from '../../src/adapters/sqlite-guard.js'

it('seals an uncaptured database for existing handles and future processes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-quarantine-'))
  // On Windows, keep file + SQLite sidecars (-wal/-shm/-journal) under MAX_PATH (260) while
  // ensuring file + '.fault-XXXXXX' exceeds MAX_PATH so evidence capture fails and seals the store.
  const nameLen = process.platform === 'win32' ? Math.max(1, 250 - dir.length - 1) : 245
  const file = join(dir, 'a'.repeat(nameLen))
  const a = ownerConnections(),
    b = ownerConnections()
  const db = a.open(file, (db) => db.exec('CREATE TABLE items(v)'))
  const held = b.open(file, () => {})
  try {
    // The evidence directory would exceed NAME_MAX. The quarantine marker has a bounded filename.
    a.retire(file, db, { errcode: 11 })
    await expect
      .poll(() => {
        try {
          assertCaptureComplete(file)
          return ''
        } catch (e) {
          return String(e)
        }
      })
      .toContain('offline recovery')
    expect(db.isOpen).toBe(false)
    expect(() => b.use(file, held, (c) => c.exec('INSERT INTO items VALUES(1)'))).toThrow('offline recovery')
    const module = new URL('../../src/adapters/sqlite-guard.ts', import.meta.url).href
    const probe = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        'const {ownerConnections}=await import(process.argv[1]);ownerConnections().open(process.argv[2],db=>db.exec("INSERT INTO items VALUES(2)"))',
        module,
        file,
      ],
      { encoding: 'utf8' },
    )
    expect(probe.status).toBe(1)
    expect(probe.stderr).toContain('offline recovery')
  } finally {
    await b.close()
    await a.close()
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
