import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { executable } from './files.js'

type MacCatalogEntry = {
  name: string
  alternateName?: string
  path?: string
  publisher?: string
  bundle: string
  binding: string
  identity: string
  running: boolean
  strong: boolean
  pid?: number
}

export async function readCatalog(
  app: string,
  socket: string,
  method: 'findApps' | 'listApps',
  signal: AbortSignal,
  query?: string | null,
): Promise<MacCatalogEntry[]> {
  signal.throwIfAborted()
  const term = query ?? ''
  if (
    (method === 'listApps' ? term !== '' : query === undefined) ||
    (term !== '' && !term.trim()) ||
    Buffer.byteLength(term) > 4096
  )
    throw Error('INVALID_REQUEST')
  const task = promisify(execFile)(join(app, executable), ['--desktop-catalog', socket, method], {
    signal,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    env: {},
    encoding: 'utf8',
  })
  // Keep the search term out of process arguments. execFile reports early child exits.
  task.child.stdin?.on('error', () => {}).end(term)
  try {
    const { stdout } = await task
    signal.throwIfAborted()
    const rows: unknown = JSON.parse(stdout)
    if (!Array.isArray(rows) || rows.some((row) => typeof row?.running !== 'boolean'))
      throw Error('INVALID_CATALOG')
    // The method, never an empty search string, restricts discovery to processes.
    return method === 'listApps' ? rows.filter((row) => row.running) : rows
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && 'killed' in error && error.killed) throw Error('CATALOG_TIMEOUT')
    throw Error('CATALOG_UNAVAILABLE')
  }
}
