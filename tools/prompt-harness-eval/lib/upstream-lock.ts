import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { cachePath } from './paths.js'

const sources = {
  ifeval: ['instruction_following_eval', 'instruction_following_eval'],
  bfcl: ['gorilla-bfcl', 'berkeley-function-call-leaderboard/bfcl_eval'],
  longbench: ['LongBench', 'LongBench'],
} as const
type Source = keyof typeof sources

export const gitRelativePath = (path: string, separator: string = sep) => path.split(separator).join('/')

// Hash executable benchmark inputs against the git objects at the frozen revision.
// Include imported siblings, package initializers and the actual prompt map, even when
// the main scorer entry point itself has not changed.
export function upstreamDigest(bench: Source, commit: string) {
  const [repo, folder] = sources[bench]
  const root = cachePath('repos', repo)
  const entries = execFileSync('git', ['-C', root, 'ls-tree', '-rz', commit, '--', folder], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  const expected = new Map<string, string>()
  const relevant = (path: string) => path.endsWith('.py') || path === 'LongBench/config/dataset2prompt.json'
  for (const row of entries.split('\0').filter(Boolean)) {
    const [meta, path] = row.split('\t')
    if (path && relevant(path)) expected.set(path, meta!.split(' ')[2]!)
  }
  if (!expected.size) throw new Error('Missing frozen upstream sources for ' + bench)
  const inputs: [string, string][] = []
  for (const entry of readdirSync(join(root, folder), { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name),
      name = gitRelativePath(relative(root, path))
    if (!relevant(name) || entry.isDirectory()) continue
    const bytes = readFileSync(path)
    const blob = createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex')
    if (expected.get(name) !== blob) throw new Error('Upstream input drift: ' + name)
    expected.delete(name)
    inputs.push([name, createHash('sha256').update(bytes).digest('hex')])
  }
  if (expected.size) throw new Error('Missing upstream input: ' + expected.keys().next().value)
  return sha256Hex(canonicalJson(inputs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
}
