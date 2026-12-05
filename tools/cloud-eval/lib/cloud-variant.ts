// The cloud image builds AGH with `integrations/llmsg/command-network.mjs`, which sets
// `sandbox.network_allow: ['*']` on the `permission-workspace-write` preset (an open command network for
// the restricted tier). The local distribution bundles the preset text into its entry files, so this
// makes a copy-on-write clone of `packages/cli/dist/local` (APFS `cp -c`; a plain copy elsewhere) and
// applies the same one change to the bundled preset text. Nothing else differs from the local build.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DIST } from './agh.js'

const BEFORE =
  'sandbox: { level: L1, on_unavailable: allow-if-unimplemented, windows_mode: write-restricted }\\nsubagent: { isolation: worktree }\\nproviders:\\n  tool-policy: { provider: default }\\n", ptc'
const AFTER =
  "sandbox: { level: L1, on_unavailable: allow-if-unimplemented, windows_mode: write-restricted, network_allow: ['*'] }\\nsubagent: { isolation: worktree }\\nproviders:\\n  tool-policy: { provider: default }\\n\", ptc"

/** Returns the entry file of the cloud-network variant, made under `root` once. */
export function cloudVariant(root: string): string {
  const target = join(root, 'dist-cloud-network')
  const entry = join(target, 'agnes.mjs')
  if (existsSync(entry)) return entry
  const source = dirname(DIST)
  try {
    execFileSync('cp', ['-cR', source, target])
  } catch {
    execFileSync('cp', ['-R', source, target])
  }
  let changed = 0
  for (const name of ['agnes-main.mjs', 'worker-main.mjs']) {
    const file = join(target, name)
    const text = readFileSync(file, 'utf8')
    const count = text.split(BEFORE).length - 1
    if (count !== 1)
      throw new Error(`cloud variant: expected one workspace-write preset in ${name}, found ${count}`)
    // Write a new file (not in place) so the clone's shared blocks stay untouched.
    writeFileSync(`${file}.tmp`, text.replace(BEFORE, AFTER))
    execFileSync('mv', [`${file}.tmp`, file])
    changed += 1
  }
  if (changed !== 2) throw new Error('cloud variant: preset not patched')
  return entry
}
