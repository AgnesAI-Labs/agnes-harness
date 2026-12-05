// The four registry exports of plan 2.2, reduced to the evaluation packages and normalised so two runs
// (and the two sides of a restart) compare field by field. Directory snapshots of the paths outside the
// test root are taken here too (plan G11).
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import type { Root } from './driver.ts'
import { type Kind, PACKAGE_ID, type Version } from './fixtures.ts'

const EVAL_PREFIX = '@agh-eval01/'
export type V = Version | 'v?' | null

/** 1.0.0 → v1. Anything else is kept visible as `v?` so a wrong version is never hidden. */
export function vlabel(semver: unknown): V {
  if (semver === undefined || semver === null) return null
  if (semver === '1.0.0') return 'v1'
  if (semver === '2.0.0') return 'v2'
  if (semver === '3.0.0') return 'v3'
  return 'v?'
}
const short = (id: string) => id.slice(EVAL_PREFIX.length)

export type StatusRow = {
  version: V
  desired: string
  actual: string
  trusted: boolean
  actualVersion: V
  actualReason: string | null
  primary: string
  rollbackTarget: V
}
export type LockRow = { version: V; trust: string; enabled: boolean; previous: V }
export type GenerationRow = {
  current: boolean
  state: string
  live: boolean
  packages: Record<string, V>
  sessions: string[]
  boundSessions: number
}
export type NormalizedExport = {
  ok: { status: boolean; generations: boolean; tree: boolean }
  status: Record<string, StatusRow>
  lock: Record<string, LockRow>
  tree: {
    rows: Record<string, number>
    disabledRows: Record<string, number>
    pending: boolean | null
    actual: boolean | null
  }
  generations: GenerationRow[]
  generationPlugins: Record<string, { state: string; boundSessions: number; drainingSessions: number }>
  snapshots: Record<string, V[]>
  pinFiles: number
  packageDirs: string[]
}

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Session keys are random; the scenario names them (A, B, ...). Unknown keys become `?`. */
export type SessionNames = Map<string, string>

export async function exportState(
  root: Root,
  names: SessionNames,
): Promise<{ raw: Json; norm: NormalizedExport }> {
  const [status, generations, tree] = await Promise.all([
    root.cliJson<Json>(['plugins', 'status']),
    root.cliJson<Json>(['plugins', 'generations']),
    root.cliJson<Json>(['plugins', 'tree', 'show']),
  ])
  const profileDir = root.profileDir()
  const readJson = (file: string): Json => {
    try {
      return obj(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return {}
    }
  }
  const lockFile = readJson(join(profileDir, 'agnes-lock.json'))
  const snapshotsFile = readJson(join(profileDir, '.agnes-runtime-snapshots.json'))
  const sessionsDir = join(profileDir, '.runtime-generations', 'sessions')
  const pinFiles = existsSync(sessionsDir)
    ? readdirSync(sessionsDir).filter((f) => f.endsWith('.json')).length
    : 0
  const pkgRoot = join(root.home, 'data', 'profiles', 'local-dev', 'packages')
  const packageDirs = existsSync(pkgRoot) ? walkNames(pkgRoot, 3).filter((p) => p.includes('agh-eval01')) : []

  const norm: NormalizedExport = {
    ok: {
      status: status.json !== undefined,
      generations: generations.json !== undefined,
      tree: tree.json !== undefined,
    },
    status: {},
    lock: {},
    tree: { rows: {}, disabledRows: {}, pending: null, actual: null },
    generations: [],
    generationPlugins: {},
    snapshots: {},
    pinFiles,
    packageDirs,
  }
  for (const p of arr(obj(status.json).packages).map(obj)) {
    const id = String(p.id)
    if (!id.startsWith(EVAL_PREFIX)) continue
    const primary = obj(p.primaryStatus)
    norm.status[short(id)] = {
      version: vlabel(p.version),
      desired: String(p.desired),
      actual: String(p.actual),
      trusted: p.trusted === true,
      actualVersion: vlabel(p.actualVersion),
      actualReason: typeof p.actualReason === 'string' ? stripPaths(p.actualReason, root.dir) : null,
      primary: `${String(primary.state)}/${String(primary.reasonCode)}`,
      rollbackTarget: vlabel(obj(p.rollbackTarget).version),
    }
  }
  for (const [id, entry] of Object.entries(obj(lockFile.packages))) {
    if (!id.startsWith(EVAL_PREFIX)) continue
    const e = obj(entry)
    norm.lock[short(id)] = {
      version: vlabel(e.version),
      trust: String(e.trust),
      enabled: obj(e.state).enabled === true,
      previous: vlabel(obj(e.previous).version),
    }
  }
  const treeJson = obj(tree.json)
  norm.tree.pending = typeof treeJson.pending === 'boolean' ? treeJson.pending : null
  norm.tree.actual = typeof treeJson.actual === 'boolean' ? treeJson.actual : null
  const desired = obj(treeJson.desired)
  if (typeof desired.canonicalBase64 === 'string') {
    try {
      const doc = obj(JSON.parse(Buffer.from(desired.canonicalBase64, 'base64').toString('utf8')))
      for (const row of arr(obj(doc.tree).rows).map(obj)) {
        const rowId = String(row.id)
        const m = /^ext:agh-eval01\/([a-z-]+)/.exec(rowId)
        // A disabled row stays in the target (sessions pinned to it keep it); count it apart.
        if (m && row.disabled === true)
          norm.tree.disabledRows[m[1]!] = (norm.tree.disabledRows[m[1]!] ?? 0) + 1
        else if (m) norm.tree.rows[m[1]!] = (norm.tree.rows[m[1]!] ?? 0) + 1
      }
    } catch {}
  }
  const genJson = obj(generations.json)
  for (const g of arr(genJson.generations).map(obj)) {
    const packages: Record<string, V> = {}
    for (const p of arr(g.packages).map(obj))
      if (String(p.id).startsWith(EVAL_PREFIX)) packages[short(String(p.id))] = vlabel(p.version)
    norm.generations.push({
      current: g.current === true,
      state: String(g.state),
      live: g.live === true,
      packages,
      sessions: arr(g.sessions)
        .map((s) => names.get(String(obj(s).key ?? s)) ?? '?')
        .sort(),
      boundSessions: Number(g.boundSessions ?? 0),
    })
  }
  for (const p of arr(genJson.plugins).map(obj)) {
    const id = String(p.id)
    if (!id.startsWith(EVAL_PREFIX)) continue
    norm.generationPlugins[short(id)] = {
      state: String(p.state),
      boundSessions: Number(p.boundSessions ?? 0),
      drainingSessions: Number(p.drainingSessions ?? 0),
    }
  }
  for (const snap of Object.values(obj(snapshotsFile.snapshots)).map(obj)) {
    const id = String(snap.packageId)
    if (!id.startsWith(EVAL_PREFIX)) continue
    const list = norm.snapshots[short(id)] ?? []
    list.push(vlabel(snap.packageVersion))
    norm.snapshots[short(id)] = list
  }
  for (const list of Object.values(norm.snapshots)) list.sort()
  return {
    raw: { status: status.json, generations: generations.json, tree: treeSummary(treeJson), lock: lockFile },
    norm,
  }
}

function treeSummary(tree: Json): Json {
  const { desired: _desired, ...rest } = tree
  return rest
}

export function stripPaths(text: string, rootDir: string): string {
  return text
    .split(rootDir)
    .join('<root>')
    .replace(/\/private<root>/g, '<root>')
}

function walkNames(dir: string, depth: number, prefix = ''): string[] {
  if (depth < 0) return []
  const out: string[] = []
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    const rel = prefix ? `${prefix}/${name}` : name
    out.push(rel)
    try {
      if (lstatSync(join(dir, name)).isDirectory()) out.push(...walkNames(join(dir, name), depth - 1, rel))
    } catch {}
  }
  return out
}

/** Restart comparison: the fields that must survive a daemon restart unchanged. */
export function restartView(n: NormalizedExport): Json {
  return {
    status: Object.fromEntries(
      Object.entries(n.status).map(([k, s]) => [
        k,
        {
          version: s.version,
          desired: s.desired,
          actual: s.actual,
          trusted: s.trusted,
          actualVersion: s.actualVersion,
        },
      ]),
    ),
    lock: n.lock,
    treeRows: n.tree.rows,
    treeDisabledRows: n.tree.disabledRows,
    // Restart retires live generations to historical and may publish a fresh one; compare the distinct
    // package sets the current generations carry, not how many current rows there are.
    currentGenerationPackages: [
      ...new Set(n.generations.filter((g) => g.current).map((g) => JSON.stringify(g.packages))),
    ].sort(),
  }
}

/** Field-level diff of two JSON values; returns dotted paths that differ. */
export function diffPaths(a: unknown, b: unknown, path = ''): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return []
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = new Set([...Object.keys(a as Json), ...Object.keys(b as Json)])
    return [...keys].flatMap((k) => diffPaths((a as Json)[k], (b as Json)[k], path ? `${path}.${k}` : k))
  }
  return [path || '.']
}

// ---------------------------------------------------------------- outside-root snapshots (G11)

export type OutsideSnapshot = Record<string, string>

/**
 * Paths watched outside the test root: the run's fake $HOME (where `~/.agh`, `~/Library/Caches` and
 * the like would land), the real `~/.agh` (read-only stat), and entries named agnes-* / agh-* in the
 * real temp dir and /tmp. The fake $HOME is hashed; the rest is name + size + mtime.
 */
export function outsideSnapshot(userHome: string, realTmp: string): OutsideSnapshot {
  const out: OutsideSnapshot = {}
  for (const file of walkFiles(userHome, 8)) {
    const rel = relative(userHome, file)
    // Bundled browser download cache under the fake $HOME (launcher.mjs:46-53): darwin Library/Caches,
    // Linux ~/.cache (XDG), Windows %LOCALAPPDATA% (the runner points it at <home>/AppData/Local).
    if (
      [
        join('Library', 'Caches', 'Agnes', 'browser'),
        join('.cache', 'Agnes', 'browser'),
        join('AppData', 'Local', 'Agnes', 'browser'),
      ].some((p) => rel.startsWith(p))
    ) {
      // Not recorded at all: a cold fake $HOME downloads it in the first run (CI), and recording the
      // files as 'browser-cache' still counted them as added there (Linux CI S-tool-install: 304).
      continue
    }
    out[`userhome:${rel}`] = hashFile(file)
  }
  const realAgh = join(homedir(), '.agh')
  for (const file of walkFiles(realAgh, 8)) out[`real-agh:${relative(realAgh, file)}`] = statSig(file)
  for (const dir of new Set([realTmp, '/tmp'])) {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {}
    // Plan 2.2: only the product's own `agnes-` prefix; other agh-* names here come from unrelated
    // processes on a shared machine (see the noise whitelist in the report).
    for (const name of names)
      if (/^agnes-/i.test(name))
        out[`tmp:${dir === '/tmp' ? '/tmp' : '$TMPDIR'}/${name}`] = statSig(join(dir, name))
  }
  return out
}

export function outsideDiff(before: OutsideSnapshot, after: OutsideSnapshot): string[] {
  const changed: string[] = []
  for (const [k, v] of Object.entries(after))
    if (before[k] !== v) changed.push(before[k] ? `changed ${k}` : `added ${k}`)
  for (const k of Object.keys(before)) if (!(k in after)) changed.push(`removed ${k}`)
  return changed.sort()
}

function walkFiles(dir: string, depth: number): string[] {
  if (depth < 0 || !existsSync(dir)) return []
  const out: string[] = []
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    const path = join(dir, name)
    try {
      const st = lstatSync(path)
      if (st.isDirectory()) {
        const below = walkFiles(path, depth - 1)
        out.push(...(below.length ? below : [path]))
      } else out.push(path)
    } catch {}
  }
  return out
}

function statSig(path: string): string {
  try {
    const st = lstatSync(path)
    return `${st.isDirectory() ? 'd' : 'f'}:${st.size}:${Math.floor(st.mtimeMs)}`
  } catch {
    return 'gone'
  }
}

function hashFile(path: string): string {
  try {
    const st = lstatSync(path)
    if (!st.isFile()) return `${st.isDirectory() ? 'dir' : 'other'}`
    if (st.size > 8 * 1024 * 1024) return `big:${st.size}:${Math.floor(st.mtimeMs)}`
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
  } catch {
    return 'gone'
  }
}

/** Every file under the test root: relative path, size, sha256 (plan 2.2 directory snapshot). */
export function rootSnapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const file of walkFiles(dir, 12)) out[relative(dir, file)] = hashFile(file)
  return out
}

export const packageShort = (kind: Kind | 'needs-service' | 'needs-mcp') => short(PACKAGE_ID[kind])
