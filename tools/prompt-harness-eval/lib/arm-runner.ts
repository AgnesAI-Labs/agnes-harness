import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inside, moduleRoot, repoRoot } from './paths.js'

function git(root: string, args: string[]) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
}
export function revision(root: string) {
  const worktree = realpathSync(root)
  if (realpathSync(git(worktree, ['rev-parse', '--show-toplevel'])) !== worktree)
    throw new Error('Expected worktree root')
  const commit = git(root, ['rev-parse', 'HEAD'])
  const digest = createHash('sha256')
  const add = (value: string | Buffer) => digest.update(createHash('sha256').update(value).digest())
  add(commit)
  for (const options of [['--cached'], []]) {
    add(
      execFileSync(
        'git',
        ['-C', root, 'diff', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', ...options],
        { maxBuffer: 128 * 1024 * 1024 },
      ),
    )
  }
  const untracked = execFileSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'], {
    encoding: 'utf8',
  })
  for (const name of untracked.split('\0').filter(Boolean).sort()) {
    const path = join(root, name),
      stat = lstatSync(path)
    if (!stat.isFile() && !stat.isSymbolicLink())
      throw new Error('Unsupported untracked file in evaluation worktree')
    add(name)
    add(String(stat.mode))
    add(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path))
  }
  return {
    worktree,
    commit,
    stateSha256: digest.digest('hex'),
    dirty: git(root, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']) !== '',
  }
}
export function verifyRevision(expected: ReturnType<typeof revision>, actual = revision(expected.worktree)) {
  for (const key of ['worktree', 'commit', 'dirty', 'stateSha256'] as const)
    if (actual[key] !== expected[key]) throw new Error('Worktree changed during evaluation')
}
export function verifyModules(root: string, paths: Record<string, string>) {
  for (const name of ['host', 'core']) {
    const resolved = paths[name]
    if (!resolved || !inside(join(realpathSync(root), 'packages', name), realpathSync(resolved)))
      throw new Error('Incorrect resolved module root for ' + name)
  }
}
export function provenance() {
  const source = revision(process.env.AGH_EVAL_WORKTREE ?? repoRoot)
  const modules = {
    host: realpathSync(fileURLToPath(import.meta.resolve('@agnes/host'))),
    core: realpathSync(fileURLToPath(import.meta.resolve('@agnes/core'))),
  }
  verifyModules(source.worktree, modules)
  return { ...source, modules, pid: process.pid }
}

export function lockArms(roots: string[]) {
  return roots.map((root) => {
    const source = revision(root)
    if (source.dirty) throw new Error('Comparison requires a clean arm worktree')
    return source
  })
}

// Overlay only the evaluator in an external temporary directory. Every package and the dependency
// graph resolve against the selected checkout, even if that checkout predates the evaluator.
export function launchArm(expected: ReturnType<typeof revision>, args: string[], probeWorkspace: string) {
  verifyRevision(expected)
  const stage = mkdtempSync(join(tmpdir(), 'agh-eval-arm-'))
  try {
    mkdirSync(join(stage, 'tools'))
    for (const name of ['packages', 'node_modules', 'package.json'])
      symlinkSync(join(expected.worktree, name), join(stage, name))
    symlinkSync(join(expected.worktree, 'tools', 'rsi-eval'), join(stage, 'tools', 'rsi-eval'))
    const harness = join(stage, 'tools', 'prompt-harness-eval')
    cpSync(moduleRoot, harness, { recursive: true })
    const child = spawnSync(
      process.execPath,
      ['--import', fileURLToPath(import.meta.resolve('tsx')), join(harness, 'run-harness-20-21.ts'), ...args],
      {
        cwd: expected.worktree,
        stdio: 'inherit',
        env: {
          ...process.env,
          AGH_EVAL_WORKTREE: expected.worktree,
          AGH_EVAL_SOURCE_ROOT: repoRoot,
          AGH_EVAL_EXPECTED_REVISION: JSON.stringify(expected),
          AGH_EVAL_PROBE_WORKSPACE: probeWorkspace,
        },
      },
    )
    if (child.error || child.status !== 0)
      throw child.error ?? new Error('Arm process failed: ' + child.status)
    verifyRevision(expected)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
