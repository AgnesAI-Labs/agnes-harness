/**
 * The check a worker's `gh pr create` passes before it runs: the PR it opens must come from the ticket's branch, so a PR
 * the host would not bind to the ticket never appears on GitHub. The `tool_call` hook decides synchronously and cannot
 * ask git for the current branch, so the command names the branch with a literal `--head`.
 */
import { onTicketHead, otherBranch, type TicketHead } from '../sources/github-pull.js'

/**
 * `gh pr create` or its alias `gh pr new` at a command position, as `SLEEP` in hooks.ts finds `sleep`: the start, after
 * ; & | ( { ! ` or a newline, or after a keyword or a command that runs it, and after variables set for it. gh may have
 * a path or a Windows extension.
 */
const PR_CREATE =
  /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:[^\s;&|]*[\\/])?gh(?:\.exe|\.cmd)?\s+pr\s+(?:create|new)(?![\w-])/g
/** The rest of one command: up to a ; & | ) or line break outside quotes. */
const COMMAND = /^(?:[^;&|)\n"']|"(?:[^"\\]|\\.)*"|'[^']*')*/
/** One argument, with its quoted parts. */
const WORD = /(?:[^\s"']|"(?:[^"\\]|\\.)*"|'[^']*')+/g
const HEAD = /^(?:--head(?:=|$)|-H)/

/** The `--head` (`-H`) value of gh's arguments as written, the last one when given twice; undefined without one. */
function headArgument(words: string[]): string | undefined {
  let value: string | undefined
  for (let index = 0; index < words.length; index++) {
    const word = words[index] ?? ''
    const flag = HEAD.exec(word)?.[0]
    if (!flag) continue
    // `--head=<value>`, `-H<value>` or `-H=<value>`; else the value is the next argument.
    value =
      flag === '--head=' || word.length > flag.length
        ? word.slice(flag.length).replace(/^=/, '')
        : words[++index]
  }
  return value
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
  // A line continuation keeps one command on several lines.
  const text = command.replace(/[\\`]\r?\n/g, ' ')
  for (const match of text.matchAll(PR_CREATE)) {
    const rest = text.slice(match.index + match[0].length)
    const value = headArgument(COMMAND.exec(rest)?.[0].match(WORD) ?? [])
    if (value === undefined || /[$%`]/.test(value))
      return `Open this ticket's PR with gh pr create --head ${ref}.`
    const branch = value.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_, double, single) => double ?? single)
    if (!onTicketHead(head, branch)) return otherBranch(ref)
  }
  return undefined
}
