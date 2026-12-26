import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { directory, present, requireSafe } from './files.js'

export function supportDirectory(home: string, create: boolean, ...parts: string[]) {
  directory(home)
  let dir = home
  for (const part of ['Library', 'Application Support', ...parts]) {
    dir = join(dir, part)
    if (!present(dir)) {
      if (!create) return
      mkdirSync(dir, { mode: 0o700, recursive: true })
    }
    directory(dir)
  }
  return dir
}

export function management(home: string, create: boolean) {
  const dir = supportDirectory(home, create, 'AGH Computer Use')
  if (!dir) return
  requireSafe((directory(dir).mode & 0o077n) === 0n)
  return dir
}

// Shared read leases keep the verified app in place throughout a session.
// Mutations fail immediately if any CLI is using it. No user prompt under
// an exclusive lock, no payload, permission or session data in the lock file.
export function acquire(home: string, exclusive: boolean) {
  const dir = management(home, true)
  requireSafe(dir)
  const path = join(dir, 'installation.lock')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (file) requireSafe(file.isFile() && file.uid === process.getuid?.() && file.nlink === 1)
  const db = new DatabaseSync(path)
  try {
    try {
      requireSafe(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode === 'delete')
      db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT count(*) FROM sqlite_schema')
    } catch {
      throw new Error('HELPER_RUNNING')
    }
    return () => db.close()
  } catch (error) {
    db.close()
    throw error
  }
}
