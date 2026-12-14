import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sandboxDenial } from '../src/adapters/sandbox-denial.js'
import { expandShell } from '../src/sandbox-seam.js'

it.runIf(process.platform !== 'win32')(
  'runs the expanded argv with a real POSIX shell and observes command output',
  () => {
    const [binary, ...args] = expandShell(['$SHELL', "printf '%s' 'real shell;中文'"], 'posix')
    if (!binary) throw new Error('missing shell')
    const child = spawnSync(binary, args, { encoding: 'utf8', timeout: 1000 })
    expect(child.error).toBeUndefined()
    expect(child.status).toBe(0)
    expect(child.stdout).toBe('real shell;中文')
  },
)

it.runIf(process.platform !== 'win32')(
  'runs the command with bash, and with sh where bash is not installed',
  () => {
    const [binary, ...args] = expandShell(['$SHELL', '[[ -n x ]] && x=a:b && echo ${x//:/ }'], 'posix')
    expect(spawnSync(binary as string, args, { encoding: 'utf8', timeout: 1000 }).stdout).toBe('a b\n')
    // A PATH that holds sh and nothing else.
    const bin = mkdtempSync(join(tmpdir(), 'agh-sh-only-'))
    try {
      symlinkSync('/bin/sh', join(bin, 'sh'))
      const [, ...plain] = expandShell(['$SHELL', 'echo "ran:$0"'], 'posix')
      const child = spawnSync('/bin/sh', plain, { encoding: 'utf8', timeout: 1000, env: { PATH: bin } })
      expect(child.stdout).toBe('ran:sh\n')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  },
)

it.runIf(process.platform !== 'win32' && !!constants.signals.SIGSYS)(
  'preserves an ordinary numeric exit distinct from a SIGSYS termination',
  () => {
    const code = 128 + constants.signals.SIGSYS
    const child = spawnSync(process.execPath, ['-e', `process.exit(${code})`], { encoding: 'utf8' })
    expect(child.status).toBe(code)
    expect(child.signal).toBeNull()
    expect(sandboxDenial(child.status, child.stderr, child.signal ?? undefined)).toBeUndefined()
    const signalled = spawnSync('sh', ['-c', 'ulimit -c 0 && kill -s SYS $$'], {
      encoding: 'utf8',
      timeout: 1000,
    })
    expect(signalled.signal).toBe('SIGSYS')
    expect(sandboxDenial(signalled.status, signalled.stderr, signalled.signal ?? undefined)).toBe('sigsys')
  },
)
