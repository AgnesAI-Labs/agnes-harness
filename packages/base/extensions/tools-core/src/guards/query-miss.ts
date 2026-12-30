import type { ToolContext } from '@agnes/extension-api'
import type { shellFields } from './output.js'

/** One literal argument: quoted without expansions, or a bare word free of shell syntax. */
const ARGUMENT = /^(?:'([^']*)'|"([^"$`\\]*)"|([^\s;&|<>(){}$\\`#'"]+))(?:[ \t]+|$)/
/** The options that keep a command's own errors quiet; the short one may stand among others. */
const QUIET: Readonly<Record<string, RegExp>> = {
  grep: /^(?:-[^-]*s|--no-messages)/,
  rg: /^--no-messages/,
  cmp: /^(?:-[^-]*s|--silent|--quiet)/,
}

/**
 * Whether a command's exit code 1 is an answer ("no match", "they differ", "it is not there") and
 * not a failure. Only a single query command with literal arguments that printed no error counts: in
 * a pipeline, a list or an expansion the 1 may be another command's, and a redirection or a quiet
 * option may hide the error. Anything not clearly that stays a failure. The exit code itself is
 * always reported as it is.
 */
export function queryMiss(
  ctx: Pick<ToolContext, 'platform'>,
  command: string,
  fields: ReturnType<typeof shellFields>,
  stderr: string,
): boolean {
  if (
    ctx.platform.shell !== 'posix' ||
    fields.exitCode !== 1 ||
    fields.signal ||
    fields.timedOut ||
    fields.sandbox_denial ||
    fields.shellStateReset ||
    stderr
  )
    return false
  const line = command.trim()
  if (line.length > 8192 || /[\r\n]/.test(line)) return false
  const [head, name] = /^(grep|rg|diff|cmp|test|\[)[ \t]+/.exec(line) ?? []
  if (!head || !name || (name === '[' && !/[ \t]\]$/.test(line))) return false
  for (let rest = line.slice(head.length); rest; ) {
    const match = ARGUMENT.exec(rest)
    if (!match) return false
    // An unquoted glob can expand to options, including ones that suppress diagnostics.
    if (match[3] && (/[*?[]/.test(match[3]) || match[3].startsWith('~'))) return false
    const argument = match[1] ?? match[2] ?? match[3] ?? ''
    if (QUIET[name]?.test(argument)) return false
    rest = rest.slice(match[0].length)
  }
  return true
}
