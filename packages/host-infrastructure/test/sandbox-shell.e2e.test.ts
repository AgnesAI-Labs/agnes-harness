import { spawnSync } from 'node:child_process'
import { constants } from 'node:os'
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
