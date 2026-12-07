import { type StdioOptions, spawnSync } from 'node:child_process'
import { chmodSync, openSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'

import { verifyKernelOwnership } from './darwin-supervision.js'

// Darwin hides the environment of platform binaries. A read-only, per-turn inode
// gives native fork/exec descendants a second positive ownership signal after setsid.
export function createTurnHandle(home: string, owner: string) {
  if (createPlatform().os !== 'darwin') return undefined
  verifyKernelOwnership(owner)
  const path = join(home, 'turn-owner-' + owner)
  writeFileSync(path, '', { flag: 'wx', mode: 0o400 })
  return path
}

export function inheritTurnHandle(path?: string) {
  if (!path) return
  const fd = openSync(path, 'r')
  // Native code may close the descriptor. The inherited kernel policy remains observable.
  chmodSync(path, 0)
  return (stdio?: StdioOptions): StdioOptions => {
    const channels = typeof stdio === 'string' || !stdio ? Array(3).fill(stdio ?? 'pipe') : [...stdio]
    while (channels.length < 3) channels.push(undefined)
    return [...channels, fd]
  }
}

export function handleOwners(path: string, roots: readonly string[]) {
  // A process can close its handle while retaining an open file or cwd in the private turn tree.
  // Use NUL-delimited lsof fields so spaces and newlines in filenames do not split records.
  const scan = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-u', String(process.getuid!()), '-F0pfn'], {
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (scan.status !== 0 || scan.error) throw new Error('Cannot inspect turn ownership files')
  const handles = new Set<number>()
  const privateFiles = new Set<number>()
  let pid = 0
  for (const field of scan.stdout.split('\0')) {
    const value = field.replace(/^\n/, '')
    if (value.startsWith('p')) pid = Number(value.slice(1))
    if (value.startsWith('n') && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
      const name = value.slice(1)
      if (name === path) handles.add(pid)
      else if (isAbsolute(name) && roots.some((r) => name === r || name.startsWith(r + sep)))
        privateFiles.add(pid)
    }
  }
  return { handles, privateFiles }
}
