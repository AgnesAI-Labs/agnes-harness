import { execFile, execFileSync } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  type BackendProbeExec,
  type ClosedNetworkConfineOptions,
  detectBackend,
  NONE_BACKEND,
} from '../src/backends.js'

// A nodev mount can reject opens of a bound /dev/null. Verify the actual mask
// before accepting EACCES, so a broken command or a missing file still fails.
const checkFileMask = `
  const assert = require('node:assert/strict')
  const { lstatSync, readFileSync, statSync } = require('node:fs')
  const file = process.argv[1]
  const mask = lstatSync(file)
  assert.ok(mask.isCharacterDevice())
  assert.equal(mask.rdev, statSync('/dev/null').rdev)
  try {
    assert.equal(readFileSync(file).length, 0)
  } catch (error) {
    if (error.code !== 'EACCES') throw error
  }
`

it.skipIf(process.platform !== 'linux')(
  'either confines the actual Linux command or refuses an unavailable boundary',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-linux-sandbox-'))
    const outside = join(tmpdir(), `agnes-denied-${root.split('/').at(-1)}`)
    const probeExec: BackendProbeExec = (argv, options) =>
      new Promise((done) => {
        const [file, ...args] = argv
        if (!file) throw new Error('missing executable')
        execFile(
          file,
          args,
          { cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: options.maxOutputBytes },
          (error, stdout, stderr) =>
            done({
              code: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
              stdout,
              stderr,
              truncated: false,
              timedOut: Boolean(error && 'killed' in error && error.killed),
            }),
        )
      })
    const options = { cwd: root, allowPaths: [root], denyPaths: [], networkAllow: [] }
    try {
      const backend = await detectBackend({
        level: 'L1',
        platform: 'linux',
        shell: 'posix',
        options,
        probeExec,
        log: { debug() {}, info() {}, warn() {}, error() {} },
      })
      if (backend === NONE_BACKEND) {
        expect(backend.enforcement).toEqual({ level: 'none', scope: [] })
        expect(() => backend.confine(['/bin/sh', '-c', 'true'], options)).toThrow(
          'E_SANDBOX_HOST_ENFORCEMENT_REQUIRED',
        )
      } else {
        expect(backend.name).toBe('bwrap')
        expect(backend.enforcement).toEqual({ level: 'full', scope: ['file', 'network', 'process'] })
        const execute = (argv: string[], policy: ClosedNetworkConfineOptions = options) =>
          probeExec(backend.confine(argv, policy), { cwd: policy.cwd, timeoutMs: 3000, maxOutputBytes: 4096 })
        expect((await execute(['/usr/bin/touch', join(root, 'allowed')])).code).toBe(0)
        await access(join(root, 'allowed'))
        expect((await execute(['/usr/bin/touch', outside])).code).not.toBe(0)

        const git = (...args: string[]) =>
          execFileSync('git', args, {
            cwd: root,
            env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
            stdio: 'pipe',
          })
        git('init', '-b', 'main')
        git('-c', 'user.name=test', '-c', 'user.email=a@b.test', 'commit', '--allow-empty', '-m', 'init')
        const linked = join(root, 'linked')
        git('worktree', 'add', '--detach', linked, 'HEAD')
        const directory = join(root, '.git')
        const file = join(linked, '.git')
        const pointer = await readFile(file, 'utf8')
        expect(pointer).toMatch(/^gitdir: /)
        await access(join(directory, 'HEAD'))
        for (const cwd of [root, linked]) {
          const policy = {
            ...options,
            cwd,
            allowPaths: [cwd],
            denyPaths: [directory, file],
            fileDenyPaths: [file],
          }
          expect((await execute(['/usr/bin/touch', 'workspace-output'], policy)).code).toBe(0)
          await access(join(cwd, 'workspace-output'))
          expect((await execute(['/bin/cat', join(directory, 'HEAD')], policy)).code).not.toBe(0)
          expect((await execute(['/usr/bin/touch', join(directory, 'blocked')], policy)).code).not.toBe(0)
          expect(await execute([process.execPath, '-e', checkFileMask, file], policy)).toMatchObject({
            code: 0,
            stdout: '',
          })
          expect((await execute(['/usr/bin/touch', outside], policy)).code).not.toBe(0)
        }
        expect(await readFile(file, 'utf8')).toBe(pointer)
        await access(join(directory, 'HEAD'))
      }
      await expect(access(outside)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { force: true })
    }
  },
  15000,
)
