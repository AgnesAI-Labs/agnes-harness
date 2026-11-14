import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Never resolve product packages from the controller's dependency graph. */
export function resolvePublicExport(
  checkout: string,
  specifier: string,
  anchor = 'packages/cli/package.json',
): string {
  if (!/^@agnes\/[a-z0-9-]+(?:\/[a-z0-9/-]+)?$/.test(specifier))
    throw new Error('expected declared Agnes package export')
  const root = realpathSync(checkout)
  const owner = realpathSync(resolve(root, anchor))
  inside(root, owner)
  const resolved = realpathSync(createRequire(owner).resolve(specifier))
  inside(root, resolved)
  return resolved
}
function inside(root: string, file: string): void {
  const rel = relative(root, file)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error('resolved product import outside requested checkout')
}
// biome-ignore lint/suspicious/noExplicitAny: revision-dependent public exports are validated at their consuming contract.
export async function importPublic(checkout: string, specifier: string, anchor?: string): Promise<any> {
  return import(pathToFileURL(resolvePublicExport(checkout, specifier, anchor)).href)
}
export function fileHash(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
export function releaseArtifacts(checkout: string) {
  const root = realpathSync(checkout)
  return [
    'agnes.mjs',
    'daemon.mjs',
    'worker.mjs',
    'agnes-main.mjs',
    'daemon-main.mjs',
    'worker-main.mjs',
  ].map((name) => {
    const path = realpathSync(resolve(root, 'packages/cli/dist/local', name))
    inside(root, path)
    if (!statSync(path).isFile()) throw new Error('release artifact is not a file')
    return { name, path, sha256: fileHash(path) }
  })
}
