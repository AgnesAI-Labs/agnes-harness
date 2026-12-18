import { UsageError } from './errors.js'
import type { ParsedArgs } from './types.js'
import { takeWorktreeFlag } from './worktree-args.js'

/** Most `--add-dir` directories one session may carry; the daemon enforces the same bound. */
export const MAX_ADD_DIRS = 8

/**
 * Reads the flags that shape a new session out of `argv` before the main loop sees them:
 * `--worktree[=name]` and the repeatable `--add-dir <dir>` / `--add-dir=<dir>`. Everything after `--`
 * is data and passes through, as does the value of `--prompt`. The directories are stored as typed; resolveAddDirs makes them absolute.
 */
export function takeNewSessionFlags(p: ParsedArgs, argv: string[]): string[] {
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    if (a === '--') {
      rest.push(...argv.slice(i))
      break
    }
    // `--prompt` takes its next argument verbatim, even one spelled like a flag read here.
    if (a === '--prompt') {
      rest.push(a, ...argv.slice(i + 1, i + 2))
      i++
      continue
    }
    if (takeWorktreeFlag(p, a)) continue
    if (a !== '--add-dir' && !a.startsWith('--add-dir=')) {
      rest.push(a)
      continue
    }
    if (p.command !== undefined)
      throw new UsageError('--add-dir starts a new session: use it without a command')
    const value = a === '--add-dir' ? argv[++i] : a.slice('--add-dir='.length)
    if (value === undefined || value === '' || (value.startsWith('-') && a === '--add-dir'))
      throw new UsageError('--add-dir needs a directory')
    p.addDir = [...(p.addDir ?? []), value]
    if (p.addDir.length > MAX_ADD_DIRS)
      throw new UsageError(`--add-dir takes at most ${MAX_ADD_DIRS} directories`)
  }
  return rest
}

export function resolveSessionSelector(p: ParsedArgs, session: string): void {
  p.key = session
  if (p.command === 'stats' && p.positional[0] === 'cache' && session.length > 0) return
  if (p.command === 'tools' || p.command === 'diagnostics' || p.command === 'schedules') return
  if (!p.print || p.command)
    throw new UsageError('--session requires print mode, tools, diagnostics or schedules')
  if (p.resume !== undefined || p.continue || p.newSession || !p.key)
    throw new UsageError('--session requires a single existing session selection')
  p.resume = p.key
}
