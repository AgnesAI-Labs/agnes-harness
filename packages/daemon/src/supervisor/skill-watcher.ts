import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, realpathSync, statSync, watch as watchFs } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readContextConfig } from '@agnes/base'
import type { WorkspaceCatalog } from '@agnes/daemon-foundation/storage/workspaces'
import { agnesHome } from '@agnes/host'
import type { ResourceAuthority, ResourceControlService } from '@agnes/resource-control-store'
import { skillRoots } from '@agnes/resource-control-worker'

/** No rootKey means every root, scoped to `workspaceId` for the project one. */
export type SkillRefreshTarget = Readonly<{ rootKey?: string; workspaceId?: string }>
export type WatchHandle = Readonly<{ close(): void }>
export type WatchFn = (
  path: string,
  recursive: boolean,
  onEvent: (file: string | null) => void,
  onError: (error: unknown) => void,
) => WatchHandle
export type SkillWatcher = Readonly<{
  /** Schedules a refresh of `target` as if one of its files had changed. */
  changed(target: SkillRefreshTarget): void
  watchRoot(
    target: { rootKey: string },
    path: string | readonly string[],
    options?: { followLinks?: boolean },
  ): void
  watchWorkspace(
    workspaceId: string,
    paths: string | readonly string[],
    options?: { refresh?: boolean },
  ): void
  unwatchWorkspace?(workspaceId: string): void
  close(): Promise<void>
}>

// A Skill entry plus attachments up to four segments below it; dot folders and node_modules never count.
const MAX_SEGMENTS = 5
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

/** Whether a path relative to a Skill root can change some Skill's revision. */
export function isSkillChange(file: string | null): boolean {
  if (file === null) return true
  const parts = file.split(/[\\/]+/).filter(Boolean)
  return (
    parts.length <= MAX_SEGMENTS && parts.every((part) => !part.startsWith('.') && part !== 'node_modules')
  )
}

export type SkillLink = Readonly<{ path: string; dir: boolean }>

/** Resolved targets of the linked entries directly under a user Skill root. */
function nodeLinks(root: string): readonly SkillLink[] {
  const found: SkillLink[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    try {
      const path = realpathSync(join(root, entry.name))
      found.push({ path, dir: statSync(path).isDirectory() })
    } catch {
      // Ignore broken links; the next scan can observe a repaired target.
    }
  }
  return found
}

/**
 * The spelling a directory is handed to the platform watcher in. On Windows, libuv reports each
 * change under the long name of the watched directory, and the version Node ships aborts the
 * whole process when that directory was given with an 8.3 short name (C:\\Users\\ABCDEF~1). The
 * native resolver expands those names. A path it cannot resolve is passed on unchanged, so the
 * watcher reports the failure as it would have.
 */
export function watchedPath(
  path: string,
  windows: boolean = process.platform === 'win32', // guards-allow-platform: libuv short-name watch abort.
  resolveNative: (path: string) => string = realpathSync.native,
): string {
  if (!windows) return path
  try {
    return resolveNative(path)
  } catch {
    return path
  }
}

const nodeWatch: WatchFn = (path, recursive, onEvent, onError) => {
  const watcher = watchFs(watchedPath(path), { recursive, persistent: false }, (_event, file) =>
    onEvent(typeof file === 'string' ? file : null),
  )
  watcher.on('error', onError)
  return { close: () => watcher.close() }
}

function nearestExisting(path: string, exists: (path: string) => boolean): string {
  let ancestor = dirname(path)
  while (!exists(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor)
  return ancestor
}

function syncSkillLinks(
  path: string,
  followLinks: boolean,
  listLinks: (root: string) => readonly SkillLink[],
  linked: Map<string, WatchHandle>,
  watch: WatchFn,
  onChange: () => void,
): void {
  if (!followLinks) return
  let found: readonly SkillLink[] = []
  try {
    found = listLinks(path)
  } catch {
    // An unreadable link list cannot authorize additional watches.
  }
  const wanted = new Map(found.map((link) => [link.path, link]))
  for (const [linkPath, linkHandle] of linked)
    if (!wanted.has(linkPath)) {
      linkHandle.close()
      linked.delete(linkPath)
    }
  for (const link of wanted.values()) {
    if (linked.has(link.path)) continue
    try {
      let linkHandle: WatchHandle | undefined
      const isCurrent = () => linkHandle !== undefined && linked.get(link.path) === linkHandle
      const onEvent = (file: string | null) => {
        if (isCurrent() && (!link.dir || isSkillChange(file === null ? null : `linked/${file}`))) onChange()
      }
      const drop = () => {
        if (!isCurrent()) return
        linked.get(link.path)?.close()
        linked.delete(link.path)
      }
      linkHandle = watch(link.path, link.dir, onEvent, drop)
      linked.set(link.path, linkHandle)
    } catch {
      // Watch setup races with removal; the next scan retries.
    }
  }
}

type SkillRefreshOptions = {
  refresh(target: SkillRefreshTarget, signal: AbortSignal): Promise<void>
  debounceMs?: number
  log?: Pick<Console, 'warn'>
}

function createSkillRefreshQueue(o: SkillRefreshOptions, signal: AbortSignal) {
  // Matches dsh's write-stability threshold: a file counts as changed once quiet for 200 ms.
  const debounceMs = o.debounceMs ?? 200
  const targetKey = (target: SkillRefreshTarget) => `${target.rootKey ?? '*'}\0${target.workspaceId ?? ''}`
  type Pending = {
    timer: ReturnType<typeof setTimeout> | undefined
    running: Promise<void> | undefined
    dirty: boolean
  }
  const pending = new Map<string, Pending>()

  const discardPending = (key: string, state: Pending) => {
    clearTimeout(state.timer)
    state.timer = undefined
    state.dirty = false
    if (!state.running) pending.delete(key)
  }

  const schedule = (target: SkillRefreshTarget) => {
    if (signal.aborted) return
    const key = targetKey(target)
    const current: Pending = pending.get(key) ?? { timer: undefined, running: undefined, dirty: false }
    pending.set(key, current)
    if (current.running) {
      current.dirty = true
      return
    }
    clearTimeout(current.timer)
    current.timer = setTimeout(() => {
      current.timer = undefined
      current.running = o
        .refresh(target, signal)
        .catch((error) =>
          o.log?.warn(`skill watcher: refresh of ${target.rootKey ?? 'every root'} failed: ${String(error)}`),
        )
        .finally(() => {
          current.running = undefined
          if (current.dirty) {
            current.dirty = false
            schedule(target)
          }
        })
    }, debounceMs)
    current.timer.unref?.()
  }

  return {
    schedule,
    discardRoot(rootKey: string) {
      const key = targetKey({ rootKey })
      const state = pending.get(key)
      if (state) discardPending(key, state)
    },
    discardWorkspace(workspaceId: string) {
      const suffix = `\0${workspaceId}`
      for (const [key, state] of pending) {
        if (key.endsWith(suffix)) discardPending(key, state)
      }
    },
    async close() {
      const running = [...pending.values()].map((state) => {
        clearTimeout(state.timer)
        return state.running
      })
      await Promise.allSettled(running)
    },
  }
}

/**
 * Watches Skill roots and refreshes the matching resource-control source after a change. Refreshes
 * are debounced per target and never overlap: changes seen while one runs trigger one follow-up.
 */
export function createSkillWatcher(
  o: SkillRefreshOptions & {
    retryMs?: number
    maxWorkspaces?: number
    watch?: WatchFn
    exists?: (path: string) => boolean
    links?: (root: string) => readonly SkillLink[]
  },
): SkillWatcher {
  const retryMs = o.retryMs ?? 5000
  const maxWorkspaces = o.maxWorkspaces ?? 128
  const watch = o.watch ?? nodeWatch
  const avoidAncestorHold = !o.watch && process.platform === 'win32' // guards-allow-platform: Windows ReadDirectoryChangesW locks watched ancestor folders.
  const exists = o.exists ?? existsSync
  const lifetime = new AbortController()
  const roots = new Map<string, () => void>()
  const workspaces = new Map<string, () => void>()
  const refreshQueue = createSkillRefreshQueue(o, lifetime.signal)
  const { schedule } = refreshQueue
  const listLinks = o.links ?? nodeLinks
  // Watches `path` recursively when it exists, otherwise its nearest existing ancestor until it appears.
  // With `followLinks`, the target of each linked entry is watched too: a recursive watch stops at links.
  const arm = (
    target: SkillRefreshTarget,
    path: string,
    followLinks = false,
    pollMissing = false,
  ): (() => void) => {
    let handle: WatchHandle | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let generation = 0
    let missing = false
    let stopped = false
    const linked = new Map<string, WatchHandle>()
    const syncLinks = () =>
      syncSkillLinks(path, followLinks, listLinks, linked, watch, () => schedule(target))
    const cancelRetry = () => {
      clearTimeout(retry)
      retry = undefined
    }
    const retryAfter = (run: () => void, delay = retryMs) => {
      retry = setTimeout(() => {
        retry = undefined
        if (!stopped && !lifetime.signal.aborted) run()
      }, delay)
      retry.unref?.()
    }
    const resetWatches = () => {
      generation++
      handle?.close()
      handle = undefined
      for (const linkHandle of linked.values()) linkHandle.close()
      linked.clear()
    }
    const probeMissing = () => {
      if (exists(path)) start()
      else retryAfter(probeMissing)
    }
    function start(): void {
      if (stopped || lifetime.signal.aborted) return
      resetWatches()
      const current = generation
      const fail = (error: unknown) => {
        if (current !== generation) return
        cancelRetry()
        resetWatches()
        o.log?.warn(`skill watcher: watching ${target.rootKey} failed: ${String(error)}`)
        retryAfter(start)
      }
      try {
        if (exists(path)) {
          cancelRetry()
          if (missing) schedule(target)
          missing = false
          handle = watch(
            path,
            true,
            (file) => {
              if (current !== generation) return
              if (!exists(path)) {
                start()
                schedule(target)
                return
              }
              syncLinks()
              if (isSkillChange(file)) schedule(target)
            },
            fail,
          )
          syncLinks()
          return
        }
        missing = true
        if (avoidAncestorHold) {
          retryAfter(start, 1000)
          return
        }
        const ancestor = nearestExisting(path, exists)
        handle = watch(
          ancestor,
          false,
          () => {
            if (current === generation) start()
          },
          fail,
        )
        // Directories created between the probe and the watch raised no event.
        if (exists(path) || nearestExisting(path, exists) !== ancestor) {
          start()
          return
        }
        // Keep the deadline across ancestor re-arms so unrelated events cannot defer the probe.
        if (pollMissing && retry === undefined) retryAfter(probeMissing)
      } catch (error) {
        fail(error)
      }
    }
    start()
    return () => {
      stopped = true
      cancelRetry()
      resetWatches()
    }
  }

  return Object.freeze({
    watchRoot(
      target: { rootKey: string },
      path: string | readonly string[],
      options?: { followLinks?: boolean },
    ) {
      if (lifetime.signal.aborted) return
      const stop = roots.get(target.rootKey)
      if (stop) {
        stop()
        refreshQueue.discardRoot(target.rootKey)
      }
      // skillRoots puts the built-in home directory first, before any custom directories.
      const stops = (typeof path === 'string' ? [path] : path).map((dir, index) =>
        arm(target, dir, options?.followLinks === true, target.rootKey === 'user-agnes' && index === 0),
      )
      roots.set(target.rootKey, () => {
        for (const stop of stops) stop()
      })
    },
    changed: schedule,
    watchWorkspace(workspaceId: string, paths: string | readonly string[], options?: { refresh?: boolean }) {
      if (lifetime.signal.aborted) return
      const target = { rootKey: 'workspace-agnes', workspaceId }
      const existing = workspaces.get(workspaceId)
      if (existing) {
        workspaces.delete(workspaceId)
        workspaces.set(workspaceId, existing)
        return
      }
      const stops = (typeof paths === 'string' ? [paths] : paths).map((path) => arm(target, path))
      workspaces.set(workspaceId, () => {
        for (const stop of stops) stop()
      })
      // Changes made while this workspace was not watched - before this daemon started, or after
      // it was evicted - were never observed.
      if (options?.refresh !== false) schedule(target)
      for (const [oldest, stop] of workspaces) {
        if (workspaces.size <= maxWorkspaces) break
        stop()
        workspaces.delete(oldest)
      }
    },
    unwatchWorkspace(workspaceId: string) {
      workspaces.get(workspaceId)?.()
      workspaces.delete(workspaceId)
      refreshQueue.discardWorkspace(workspaceId)
    },
    async close() {
      lifetime.abort(new Error('skill watcher closed'))
      for (const stop of [...roots.values(), ...workspaces.values()]) stop()
      roots.clear()
      workspaces.clear()
      await refreshQueue.close()
    },
  })
}

type PackageOperationFeed = Readonly<{
  subscribe(
    listener: (operation: Readonly<{ profile: string; operation: string; state: string }>) => void,
  ): () => void
}>
// `cancelled` is only reported for an abort proven to precede the package manager's commit.
const PACKAGE_SETTLED = new Set(['completed', 'failed', 'rolled-back'])

async function contextFileIdentity(file: string): Promise<string | undefined> {
  try {
    const stat = await lstat(file, { bigint: true })
    if (!stat.isFile() || stat.dev === 0n || stat.ino === 0n || stat.ctimeNs === 0n) return undefined
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}:${stat.mode}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

function pollCustomSkillRoots(
  home: string,
  onRoots: (roots: string[]) => void,
  log?: Pick<Console, 'warn'>,
): () => void {
  const file = join(home, 'context.json')
  // Start without a fingerprint: startup's synchronous read may have raced with a replacement.
  let validated: string | undefined
  let pollsSinceRead = 0
  let lastWarning: string | undefined
  let running = false
  let followUp = false
  let stopped = false

  const observe = () => contextFileIdentity(file).catch((error: unknown) => ({ error }))
  const check = async () => {
    try {
      const before = await observe()
      if (stopped) return
      pollsSinceRead++
      // Metadata is a read shortcut only. Revalidate every 30 polls even on an apparent match.
      if (typeof before === 'string' && before === validated && pollsSinceRead < 30) return
      validated = undefined
      pollsSinceRead = 0
      const next = readContextConfig(home).customSkillRoots
      const after = await observe()
      if (stopped) return
      // existsSync in the reader can also return false on denial; only ENOENT establishes absence.
      if (typeof before === 'object') throw before.error
      if (typeof after === 'object') throw after.error
      if (before !== after || (before === 'missing' && next.length > 0)) return
      onRoots(next)
      validated = before
      lastWarning = undefined
    } catch (error) {
      if (stopped) return
      const warning = String(error)
      if (warning === lastWarning) return
      lastWarning = warning
      log?.warn(`skill watcher: invalid context configuration: ${warning}`)
    }
  }
  const timer = setInterval(async () => {
    if (running) {
      followUp = true
      return
    }
    running = true
    try {
      do {
        followUp = false
        await check()
      } while (followUp && !stopped)
    } finally {
      running = false
    }
  }, 1000)
  timer.unref()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/**
 * Starts the daemon's Skill watcher: the user roots immediately, the daemon's own workspace when it
 * was launched for one, every other workspace once registered or bound, and package Skills after
 * each settled package operation (install, trust, enable and the rest all change that inventory).
 */
export async function startSkillWatcher(o: {
  service: ResourceControlService
  profile: string
  catalog: WorkspaceCatalog
  packages?: PackageOperationFeed
  defaultWorkspaceRoot?: string
  env?: NodeJS.ProcessEnv
  log?: Pick<Console, 'warn'>
}): Promise<SkillWatcher> {
  const env = o.env ?? process.env
  const agnesHomeDir = agnesHome(env)
  const homes = {
    importUserSkills: env.AGNES_SKILLS_IMPORT_USER === '1',
    osHomeDir: env.HOME ?? env.USERPROFILE ?? homedir(),
    agnesHomeDir,
    customRoots: readContextConfig(agnesHomeDir).customSkillRoots,
  }
  const workspaceSkills = (workspaceRoot: string) =>
    (skillRoots({ workspaceRoot, ...homes })[0]?.dirs ?? []).map((dir) => dir.path)
  const watcher = createSkillWatcher({
    refresh: refreshThroughService(o.service, o.profile),
    ...(o.log ? { log: o.log } : {}),
  })
  for (const root of skillRoots({ workspaceRoot: homes.agnesHomeDir, ...homes })) {
    if (root.rootKey !== 'workspace-agnes')
      watcher.watchRoot(
        { rootKey: root.rootKey },
        (root.dirs ?? [{ path: root.path }]).map((dir) => dir.path),
        { followLinks: root.scope === 'user' },
      )
  }
  let customIdentity = JSON.stringify(homes.customRoots)
  const stopConfigPoll = pollCustomSkillRoots(
    agnesHomeDir,
    (next) => {
      const identity = JSON.stringify(next)
      if (identity === customIdentity) return
      customIdentity = identity
      homes.customRoots = next
      const root = skillRoots({ workspaceRoot: homes.agnesHomeDir, ...homes }).find(
        (r) => r.rootKey === 'user-agnes',
      )
      if (root)
        watcher.watchRoot(
          { rootKey: root.rootKey },
          (root.dirs ?? [{ path: root.path }]).map((dir) => dir.path),
          { followLinks: true },
        )
      watcher.changed({ rootKey: 'user-agnes' })
    },
    o.log,
  )
  const stopRegistered = o.catalog.onRegistered((workspaceId, root) =>
    watcher.watchWorkspace(workspaceId, workspaceSkills(root)),
  )
  const stopBound = o.catalog.onBound((workspaceId, root) =>
    watcher.watchWorkspace(workspaceId, workspaceSkills(root)),
  )
  const stopRemoved = o.catalog.onRemoved?.((workspaceId) => watcher.unwatchWorkspace?.(workspaceId))
  const stopPackages = o.packages?.subscribe((operation) => {
    if (operation.profile !== o.profile || operation.operation === 'inspect') return
    if (PACKAGE_SETTLED.has(operation.state)) watcher.changed({ rootKey: 'package' })
  })
  let defaultWorkspaceId: string | undefined
  if (o.defaultWorkspaceRoot) {
    try {
      const bound = await o.catalog.bind(undefined, o.defaultWorkspaceRoot)
      watcher.watchWorkspace(bound.workspaceId, workspaceSkills(bound.path), { refresh: false })
      defaultWorkspaceId = bound.workspaceId
    } catch (error) {
      o.log?.warn(`skill watcher: default workspace is not watched: ${String(error)}`)
    }
  }
  // Nothing that changed while the daemon was down raised an event. One scan covers every root; it
  // is scoped to a workspace so other workspaces' records stay as they are. Without one, the user
  // roots are refreshed one by one instead.
  if (defaultWorkspaceId) watcher.changed({ workspaceId: defaultWorkspaceId })
  else
    for (const root of skillRoots({ workspaceRoot: homes.agnesHomeDir, ...homes }))
      if (root.rootKey !== 'workspace-agnes') watcher.changed({ rootKey: root.rootKey })
  return Object.freeze({
    ...watcher,
    close: () => {
      stopConfigPoll()
      stopBound()
      stopRemoved?.()
      stopRegistered()
      stopPackages?.()
      return watcher.close()
    },
  })
}

const WATCHER_AUTHORITY: ResourceAuthority = {
  audience: 'admin',
  principalId: 'system:skill-watcher',
  clientId: 'skill-watcher',
  permissions: ['skills.refresh', 'resources.read'],
}

/** Submits `skills.refresh` as the watcher principal and resolves once the operation is terminal. */
export function refreshThroughService(
  service: ResourceControlService,
  profile: string,
  options: { pollMs?: number } = {},
): (target: SkillRefreshTarget, signal: AbortSignal) => Promise<void> {
  const pollMs = options.pollMs ?? 250
  return async (target, signal) => {
    const receipt = (await service.call(
      '_agnes/v1/skills.refresh',
      { profile, clientId: WATCHER_AUTHORITY.clientId, commandId: randomUUID(), ...target },
      WATCHER_AUTHORITY,
    )) as { operationId: string }
    while (!signal.aborted) {
      const operation = (await service.call(
        '_agnes/v1/resources.operation.get',
        { profile, operationId: receipt.operationId },
        WATCHER_AUTHORITY,
      )) as { state: string }
      if (TERMINAL.has(operation.state)) return
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }
}
