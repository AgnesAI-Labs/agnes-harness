import { open } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { createPlatform } from './platform.js'

/**
 * Makes this connection's WAL checkpoints reach the storage medium. SQLite keeps a WAL database
 * uncorrupted across a power loss, losing only the newest commits, only if the checkpoint's sync is
 * durable. On darwin a plain fsync leaves the writes in the drive's cache and only F_FULLFSYNC
 * flushes them. Commits themselves stay unsynced by design, so `fullfsync` is deliberately not set.
 * Per connection: call it on every read-write connection that may checkpoint a durable database.
 */
export function syncCheckpointsToMedium(
  db: Pick<DatabaseSync, 'exec'>,
  os: 'darwin' | 'linux' | 'win32' = createPlatform().os,
): void {
  if (os === 'darwin') db.exec('PRAGMA checkpoint_fullfsync = ON')
}

/**
 * Makes every transaction this process already committed to a WAL database reach the medium,
 * without blocking the event loop: the sync runs on the libuv threadpool (F_FULLFSYNC on darwin,
 * as SQLite's `fullfsync` would; fsync on Linux; FlushFileBuffers on Windows). A committed frame is
 * either still in the WAL, which this syncs, or a checkpoint already copied it, and a checkpoint
 * syncs the WAL before copying and the database after (to the medium, see above). Without a WAL
 * file every connection has closed after checkpointing, and the database file itself is synced.
 */
export async function syncCommittedWal(file: string): Promise<void> {
  for (const path of [`${file}-wal`, file]) {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      // Writable only because Windows requires it to flush; nothing is written through it.
      handle = await open(path, 'r+')
    } catch (error) {
      if (path !== file && (error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    return
  }
}
