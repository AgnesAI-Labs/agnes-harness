import { lstatSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { hasPrivateDaclSync } from '@agnes/system-node'
import type { UsageStorageBudget } from './usage-budget.js'
import { isMissing, retiredUsageJournal, usageFailure, usageNames } from './usage-journal.js'

/** Read-only startup admission. Call once on a fresh shared budget, before opening any component. */
export async function inventoryUsageStorage(input: {
  budget: UsageStorageBudget
  directories: readonly string[]
  files: readonly { account: string; path: string; pendingDirectory?: string }[]
  signal: AbortSignal
}): Promise<void> {
  if (input.budget.used !== 0 || input.directories.length + input.files.length > 8)
    throw usageFailure('usageInventoryInvalid')
  const names = [
    ...input.directories,
    ...input.files.flatMap((file) => [
      file.account,
      ...(file.pendingDirectory ? [`${file.account}:pending`] : []),
    ]),
  ]
  if (new Set(names).size !== names.length) throw usageFailure('usageInventoryInvalid')
  for (const name of names) input.budget.account(name).quarantine()
  const inspect = (path: string, directory: boolean) => {
    input.signal.throwIfAborted()
    if (!isAbsolute(path) || resolve(path) !== path) throw usageFailure('usageDirectoryUnsafe')
    let target: Stats | undefined
    for (let cursor = path; ; cursor = dirname(cursor)) {
      try {
        const stat = lstatSync(cursor)
        if (stat.isSymbolicLink() || (cursor !== path && !stat.isDirectory()))
          throw usageFailure('usageDirectoryUnsafe')
        if (cursor === path) target = stat
      } catch (error) {
        if (!isMissing(error)) throw error
      }
      if (dirname(cursor) === cursor) break
    }
    if (
      target &&
      ((directory ? !target.isDirectory() : !target.isFile() || target.nlink !== 1) ||
        !hasPrivateDaclSync(path) ||
        (process.getuid && target.uid !== process.getuid()))
    )
      throw usageFailure('usageFileUnsafe')
    return target
  }
  for (const directory of input.directories) {
    let bytes = 0
    if (inspect(directory, true))
      for await (const name of usageNames(directory, input.signal)) {
        if (retiredUsageJournal(name)) continue
        const stat = inspect(join(directory, name), false)
        if (!stat) throw usageFailure('usageFileChanged')
        bytes += stat.size
      }
    input.budget.account(directory).replace(bytes)
  }
  for (const file of input.files) {
    input.budget.account(file.account).replace(inspect(file.path, false)?.size ?? 0)
    if (file.pendingDirectory) {
      let bytes = 0
      if (inspect(file.pendingDirectory, true))
        for await (const name of usageNames(file.pendingDirectory, input.signal))
          if (/^\.pending-[0-9a-f-]{36}$/.test(name)) {
            const stat = inspect(join(file.pendingDirectory, name), false)
            if (!stat) throw usageFailure('usageFileChanged')
            bytes += stat.size
          }
      // Unattributed crash temporaries remain charged independently of the current checkpoint.
      input.budget.account(`${file.account}:pending`).replace(bytes)
    }
  }
}
