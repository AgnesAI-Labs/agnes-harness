import { execFileSync, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { launchArm, lockArms, revision, verifyRevision } from '../lib/arm-runner.js'
import { controlBody } from '../lib/control.js'
import { moduleRoot } from '../lib/paths.js'
import { gitRelativePath } from '../lib/upstream-lock.js'
import {
  verifyAxis,
  verifyControlRepetitions,
  verifyInferenceRepetitions,
  wireFingerprint,
} from '../lib/wire.js'
import { scratch } from './proxy-fixture.js'

it.each(['openai-completions', 'openai-responses'] as const)(
  'validates controls before reporting for %s',
  (api) => {
    const settings = { api, model: 'fixture', reasoningEffort: 'high' as const }
    const rows = ['a0', 'a05'].flatMap((arm) =>
      [1, 2].map((rep) => ({
        arm,
        rep,
        wire: wireFingerprint(controlBody(settings, 'task', arm === 'a0' ? '' : 'AGH system')),
      })),
    )
    const arms = ['a05', 'a0']
    verifyControlRepetitions(rows, arms, 2)
    verifyControlRepetitions(rows.slice(2), ['a05'], 2)
    const changed = (i: number, prompt: string, temperature?: number) =>
      rows.map((r, j) =>
        j !== i
          ? r
          : {
              ...r,
              wire: wireFingerprint({
                ...controlBody(settings, 'task', prompt),
                ...(temperature !== undefined ? { temperature } : {}),
              }),
            },
      )
    expect(() => verifyControlRepetitions(changed(2, ' '), arms, 2)).toThrow()
    expect(() => verifyControlRepetitions(changed(0, 'unexpected'), arms, 2)).toThrow()
    expect(() => verifyControlRepetitions(changed(0, '', 1), arms, 2)).toThrow()
    const drift = changed(2, 'AGH system', 1)[2]!
    expect(() => verifyControlRepetitions([rows[0]!, { ...drift, rep: 1 }], arms, 1)).toThrow(
      'inferenceControls',
    )
    expect(() => verifyControlRepetitions(rows.slice(1), arms, 2)).toThrow()
  },
)

it('compares the content of staged, unstaged, and untracked inputs even while the checkout stays dirty', () => {
  const root = scratch(),
    file = join(root, 'tracked')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
  git('init')
  writeFileSync(file, 'original')
  git('add', 'tracked')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'fixture',
  )
  const clean = revision(root)
  writeFileSync(join(root, 'untracked'), 'one')
  const first = revision(root)
  verifyRevision(first)
  writeFileSync(join(root, 'untracked'), 'two')
  const second = revision(root)
  writeFileSync(file, 'changed')
  const third = revision(root)
  git('add', 'tracked')
  const fourth = revision(root)
  expect(new Set([clean, first, second, third, fourth].map((r) => r.stateSha256)).size).toBe(5)
  expect([first, second, third, fourth].every((r) => r.dirty)).toBe(true)
  expect(() => verifyRevision(first)).toThrow('Worktree changed')
})

it('rejects multiple arms for a single-worktree baseline before startup', () => {
  const cmd = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      join(moduleRoot, 'run-harness-20-21.ts'),
      '--mode',
      'baseline',
      '--arms',
      'a,b',
      '--out-dir',
      join(scratch(), 'out'),
    ],
    { encoding: 'utf8' },
  )
  expect(cmd.status).toBe(1)
  expect(cmd.stderr).toContain('Invalid arms')
})

it('locks both clean revisions before launch and checks the original revision again', () => {
  const a = scratch(),
    b = scratch()
  const git = (dir: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { stdio: 'ignore' },
    )
  for (const root of [a, b]) {
    git(root, 'init')
    git(root, 'commit', '--allow-empty', '-m', 'baseline')
  }
  const locked = lockArms([a, b])
  writeFileSync(join(b, 'dirty'), 'change')
  expect(() => lockArms([a, b])).toThrow('clean arm')
  git(b, 'add', 'dirty')
  git(b, 'commit', '-m', 'candidate')
  expect(() => launchArm(locked[1]!, [], scratch())).toThrow('Worktree changed')
  git(a, 'commit', '--allow-empty', '-m', 'drift')
  expect(() => verifyRevision(locked[0]!)).toThrow('Worktree changed')
})

it('detects reordered system messages and changed controls across baseline repetitions', () => {
  const messages = [
    { role: 'system', content: 'policy' },
    { role: 'user', content: 'task' },
  ]
  const a = wireFingerprint({ messages })
  expect(() => verifyAxis(a, wireFingerprint({ messages: [...messages].reverse() }), 'a-a')).toThrow('roles')
  expect(() =>
    verifyInferenceRepetitions([
      { arm: 'a', rep: 1, wire: a },
      { arm: 'a', rep: 2, wire: wireFingerprint({ messages, top_p: 0.7 }) },
    ]),
  ).toThrow('inferenceControls')
})

it('uses Git path separators for Windows upstream source names', () => {
  expect(gitRelativePath('a\\b\\c.py', '\\')).toBe('a/b/c.py')
})
