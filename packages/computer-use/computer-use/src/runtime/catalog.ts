import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { MethodError } from '@agnes/cua'

// Keep the discovery diagnostic while giving the runtime its existing
// ambiguity disposition. An untyped error becomes a generic outage.
class AmbiguousApp extends MethodError {
  constructor() {
    super('AMBIGUOUS')
    this.message = 'AMBIGUOUS_APP'
  }
}

export type CatalogEntry = {
  name: string
  alternateName?: string
  publisher?: string
  bundle: string
  binding: string
  identity: string
  running: boolean
  strong: boolean
  // Only a provider can attest an installation path. It is not part of the signed offer.
  path?: string
  pid?: number
}

export type Candidate = Omit<CatalogEntry, 'path'> & { app: string; expires: number }

type Installation = {
  bundle: string
  strong: boolean
  path?: string
  file?: string
  installed?: boolean
  live: CatalogEntry[]
}

const digest = /^[a-f0-9]{64}$/

function fileLabel(path: string) {
  const mac = path.startsWith('/') && path.toLowerCase().endsWith('.app')
  const windows = /^[a-z]:\\/i.test(path) && path.toLowerCase().endsWith('.exe')
  if (!mac && !windows) throw Error('INVALID_CATALOG')
  const parts = path.slice(mac ? 1 : 3).split(mac ? '/' : '\\')
  const file = parts.at(-1)
  if (
    !file ||
    file.length <= 4 ||
    parts.some((part) => !part || part === '.' || part === '..') ||
    (windows && parts.some((part) => /[/:<>|"?*]|[. ]$/.test(part))) ||
    /\p{Cc}/u.test(path)
  )
    throw Error('INVALID_CATALOG')
  return mac ? file.slice(0, -4) : file
}

function snapshot(rows: readonly CatalogEntry[]) {
  const installs = new Map<string, Installation>()
  const paths = new Map<string, string>()
  const records = new Map<string, { row: CatalogEntry; install: Installation }>()
  for (const row of rows) {
    if (
      !row ||
      typeof row.running !== 'boolean' ||
      typeof row.strong !== 'boolean' ||
      (!row.running && !row.strong) ||
      typeof row.binding !== 'string' ||
      !digest.test(row.binding) ||
      typeof row.identity !== 'string' ||
      !digest.test(row.identity) ||
      typeof row.bundle !== 'string' ||
      !row.bundle ||
      typeof row.name !== 'string' ||
      !row.name ||
      (row.publisher !== undefined && typeof row.publisher !== 'string') ||
      (row.alternateName !== undefined && typeof row.alternateName !== 'string') ||
      (row.path !== undefined && (typeof row.path !== 'string' || !row.path)) ||
      (row.pid !== undefined && (!Number.isSafeInteger(row.pid) || row.pid < 1))
    )
      throw Error('INVALID_CATALOG')
    const previous = records.get(row.binding)
    if (previous) {
      if (row.path && !row.running && isDeepStrictEqual(previous.row, row)) continue
      throw Error('INVALID_CATALOG')
    }
    const install: Installation = installs.get(row.identity) ?? {
      bundle: row.bundle,
      strong: row.strong,
      live: [],
    }
    if (install.bundle !== row.bundle || install.strong !== row.strong) throw Error('INVALID_CATALOG')
    if (row.path && row.strong) {
      const path = row.path.toLowerCase()
      const identity = paths.get(path)
      if ((identity && identity !== row.identity) || (install.path && install.path !== path))
        throw new AmbiguousApp()
      paths.set(path, row.identity)
      install.path = path
      install.file = fileLabel(row.path)
    }
    if (row.running) install.live.push(row)
    else if (install.installed) throw new AmbiguousApp()
    else install.installed = true
    installs.set(row.identity, install)
    records.set(row.binding, { row, install })
  }
  return { installs, paths, records }
}

function rank(row: CatalogEntry, install: Installation, needle: string, pathQuery: boolean) {
  if (pathQuery) return install.path === needle ? 0 : undefined
  if (!needle) return 0
  const labels = [row.name, row.bundle, row.alternateName, install.file]
  let partial = false
  for (const value of labels) {
    const label = value?.toLowerCase()
    if (label === needle) return 0
    if (label?.includes(needle)) partial = true
  }
  return partial ? 1 : undefined
}

export function validateCatalogQuery(query: string | null) {
  if (query && (!query.trim() || Buffer.byteLength(query) > 4096)) throw Error('INVALID_REQUEST')
}

export function selectorMatchesCandidate(selector: string, candidate: Candidate) {
  const needle = selector.toLowerCase()
  return (
    selector === candidate.app ||
    candidate.bundle.toLowerCase() === needle ||
    candidate.name.toLowerCase() === needle ||
    candidate.alternateName?.toLowerCase() === needle ||
    candidate.pid?.toString() === selector
  )
}

// Each owner gets its own namespace. A candidate is never an application grant.
export function applicationCatalog(now = () => performance.now()) {
  const refs = new Map<string, { candidate: Candidate; path: string | undefined }>()
  const bindings = new Map<string, string>()
  function purge(app: string) {
    const old = refs.get(app)
    if (old) bindings.delete(old.candidate.binding)
    refs.delete(app)
  }
  function resolve(app: string) {
    const row = refs.get(app)?.candidate
    if (row && row.expires <= now()) {
      purge(app)
      return
    }
    return row
  }

  function resolveSelector(selector: string) {
    const direct = resolve(selector)
    if (direct) return direct
    const needle = selector.toLowerCase()
    const matches = [...refs.entries()].filter(
      ([key, { candidate, path }]) =>
        key === selector ||
        candidate.bundle.toLowerCase() === needle ||
        candidate.name.toLowerCase() === needle ||
        candidate.alternateName?.toLowerCase() === needle ||
        candidate.pid?.toString() === selector ||
        (path !== undefined && path.toLowerCase() === needle),
    )
    if (matches.length !== 1 || !matches[0]) return
    const row = matches[0][1].candidate
    if (row.expires <= now()) {
      purge(row.app)
      return
    }
    return row
  }

  // The provider supplies the rows for the requested method. Both null and ''
  // mean no additional filter, including for an installation-only snapshot.
  function apps(rows: readonly CatalogEntry[], query: string | null) {
    validateCatalogQuery(query)
    const text = query ?? ''
    const pathQuery = /[\\/]|^[a-z]:/i.test(text)
    const needle = (pathQuery ? text : text.trim()).toLowerCase()
    let verified: ReturnType<typeof snapshot>
    try {
      verified = snapshot(rows)
    } catch (error) {
      // Conflicting provider evidence invalidates this owner's discovery namespace.
      // A broad but valid query is handled separately and does not revoke it.
      refs.clear()
      bindings.clear()
      throw error
    }
    const { installs, paths, records } = verified
    const time = now()
    // Detach stale selectors before ranking. A replacement cannot inherit
    // the old selector, even if the process binding was reused.
    for (const [app, { candidate, path }] of refs) {
      if (candidate.expires <= time) {
        purge(app)
        continue
      }
      const install = installs.get(candidate.identity)
      const current = records.get(candidate.binding)?.row
      if (
        current &&
        (current.identity !== candidate.identity ||
          current.bundle !== candidate.bundle ||
          current.strong !== candidate.strong ||
          current.running !== candidate.running ||
          (path && install?.path && path !== install.path))
      ) {
        // The refresh is contradictory as a whole. Stopping at the first
        // reused binding must not leave later stale selectors resolvable.
        refs.clear()
        bindings.clear()
        throw Error('INVALID_CATALOG')
      }
      const replacement = path && paths.get(path)
      if (
        (!needle && candidate.running && !current) ||
        (replacement && replacement !== candidate.identity) ||
        (install && (!current || (!candidate.running && install.live.length > 0)))
      )
        purge(app)
    }

    const matches = new Map<string, { row: CatalogEntry; rank: number }>()
    for (const { row, install } of records.values()) {
      const score = rank(row, install, needle, pathQuery)
      if (score === undefined) continue
      const { live } = install
      if ((!row.running || needle) && live.length > 1) throw new AmbiguousApp()
      const target = row.running ? row : (live[0] ?? row)
      const match = matches.get(target.binding)
      if (!match || match.rank > score) matches.set(target.binding, { row: target, rank: score })
      if (needle && matches.size > 20) throw new AmbiguousApp()
    }
    const sorted = [...matches.values()].sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(b.row.running) - Number(a.row.running) ||
        a.row.name.toLowerCase().localeCompare(b.row.name.toLowerCase()) ||
        a.row.bundle.localeCompare(b.row.bundle) ||
        a.row.identity.localeCompare(b.row.identity) ||
        a.row.binding.localeCompare(b.row.binding),
    )
    const expires = time + 120000
    const apps = sorted.map(({ row }) => {
      const app = bindings.get(row.binding) ?? randomUUID()
      const path = installs.get(row.identity)?.path ?? refs.get(app)?.path
      const { path: _, ...record } = row
      refs.delete(app)
      refs.set(app, { candidate: { ...record, app, expires }, path })
      bindings.set(row.binding, app)
      return {
        id: app,
        displayName: row.name,
        identity: row.strong ? row.bundle : null,
        isRunning: row.running,
        ...(row.bundle ? { bundleId: row.bundle } : {}),
        ...(row.path !== undefined ? { path: row.path } : {}),
        ...(row.pid !== undefined ? { pid: row.pid } : {}),
      }
    })
    // Retain at least the complete, byte-bounded result just returned.
    for (const app of refs.keys()) {
      if (refs.size <= Math.max(4096, apps.length)) break
      purge(app)
    }
    return apps
  }
  return { resolve, resolveSelector, apps, purge }
}
