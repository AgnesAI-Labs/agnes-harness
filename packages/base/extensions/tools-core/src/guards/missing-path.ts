import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { normalizeWorkspacePath } from '../paths.js'
import { scrubFeedback, toolFailure } from './feedback.js'
import { guardedResult } from './output.js'
import { allowed } from './path-deny.js'

export const MISSING_PATH_NEXT =
  'Do not look for it outside the workspace; if none of these is the file, read the directory to list it or search for the name with a shell command.'

const MAX_NEAR = 3
const MAX_SCANNED = 2000
const MAX_NAME = 96
const MAX_DEPTH = 32
const DIGEST_SEGMENT = /(?<=[/])[A-Fa-f0-9]{32,128}(?=[/]|$)/g

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]!
}

const stem = (name: string) => name.replace(/\.[^.]*$/, '') || name

/** Names in a directory close enough to `wanted` to be what was meant, nearest first. */
export function nearNames(wanted: string, names: readonly string[]): string[] {
  const target = wanted.toLowerCase().slice(0, MAX_NAME)
  const scored: { name: string; score: number }[] = []
  for (const name of names.slice(0, MAX_SCANNED)) {
    const candidate = name.toLowerCase().slice(0, MAX_NAME)
    const score =
      candidate === target
        ? 0
        : stem(candidate) === stem(target)
          ? 1
          : candidate.startsWith(target) || target.startsWith(candidate)
            ? 2
            : distance(target, candidate)
    if (score <= Math.max(2, Math.floor(target.length / 3))) scored.push({ name, score })
  }
  return scored
    .sort((a, b) => a.score - b.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, MAX_NEAR)
    .map((s) => s.name)
}

/**
 * The failure for a path that is not there. It gives the absolute path the request resolved to, the
 * nearest directory that does exist, and up to three names in it close to the missing one. A name
 * the path-deny rules would refuse is never suggested, and a directory they refuse is never listed.
 */
export async function missingPathFailure(
  ctx: ToolContext,
  operation: string,
  path: string,
): Promise<ToolResult> {
  const abs = normalizeWorkspacePath(path, ctx.cwd).abs
  const parts = abs.split('/')
  let dir = abs
  let missing = ''
  let found = false
  for (let depth = 0; depth < MAX_DEPTH && parts.length > 1; depth++) {
    missing = parts.pop()!
    dir = parts.join('/') || '/'
    if (!allowed(ctx, dir)) break
    const kind = await ctx.fs.stat(dir).then(
      (s) => s.kind,
      () => undefined,
    )
    if (kind === undefined) continue
    found = kind === 'dir'
    break
  }
  let near: string[] = []
  if (found)
    try {
      const names = (await ctx.fs.list(dir)).map((e) => e.name).filter((n) => allowed(ctx, `${dir}/${n}`))
      near = nearNames(missing, names)
    } catch {
      // The suggestions are a courtesy; the failure being reported is the missing path.
    }
  const direct = found && `${dir === '/' ? '' : dir}/${missing}` === abs
  const where = found && !direct ? ` The nearest existing directory is ${dir}.` : ''
  const names = near.length ? ` Similar names in ${dir}: ${near.join(', ')}.` : ''
  const message = `${operation} failed (ENOENT): ${abs} does not exist.${where}${names} ${MISSING_PATH_NEXT}`
  // A whole path segment of hex is a content address, not key material. Judged with it masked, so it
  // does not hide the path from the model; anything else that looks like a secret is still withheld.
  const masked = message.replace(DIGEST_SEGMENT, 'digest')
  if (scrubFeedback(masked) !== masked) return toolFailure(ctx, 'ENOENT', message)
  return { ...(await guardedResult(ctx, message)), isError: true, details: { code: 'ENOENT' } }
}
