/**
 * The check a worker's `gh pr create` passes before it runs: the PR it opens must come from the ticket's branch, so a PR
 * the host would not bind to the ticket never appears on GitHub. The `tool_call` hook decides synchronously and cannot
 * ask git for the current branch, so the command names the branch with a literal `--head`.
 */
import { onTicketHead, otherBranch, type TicketHead } from '../sources/github-pull.js'

/** Prefixes that introduce a command at command position (keywords, wrappers, dot-source, Windows `call`/`@`). */
const COMMAND_PREFIX =
  /^(?:!|\.|@|do|then|else|elif|if|while|until|time|exec|nohup|command|env|[Cc][Aa][Ll][Ll])$/
const ENV_ASSIGN = /^[A-Za-z_]\w*=/
/** `gh` binary name, case-insensitive with optional Windows executable extension. */
const GH_BINARY = /^gh(?:\.(?:exe|cmd|bat|com|ps1))?$/i
const HEAD = /^(?:--head(?:=|$)|-H(?==|\S*$))/
/** Flags of `gh pr create` (other than `--head`/`-H`) that consume the following argument. */
const VALUE_FLAGS = new Set([
  '-a',
  '--assignee',
  '--attach',
  '-B',
  '--base',
  '-b',
  '--body',
  '-F',
  '--body-file',
  '-l',
  '--label',
  '-m',
  '--milestone',
  '-p',
  '--project',
  '--recover',
  '-r',
  '--reviewer',
  '-T',
  '--template',
  '-t',
  '--title',
  '-R',
  '--repo',
])

/** Strips paired single/double quotes from one shell word, keeping inner backslashes intact for Windows paths. */
const unquote = (word: string): string =>
  word.replace(
    /"((?:[^"\\]|\\.)*)"|'([^']*)'/g,
    (_, double: string | undefined, single: string | undefined) => double ?? single ?? '',
  )

/** Index of the closing unescaped backtick inside a double-quoted string before any unescaped `"`, else -1. */
function closingBacktick(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
    if (ch === '`') return i
    if (ch === '"') return -1
    if (ch === '\\' && i + 1 < text.length) i++
  }
  return -1
}

type ScanState = { backslashEscapesQuote: boolean; unclosedDoubleQuote: boolean }

/** Scans a double-quoted segment starting at its opening `"`, extracting any embedded command substitutions. */
function scanDoubleQuote(text: string, start: number, out: string[][], state: ScanState): number {
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') return i + 1
    if (state.backslashEscapesQuote && ch === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) {
      i += 2
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      i = scan(text, i + 2, ')', out, state)
      continue
    }
    if (ch === '`') {
      const next = text[i + 1]
      if (next === '`' || next === '"') {
        i += 2
        continue
      }
      const end = closingBacktick(text, i + 1)
      if (end !== -1) {
        scan(text.slice(i + 1, end).replace(/\\(["`$\\])/g, '$1'), 0, undefined, out, state)
        i = end + 1
        continue
      }
      i += next === undefined ? 1 : 2
      continue
    }
    i++
  }
  state.unclosedDoubleQuote = true
  return i
}

const SEPARATORS = new Set([';', '|', '(', ')', '{', '}', '\n', '\r'])

function isCommandSeparator(text: string, index: number): boolean {
  const ch = text[index]
  if (ch !== undefined && SEPARATORS.has(ch)) return true
  if (ch !== '&') return false
  const prev = text[index - 1]
  const next = text[index + 1]
  // Keep redirections (`2>&1`, `0<&3`, `&>out`) inside the same command.
  if (prev === '>' || prev === '<') return false
  if (prev !== '&' && next === '>') return false
  return true
}

/** Splits `text` into shell commands (including those inside `$()` and backtick substitutions). */
function scan(
  text: string,
  start: number,
  stopChar: string | undefined,
  out: string[][],
  state: ScanState,
): number {
  let words: string[] = []
  let word = ''
  let parenDepth = 0
  const flushWord = () => {
    if (!word) return
    words.push(word)
    word = ''
  }
  const flushCommand = () => {
    flushWord()
    if (!words.length) return
    out.push(words)
    words = []
  }

  let i = start
  while (i < text.length) {
    const ch = text[i] ?? ''
    if (stopChar !== undefined && ch === stopChar && (stopChar !== ')' || parenDepth === 0)) {
      flushCommand()
      return i + 1
    }
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f') {
      flushWord()
      i++
      continue
    }
    // Standalone line continuation outside quotes (`\` POSIX, `` ` `` PowerShell, `^` cmd.exe).
    if (
      word.length === 0 &&
      (ch === '\\' || ch === '`' || ch === '^') &&
      (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))
    ) {
      i += text[i + 1] === '\r' ? 3 : 2
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      const next = scan(text, i + 2, ')', out, state)
      word += text.slice(i, next)
      i = next
      continue
    }
    if (ch === '`') {
      // PowerShell backtick-escaped space inside an unquoted path (e.g. `C:\Program` Files\gh.exe`).
      if (word.length > 0 && text[i + 1] === ' ') {
        word += text.slice(i, i + 2)
        i += 2
        continue
      }
      if (text.indexOf('`', i + 1) !== -1) {
        const next = scan(text, i + 1, '`', out, state)
        word += text.slice(i, next)
        i = next
        continue
      }
      const step = i + 1 < text.length ? 2 : 1
      word += text.slice(i, i + step)
      i += step
      continue
    }
    if (
      ch === '\\' &&
      word.length > 0 &&
      text[i + 1] === ' ' &&
      words.every((item) => COMMAND_PREFIX.test(item) || ENV_ASSIGN.test(item))
    ) {
      // POSIX backslash-escaped space inside an unquoted executable path (e.g. `/opt/my\ tools/gh`).
      word += text.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1)
      const next = end === -1 ? text.length : end + 1
      word += text.slice(i, next)
      i = next
      continue
    }
    if (ch === '"') {
      const next = scanDoubleQuote(text, i, out, state)
      word += text.slice(i, next)
      i = next
      continue
    }
    if (isCommandSeparator(text, i)) {
      if (stopChar === ')') {
        if (ch === '(') parenDepth++
        else if (ch === ')') parenDepth--
      }
      flushCommand()
      i++
      continue
    }
    word += ch
    i++
  }
  flushCommand()
  return i
}

/** If `words` invokes `gh pr create` or `gh pr new`, returns the arguments after the subcommand. */
function ghCreateArgs(words: string[]): string[] | undefined {
  let index = 0
  while (index < words.length) {
    const raw = words[index] ?? ''
    // cmd.exe `@` suppresses echo on the first token (e.g. `@"C:\tools\gh.cmd"` or `@call gh.cmd`).
    const word = index === 0 && raw.length > 1 && raw.startsWith('@') ? raw.slice(1) : raw
    if (COMMAND_PREFIX.test(word) || ENV_ASSIGN.test(word)) {
      index++
      continue
    }
    // PowerShell dot-source without space before a quoted path (e.g. `."C:\tools\gh.bat"`).
    const target = /^\.(?=["'])/.test(word) ? word.slice(1) : word
    const bin = unquote(target).replace(/^[A-Za-z]:/, '')
    const base = bin.slice(Math.max(bin.lastIndexOf('/'), bin.lastIndexOf('\\')) + 1)
    if (!GH_BINARY.test(base)) return undefined
    const sub = words[index + 1]
    if (sub === undefined || unquote(sub) !== 'pr') return undefined
    let cursor = index + 2
    while (cursor < words.length) {
      const token = unquote(words[cursor] ?? '')
      if (token === '-R' || token === '--repo') {
        cursor += 2
        continue
      }
      if (token.startsWith('--repo=') || token.startsWith('-R')) {
        cursor += 1
        continue
      }
      break
    }
    const action = words[cursor]
    if (action === undefined) return undefined
    const act = unquote(action)
    return act === 'create' || act === 'new' ? words.slice(cursor + 1) : undefined
  }
  return undefined
}

/** The `--head` (`-H`) value of gh's arguments as written, the last one when given twice; undefined without one. */
function headArgument(words: string[]): string | undefined {
  let value: string | undefined
  for (let index = 0; index < words.length; index++) {
    const word = unquote(words[index] ?? '')
    if (word === '--') break
    if (VALUE_FLAGS.has(word)) {
      index++
      continue
    }
    const flag = HEAD.exec(word)?.[0]
    if (!flag) continue
    // `--head=<value>`, `-H<value>` or `-H=<value>`; else the value is the next argument.
    if (flag === '--head=' || word.length > flag.length) {
      value = word.slice(flag.length).replace(/^=/, '')
    } else {
      const next = words[++index]
      value = next === undefined ? undefined : unquote(next)
    }
  }
  return value
}

function checkCommands(commands: string[][], head: TicketHead, ref: string): string | undefined {
  for (const words of commands) {
    const args = ghCreateArgs(words)
    if (!args) continue
    const branch = headArgument(args)
    if (branch === undefined || /[$%`]/.test(branch))
      return `Open this ticket's PR with gh pr create --head ${ref}.`
    if (!onTicketHead(head, branch)) return otherBranch(ref)
  }
  return undefined
}

/**
 * Why `command` may not run in a worker session of a ticket on `head`: each `gh pr create` in it needs a literal `--head`
 * (with or without an `owner:` prefix) that is the ticket's branch, which is `agent/<name>` before its first own PR.
 * Undefined for a command that passes or opens no PR, and for a ticket without a branch, which the host checks once its
 * PR is reported.
 */
export function prCreateRefusal(
  command: string,
  head: TicketHead | undefined,
  name: string,
): string | undefined {
  if (!head) return undefined
  const ref = 'ref' in head ? head.ref : `agent/${name}`
  const posix: ScanState = { backslashEscapesQuote: true, unclosedDoubleQuote: false }
  const commands: string[][] = []
  scan(command, 0, undefined, commands, posix)
  const refusal = checkCommands(commands, head, ref)
  if (refusal || !posix.unclosedDoubleQuote) return refusal
  // On PowerShell/cmd.exe, `\` does not escape `"` (e.g. `cd "C:\repo\" && gh pr create`), so re-scan without `\"` escapes.
  const windows: ScanState = { backslashEscapesQuote: false, unclosedDoubleQuote: false }
  const winCommands: string[][] = []
  scan(command, 0, undefined, winCommands, windows)
  return checkCommands(winCommands, head, ref)
}
