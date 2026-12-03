import { dirname } from 'node:path'
import { WorkspaceOpenRefusal } from '@agnes/core'
import type { FsIo } from './fs-io.js'

/** Remember the first missing ancestor so a partially successful mkdir cannot attest a clean failure. */
async function ensureParent(io: FsIo, parent: string): Promise<boolean> {
  let firstMissing: string | undefined
  for (let dir = parent; ; dir = dirname(dir)) {
    try {
      if (await io.lstat(dir)) break
    } catch (error) {
      throw WorkspaceOpenRefusal.from(error) ?? error
    }
    firstMissing = dir
    if (dirname(dir) === dir) throw Object.assign(new Error('Missing filesystem root'), { code: 'ENOENT' })
  }
  if (!firstMissing) return false
  try {
    await io.mkdir(parent)
    return true
  } catch (error) {
    if (await io.lstat(firstMissing)) throw error
    throw WorkspaceOpenRefusal.from(error) ?? error
  }
}

export async function writeWorkspaceFile(io: FsIo, path: string, data: Uint8Array): Promise<void> {
  const parent = dirname(path)
  const createdDirectories = await ensureParent(io, parent)
  try {
    await io.writeFile(path, data)
  } catch (error) {
    if (!(error instanceof WorkspaceOpenRefusal)) throw error
    if (createdDirectories) throw error.cause
    if (error.code === 'ENOENT') {
      // A concurrent removal must never be undone by diagnosis.
      try {
        await io.lstat(parent)
      } catch (probe) {
        throw WorkspaceOpenRefusal.from(probe) ?? probe
      }
      throw error.cause
    }
    throw error
  }
}

export async function writeVersionedWorkspaceFile(
  io: FsIo,
  path: string,
  data: Uint8Array,
  expected: string | null,
): Promise<string> {
  if (!io.writeVersioned)
    throw Object.assign(new Error('Conditional writes unavailable'), { code: 'ENOTSUP' })
  const parent = dirname(path)
  const createdDirectories = expected === null ? await ensureParent(io, parent) : false
  try {
    return await io.writeVersioned(path, data, expected)
  } catch (error) {
    if (!(error instanceof WorkspaceOpenRefusal)) throw error
    if (createdDirectories) throw error.cause
    if (expected === null && error.code === 'ENOENT') {
      try {
        await io.lstat(parent)
      } catch (probe) {
        throw WorkspaceOpenRefusal.from(probe) ?? probe
      }
      throw error.cause
    }
    throw error
  }
}
