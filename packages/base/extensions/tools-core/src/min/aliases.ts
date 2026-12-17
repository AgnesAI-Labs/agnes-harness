import type { ToolMeta, ToolResult } from '@agnes/extension-api'
import type { Static } from '@sinclair/typebox'
import type { EditParams, ShellParams } from './schemas.js'

// Models trained on other harnesses send those harnesses' argument names. The execution schemas
// accept them so the call is not refused before it runs, and each tool maps its input onto the
// names the model is shown before doing anything else. Where a call carries both a name and its
// alias, the name wins.

/**
 * The refusal for a call that leaves a required argument out under every name it could have, in the
 * wording the kernel uses for the same call against the schema the model is shown. Nothing has run.
 */
export function missingArguments(fields: readonly string[]): ToolResult {
  const hints = fields.slice(0, 5).map((field) => `${field}: missing required parameter`)
  return {
    content: [
      {
        type: 'text',
        text: `tool arguments do not match the registered schema: ${hints.join('; ')}. Retry with complete arguments matching the tool schema.`,
      },
    ],
    isError: true,
    details: { code: 'TOOL_ARGS_INVALID' },
  }
}

/** The arguments with the path under `path`: `file_path` stands in for it. Undefined without either. */
export function withPath<T extends { path?: string; file_path?: string }>(
  input: T,
): (Omit<T, 'path' | 'file_path'> & { path: string }) | undefined {
  const { path, file_path, ...rest } = input
  const named = path ?? file_path
  return named === undefined ? undefined : { ...rest, path: named }
}

/**
 * The kernel checks a declared path argument against the file boundary before the tool runs, and
 * finds it by name. Declaring `file_path` beside `path` gives a path sent under the alias that check.
 */
export function withPathAlias(paths: NonNullable<ToolMeta['paths']>): NonNullable<ToolMeta['paths']> {
  return paths.flatMap((path) => (path.arg === 'path' ? [path, { ...path, arg: 'file_path' }] : [path]))
}

type Replacement = {
  old_text?: string
  new_text?: string
  old_string?: string
  new_string?: string
  oldText?: string
  newText?: string
}
const REPLACEMENT_KEYS = ['old_text', 'new_text', 'old_string', 'new_string', 'oldText', 'newText'] as const

export type EditArguments = { path: string; edits: { old_text: string; new_text: string }[] }

/**
 * `edit`'s arguments as `{ path, edits: [{ old_text, new_text }] }`, or the fields a call leaves out.
 * A replacement may name its texts `old_string`/`new_string` or `oldText`/`newText`, and one given
 * at the top level instead of in `edits` is a single edit.
 */
export function editArguments(input: Static<typeof EditParams>): EditArguments | { missing: string[] } {
  const missing: string[] = []
  const path = input.path ?? input.file_path
  if (path === undefined) missing.push('/path')
  const given: readonly Replacement[] | undefined =
    input.edits ?? (REPLACEMENT_KEYS.some((key) => input[key] !== undefined) ? [input] : undefined)
  if (!given) missing.push('/edits')
  const edits = (given ?? []).flatMap((item, i) => {
    const old_text = item.old_text ?? item.old_string ?? item.oldText
    const new_text = item.new_text ?? item.new_string ?? item.newText
    if (old_text === undefined) missing.push(`/edits/${i}/old_text`)
    if (new_text === undefined) missing.push(`/edits/${i}/new_text`)
    return old_text === undefined || new_text === undefined ? [] : [{ old_text, new_text }]
  })
  return path === undefined || missing.length ? { missing } : { path, edits }
}

export type ShellArguments = { command: string; timeout?: number; background?: boolean }

/** A `timeout` from here on is read as milliseconds: no call may wait this many seconds. */
const MILLISECONDS_FROM = 1000

/**
 * The wait a call asks for, in seconds and never under one. `timeout` is in seconds, yet a model used
 * to another harness sends milliseconds there, so a value of 1,000 or more is read as milliseconds;
 * `timeout_ms` always is. The 600-second maximum is applied where the command is run, which also
 * tells the model that it was.
 */
function timeoutSeconds(input: Static<typeof ShellParams>): number | undefined {
  if (input.timeout !== undefined) {
    const given = Number(input.timeout)
    return Math.max(1, given >= MILLISECONDS_FROM ? given / 1000 : given)
  }
  return input.timeout_ms === undefined ? undefined : Math.max(1, Number(input.timeout_ms) / 1000)
}

/**
 * `shell`'s arguments as `{ command, timeout, background }`, or the field a call leaves out. `cmd`
 * stands in for `command`, `run_in_background` for `background` and `timeout_ms` for `timeout`.
 */
export function shellArguments(input: Static<typeof ShellParams>): ShellArguments | { missing: string[] } {
  const command = input.command ?? input.cmd
  if (command === undefined) return { missing: ['/command'] }
  const timeout = timeoutSeconds(input)
  const background = input.background ?? input.run_in_background
  return {
    command,
    ...(timeout === undefined ? {} : { timeout }),
    ...(background === undefined ? {} : { background: String(background) === 'true' }),
  }
}
