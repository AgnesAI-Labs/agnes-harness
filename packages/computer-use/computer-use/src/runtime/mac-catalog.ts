import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { CatalogEntry } from './catalog.js'
import { executable } from './mac-files.js'

export async function readCatalog(
  app: string,
  socket: string,
  method: 'findApps' | 'listApps',
  signal: AbortSignal,
  query?: string,
): Promise<CatalogEntry[]> {
  if (query && Buffer.byteLength(query) > 4096) throw Error('INVALID_REQUEST')
  const task = promisify(execFile)(join(app, executable), ['--desktop-catalog', socket, method], {
    signal,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    env: {},
    encoding: 'utf8',
  })
  // Keep the search term out of process arguments. execFile reports early child exits.
  task.child.stdin?.on('error', () => {}).end(query ?? '')
  try {
    const { stdout } = await task
    signal.throwIfAborted()
    const rows: unknown = JSON.parse(stdout)
    if (!Array.isArray(rows)) throw Error('INVALID_CATALOG')
    return rows
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && 'killed' in error && error.killed) throw Error('CATALOG_TIMEOUT')
    throw Error('CATALOG_UNAVAILABLE')
  }
}
