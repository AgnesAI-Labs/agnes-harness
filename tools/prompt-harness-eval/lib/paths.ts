import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const moduleRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const repoRoot = resolve(moduleRoot, '../..')

function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  return join(canonical(dirname(path)), relative(dirname(path), path))
}

export function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

export function external(path: string | undefined): string {
  if (!path) throw new Error('An external directory is required (AGH_EVAL_CACHE_DIR or --out-dir)')
  const absolute = canonical(resolve(path))
  for (const root of [repoRoot, process.env.AGH_EVAL_WORKTREE, process.env.AGH_EVAL_SOURCE_ROOT]) {
    if (root && inside(realpathSync(root), absolute))
      throw new Error('Directory must be outside the worktree')
  }
  return absolute
}

export const cachePath = (...parts: string[]) => join(external(process.env.AGH_EVAL_CACHE_DIR), ...parts)
export const python = () => process.env.AGH_EVAL_PYTHON || cachePath('venv', 'bin', 'python')
