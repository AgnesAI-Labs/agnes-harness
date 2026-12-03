import { constants } from 'node:os'
import { expect, it } from 'vitest'
import { sandboxDenial } from '../src/adapters/sandbox-denial.js'
import { expandShell } from '../src/sandbox-seam.js'

it('expands each dialect while preserving the complete command as one argument', () => {
  const command = `printf '%s' 'a b;中文'\nprintf done`
  expect(expandShell(['$SHELL', command], 'posix')).toEqual(['sh', '-c', command])
  expect(expandShell(['$SHELL', command], 'powershell')).toEqual(['pwsh', '-NoProfile', '-Command', command])
})
it('returns an independent copy for ordinary argv without interpreting metacharacters', () => {
  const argv = ['echo', 'a b', ';', '']
  const result = expandShell(argv, 'posix')
  expect(result).toEqual(argv)
  result[0] = 'changed'
  expect(argv[0]).toBe('echo')
})
it.each(
  [[], [''], ['$SHELL'], ['$SHELL', ''], ['$SHELL', 'echo x', 'ignored'], ['echo', 'bad\0arg']].map(
    (argv) => ({ argv }),
  ),
)('refuses malformed argv without echoing it: $argv', ({ argv }) => {
  expect(() => expandShell(argv, 'posix')).toThrow(/^invalid sandbox (shell )?command$/)
})

it('reports confined process evidence and excludes shell syntax and launch errors', () => {
  for (const code of [2, 126, 127])
    expect(sandboxDenial(code, 'sandbox-exec: Operation not permitted')).toBeUndefined()
  expect(sandboxDenial(1, 'Landlock: denied')).toBe('sandbox-policy')
  expect(sandboxDenial(1, 'open: EPERM')).toBe('permission')
  expect(sandboxDenial(1, 'ordinary failure')).toBeUndefined()
  expect(sandboxDenial(null, '', 'SIGSYS')).toBe('sigsys')
  if (constants.signals.SIGSYS) expect(sandboxDenial(128 + constants.signals.SIGSYS, '')).toBe('sigsys')
})
