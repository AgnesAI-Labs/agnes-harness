import { existsSync, lstatSync, type Stats } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { nativeRealpathSync } from '@agnes/system-node/realpath'
import { sameFileObservation, withFreshDigests } from './directory-digest.js'
import { PackageError } from './errors.js'
import { canonical, readStaticJson } from './integrity.js'
import {
  type InstalledInventory,
  inventoryScope,
  readInventoryAsync,
  readObservedInventory,
} from './inventory.js'
import type { createInventoryReads } from './inventory-boundary.js'
import { type Lockfile, withLock } from './lockfile.js'
import {
  activePackageVerification,
  invalidatePackageVerification,
  observePackageVerification,
  withoutPackageVerification,
  withPackageVerification,
} from './verification-operation.js'

type InventoryOptions = Parameters<typeof inventoryScope>[1]
type InventoryMode = 'ordinary' | 'fresh' | 'capture'
type Request = Readonly<{ fresh?: boolean; settled?: boolean; purpose?: 'asset-delivery' }>

export function runtimeInventoryRecoveryPending(directory: string): boolean {
  return [
    '.agnes-runtime-transaction.json',
    '.agnes-runtime-transaction.json.tmp',
    '.agnes-runtime-snapshots.json.tmp',
  ].some((name) => lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined)
}

function recoveryPending(directory: string): boolean {
  return (
    existsSync(join(directory, '.agnes-package-transaction.json')) ||
    runtimeInventoryRecoveryPending(directory)
  )
}

function runtimeState(directory: string) {
  const file = join(directory, '.agnes-runtime-snapshots.json')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  // The existing runtime verifier handles an invalid state and reports its usual error.
  if (!stat.isFile()) throw new PackageError('E_LOCK_MISMATCH', 'runtime snapshot state is not a file')
  return readStaticJson(file)
}

function capture(lock: Lockfile, options: InventoryOptions) {
  const ceiling = [...(options.ceiling ?? lock.policySnapshot.capabilityCeiling)]
  const builtins = new Map(
    Object.entries(lock.packages).flatMap(([id, entry]) =>
      entry.trust === 'builtin' ? [[id, options.builtinDirectory?.(id)] as const] : [],
    ),
  )
  const scope = inventoryScope(lock, { ...options, ceiling, builtinDirectory: (id) => builtins.get(id) })
  const state = canonical({
    lock,
    ceiling,
    builtins: [...builtins],
    capabilityPolicy: scope.capabilityPolicy,
    sourceConfig: scope.sourceConfig,
    runtime: runtimeState(options.profileDir),
  })
  return { scope, state }
}

type Tree = { directory: string; root: string; paths: ReadonlyMap<string, Stats> }

const treeChanged = () =>
  new PackageError('E_LOCK_MISMATCH', 'installed inventory tree changed during verification', {
    detail: { reason: 'tree-changed' },
  })

function treeStat(path: string): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch (error) {
    // A replaced ancestor can invalidate the path before its deferred directory check.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOTDIR' || code === 'ELOOP') return undefined
    throw error
  }
}

function checkTreeRoot(directory: string, root: string) {
  if (!treeStat(directory)?.isDirectory() || nativeRealpathSync(directory) !== root) throw treeChanged()
}

async function currentTrees(trees: readonly Tree[]) {
  // Share the budget across trees and count directory work too. Sample the clock between groups
  // of syscalls so slow metadata reads yield earlier without a Promise or clock read per file.
  let remaining = 256
  let deadline = performance.now() + 2
  const yieldDue = () => --remaining === 0 || (remaining % 16 === 0 && performance.now() >= deadline)
  const pause = async () => {
    await setImmediate()
    remaining = 256
    deadline = performance.now() + 2
  }
  let relinked = false
  for (const { directory, root, paths } of trees) {
    if (yieldDue()) await pause()
    checkTreeRoot(directory, root)
    const directories: [string, Stats][] = []
    for (const [file, observed] of paths) {
      if (yieldDue()) await pause()
      if (observed.isDirectory()) {
        directories.push([file, observed])
        continue
      }
      const current = treeStat(file)
      if (current && sameFileObservation(current, observed)) continue
      // Runtime generation creation can link stored files while holding its own lock.
      if (
        current?.isFile() &&
        observed.isFile() &&
        current.nlink !== observed.nlink &&
        current.dev === observed.dev &&
        current.ino === observed.ino &&
        current.size === observed.size &&
        current.mtimeMs === observed.mtimeMs
      ) {
        relinked = true
        continue
      }
      throw treeChanged()
    }
    // Check ancestors after their contents so a directory moved during an earlier batch is refused.
    for (let entry = directories.pop(); entry; entry = directories.pop()) {
      if (yieldDue()) await pause()
      const [path, observed] = entry
      const current = treeStat(path)
      if (!current?.isDirectory() || !sameFileObservation(current, observed)) throw treeChanged()
    }
    if (yieldDue()) await pause()
    checkTreeRoot(directory, root)
  }
  return !relinked
}

type ManagerInventoryInputs = {
  key(directory: string): string
  load(directory: string): Lockfile
  options(directory: string, lock: Lockfile): InventoryOptions
  locked<T>(directory: string, read: () => Promise<T>, onLock: () => void, mode: InventoryMode): Promise<T>
  readPins(directory: string): Promise<unknown>
  project(inventory: InstalledInventory): InstalledInventory
  reads: ReturnType<typeof createInventoryReads>
}

function canObserve(lock: Lockfile) {
  const entries = Object.values(lock.packages)
  // Workspace trust observes files beyond each package. Legacy rows may read display files without
  // a package digest. Both use the full locked path.
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        entry.source.type !== 'workspace' &&
        entry.contributions !== undefined &&
        entry.treeIntegrity !== undefined,
    )
  )
}

export function createManagerInventory(input: ManagerInventoryInputs) {
  return async (directory: string, opts: Request = {}) => {
    const key = input.key(directory)
    if (opts.settled && !opts.fresh) {
      const kept = input.reads.settled(key, directory)
      if (kept) return kept
    }
    // Only callers already in an explicit operation can share evidence between separate reads.
    const verification = opts.fresh ? undefined : activePackageVerification()
    return (opts.fresh ? withoutPackageVerification : withPackageVerification)(() =>
      input.reads.read(key, directory, opts, verification, (onLock, clear) => {
        const scan = async (purpose?: 'asset-delivery') => {
          await setImmediate()
          try {
            const lock = input.load(directory)
            return input.project(await readInventoryAsync(lock, input.options(directory, lock), purpose))
          } finally {
            clear()
          }
        }
        const run = async () => {
          if (!existsSync(directory)) {
            onLock()
            return scan()
          }
          if (opts.fresh) return input.locked(directory, () => scan(opts.purpose), onLock, 'fresh')
          return observeInventory(directory, input, onLock, clear, scan, verification)
        }
        return run()
      }),
    )
  }
}

async function observeInventory(
  directory: string,
  input: ManagerInventoryInputs,
  onLock: () => void,
  clear: () => void,
  scan: () => Promise<InstalledInventory>,
  verification: ReturnType<typeof activePackageVerification>,
) {
  const snapshot = () => {
    const lock = input.load(directory)
    return capture(lock, input.options(directory, lock))
  }
  const before = await input.locked(
    directory,
    async () => {
      try {
        const lock = input.load(directory)
        if (canObserve(lock)) return { snapshot: capture(lock, input.options(directory, lock)) }
      } catch {
        // Use the usual error ordering when initial state cannot be captured.
      }
      await input.readPins(directory)
      return { inventory: await scan() }
    },
    onLock,
    'capture',
  )
  if (!before.snapshot) return before.inventory
  const { scope, state } = before.snapshot

  const trees: Tree[] = []
  const evidence = observePackageVerification(verification, (directory, root, paths) => {
    trees.push({ directory, root, paths })
  })
  const [verified] = await Promise.allSettled([readObservedInventory(scope, evidence.verify)])
  try {
    const published = await withLock(directory, async () => {
      const stillCurrent = () => !recoveryPending(directory) && snapshot().state === state
      if (recoveryPending(directory)) return
      // Keep the existing runtime validator and its refusal order. It checks records, directories,
      // bytes and bindings under the lock, even when the runtime state bytes match the snapshot.
      await input.readPins(directory)
      if (!stillCurrent() || !evidence.acceptsReuse()) return
      if (verified.status === 'rejected') throw verified.reason
      if (!(await currentTrees(trees)) || !stillCurrent() || !evidence.acceptsReuse()) return
      const inventory = input.project(verified.value)
      evidence.publish()
      clear()
      return inventory
    })
    if (published) return published
  } catch (error) {
    invalidatePackageVerification()
    throw error
  }
  // A changed committed snapshot, recovery marker or generation link explains a stale attempt.
  // The hash walk and its child checks have settled. Discard observations before the locked retry.
  invalidatePackageVerification()
  return withoutPackageVerification(() =>
    withFreshDigests(() => input.locked(directory, scan, onLock, 'ordinary')),
  )
}
