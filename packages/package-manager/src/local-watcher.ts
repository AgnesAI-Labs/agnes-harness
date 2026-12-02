import { existsSync, type FSWatcher, mkdirSync, statSync, watch } from 'node:fs'
import { nativeRealpathSync } from '@agnes/system-node/realpath'
import type { LocalPluginRoots } from './local-source.js'

/** Implemented by the generation owner; watcher never mutates Host registries. */
export interface LocalPluginReload {
  reloadPlugin(id: string): Promise<void>
}
export interface LocalPluginWatcher {
  refresh(): Promise<void>
  unwatchWorkspace?(): void
  rewatchWorkspace?(): void
  close(): Promise<void>
}

export function watchLocalPlugins(options: {
  roots: LocalPluginRoots
  scan(): Promise<readonly string[]>
  reload?: LocalPluginReload
  onError?(id: string | undefined, error?: unknown): void
  debounceMs?: number
  /** Avoid creating or locking an absent workspace root on startup (prevents Windows folder locks). */
  lazyWorkspace?: boolean
}): LocalPluginWatcher {
  let closed = false
  let workspaceStopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let workspacePoll: ReturnType<typeof setTimeout> | undefined
  let workspaceWatcher: FSWatcher | undefined
  let pending: Promise<void> = Promise.resolve()
  let failedScans = 0
  const watchers: FSWatcher[] = []
  const later = (ms: number) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      refresh().catch(() => {})
    }, ms)
    timer.unref()
  }
  // The returned run rejects when its scan fails; the serialized chain itself never does.
  const refresh = () => {
    const run = pending.then(async () => {
      if (closed) return
      const changed = await options.scan()
      failedScans = 0
      for (const id of changed) {
        if (!options.reload) continue // Pending generation-owner binding; inventory says restart-required.
        try {
          await options.reload.reloadPlugin(id)
        } catch (error) {
          options.onError?.(id, error)
        }
      }
    })
    pending = run.catch((error: unknown) => {
      options.onError?.(undefined, error)
      // A failed scan (e.g. a busy profile lock) must not drop the edit that triggered it.
      // ponytail: fixed 3 retries 1s apart; a longer outage still needs the next edit or Rescan.
      if (!closed && ++failedScans <= 3) later(1_000)
    })
    return run
  }
  const schedule = (_event: string, filename: string | Buffer | null) => {
    if (
      closed ||
      filename
        ?.toString()
        .split(/[\\/]/)
        .some((part) => ['node_modules', '.git'].includes(part))
    )
      return
    later(options.debounceMs ?? 100)
  }
  const unwatchWorkspace = () => {
    workspaceStopped = true
    clearTimeout(workspacePoll)
    workspacePoll = undefined
    workspaceWatcher?.close()
    workspaceWatcher = undefined
  }
  const scheduleWorkspacePoll = (delayMs: number, wasAbsent: boolean) => {
    clearTimeout(workspacePoll)
    workspacePoll = setTimeout(() => {
      workspacePoll = undefined
      if (closed || workspaceStopped) return
      if (armWorkspace() && wasAbsent) later(options.debounceMs ?? 100)
    }, delayMs)
    workspacePoll.unref()
  }
  const armWorkspace = (): boolean => {
    if (closed || workspaceStopped) return false
    clearTimeout(workspacePoll)
    workspacePoll = undefined
    workspaceWatcher?.close()
    workspaceWatcher = undefined
    const root = options.roots.workspace
    if (!existsSync(root)) {
      scheduleWorkspacePoll(1_000, true)
      return false
    }
    try {
      if (!statSync(root).isDirectory()) {
        options.onError?.(undefined)
        scheduleWorkspacePoll(5_000, false)
        return false
      }
      const current = watch(
        nativeRealpathSync(root),
        { recursive: true, persistent: false },
        (event, filename) => {
          if (workspaceWatcher !== current || closed || workspaceStopped) return
          if (!existsSync(root)) {
            armWorkspace()
            schedule(event, filename)
            return
          }
          schedule(event, filename)
        },
      )
      workspaceWatcher = current
      current.on('error', () => {
        if (workspaceWatcher !== current || closed || workspaceStopped) return
        workspaceWatcher = undefined
        current.close()
        const gone = !existsSync(root)
        if (gone) later(options.debounceMs ?? 100)
        else options.onError?.(undefined)
        scheduleWorkspacePoll(gone ? 1_000 : 5_000, gone)
      })
      return true
    } catch {
      const gone = !existsSync(root)
      if (!gone) options.onError?.(undefined)
      scheduleWorkspacePoll(gone ? 1_000 : 5_000, gone)
      return false
    }
  }
  const rewatchWorkspace = () => {
    if (closed || !workspaceStopped) return
    workspaceStopped = false
    if (options.lazyWorkspace) {
      if (armWorkspace()) later(options.debounceMs ?? 100)
      return
    }
    mkdirSync(options.roots.workspace, { recursive: true })
    const current = watch(
      nativeRealpathSync(options.roots.workspace),
      { recursive: true, persistent: false },
      schedule,
    )
    workspaceWatcher = current
    current.on('error', () => {
      if (workspaceWatcher === current) options.onError?.(undefined)
    })
  }
  try {
    mkdirSync(options.roots.home, { recursive: true })
    // Watch the native spelling: on Windows libuv reports changes under the long name of the
    // watched directory and aborts the whole process (fs-event.c `!_wcsnicmp(filename, dir,
    // dirlen)`) when the root was given with an 8.3 short name. See daemon skill-watcher.
    const homeWatcher = watch(
      nativeRealpathSync(options.roots.home),
      { recursive: true, persistent: false },
      schedule,
    )
    homeWatcher.on('error', () => options.onError?.(undefined))
    watchers.push(homeWatcher)
    if (options.lazyWorkspace) {
      armWorkspace()
    } else {
      mkdirSync(options.roots.workspace, { recursive: true })
      workspaceWatcher = watch(
        nativeRealpathSync(options.roots.workspace),
        { recursive: true, persistent: false },
        schedule,
      )
      workspaceWatcher.on('error', () => options.onError?.(undefined))
    }
  } catch (error) {
    unwatchWorkspace()
    for (const watcher of watchers) watcher.close()
    throw error
  }
  return {
    refresh,
    unwatchWorkspace,
    rewatchWorkspace,
    async close() {
      closed = true
      clearTimeout(timer)
      unwatchWorkspace()
      for (const watcher of watchers) watcher.close()
      await pending
    },
  }
}
