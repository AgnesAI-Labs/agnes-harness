import type { ToolContext } from '@agnes/extension-api'
import type { shellFields } from './guards/output.js'

export function deliveryMode(ctx: Pick<ToolContext, 'session'>): 'single' | 'batch' | undefined {
  const mode = Reflect.get(ctx, Symbol.for('agnes.context.deliveryShell.v1'))
  return mode === 'single' || mode === 'batch' ? mode : undefined
}

// Presentation only. Never grant access, infer test success or rewrite the exit status.
// Conservative: skip shell programs, expansions, redirects and suppressed diagnostics.
export function queryMiss(
  ctx: ToolContext,
  command: string,
  fields: ReturnType<typeof shellFields>,
  stderr: string,
) {
  if (
    !deliveryMode(ctx) ||
    ctx.platform.shell !== 'posix' ||
    fields.exitCode !== 1 ||
    fields.signal ||
    fields.timedOut ||
    fields.sandbox_denial ||
    fields.shellStateReset ||
    stderr
  )
    return false
  // Only literal arguments, no substitution, pipelines, redirects, hidden errors or command lists.
  if (command.length > 8192 || /[\r\n]/.test(command)) return false
  const line = command.trim().replace(/^cd[ \t]+[./\w-]+[ \t]*&&[ \t]*/, '')
  const match = /^(grep|rg|diff|cmp|test|\[)[ \t]+(.+)$/.exec(line)
  if (!match || (match[1] === '[' && !/[ \t]\]$/.test(line))) return false
  let args = match[2]!
  while (args) {
    const arg = /^(?:'([^']*)'|"([^"$\x60\\]*)"|([^\s;&|<>(){}$\\\x60#'"]+))(?:[ \t]+|$)/.exec(args)
    if (!arg) return false
    if (/^(?:-[^-]*s|--no-messages)/.test(arg[1] ?? arg[2] ?? arg[3] ?? '')) return false
    args = args.slice(arg[0].length)
  }
  return true
}

// No change to the exit code, error bit or review state on ambiguous commands.
export function failureHint(ctx: ToolContext, code: number | null | undefined, original: string) {
  return deliveryMode(ctx) && code === 1
    ? 'Command failed (exit 1). Inspect the relevant step and diagnostics. A query can return no matches. Retry only after identifying a cause.'
    : original
}
