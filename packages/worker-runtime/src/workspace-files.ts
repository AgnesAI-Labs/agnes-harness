import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, read, readSync } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { HostSession } from '@agnes/host'
import {
  type RpcError,
  rpcError,
  type SessionWorkspaceReadIfChangedResult,
  WORKSPACE_SECRET_DIRS,
} from '@agnes/protocol'
import { listCanonicalDirectorySync, openCanonicalFileSync } from '@agnes/system-node'

import type { SessionCommandFrame } from './frames.js'
import { assertDocumentPath, type DocumentReadScope } from './workspace-document-access.js'

import { type GitMark, type GitStatus, readGitStatus } from './workspace-git.js'
import { requireWorkspaceReadCondition } from './workspace-read-condition.js'

export { type GitMark, gitMark, parseGitPorcelain } from './workspace-git.js'

/** Workbench reads stop at 1 MiB. Larger files report their size and omit text. */
export const MAX_READ_BYTES = 1024 * 1024
export const BINARY_SCAN_BYTES = 8192
const WORKSPACE_READ_CHUNK_BYTES = 128 * 1024
export const MAX_LIST_ENTRIES = 500
const MAX_SCAN_ENTRIES = 5000
const CLASSIFY_CONCURRENCY = 4
const nameCollator = new Intl.Collator('en', { numeric: true })
const MAX_IGNORE_BYTES = 256 * 1024

export type WorkspaceKind = 'file' | 'directory' | 'other'
export type WorkspaceEntry = { name: string; kind: WorkspaceKind; git?: GitMark }
export type WorkspaceList = {
  path: string
  truncated: boolean
  entries: WorkspaceEntry[]
  revision: string
  observedAt: string
  gitStatus: 'available' | 'unavailable' | 'not-repository'
}
export type WorkspaceRead = {
  path: string
  revision: string
  observedAt: string
  size: number
  binary: boolean
  truncated: boolean
  text?: string
}

type IgnoreRule = { negate: boolean; dirOnly: boolean; anchored: boolean; segments: string[] }
type IgnoreFile = { base: string; rules: IgnoreRule[] }
export type WorkspaceAuthority = { stat(path: string): Promise<unknown>; readScope?: DocumentReadScope }
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const denied = (): RpcError =>
  rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED', reason: 'WORKSPACE_PATH_DENIED' })
const invalid = (): RpcError =>
  rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_INVALID', reason: 'WORKSPACE_PATH_INVALID' })
const missing = (): RpcError =>
  rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_NOT_FOUND', reason: 'WORKSPACE_PATH_NOT_FOUND' })

const isRpc = (error: unknown): error is RpcError =>
  typeof error === 'object' &&
  error !== null &&
  typeof (error as RpcError).code === 'number' &&
  typeof (error as RpcError).message === 'string'

/** Relative workspace path. `..`, absolute paths and NUL bytes are refused before any filesystem access. */
export function normalizeWorkspacePath(input: string): string {
  if (input.includes('\0')) throw denied()
  const slashed = input.replaceAll('\\', '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) throw denied()
  const parts: string[] = []
  for (const part of slashed.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') throw denied()
    parts.push(part)
  }
  const rel = parts.join('/')
  if (rel.length > 4096) throw denied()
  return rel
}

function inside(root: string, real: string): boolean {
  const rel = relative(root, real)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

async function canonicalRoot(cwd: string): Promise<string> {
  try {
    const real = await realpath(cwd)
    const info = await stat(real)
    if (!info.isDirectory()) throw denied()
    return real
  } catch (error) {
    if (isRpc(error)) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missing()
    throw denied()
  }
}

export async function resolveInside(
  root: string,
  rel: string,
  authority: WorkspaceAuthority,
  signal?: AbortSignal,
  preservePathFailure = false,
): Promise<string> {
  const abs = rel === '' ? root : join(root, ...rel.split('/'))
  try {
    signal?.throwIfAborted()
    await assertDocumentPath(authority.readScope, abs)
    let current = root
    for (const part of rel.split('/').filter(Boolean)) {
      signal?.throwIfAborted()
      current = join(current, part)
      if ((await lstat(current)).isSymbolicLink()) throw denied()
    }
    signal?.throwIfAborted()
    const real = await realpath(abs)
    if (!inside(root, real)) throw denied()
    await assertDocumentPath(authority.readScope, real)
    signal?.throwIfAborted()
    await authority.stat(real)
    signal?.throwIfAborted()
    return real
  } catch (error) {
    if (isRpc(error) || (signal?.aborted && error === signal.reason)) throw error
    if (!preservePathFailure) signal?.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missing()
    throw denied()
  }
}

/** Historical review receipts also require current root authority, even for an empty result. */
export async function assertWorkspacePublicRoot(
  cwd: string,
  authority: WorkspaceAuthority,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  await resolveInside(await canonicalRoot(cwd), '', authority, signal)
}

function compileLine(line: string): IgnoreRule | undefined {
  const text = line.replace(/\r$/, '')
  if (!text.trim() || text.trimStart().startsWith('#')) return undefined
  let body = text
  let negate = false
  if (body.startsWith('!')) {
    negate = true
    body = body.slice(1)
  }
  if (!body) return undefined
  let dirOnly = false
  if (body.endsWith('/') && !body.endsWith('\\/')) {
    dirOnly = true
    body = body.slice(0, -1)
  }
  const anchored = body.startsWith('/') || body.includes('/')
  if (body.startsWith('/')) body = body.slice(1)
  if (!body) return undefined
  return { negate, dirOnly, anchored, segments: body.split('/') }
}

export function compileIgnore(base: string, text: string): IgnoreFile {
  const rules: IgnoreRule[] = []
  for (const line of text.split('\n')) {
    const rule = compileLine(line)
    if (rule) rules.push(rule)
  }
  return { base, rules }
}

function segmentMatch(pattern: string, part: string): boolean {
  let expression = '^'
  for (const char of pattern) {
    if (char === '*') expression += '[^/]*'
    else if (char === '?') expression += '[^/]'
    else expression += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${expression}$`).test(part)
}

function segmentsMatch(pattern: string[], parts: string[]): boolean {
  const visit = (patternIndex: number, partIndex: number): boolean => {
    if (patternIndex === pattern.length) return partIndex === parts.length
    const segment = pattern[patternIndex]
    if (segment === '**') {
      if (visit(patternIndex + 1, partIndex)) return true
      for (let index = partIndex; index < parts.length; index += 1)
        if (visit(patternIndex + 1, index + 1)) return true
      return false
    }
    if (segment === undefined || partIndex >= parts.length) return false
    if (!segmentMatch(segment, parts[partIndex] ?? '')) return false
    return visit(patternIndex + 1, partIndex + 1)
  }
  return visit(0, 0)
}

function ruleMatches(rule: IgnoreRule, relFromBase: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false
  const parts = relFromBase.split('/').filter((part) => part !== '')
  if (rule.anchored) return segmentsMatch(rule.segments, parts)
  for (let index = 0; index < parts.length; index += 1)
    if (segmentsMatch(rule.segments, parts.slice(index))) return true
  return false
}

function relativeToBase(base: string, rel: string): string | undefined {
  if (base === '') return rel
  if (rel === base) return undefined
  const prefix = `${base}/`
  return rel.startsWith(prefix) ? rel.slice(prefix.length) : undefined
}

/** Last matching rule wins. `.gitignore` and `.aghignore` themselves stay visible. */
export function ignoredBy(rel: string, isDir: boolean, files: readonly IgnoreFile[]): boolean {
  if (
    rel.split('/').includes('.git') ||
    rel.split('/').includes('.agh-managed-root.json') ||
    WORKSPACE_SECRET_DIRS.some((path) => rel === path || rel.startsWith(`${path}/`))
  )
    return true
  const baseName = rel.split('/').at(-1) ?? rel
  if (baseName === '.gitignore' || baseName === '.aghignore') return false
  let ignored = false
  for (const file of files) {
    const fromBase = relativeToBase(file.base, rel)
    if (fromBase === undefined || fromBase === '') continue
    for (const rule of file.rules) if (ruleMatches(rule, fromBase, isDir)) ignored = !rule.negate
  }
  return ignored
}

function hiddenFromTree(rel: string, files: readonly IgnoreFile[]): boolean {
  const parts = rel.split('/')
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (ignoredBy(parts.slice(0, index + 1).join('/'), true, files)) return true
  }
  return ignoredBy(rel, false, files)
}

async function readInsideText(
  root: string,
  rel: string,
  name: string,
  authority: WorkspaceAuthority,
  mode: 'list' | 'strict' | 'batch' = 'list',
  signal?: AbortSignal,
): Promise<string | undefined> {
  const abs = rel === '' ? join(root, name) : join(root, rel, name)
  try {
    const link = await lstat(abs)
    signal?.throwIfAborted()
    if (link.isSymbolicLink()) {
      if (mode === 'strict') throw denied()
      return undefined
    }
    if (!link.isFile()) return undefined
    const path = rel === '' ? name : `${rel}/${name}`
    const { file, body } = await readWorkspaceBytes(root, path, authority, signal, mode === 'batch')
    signal?.throwIfAborted()
    if (file.binary || file.truncated || file.size > MAX_IGNORE_BYTES) {
      if (mode === 'strict') throw denied()
      return undefined
    }
    return body.toString('utf8')
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error
    if (mode === 'batch' && unreadableFile(error)) return undefined
    if (
      mode !== 'list' &&
      (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
      (error as RpcError).data?.code !== 'WORKSPACE_PATH_NOT_FOUND'
    )
      throw error
    return undefined
  }
}

export async function ignoreFiles(
  root: string,
  rel: string,
  authority: WorkspaceAuthority,
  mode: 'list' | 'strict' | 'batch' = 'list',
  signal?: AbortSignal,
): Promise<IgnoreFile[]> {
  const chain = ['']
  if (rel !== '') {
    const parts = rel.split('/')
    for (let index = 0; index < parts.length; index += 1) chain.push(parts.slice(0, index + 1).join('/'))
  }
  const files: IgnoreFile[] = []
  for (const base of chain) {
    if (mode === 'batch' && base && ignoredBy(base, true, files)) throw denied()
    for (const name of ['.gitignore', '.aghignore']) {
      signal?.throwIfAborted()
      const text = await readInsideText(
        root,
        base,
        name,
        authority,
        mode,
        mode === 'strict' ? undefined : signal,
      )
      signal?.throwIfAborted()
      if (text !== undefined) files.push(compileIgnore(base, text))
    }
  }
  return files
}

export async function readWorkspaceListGit(
  root: string,
  authority: WorkspaceAuthority,
  signal?: AbortSignal,
  ownerSignal = signal,
): Promise<GitStatus> {
  try {
    // This fixed Host metadata operation authorizes the root, not document reads of .git.
    await resolveInside(root, '', authority, signal)
    return await readGitStatus(root, signal, ownerSignal)
  } catch {
    signal?.throwIfAborted()
    return { marks: new Map(), status: 'unavailable' }
  }
}

function applyDirectoryBadges(
  rel: string,
  directories: ReadonlyMap<string, WorkspaceEntry>,
  marks: ReadonlyMap<string, GitMark>,
  files: readonly IgnoreFile[],
  signal?: AbortSignal,
): void {
  if (!directories.size) return
  const prefix = rel === '' ? '' : `${rel}/`
  for (const [path, mark] of marks) {
    signal?.throwIfAborted()
    if (!path.startsWith(prefix)) continue
    const slash = path.indexOf('/', prefix.length)
    const directory = directories.get(slash === -1 ? path : path.slice(0, slash))
    if (!directory || directory.git === 'modified' || hiddenFromTree(path, files)) continue
    directory.git = mark === 'untracked' ? 'untracked' : 'modified'
  }
}

function compareEntries(left: WorkspaceEntry, right: WorkspaceEntry): number {
  if (left.kind === 'directory' && right.kind !== 'directory') return -1
  if (right.kind === 'directory' && left.kind !== 'directory') return 1
  return nameCollator.compare(left.name, right.name)
}

async function classify(
  dirAbs: string,
  name: string,
  authority: WorkspaceAuthority,
  signal?: AbortSignal,
): Promise<WorkspaceKind> {
  const abs = join(dirAbs, name)
  try {
    const info = await lstat(abs)
    await assertDocumentPath(authority.readScope, abs)
    signal?.throwIfAborted()
    await authority.stat(abs)
    if (info.isSymbolicLink()) return 'other'
    if (info.isDirectory()) return 'directory'
    if (info.isFile()) return 'file'
    return 'other'
  } catch {
    signal?.throwIfAborted()
    return 'other'
  }
}

async function classifyEntries(
  dirAbs: string,
  names: readonly string[],
  authority: WorkspaceAuthority,
  signal?: AbortSignal,
) {
  const pending = names.entries()
  const kinds: (WorkspaceKind | undefined)[] = []
  const worker = async () => {
    for (const [index, name] of pending) {
      signal?.throwIfAborted()
      try {
        await assertDocumentPath(authority.readScope, join(dirAbs, name))
      } catch {
        continue
      }
      kinds[index] = await classify(dirAbs, name, authority, signal)
    }
  }
  const workers = Array.from({ length: Math.min(CLASSIFY_CONCURRENCY, names.length) }, worker)
  for (const result of await Promise.allSettled(workers)) {
    if (result.status === 'rejected') throw result.reason
  }
  return kinds
}

export async function listWorkspace(
  cwd: string,
  requested: string,
  authority: WorkspaceAuthority,
  includeGit = true,
  strictIgnore = false,
  signal?: AbortSignal,
): Promise<WorkspaceList> {
  signal?.throwIfAborted()
  const rel = normalizeWorkspacePath(requested)
  const root = await canonicalRoot(cwd)
  const dirAbs = await resolveInside(root, rel, authority, signal, includeGit)
  signal?.throwIfAborted()
  const info = await stat(dirAbs)
  if (!info.isDirectory()) throw invalid()
  const files = await ignoreFiles(root, rel, authority, strictIgnore ? 'strict' : 'list', signal)
  const gitState: GitStatus = includeGit
    ? await readWorkspaceListGit(root, authority, signal)
    : { marks: new Map(), status: 'unavailable' }
  return collectWorkspaceList(dirAbs, rel, authority, files, gitState, signal, includeGit ? root : undefined)
}

export async function collectWorkspaceList(
  dirAbs: string,
  rel: string,
  authority: WorkspaceAuthority,
  files: readonly IgnoreFile[],
  gitState: GitStatus,
  signal?: AbortSignal,
  recheckRoot?: string,
): Promise<WorkspaceList> {
  const marks = gitState.marks
  signal?.throwIfAborted()
  const names = listCanonicalDirectorySync(dirAbs)
    .filter((name) => name !== '.' && name !== '..' && name.length <= 255 && !name.includes('\0'))
    .sort(nameCollator.compare)
  const scanned = names.length > MAX_SCAN_ENTRIES
  if (scanned) names.length = MAX_SCAN_ENTRIES
  const kinds = await classifyEntries(dirAbs, names, authority, signal)
  signal?.throwIfAborted()
  const entries: WorkspaceEntry[] = []
  const directories = new Map<string, WorkspaceEntry>()
  for (const [index, name] of names.entries()) {
    signal?.throwIfAborted()
    const kind = kinds[index]
    if (!kind) continue
    const child = rel === '' ? name : `${rel}/${name}`
    if (ignoredBy(child, kind === 'directory', files)) continue
    const entry: WorkspaceEntry = { name, kind }
    if (kind === 'directory') {
      if (marks.size) directories.set(child, entry)
    } else {
      const exact = marks.get(child)
      if (exact && exact !== 'deleted') entry.git = exact
    }
    entries.push(entry)
  }
  applyDirectoryBadges(rel, directories, marks, files, signal)
  entries.sort(compareEntries)
  // Recheck the workbench directory after assembling its entries and Git badges.
  if (signal && recheckRoot) await resolveInside(recheckRoot, rel, authority, signal, true)
  signal?.throwIfAborted()
  return {
    path: rel,
    observedAt: new Date().toISOString(),
    revision: revision(entries),
    gitStatus: gitState.status,
    truncated: scanned || entries.length > MAX_LIST_ENTRIES,
    entries: entries.slice(0, MAX_LIST_ENTRIES),
  }
}

/** Internal recheck of the shared browse directory and its disclosed entries after resolver work. */
export default async function recheckWorkspaceReferenceBrowse(
  cwd: string,
  requested: string,
  entries: readonly WorkspaceEntry[],
  authority: WorkspaceAuthority,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const rel = normalizeWorkspacePath(requested)
  const root = await canonicalRoot(cwd)
  const dirAbs = await resolveInside(root, rel, authority)
  if (!(await stat(dirAbs)).isDirectory()) throw invalid()
  const files = await ignoreFiles(root, rel, authority, 'strict', signal)
  const kinds = await classifyEntries(
    dirAbs,
    entries.map((entry) => entry.name),
    authority,
    signal,
  )
  for (const [index, entry] of entries.entries()) {
    const child = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (kinds[index] !== entry.kind || ignoredBy(child, entry.kind === 'directory', files)) throw denied()
  }
  await resolveInside(root, rel, authority)
  signal.throwIfAborted()
}

type WorkspaceReferenceCandidates = { paths: readonly string[] | AsyncIterable<string>; truncated: boolean }

/** Validate name-only search candidates with the same ignore and workspace authority as exact reads. */
export async function authorizeWorkspaceReferenceCandidates(
  cwd: string,
  authority: WorkspaceAuthority,
  signal: AbortSignal,
  candidates: readonly string[] | ((root: string) => Promise<WorkspaceReferenceCandidates>),
  limit: number,
): Promise<{ paths: string[]; truncated: boolean }> {
  signal.throwIfAborted()
  const root = await canonicalRoot(cwd)
  await resolveInside(root, '', authority)
  signal.throwIfAborted()
  let ranked: WorkspaceReferenceCandidates
  if (typeof candidates === 'function') {
    ranked = await candidates(root)
    // The enumeration can outlive root authority. Recheck it before admitting names.
    signal.throwIfAborted()
    await resolveInside(root, '', authority)
    signal.throwIfAborted()
  } else {
    ranked = { paths: candidates, truncated: false }
  }
  const cached = new Map<string, IgnoreFile[] | null>()
  let truncated = ranked.truncated
  const rulesFor = async (dir: string): Promise<IgnoreFile[] | null> => {
    if (cached.has(dir)) return cached.get(dir) ?? null
    const parent = dir ? dir.split('/').slice(0, -1).join('/') : ''
    const inherited = dir ? await rulesFor(parent) : []
    if (inherited === null || (dir && ignoredBy(dir, true, inherited))) {
      cached.set(dir, null)
      return null
    }
    if (dir) {
      try {
        await resolveInside(root, dir, authority)
      } catch {
        signal.throwIfAborted()
        cached.set(dir, null)
        return null
      }
    }
    try {
      const local: IgnoreFile[] = []
      for (const name of ['.gitignore', '.aghignore']) {
        signal.throwIfAborted()
        const content = await readInsideText(root, dir, name, authority, 'strict')
        if (content !== undefined) local.push(compileIgnore(dir, content))
      }
      const rules = [...inherited, ...local]
      cached.set(dir, rules)
      return rules
    } catch (error) {
      signal.throwIfAborted()
      if (!dir) throw error
      cached.set(dir, null)
      truncated = true
      return null
    }
  }
  const paths: string[] = []
  for await (const candidate of ranked.paths) {
    signal.throwIfAborted()
    let rel: string
    try {
      rel = normalizeWorkspacePath(candidate)
    } catch {
      truncated = true
      continue
    }
    if (!rel || rel !== candidate) {
      truncated = true
      continue
    }
    const parent = rel.split('/').slice(0, -1).join('/')
    const rules = await rulesFor(parent)
    if (rules === null || ignoredBy(rel, false, rules)) continue
    try {
      const abs = await resolveInside(root, rel, authority)
      if (!(await lstat(abs)).isFile()) continue
      signal.throwIfAborted()
      paths.push(rel)
      if (paths.length >= limit) break
    } catch {
      signal.throwIfAborted()
    }
  }
  signal.throwIfAborted()
  return { paths, truncated }
}

type WorkspaceReadBytes = { file: WorkspaceRead; body: Buffer }

function unreadableFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined | null)?.code
  return code === 'EACCES' || code === 'EPERM'
}

async function readWorkspaceBytes(
  cwd: string,
  requested: string,
  authority: WorkspaceAuthority,
  signal?: AbortSignal,
  preserveUnreadable = false,
): Promise<WorkspaceReadBytes> {
  signal?.throwIfAborted()
  const rel = normalizeWorkspacePath(requested)
  if (rel === '') throw invalid()
  const root = await canonicalRoot(cwd)
  const abs = await resolveInside(root, rel, authority, signal, true)
  const expected = await stat(abs)
  signal?.throwIfAborted()
  let fd: number
  try {
    fd = openCanonicalFileSync(abs)
  } catch (error) {
    if (preserveUnreadable && unreadableFile(error)) throw error
    throw denied()
  }
  try {
    const info = fstatSync(fd)
    if (expected.dev !== info.dev || expected.ino !== info.ino) throw denied()
    if (!info.isFile()) throw invalid()
    const checked = await resolveInside(root, rel, authority, signal, true)
    const identity = await stat(checked)
    if (identity.dev !== info.dev || identity.ino !== info.ino) throw denied()
    signal?.throwIfAborted()
    const bytes = Buffer.alloc(
      Math.min(info.size > MAX_READ_BYTES ? BINARY_SCAN_BYTES : MAX_READ_BYTES + 1, info.size + 1),
    )
    let size = 0
    while (size < bytes.length) {
      signal?.throwIfAborted()
      const length = Math.min(WORKSPACE_READ_CHUNK_BYTES, bytes.length - size)
      let next: number
      try {
        // Wait for the read callback before cancellation can reach closeSync below.
        next = await new Promise<number>((resolve, reject) => {
          read(fd, bytes, size, length, size, (error, count) => {
            if (error) reject(error)
            else resolve(count)
          })
        })
      } finally {
        signal?.throwIfAborted()
      }
      if (next === 0) break
      size += next
    }
    const after = fstatSync(fd)
    if (info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs)
      throw denied()
    await resolveInside(root, rel, authority, signal, true)
    // Recheck the requested path without following links introduced during final authorization.
    let finalPath = root
    for (const part of rel.split('/')) {
      signal?.throwIfAborted()
      const parent = await lstat(finalPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') throw missing()
        throw denied()
      })
      if (!parent.isDirectory()) throw denied()
      finalPath = join(finalPath, part)
    }
    signal?.throwIfAborted()
    const finalIdentity = lstatSync(finalPath, { throwIfNoEntry: false })
    if (!finalIdentity) throw missing()
    if (!finalIdentity.isFile() || finalIdentity.dev !== info.dev || finalIdentity.ino !== info.ino)
      throw denied()
    const finalInfo = fstatSync(fd)
    if (
      info.size !== finalInfo.size ||
      info.mtimeMs !== finalInfo.mtimeMs ||
      info.ctimeMs !== finalInfo.ctimeMs
    )
      throw denied()
    const binary = bytes.subarray(0, Math.min(size, BINARY_SCAN_BYTES)).includes(0)
    const truncated = info.size > MAX_READ_BYTES || size > MAX_READ_BYTES
    const body = bytes.subarray(0, size)
    return {
      file: {
        path: rel,
        observedAt: new Date().toISOString(),
        revision: truncated
          ? `weak:${info.mtimeMs}:${info.size}`
          : createHash('sha256').update(body).digest('hex'),
        size: Math.max(info.size, size),
        binary,
        truncated,
      },
      body,
    }
  } finally {
    closeSync(fd)
  }
}

function workspaceReadWithText({ file, body }: WorkspaceReadBytes): WorkspaceRead {
  return file.binary || file.truncated ? file : { ...file, text: body.toString('utf8') }
}

export async function readWorkspace(
  cwd: string,
  requested: string,
  authority: WorkspaceAuthority,
  signal?: AbortSignal,
): Promise<WorkspaceRead> {
  const read = await readWorkspaceBytes(cwd, requested, authority, signal)
  signal?.throwIfAborted()
  return workspaceReadWithText(read)
}

/** Use the same revocable workspace capability as tools; the cwd alone grants no access. */
export async function withWorkspaceFilesAccess<T>(
  session: HostSession,
  browse: boolean,
  signal: AbortSignal | undefined,
  read: (
    root: string,
    authority: WorkspaceAuthority,
    documentReadScope: () => DocumentReadScope,
  ) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const port = session.d.workspaceInvocation
  if (!port) throw denied()
  const invoke = async (view: Parameters<Parameters<typeof port.run>[0]>[0]) => {
    signal?.throwIfAborted()
    const authority = { stat: view.fs().stat, readScope: view.documentReadScope() }
    try {
      return await read(view.root, authority, () => view.documentReadScope())
    } catch (error) {
      if (isRpc(error) || (signal?.aborted && error === signal.reason)) throw error
      if (browse) signal?.throwIfAborted()
      throw denied()
    }
  }
  const pending = session.d.workspacePublication
    ? session.d.workspacePublication.workspace(() => {
        signal?.throwIfAborted()
        return { port, handler: invoke }
      })
    : port.run(invoke)
  if (!signal) return pending
  const result = await pending
  signal.throwIfAborted()
  return result
}

export async function sessionWorkspaceFiles(
  session: HostSession,
  operation: 'list' | 'read',
  path: string,
  browse = false,
  signal?: AbortSignal,
) {
  return withWorkspaceFilesAccess<WorkspaceList | WorkspaceRead>(
    session,
    browse,
    signal,
    (root, authority) =>
      operation === 'list'
        ? listWorkspace(root, path, authority, !browse, browse, signal)
        : readWorkspace(root, path, authority, signal),
  )
}

export async function sessionWorkspaceReadIfChanged(
  session: HostSession,
  frame: Pick<SessionCommandFrame, 'params'>,
  registeredSignal?: AbortSignal,
): Promise<SessionWorkspaceReadIfChangedResult> {
  const { path, revision, signal } = requireWorkspaceReadCondition(frame, session.key, registeredSignal)
  return withWorkspaceFilesAccess<SessionWorkspaceReadIfChangedResult>(
    session,
    false,
    signal,
    async (root, authority) => {
      const read = await readWorkspaceBytes(root, path, authority, signal)
      signal.throwIfAborted()
      const { file } = read
      if (!file.binary && !file.truncated && file.path === path && file.revision === revision)
        return { unchanged: true, path, revision }
      return { unchanged: false, file: workspaceReadWithText(read) }
    },
  )
}

/** Reference exact read: ignore and current sandbox authority apply again at send, not only search. */
export async function readWorkspaceReference(
  cwd: string,
  requested: string,
  authority: WorkspaceAuthority,
  maxSourceBytes: number,
) {
  const rel = normalizeWorkspacePath(requested)
  if (!rel) throw invalid()
  const root = await canonicalRoot(cwd)
  const files = await ignoreFiles(root, rel.split('/').slice(0, -1).join('/'), authority, 'strict')
  if (hiddenFromTree(rel, files)) throw denied()
  const abs = await resolveInside(root, rel, authority)
  const expected = await stat(abs)
  let fd: number
  try {
    fd = openCanonicalFileSync(abs)
  } catch {
    throw denied()
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino) throw denied()
    if (info.size > maxSourceBytes) throw new Error('Reference exceeds source read limit.')
    const chunks: Buffer[] = []
    const hash = createHash('sha256')
    let size = 0
    for (;;) {
      const chunk = Buffer.alloc(Math.min(65536, maxSourceBytes - size + 1))
      const count = readSync(fd, chunk, 0, chunk.length, size)
      if (count === 0) break
      size += count
      if (size > maxSourceBytes) throw new Error('Reference exceeds source read limit.')
      const bytes = chunk.subarray(0, count)
      if (bytes.some((byte) => byte === 0 || byte < 9 || (byte > 13 && byte < 32)))
        throw new Error('Binary references are refused.')
      hash.update(bytes)
      chunks.push(bytes)
    }
    const after = fstatSync(fd)
    const checked = await stat(await resolveInside(root, rel, authority))
    if (
      info.size !== after.size ||
      info.mtimeMs !== after.mtimeMs ||
      info.ctimeMs !== after.ctimeMs ||
      checked.dev !== info.dev ||
      checked.ino !== info.ino
    )
      throw denied()
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    } catch {
      throw new Error('Binary references are refused.')
    }
    return { label: rel, text, hash: hash.digest('hex'), truncated: false }
  } finally {
    closeSync(fd)
  }
}
