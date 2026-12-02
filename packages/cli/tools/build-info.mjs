import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'

/** Run once per build; neither branch names nor runtime checkout state are consulted. */
export function buildInfo(root, version, distribution) {
  let commit = null
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (realpathSync(top) !== realpathSync(root)) throw new Error('source is not the repository root')
    const value = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (/^[a-f0-9]{40}$/.test(value)) commit = value
  } catch {
    /* Archives without Git metadata have an explicitly unknown identity. */
  }
  return {
    schemaVersion: 1,
    version,
    distribution,
    commit,
    buildId: randomUUID(),
    builtAt: new Date().toISOString(),
  }
}
