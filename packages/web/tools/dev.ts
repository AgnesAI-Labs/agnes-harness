import { type BigIntStats, type FSWatcher, statSync, watch as watchDirectory } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { BuildFailure, Message } from 'esbuild'
import { presentationEntries } from '../../../tools/presentation-build.mjs'
import { webRoot } from './build.js'
import { type Changes, cleanDevBuildScratch, type DevBuildScratch, rebuildWebDev } from './dev-build.js'

const repository = resolve(webRoot, '../..')
const packages = join(repository, 'packages')
const debounceMs = 120
const rootInputs = new Set(['package.json', 'pnpm-lock.yaml', '.node-version'])
const generated = Object.keys(presentationEntries).flatMap((name) => {
  const root = join(packages, 'package-manager', 'bundled-plugins', name)
  return ['client-build.json', 'NOTICE', 'src/client.js'].map((file) => join(root, file))
})

function isWebSource(path: string): boolean {
  const rel = relative(repository, path)
  return (
    !!rel &&
    rel !== '..' &&
    !isAbsolute(rel) &&
    !rel.startsWith(`..${sep}`) &&
    !rel.split(sep).some((part) => part === 'node_modules' || part === 'dist')
  )
}

function watchRoots(inputs: Iterable<string>): Map<string, boolean> {
  const roots = new Map<string, boolean>([[repository, false]])
  for (const input of inputs) {
    if (!isWebSource(input)) continue
    const path = relative(packages, input)
    const segments = path.split(sep)
    const source = segments.findIndex((part) => part === 'src' || part === 'public' || part === 'tools')
    if (!input.startsWith(`${packages}${sep}`) || source < 0) {
      if (!roots.has(dirname(input))) roots.set(dirname(input), false)
      continue
    }
    // Recursive source roots catch repairs in newly created subdirectories even after a failed build.
    const directory = join(packages, ...segments.slice(0, source + 1))
    roots.set(directory, true)
    if (!roots.has(dirname(directory))) roots.set(dirname(directory), false)
  }
  return roots
}

function revision(path: string): BigIntStats | undefined {
  try {
    return statSync(path, { bigint: true, throwIfNoEntry: false })
  } catch {
    return undefined // An unreadable or unavailable path needs conservative invalidation.
  }
}

function sameFile(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  return !!before && !!after && before.ino === after.ino && before.dev === after.dev
}

function failedInputs(error: unknown): Set<string> {
  const paths = new Set<string>()
  const seen = new Set<object>()
  function visit(value: unknown) {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    const { location, notes, errors, cause } = value as Partial<Message & BuildFailure & Error>
    if (typeof location?.file === 'string' && location.file) paths.add(resolve(webRoot, location.file))
    if (Array.isArray(notes)) for (const note of notes) visit(note)
    if (Array.isArray(errors)) for (const error of errors) visit(error)
    visit(cause)
  }
  visit(error)
  return paths
}

function combine(left: Changes, right: Changes): Changes {
  return left === null || right === null ? null : new Set([...left, ...right])
}

export async function startWebDevBuild(options: { onRebuilt?: () => void } = {}) {
  let onRebuilt = options.onRebuilt
  let closed = false
  let ready = false
  let dirty: Changes = new Set()
  let debounce: ReturnType<typeof setTimeout> | undefined
  let buildPromise: Promise<void> | undefined
  const scratch: DevBuildScratch = { cleanup: new Set(), recovery: new Set() }
  const initialStart = BigInt(Date.now()) * 1_000_000n
  let current = await rebuildWebDev(undefined, null, () => false, scratch)
  if (!current) throw new Error('Initial Web build did not complete')
  let watchedRoots = watchRoots(current.inputs.keys())
  const watchers = new Map<string, { watcher: FSWatcher; recursive: boolean }>()
  let revisions = new Map<string, BigIntStats | undefined>()

  function updateRevisions() {
    const paths = new Set([...watchedRoots.keys(), ...(current?.inputs.keys() ?? [])])
    revisions = new Map(
      [...paths]
        .filter(isWebSource)
        .map((path) => [path, revisions.has(path) ? revisions.get(path) : revision(path)]),
    )
  }

  function catchNewInputs(prior: ReadonlyMap<string, unknown>, since: bigint) {
    const paths = new Set<string>()
    for (const path of current?.inputs.keys() ?? []) {
      if (prior.has(path)) continue
      const latest = revisions.get(path)
      if (latest && (latest.mtimeNs >= since || latest.ctimeNs >= since)) paths.add(path)
    }
    if (paths.size) schedule(paths)
  }

  function recordChange(event: string, path: string, after: BigIntStats | undefined): Changes | undefined {
    const before = revisions.get(path)
    revisions.set(path, after)
    if (!sameFile(before, after)) return null
    const unchanged = before?.mtimeNs === after?.mtimeNs && before?.ctimeNs === after?.ctimeNs
    if (before?.isDirectory() && after?.isDirectory()) return unchanged ? undefined : null
    if (!current?.inputs.has(path)) return null
    // Directory watches on macOS also report in-place edits as "rename". Real replacements
    // change inode, and moves report an absent or unknown path. Both still invalidate all groups.
    if (event === 'rename' && unchanged) return
    return new Set([path])
  }

  function reconcileStartup() {
    const inputs = new Set<string>()
    let fullRebuild = false
    for (const [path, before] of revisions) {
      const after = revision(path)
      if (!before && !after) continue
      const changes = recordChange('rename', path, after)
      if (changes === null) fullRebuild = true
      else if (changes) inputs.add(path)
    }
    if (fullRebuild) schedule(null)
    else if (inputs.size) schedule(inputs)
  }

  function updateWatchers() {
    for (const [directory, recursive] of watchedRoots) {
      const previous = watchers.get(directory)
      if (previous?.recursive === recursive) continue
      try {
        const watcher = watchDirectory(directory, { recursive }, (event, name) => {
          const file = name?.toString()
          if (directory === repository && file && !rootInputs.has(file)) return
          const child = file ? resolve(directory, file) : undefined
          // Some directory watchers report a notification for the directory itself by basename.
          const path = file === basename(directory) && child && !revision(child) ? directory : child
          if (
            path &&
            (!isWebSource(path) ||
              generated.some(
                (output) => path === output || (path.startsWith(`${output}.`) && path.endsWith('.tmp')),
              ))
          )
            return
          // Windows also reports a "change" of the folder that holds an edited file. Files added to
          // or removed from the folder are reported by their own names, so this one says nothing new.
          if (path && event === 'change' && !revisions.has(path) && revision(path)?.isDirectory()) return
          // Save exact paths until the build starts so an in-flight graph change can update their owners.
          const changes = path && revisions.has(path) ? recordChange(event, path, revision(path)) : null
          if (changes !== undefined) schedule(changes)
        })
        watcher.on('error', (error) => {
          if (closed || watchers.get(directory)?.watcher !== watcher) return
          console.error(`[web-dev] watcher failed for ${directory}`, error)
          watcher.close()
          watchers.delete(directory)
          schedule(null)
        })
        watchers.set(directory, { watcher, recursive })
        previous?.watcher.close()
      } catch (error) {
        console.error(`[web-dev] could not watch ${directory}`, error)
      }
    }
    for (const [directory, { watcher }] of watchers) {
      if (watchedRoots.has(directory)) continue
      watcher.close()
      watchers.delete(directory)
    }
  }

  async function rebuild() {
    while (ready && !closed) {
      ready = false
      const attempt = dirty
      dirty = new Set()
      try {
        const before = current?.inputs ?? new Map()
        const started = BigInt(Date.now()) * 1_000_000n
        const next = await rebuildWebDev(current, attempt, () => closed, scratch)
        if (closed || !next) return
        current = next
        watchedRoots = watchRoots(next.inputs.keys())
        updateRevisions()
        updateWatchers()
        catchNewInputs(before, started)
      } catch (error) {
        if (closed) return
        dirty = combine(attempt, dirty)
        for (const [directory, recursive] of watchRoots(failedInputs(error))) {
          watchedRoots.set(directory, recursive || watchedRoots.get(directory) === true)
        }
        updateRevisions()
        updateWatchers()
        console.error(
          scratch.recovery.size
            ? '[web-dev] frontend rebuild failed; the served output needs a full replacement'
            : '[web-dev] frontend rebuild failed; keeping the current page',
          error,
        )
        continue
      }
      try {
        onRebuilt?.()
      } catch (error) {
        console.error('[web-dev] reload notification failed', error)
      }
      console.log('[web-dev] frontend rebuilt')
    }
  }

  function schedule(changes: Changes) {
    if (closed) return
    dirty = combine(dirty, changes)
    ready = false
    clearTimeout(debounce)
    debounce = setTimeout(() => {
      ready = true
      buildPromise ??= rebuild().finally(() => {
        buildPromise = undefined
      })
    }, debounceMs)
  }

  updateRevisions()
  updateWatchers()
  catchNewInputs(new Map(), initialStart)
  // A native watcher can miss edits just after registration. Check the known revisions once
  // through the normal invalidation path, after the first debounce window.
  const startupCheck = setTimeout(reconcileStartup, debounceMs)
  return {
    setOnRebuilt(callback: () => void): void {
      if (!closed) onRebuilt = callback
    },
    async close(): Promise<void> {
      closed = true
      onRebuilt = undefined
      clearTimeout(startupCheck)
      clearTimeout(debounce)
      for (const { watcher } of watchers.values()) watcher.close()
      watchers.clear()
      await buildPromise
      const cleanupFailure = await cleanDevBuildScratch(scratch)
      if (cleanupFailure) console.error('[web-dev] scratch cleanup failed during close', cleanupFailure)
      revisions.clear()
      watchedRoots.clear()
      dirty = new Set()
      current = undefined
    },
  }
}
