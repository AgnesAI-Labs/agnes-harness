import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { executable } from './mac-files.js'

type Record = {
  name: string
  alternateName?: string
  publisher?: string
  bundle: string
  binding: string
  identity: string
  running: boolean
  strong: boolean
}

export type Candidate = Record & { app: string; expires: number }

// Each owner gets its own namespace. A candidate is never an application grant.
export function applicationCatalog(now = () => performance.now()) {
  const refs = new Map<string, Candidate>()
  const bindings = new Map<string, string>()
  function purge(app: string) {
    const old = refs.get(app)
    if (old) bindings.delete(old.binding)
    refs.delete(app)
  }
  function resolve(app: string) {
    const row = refs.get(app)
    if (row && row.expires <= now()) {
      purge(app)
      return
    }
    return row
  }
  function discover<T>(
    rows: readonly Record[],
    query: string | undefined,
    entry: (row: Record, id: string) => T,
  ): T[] {
    const needle = query?.trim().toLowerCase()
    const matches: { row: Record; rank: number }[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      if (
        typeof row.running !== 'boolean' ||
        typeof row.strong !== 'boolean' ||
        (!row.running && !row.strong) ||
        !/^[a-f0-9]{64}$/.test(row.binding) ||
        !/^[a-f0-9]{64}$/.test(row.identity) ||
        seen.has(row.binding) ||
        typeof row.bundle !== 'string' ||
        !row.bundle ||
        typeof row.name !== 'string' ||
        !row.name
      )
        throw Error('INVALID_CATALOG')
      seen.add(row.binding)
      if (!needle && !row.running) continue
      const labels = [row.name, row.bundle, row.alternateName].flatMap((s) => (s ? [s.toLowerCase()] : []))
      if (needle && !labels.some((s) => s.includes(needle))) continue
      matches.push({ row, rank: needle && !labels.includes(needle) ? 1 : 0 })
    }
    if (matches.length > (needle ? 20 : 4096)) throw Error('AMBIGUOUS_APP')
    matches.sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(b.row.running) - Number(a.row.running) ||
        a.row.name.localeCompare(b.row.name) ||
        a.row.bundle.localeCompare(b.row.bundle) ||
        a.row.binding.localeCompare(b.row.binding),
    )
    const expires = now() + 120000
    const apps = matches.map(({ row }) => {
      const previous = bindings.get(row.binding)
      const app = previous && resolve(previous) ? previous : randomUUID()
      refs.delete(app)
      refs.set(app, { ...row, app, expires })
      bindings.set(row.binding, app)
      return entry(row, app)
    })
    while (refs.size > 4096) purge(refs.keys().next().value!)
    return apps
  }
  function apps(rows: readonly Record[], query: string | null) {
    return discover(rows, query ?? undefined, (row, id) => ({
      id,
      displayName: row.name,
      identity: row.strong ? row.bundle : null,
      isRunning: row.running,
    }))
  }
  return { resolve, apps }
}

export async function readCatalog(
  app: string,
  socket: string,
  method: 'findApps' | 'listApps',
  signal: AbortSignal,
  query?: string,
): Promise<Record[]> {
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
