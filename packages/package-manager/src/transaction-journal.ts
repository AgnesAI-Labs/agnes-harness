import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { packageLockHeld } from './lockfile.js'

/** Package and runtime-snapshot writers publish one of these before moving any tree. */
const JOURNALS = ['.agnes-package-transaction.json', '.agnes-runtime-transaction.json'] as const

/** Whether a package or runtime transaction journal is in the profile: a writer has not finished. */
export function transactionJournalPending(profileDir: string): boolean {
  return JOURNALS.some((file) => existsSync(join(profileDir, file)))
}

/**
 * Whether a journal's writer is gone: a journal is left and no running process holds the package
 * lock. A lock-free read waits out a journal's writer, and one killed mid-commit never finishes.
 */
export function transactionJournalAbandoned(profileDir: string): boolean {
  return transactionJournalPending(profileDir) && !packageLockHeld(profileDir)
}
