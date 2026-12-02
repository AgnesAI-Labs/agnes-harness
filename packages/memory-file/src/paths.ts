import { lstatSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { nativeRealpathSync } from '@agnes/system-node/realpath'
import { fault, hash } from './content.js'

const fold = (path: string): string => path.toLowerCase()
export function inside(root: string, path: string): boolean {
  const rel = relative(fold(root), fold(path))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}
export function missing(error: unknown): boolean {
  return (error as { code?: string }).code === 'ENOENT'
}
/**
 * The native resolver, as the Host spells a session's workspace root: the portable one keeps
 * Windows 8.3 short names, so two spellings of one workspace would hash to two memory trees.
 */
export function canonical(path: string): string {
  const absolute = resolve(path)
  try {
    return nativeRealpathSync(absolute)
  } catch (error) {
    if (!missing(error)) throw error
    const parent = dirname(absolute)
    if (parent === absolute) throw error
    return join(canonical(parent), relative(parent, absolute))
  }
}
export function roots(
  home: string,
  workspace: string,
): { protectedRoot: string; root: string; userRoot: string } {
  const protectedRoot = join(canonical(home), 'memory')
  const root = join(protectedRoot, 'workspaces', hash(canonical(workspace)))
  return { protectedRoot, root, userRoot: join(protectedRoot, 'user') }
}

/** Refuse links in the provider-owned chain, including multiply linked regular files. */
export function safe(root: string, path: string): void {
  if (!inside(root, path)) throw fault('MEMORY_SCOPE_DENIED')
  let cursor = root
  const parts = relative(root, path).split(sep).filter(Boolean)
  for (const part of ['', ...parts]) {
    cursor = part ? join(cursor, part) : cursor
    try {
      const stat = lstatSync(cursor)
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw fault('MEMORY_SCOPE_DENIED')
    } catch (error) {
      if (!missing(error)) throw error
    }
  }
}
export const isMemoryName = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/.test(value)

export function name(value: string): string {
  if (!isMemoryName(value)) throw fault('MEMORY_SCOPE_DENIED')
  return value
}

/** True when `root` maps a case-flipped spelling of existing `leaf` to the same inode. */
export function isCaseInsensitivePath(root: string, leaf: string): boolean {
  const toggled = leaf.replace(/[A-Za-z]/, (ch) =>
    ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
  )
  if (toggled === leaf) return false
  try {
    const a = lstatSync(join(root, leaf), { bigint: true })
    const b = lstatSync(join(root, toggled), { bigint: true })
    return a.dev === b.dev && a.ino === b.ino
  } catch {
    return false
  }
}
