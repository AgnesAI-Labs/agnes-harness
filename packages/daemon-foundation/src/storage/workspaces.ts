import { createHash } from 'node:crypto'
import type { WorkspaceDirectory } from '@agnes/host-infrastructure/workspace'
import { rpcError, type WorkspaceEntry } from '@agnes/protocol'
import type { WorkspaceBindingEnvelope, WorkspaceBindingRecord } from '../workspace-binding.js'
import { assertNotProtected, canonicalExtraRoots } from './extra-roots.js'
import type { SessionWorkspacePort } from './lister.js'
import type { ManagedChatAuthority, ManagedChatRoots } from './managed-chat-authority.js'
import { ensure, type TableHandle } from './table.js'

export type { WorkspaceEntry } from '@agnes/protocol'

export function workspaceIdFor(path: string): string {
  return createHash('sha256').update(path, 'utf8').digest('hex')
}

type WorkspaceRow = Omit<
  WorkspaceEntry,
  'sessionCount' | 'available' | 'workspaceId' | 'revision' | 'kind'
> & {
  workspaceId: string
  revision: number
}

type WorkspaceRoot = Pick<WorkspaceRow, 'path' | 'workspaceId' | 'revision'>
type RegisteredWorkspaceRoot = WorkspaceRoot & { listed: boolean }

export interface WorkspaceStore {
  put(directory: WorkspaceDirectory, registeredAt: string): WorkspaceRow
  touch(path: string, usedAt: string): void
  remove(workspaceId: string, archive: () => void): void
  rows(includeRemoved?: boolean): WorkspaceRow[]
}

// Keep the path lookup private to the built-in index and preserve the rows() contract for custom stores.
const workspaceIndexTables = new WeakMap<WorkspaceStore, TableHandle>()

export class WorkspaceIndex implements WorkspaceStore {
  constructor(private readonly table: TableHandle) {
    ensure(
      table,
      `CREATE TABLE IF NOT EXISTS workspace_registry (
        path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        registered_at TEXT NOT NULL,
        last_used_at TEXT,
        listed INTEGER NOT NULL DEFAULT 1
      )`,
    )
    workspaceIndexTables.set(this, table)
  }

  put(directory: WorkspaceDirectory, registeredAt: string): WorkspaceRow {
    const workspaceId = workspaceIdFor(directory.path)
    this.table.exec(
      `INSERT INTO workspace_registry
         (path, name, workspace_id, revision, registered_at, last_used_at)
       VALUES (?, ?, ?, 1, ?, NULL)
       ON CONFLICT(path) DO UPDATE SET name = excluded.name, listed = 1`,
      [directory.path, directory.name, workspaceId, registeredAt],
    )
    const row = this.table.get<SqlWorkspaceRow>(
      'SELECT path, name, workspace_id, revision, last_used_at FROM workspace_registry WHERE path = ?',
      [directory.path],
    )
    if (!row) throw new Error('workspace registration was not persisted')
    return fromSqlRow(row)
  }

  touch(path: string, usedAt: string): void {
    this.table.exec('UPDATE workspace_registry SET last_used_at = ? WHERE path = ?', [usedAt, path])
  }

  remove(workspaceId: string, archive: () => void): void {
    this.table.transaction(() => {
      archive()
      this.table.exec('UPDATE workspace_registry SET listed = 0 WHERE workspace_id = ?', [workspaceId])
    })
  }

  rows(includeRemoved = false): WorkspaceRow[] {
    return this.table
      .all<SqlWorkspaceRow>(
        `SELECT path, name, workspace_id, revision, last_used_at FROM workspace_registry ${includeRemoved ? '' : 'WHERE listed = 1'} ORDER BY path`,
      )
      .map(fromSqlRow)
  }
}

type SqlWorkspaceRow = {
  path: string
  name: string
  workspace_id: string
  revision: number
  last_used_at: string | null
}

function fromSqlRow(row: SqlWorkspaceRow): WorkspaceRow {
  return {
    path: row.path,
    name: row.name,
    workspaceId: row.workspace_id,
    revision: row.revision,
    lastUsedAt: row.last_used_at,
  }
}

function readRestoreRoots(
  store: WorkspaceStore,
  root: string,
  extras: readonly string[],
): Map<string, RegisteredWorkspaceRoot> {
  const paths = new Set([root, ...extras])
  const roots = new Map<string, RegisteredWorkspaceRoot>()
  const table = store.rows === WorkspaceIndex.prototype.rows ? workspaceIndexTables.get(store) : undefined
  if (table) {
    const rows = table.all<Pick<SqlWorkspaceRow, 'path' | 'workspace_id' | 'revision'> & { listed: number }>(
      `SELECT path, workspace_id, revision, listed FROM workspace_registry WHERE path IN (${[...paths].map(() => '?').join(', ')})`,
      [...paths],
    )
    for (const row of rows)
      roots.set(row.path, {
        path: row.path,
        workspaceId: row.workspace_id,
        revision: row.revision,
        listed: row.listed === 1,
      })
  } else {
    for (const { path, workspaceId, revision } of store.rows())
      if (paths.has(path)) roots.set(path, { path, workspaceId, revision, listed: true })
    if (!roots.has(root)) {
      const archived = store.rows(true).find((row) => row.path === root)
      if (archived)
        roots.set(root, {
          path: archived.path,
          workspaceId: archived.workspaceId,
          revision: archived.revision,
          listed: false,
        })
    }
  }
  return roots
}

function sameRegisteredRoot(
  current: RegisteredWorkspaceRoot | undefined,
  initial: RegisteredWorkspaceRoot,
): boolean {
  return (
    current?.path === initial.path &&
    current.workspaceId === initial.workspaceId &&
    current.revision === initial.revision &&
    current.listed === initial.listed
  )
}

function sameBinding(left: WorkspaceBindingRecord, right: WorkspaceBindingRecord): boolean {
  const extras = left.extraRoots ?? []
  const otherExtras = right.extraRoots ?? []
  return (
    left.workspaceId === right.workspaceId &&
    left.revision === right.revision &&
    left.canonicalRoot === right.canonicalRoot &&
    extras.length === otherExtras.length &&
    extras.every((path, index) => path === otherExtras[index])
  )
}

export class MemoryWorkspaceStore implements WorkspaceStore {
  private readonly entries = new Map<string, WorkspaceRow>()
  private readonly removed = new Set<string>()

  put(directory: WorkspaceDirectory, _registeredAt: string): WorkspaceRow {
    const existing = this.entries.get(directory.path)
    const entry: WorkspaceRow = {
      path: directory.path,
      name: directory.name,
      workspaceId: workspaceIdFor(directory.path),
      revision: existing?.revision ?? 1,
      lastUsedAt: existing?.lastUsedAt ?? null,
    }
    this.removed.delete(entry.workspaceId)
    this.entries.set(directory.path, entry)
    return { ...entry }
  }

  touch(path: string, usedAt: string): void {
    const existing = this.entries.get(path)
    if (existing) this.entries.set(path, { ...existing, lastUsedAt: usedAt })
  }

  remove(workspaceId: string, archive: () => void): void {
    archive()
    this.removed.add(workspaceId)
  }

  rows(includeRemoved = false): WorkspaceRow[] {
    return [...this.entries.values()]
      .filter((entry) => includeRemoved || !this.removed.has(entry.workspaceId))
      .map((entry) => ({ ...entry }))
  }
}

export type { WorkspaceBindingEnvelope, WorkspaceBindingRecord } from '../workspace-binding.js'

export interface WorkspaceBindingStore {
  get(sessionKey: string): WorkspaceBindingRecord | undefined
  putIfAbsent(binding: WorkspaceBindingRecord): WorkspaceBindingRecord
  keys(): string[]
}

function parseExtraRoots(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed) || parsed.some((root) => typeof root !== 'string'))
    throw new Error('workspace binding extra directories are corrupt')
  return parsed as string[]
}

export class WorkspaceBindingIndex implements WorkspaceBindingStore {
  constructor(private readonly table: TableHandle) {
    ensure(
      table,
      `CREATE TABLE IF NOT EXISTS workspace_bindings (
        session_key TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        canonical_root TEXT NOT NULL
      )`,
    )
    // Extra directories live beside the binding, write-once with it. A binding without a row here
    // has none, which is what every binding written before they existed means.
    ensure(
      table,
      `CREATE TABLE IF NOT EXISTS workspace_binding_extra_roots (
        session_key TEXT PRIMARY KEY,
        roots TEXT NOT NULL
      )`,
    )
    ensure(
      table,
      `CREATE VIEW IF NOT EXISTS context_workspace_bindings AS
      SELECT b.session_key, b.workspace_id, b.revision, b.canonical_root, e.roots
      FROM workspace_bindings b LEFT JOIN workspace_binding_extra_roots e USING(session_key)`,
    )
  }

  get(sessionKey: string): WorkspaceBindingRecord | undefined {
    const row = this.table.get<{
      session_key: string
      workspace_id: string
      revision: number
      canonical_root: string
      roots: string | null
    }>(
      `SELECT b.session_key, b.workspace_id, b.revision, b.canonical_root, e.roots
         FROM workspace_bindings b LEFT JOIN workspace_binding_extra_roots e ON e.session_key = b.session_key
        WHERE b.session_key = ?`,
      [sessionKey],
    )
    return row
      ? {
          sessionKey: row.session_key,
          workspaceId: row.workspace_id,
          revision: row.revision,
          canonicalRoot: row.canonical_root,
          ...(row.roots ? { extraRoots: parseExtraRoots(row.roots) } : {}),
        }
      : undefined
  }

  putIfAbsent(binding: WorkspaceBindingRecord): WorkspaceBindingRecord {
    this.table.transaction(() => {
      // Write-once: an existing binding is never touched, so extras cannot be added to it later.
      if (this.table.get('SELECT 1 FROM workspace_bindings WHERE session_key = ?', [binding.sessionKey]))
        return
      this.table.exec(
        'INSERT INTO workspace_bindings (session_key, workspace_id, revision, canonical_root) VALUES (?, ?, ?, ?)',
        [binding.sessionKey, binding.workspaceId, binding.revision, binding.canonicalRoot],
      )
      if (binding.extraRoots?.length)
        this.table.exec('INSERT INTO workspace_binding_extra_roots (session_key, roots) VALUES (?, ?)', [
          binding.sessionKey,
          JSON.stringify(binding.extraRoots),
        ])
    })
    const persisted = this.get(binding.sessionKey)
    if (!persisted) throw new Error('workspace binding was not persisted')
    return persisted
  }

  keys(): string[] {
    return this.table
      .all<{ session_key: string }>('SELECT session_key FROM workspace_bindings ORDER BY session_key')
      .map((row) => row.session_key)
  }
}

export class MemoryWorkspaceBindings implements WorkspaceBindingStore {
  private readonly entries = new Map<string, WorkspaceBindingRecord>()

  get(sessionKey: string): WorkspaceBindingRecord | undefined {
    const binding = this.entries.get(sessionKey)
    return binding ? { ...binding } : undefined
  }

  putIfAbsent(binding: WorkspaceBindingRecord): WorkspaceBindingRecord {
    const existing = this.entries.get(binding.sessionKey)
    if (existing) return { ...existing }
    this.entries.set(binding.sessionKey, { ...binding })
    return { ...binding }
  }

  keys(): string[] {
    return [...this.entries.keys()]
  }
}

const issuedBindings = new WeakSet<object>()

function issueBinding(binding: WorkspaceBindingRecord): WorkspaceBindingEnvelope {
  const envelope = Object.freeze({ version: 1 as const, ...binding }) as WorkspaceBindingEnvelope
  issuedBindings.add(envelope)
  return envelope
}

export function assertWorkspaceBindingEnvelope(value: unknown): asserts value is WorkspaceBindingEnvelope {
  if (!value || typeof value !== 'object' || !issuedBindings.has(value as object))
    throw new TypeError('workspace binding was not issued by the daemon authority')
}

export type WorkspaceDirectoryResolver = (path: string) => Promise<WorkspaceDirectory>

export class SessionWorkspaceConflictError extends Error {
  constructor(
    readonly sessionKey: string,
    readonly existingPath: string,
    readonly requestedPath: string,
  ) {
    super(`session workspace binding conflicts for ${sessionKey}`)
    this.name = 'SessionWorkspaceConflictError'
  }
}

/** Registered authority and durable history remain separate: history never creates an authority row. */
export class WorkspaceCatalog {
  private readonly usedSessionKeys: Set<string>
  private readonly registeredListeners = new Set<(workspaceId: string, root: string) => void>()
  private readonly boundListeners = new Set<(workspaceId: string, root: string) => void>()
  private readonly removedListeners = new Set<(workspaceId: string) => void>()

  constructor(
    private readonly store: WorkspaceStore,
    private readonly sessions: Pick<SessionWorkspacePort, 'put' | 'keys' | 'get' | 'metadata' | 'aggregate'>,
    private readonly resolve: WorkspaceDirectoryResolver,
    private readonly clock: () => number = () => Date.now(),
    private readonly bindings: WorkspaceBindingStore = new MemoryWorkspaceBindings(),
    /** Canonical daemon-managed root for chats; listed as `kind: 'chats'` and never removable. */
    private readonly chatsRoot?: string | ManagedChatRoots,
    /** Paths no extra directory may be, contain or lie inside. Without it, extra directories are refused. */
    private readonly extraRootGuard?: Readonly<{ protectedRoots: readonly string[] }>,
    readonly managedChatAuthority?: ManagedChatAuthority,
    private readonly createNamedDirectory?: (name: string) => Promise<string>,
  ) {
    this.usedSessionKeys = new Set(bindings.keys())
  }

  get managedChats(): ManagedChatRoots {
    return typeof this.chatsRoot === 'string' ? { current: this.chatsRoot } : (this.chatsRoot ?? {})
  }

  /** Filesystem normalization only. This method does not grant authority. */
  validate(path: string): Promise<WorkspaceDirectory> {
    return this.resolve(path)
  }

  sessionPath(sessionKey: string): string | undefined {
    return this.bindings.get(sessionKey)?.canonicalRoot
  }

  /** The extra directories bound to a session, in binding order; empty when it has none. */
  extraRoots(sessionKey: string): readonly string[] {
    return this.bindings.get(sessionKey)?.extraRoots ?? []
  }

  /** Observes explicit workspace registration so Skill discovery can watch it before a session exists. */
  onRegistered(listener: (workspaceId: string, root: string) => void): () => void {
    this.registeredListeners.add(listener)
    return () => {
      this.registeredListeners.delete(listener)
    }
  }

  /** Observes session bindings. Throwing from a listener does not veto a binding. */
  onBound(listener: (workspaceId: string, root: string) => void): () => void {
    this.boundListeners.add(listener)
    return () => {
      this.boundListeners.delete(listener)
    }
  }

  /** Observes workspace removal so Skill watchers can release directory handles immediately. */
  onRemoved(listener: (workspaceId: string) => void): () => void {
    this.removedListeners.add(listener)
    return () => {
      this.removedListeners.delete(listener)
    }
  }

  private notifyBound(binding: WorkspaceBindingRecord): void {
    for (const listener of this.boundListeners) {
      try {
        listener(binding.workspaceId, binding.canonicalRoot)
      } catch {
        // An advisory listener cannot undo the workspace binding.
      }
    }
  }

  /** No arbitrary paths: creation is supplied by the daemon's managed directory owner. */
  async ensure(name: string): Promise<WorkspaceEntry> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name))
      throw new Error('Invalid project name')
    const matches = (await this.list()).items.filter((row) => !row.kind && row.name === name)
    if (matches.length > 1) throw new Error('Ambiguous project name')
    const project = matches[0]
    if (project) {
      if (!project.available) throw this.notRegistered()
      await this.validate(project.path)
      return project
    }
    if (!this.createNamedDirectory) throw new Error('Managed project creation unavailable')
    return this.add(await this.createNamedDirectory(name))
  }

  async add(path: string): Promise<WorkspaceEntry> {
    const directory = await this.resolve(path)
    const row = this.store.put(directory, new Date(this.clock()).toISOString())
    for (const listener of this.registeredListeners) {
      try {
        listener(row.workspaceId, row.path)
      } catch {
        // An advisory listener cannot undo the workspace registration.
      }
    }
    return this.entry(row, this.sessionAggregate(), true)
  }

  /** Whether this catalog can admit extra directories at all; the daemon advertises it from here. */
  get admitsExtraRoots(): boolean {
    return this.extraRootGuard !== undefined
  }

  /**
   * The canonical form of an extra directory list for a workspace rooted at `root`. With `register`
   * the directories must also be registered, fresh workspaces that clear the protected roots.
   */
  async admitExtraRoots(root: string, paths: readonly string[], register = true): Promise<string[]> {
    if (paths.length === 0) return []
    if (!this.extraRootGuard) throw this.extraRootsUnavailable()
    const roots = await canonicalExtraRoots(root, paths, this.resolve)
    if (!register) return roots
    await assertNotProtected(roots, this.extraRootGuard.protectedRoots)
    for (const extra of roots) {
      const row = this.store.rows().find((candidate) => candidate.path === extra)
      if (!row) throw this.notRegistered()
      await this.assertFresh(row)
      this.assertListed(row)
    }
    return roots
  }

  async authorizeAndBind(
    sessionKey: string,
    path: string,
    extraPaths: readonly string[] = [],
  ): Promise<WorkspaceBindingEnvelope> {
    const directory = await this.resolve(path)
    const row = this.store.rows().find((candidate) => candidate.path === directory.path)
    if (!row) throw this.notRegistered()
    await this.assertFresh(row)
    this.assertListed(row)
    if (row.path === this.managedChats.legacy && !this.managedChatAuthority?.hasSource(sessionKey, row.path))
      throw this.notRegistered()
    const extraRoots = await this.admitExtraRoots(row.path, extraPaths)
    const requested: WorkspaceBindingRecord = {
      sessionKey,
      workspaceId: row.workspaceId,
      revision: row.revision,
      canonicalRoot: row.path,
      ...(extraRoots.length ? { extraRoots } : {}),
    }
    const persisted = this.bindings.putIfAbsent(requested)
    this.assertSameBinding(requested, persisted)
    this.sessions.put(sessionKey, row.path)
    if (!this.usedSessionKeys.has(sessionKey)) {
      this.usedSessionKeys.add(sessionKey)
      this.store.touch(row.path, new Date(this.clock()).toISOString())
    }
    this.notifyBound(persisted)
    return this.issueBinding(persisted)
  }

  /** Called only after the backend verified the durable parent/child relationship. */
  async restoreDerivedBinding(parentKey: string, childKey: string): Promise<WorkspaceBindingEnvelope> {
    const parent = await this.restoreBinding(parentKey)
    await this.managedChatAuthority?.bindDerived(parentKey, childKey)
    return parent
  }

  /**
   * `requestedExtra` asserts the session's extra directories: an empty or absent list asserts
   * nothing, a non-empty one must name exactly the directories the binding was created with.
   */
  async restoreBinding(
    sessionKey: string,
    requestedPath?: string,
    requestedExtra?: readonly string[],
  ): Promise<WorkspaceBindingEnvelope> {
    const persisted = this.bindings.get(sessionKey)
    if (!persisted)
      throw rpcError('SEMANTIC_REJECTED', {
        code: 'WORKSPACE_NOT_FOUND',
        sessionId: sessionKey,
        reason: 'session has no authoritative workspace binding',
      })
    const binding: WorkspaceBindingRecord = {
      ...persisted,
      ...(persisted.extraRoots ? { extraRoots: Object.freeze([...persisted.extraRoots]) } : {}),
    }
    const extras = binding.extraRoots ?? []
    const roots = readRestoreRoots(this.store, binding.canonicalRoot, extras)
    const row = roots.get(binding.canonicalRoot)
    if (
      !row ||
      row.workspaceId !== binding.workspaceId ||
      row.revision !== binding.revision ||
      row.path !== binding.canonicalRoot ||
      workspaceIdFor(row.path) !== row.workspaceId
    )
      throw this.staleRestore(sessionKey, 'workspace registry revision no longer matches the session binding')
    await this.assertFresh(row)
    if (requestedPath) {
      const requested = await this.resolve(requestedPath)
      if (requested.path !== binding.canonicalRoot)
        throw new SessionWorkspaceConflictError(sessionKey, binding.canonicalRoot, requested.path)
    }
    if (requestedExtra?.length) {
      const asked = await this.admitExtraRoots(binding.canonicalRoot, requestedExtra, false)
      if (asked.length !== extras.length || asked.some((root, index) => root !== extras[index]))
        throw rpcError('SEMANTIC_REJECTED', {
          code: 'ID_CONFLICT',
          sessionId: sessionKey,
          reason: 'session directories differ from the original request',
        })
    }
    if (
      binding.canonicalRoot === this.managedChats.legacy &&
      !(await this.managedChatAuthority?.authorizeExisting(sessionKey))
    )
      throw this.notRegistered()
    // A registry that no longer lists a bound extra directory must not keep granting it.
    const extraRows: RegisteredWorkspaceRoot[] = []
    for (const extra of extras) {
      const registered = roots.get(extra)
      if (!registered?.listed)
        throw this.staleRestore(
          sessionKey,
          'an extra directory of this session is no longer a registered workspace',
        )
      await this.assertFresh(registered)
      extraRows.push(registered)
    }
    const assertCurrent = () => {
      const currentBinding = this.bindings.get(sessionKey)
      if (
        binding.sessionKey !== sessionKey ||
        currentBinding?.sessionKey !== sessionKey ||
        !sameBinding(binding, currentBinding)
      )
        throw this.staleRestore(sessionKey, 'the authoritative workspace binding changed during restore')
      const current = readRestoreRoots(this.store, binding.canonicalRoot, extras)
      if (!sameRegisteredRoot(current.get(row.path), row))
        throw this.staleRestore(
          sessionKey,
          'workspace registry revision no longer matches the session binding',
        )
      for (const extra of extraRows)
        if (!sameRegisteredRoot(current.get(extra.path), extra))
          throw this.staleRestore(
            sessionKey,
            'an extra directory of this session changed registration during restore',
          )
    }
    return this.issueBinding(binding, () => {
      assertCurrent()
      // An already-archived main root can still restore, without notifying watchers.
      if (row.listed && this.boundListeners.size) {
        this.notifyBound(binding)
        // Listeners run synchronously and can remove a workspace before issuance.
        assertCurrent()
      }
    })
  }

  async historyPaths(signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted()
    const rows = this.store.rows()
    if (!rows.length) return []

    const pending = rows.values()
    const fresh = new Set<WorkspaceRow>()
    const check = async () => {
      for (const row of pending) {
        signal?.throwIfAborted()
        try {
          await this.assertFresh(row)
        } catch {
          continue
        }
        fresh.add(row)
      }
    }
    await Promise.all(Array.from({ length: Math.min(16, rows.length) }, check))
    signal?.throwIfAborted()

    const listed = new Map(this.store.rows().map((row) => [row.path, row]))
    return rows
      .filter((row) => {
        const current = listed.get(row.path)
        return fresh.has(row) && current?.workspaceId === row.workspaceId && current.revision === row.revision
      })
      .map((row) => row.path)
  }

  async list(): Promise<{ items: WorkspaceEntry[] }> {
    const aggregate = this.sessionAggregate()
    const items = await Promise.all(
      this.store.rows().map(async (row) => {
        let available = false
        try {
          await this.assertFresh(row)
          available = true
        } catch {
          available = false
        }
        return this.entry(row, aggregate, available)
      }),
    )
    items.sort(
      (left, right) =>
        (right.lastUsedAt ?? '').localeCompare(left.lastUsedAt ?? '') || left.path.localeCompare(right.path),
    )
    return { items }
  }

  /** No await between the running check and the transactional archive/list mutation. */
  remove(
    workspaceId: string,
    expectedRevision: number | undefined,
    sessions: { running(id: string): boolean; archive(id: string): void },
  ): { removed: boolean; archivedSessionCount: number } {
    const row = this.store.rows().find((candidate) => candidate.workspaceId === workspaceId)
    if (!row) return { removed: false, archivedSessionCount: 0 }
    if (row.path === this.managedChats.current || row.path === this.managedChats.legacy)
      throw rpcError('SEMANTIC_REJECTED', {
        code: 'WORKSPACE_MANAGED',
        reason: 'The chats workspace is managed by the daemon and cannot be removed.',
      })
    if (expectedRevision !== undefined && expectedRevision !== row.revision)
      throw rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_STALE', reason: 'workspace revision changed' })
    const keys = this.sessions.keys().filter((key) => this.sessions.get(key) === row.path)
    const running = keys.filter((key) => sessions.running(key))
    if (running.length)
      throw rpcError('SEMANTIC_REJECTED', {
        code: 'WORKSPACE_RUNNING',
        runningSessionCount: running.length,
        reason: 'Stop the running sessions before removing this project.',
      })
    this.store.remove(workspaceId, () => {
      for (const key of keys) sessions.archive(key)
    })
    for (const listener of this.removedListeners) {
      try {
        listener(workspaceId)
      } catch {
        // An advisory listener cannot undo the workspace removal.
      }
    }
    return { removed: true, archivedSessionCount: keys.length }
  }

  async bind(
    workspaceId: string | undefined,
    fallbackPath: string,
  ): Promise<{ workspaceId: string; path: string }> {
    let row: WorkspaceRow | undefined
    if (workspaceId) row = this.store.rows().find((candidate) => candidate.workspaceId === workspaceId)
    else {
      const fallback = await this.resolve(fallbackPath)
      row = this.store.rows().find((candidate) => candidate.path === fallback.path)
    }
    if (!row) throw this.notRegistered()
    await this.assertFresh(row)
    this.assertListed(row)
    return { workspaceId: row.workspaceId, path: row.path }
  }

  private assertListed(row: WorkspaceRow): void {
    if (
      !this.store
        .rows()
        .some(
          (current) =>
            current.workspaceId === row.workspaceId &&
            current.path === row.path &&
            current.revision === row.revision,
        )
    )
      throw this.notRegistered()
  }

  private entry(
    row: WorkspaceRow,
    aggregate: Map<string, { count: number; lastUsedAt: string | null }>,
    available: boolean,
  ): WorkspaceEntry {
    const fromSessions = aggregate.get(row.path)
    return {
      ...row,
      lastUsedAt:
        [row.lastUsedAt, fromSessions?.lastUsedAt]
          .filter((value): value is string => value !== null && value !== undefined)
          .sort()
          .at(-1) ?? null,
      sessionCount: fromSessions?.count ?? 0,
      available,
      ...(row.path === this.managedChats.current
        ? { kind: 'chats' as const, managedRole: 'current' as const }
        : row.path === this.managedChats.legacy
          ? { kind: 'chats' as const, managedRole: 'legacy' as const }
          : {}),
    }
  }

  private async issueBinding(
    binding: WorkspaceBindingRecord,
    beforeIssue?: () => void,
  ): Promise<WorkspaceBindingEnvelope> {
    const grant = await this.managedChatAuthority?.authorizeExisting(binding.sessionKey)
    if (
      binding.canonicalRoot === this.managedChats.legacy &&
      !grant &&
      !this.managedChatAuthority?.hasSource(binding.sessionKey, binding.canonicalRoot)
    )
      throw this.notRegistered()
    beforeIssue?.()
    return issueBinding({ ...binding, ...(grant ? { legacyChatReadGrant: grant } : {}) })
  }

  private async assertFresh(row: WorkspaceRoot): Promise<void> {
    const resolved = await this.resolve(row.path).catch(() => undefined)
    if (!resolved || resolved.path !== row.path || workspaceIdFor(row.path) !== row.workspaceId)
      throw rpcError('SEMANTIC_REJECTED', {
        code: 'WORKSPACE_STALE',
        reason: 'registered workspace no longer resolves to its canonical root',
      })
  }

  private assertSameBinding(requested: WorkspaceBindingRecord, persisted: WorkspaceBindingRecord): void {
    if (!sameBinding(requested, persisted))
      throw new SessionWorkspaceConflictError(
        requested.sessionKey,
        persisted.canonicalRoot,
        requested.canonicalRoot,
      )
  }

  private staleRestore(sessionKey: string, reason: string): ReturnType<typeof rpcError> {
    return rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_STALE', sessionId: sessionKey, reason })
  }

  private extraRootsUnavailable(): ReturnType<typeof rpcError> {
    return rpcError('SEMANTIC_REJECTED', {
      code: 'EXTRA_DIRECTORY_REFUSED',
      reason: 'this daemon does not admit extra directories',
    })
  }

  private notRegistered(): ReturnType<typeof rpcError> {
    return rpcError('SEMANTIC_REJECTED', {
      code: 'WORKSPACE_NOT_FOUND',
      reason: 'workspace is not registered',
    })
  }

  private sessionAggregate(): Map<string, { count: number; lastUsedAt: string | null }> {
    if (this.sessions.aggregate) return this.sessions.aggregate()
    const aggregate = new Map<string, { count: number; lastUsedAt: string | null }>()
    for (const key of this.sessions.keys()) {
      const path = this.sessions.get(key)
      if (!path) continue
      const current = aggregate.get(path) ?? { count: 0, lastUsedAt: null }
      const createdAt = this.sessions.metadata(key)?.createdAt || null
      aggregate.set(path, {
        count: current.count + 1,
        lastUsedAt:
          createdAt && (!current.lastUsedAt || createdAt > current.lastUsedAt)
            ? createdAt
            : current.lastUsedAt,
      })
    }
    return aggregate
  }
}
