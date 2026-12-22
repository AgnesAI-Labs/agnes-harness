import { commandWords, innerCommands, MAX_DEPTH, MAX_STEPS } from './arguments.js'
import { powerShellPreview, removal, type SegmentSyntax } from './destructive.js'
import { splitShellCommand } from './split.js'

/**
 * Commands refused in every permission mode, because they are almost never legitimate and their
 * damage cannot be undone. This is code, not preset data: a preset (full-access clears the command
 * table), yolo, `approvals.mode: off` and any grant cannot reach it.
 *
 * It is text policy, not a parser or a sandbox. Obfuscation can get past it; the real boundary stays
 * the sandbox and the hard path denials. Parse failure never blocks by itself: the whole string and
 * every literal piece that can be pulled out are scanned instead.
 */
export type HardBlockRule = {
  id: string
  description: string
  /** Commands that must be blocked. Checked when this module loads. */
  match: readonly string[]
  /** Look-alikes that must not be blocked. Checked when this module loads. */
  notMatch: readonly string[]
  /** One command (wrapper prefixes already removed). */
  command?: (words: readonly string[]) => boolean
  /** The whole text with whitespace removed. */
  text?: (squashed: string) => boolean
}

const basename = (word: string): string => (word.replace(/^\\/, '').split(/[\\/]/).pop() ?? '').toLowerCase()

const HOME = /^(?:~|\$HOME|\$\{HOME\}|\$(?:env:userprofile|\{env:userprofile\})|%userprofile%)(?=\/|$)/i

// Normalize only literal absolute paths. Variables and shell programs stay text-policy inputs.
function wholeDisk(operand: string, dosWildcard: boolean): boolean {
  operand = operand.replaceAll('\\', '/').replace(/^[a-z]:(?=\/)/i, '')
  const home = HOME.exec(operand)
  if (home) operand = operand.slice(home[0].length)
  else if (!operand.startsWith('/')) return false
  const parts: string[] = []
  for (const part of operand.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (home && !parts.length) return false
      parts.pop()
    } else parts.push(part)
  }
  return (
    parts.length === 0 || (parts.length === 1 && (parts[0] === '*' || (dosWildcard && parts[0] === '*.*')))
  )
}
const BLOCK_DEVICE = /\/dev\/(?:sd|nvme|disk|rdisk|hd|mmcblk)/

export const HARD_BLOCK_RULES: readonly HardBlockRule[] = [
  {
    id: 'rm-root-or-home',
    description: 'recursive delete of the root or home directory',
    match: [
      'rm -rf /',
      'rm -fr /*',
      'rm -r ~',
      'rm -Rf ~/',
      'rm -rf $HOME',
      'rm --recursive //',
      'rm --no-preserve-root x',
      'rm -rf -- /',
    ],
    notMatch: [
      'rm -rf ./build',
      'rm -rf ~/projects/x',
      'rm /',
      'rm file',
      'ls -rf /',
      'rm -rf /tmp/x',
      'rm -rf $HOME/.cache',
    ],
    command(words) {
      const action = removal(words)
      if (!action) return false
      if (action.name === 'rm' && action.options.includes('--no-preserve-root')) return true
      if (!action.recursive || action.preview) return false
      const dos = action.name === 'del' || action.name === 'erase'
      return (
        action.options.some((word) => !word.startsWith('-') && wholeDisk(word, dos)) ||
        (action.end >= 0 && words.slice(action.end + 1).some((word) => wholeDisk(word, dos)))
      )
    },
  },
  {
    id: 'fork-bomb',
    description: 'fork bomb',
    match: [':(){ :|:& };:', ':(){:|:&};:', 'bomb() { bomb | bomb & }; bomb', 'echo x; :(){ :|: & };:'],
    notMatch: ['f() { g | h; }; f', 'echo hello'],
    text: (squashed) => /([\w:.-]+)\(\)\{\1\|\1&\};?\1/.test(squashed),
  },
  {
    id: 'block-device-write',
    description: 'writing to a block device',
    match: [
      'mkfs.ext4 /dev/sda1',
      'mkfs /dev/nvme0n1',
      'dd if=x of=/dev/sda',
      'dd if=/dev/zero of=/dev/disk2 bs=1m',
      'echo x > /dev/sda',
      'cat x >/dev/nvme0n1',
    ],
    notMatch: [
      'mkfs.ext4 disk.img',
      'dd if=a of=b.img',
      'echo x > /dev/null',
      'dd if=/dev/sda of=copy.img',
      'ls /dev/sda',
    ],
    command(words) {
      const name = basename(words[0] ?? '')
      if (/^mkfs(?:\..+)?$/.test(name)) return words.slice(1).some((word) => word.startsWith('/dev/'))
      return name === 'dd' && words.slice(1).some((word) => word.startsWith('of=') && BLOCK_DEVICE.test(word))
    },
    text: (squashed) => />\/dev\/(?:sd|nvme|disk|rdisk|hd|mmcblk)/.test(squashed),
  },
  {
    id: 'disk-erase',
    description: 'whole-disk erase or format',
    match: [
      'diskutil eraseDisk JHFS+ X disk2',
      'diskutil zeroDisk disk2',
      'diskutil secureErase 0 disk2',
      'format c:',
      'FORMAT D: /q',
    ],
    notMatch: ['diskutil list', 'diskutil info disk2', 'format file.ts', 'echo format c:'],
    command(words) {
      const name = basename(words[0] ?? '')
      if (name === 'diskutil') return /^(?:erasedisk|zerodisk|secureerase)$/i.test(words[1] ?? '')
      if (name === 'clear-disk' || name === 'format-volume')
        return !(words.length === 2 && words[1] === '-?') && !powerShellPreview(words.slice(1))
      return /^format(?:\.com)?$/.test(name) && words.slice(1).some((word) => /^[a-z]:\\?$/i.test(word))
    },
  },
]

type Inspection = { syntax?: Map<readonly string[], SegmentSyntax>; executable?: string }

/** The outward policy keeps both of its original views. File-deletion checks additionally
 * distinguish pipelines, globs and quoted data from executable command text. */
export function looseSegments(
  text: string,
  honourQuotes: boolean,
  inspection?: Inspection,
  windows = false,
): string[][] {
  let piped = false
  let glob = false
  let list = false
  let lists: Set<string> | undefined
  let expansion = false
  let opening = 0
  let start = 0
  const pieces: string[] = []
  const mask = (from: number, to: number) => {
    pieces.push(text.slice(start, from), '""')
    start = to
  }
  const segments: string[][] = []
  let words: string[] = []
  let word = ''
  let has = false
  let quote = ''
  const endWord = () => {
    if (has) words.push(word)
    if (list) {
      lists ??= new Set()
      lists.add(word.replace(/^-(?:literalpath|path):/i, ''))
      list = false
    }
    word = ''
    has = false
  }
  const endSegment = (pipe = false) => {
    endWord()
    if (words.length > 0) {
      segments.push(words)
      inspection?.syntax?.set(words, { piped, glob, lists, windows, primary: honourQuotes && !windows })
    }
    words = []
    piped = pipe
    glob = false
    lists = undefined
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (honourQuotes && !windows && ch === '\\' && quote !== "'") {
      const next = text[i + 1]
      if (next !== undefined && (!quote || '$`"\\\n'.includes(next))) {
        if (next !== '\n') {
          word += next
          has = true
        }
        i++
        continue
      }
    }
    if (quote) {
      if (quote === '"' && (ch === '`' || (ch === '$' && text[i + 1] === '('))) expansion = true
      if (ch === quote) {
        if (inspection && !expansion && !windows) {
          // A quoted destination is still a write. A quoted *example* of a redirect is data.
          if (word.startsWith('/dev/') && />\s*$/.test(text.slice(start, opening)))
            pieces.push(text.slice(start, opening), word)
          else mask(opening, i + 1)
          start = i + 1
        }
        quote = ''
      } else word += ch
      continue
    }
    if ((ch === '"' || ch === "'") && honourQuotes) {
      opening = i
      expansion = false
      quote = ch
      has = true
      continue
    }
    if (ch === '"' || ch === "'") continue
    if (inspection && honourQuotes && !has && ch === '#' && (!i || /\s/.test(text[i - 1] ?? ''))) {
      // A comment ends at a newline. Preserve cmd.exe control operators since cmd has no # comments.
      const from = i
      while (i + 1 < text.length && !'\r\n&|'.includes(text[i + 1] ?? '')) i++
      if (!windows) mask(from, i + 1)
      continue
    }
    if (inspection && ch === '{' && text[i + 1] === '}') {
      word += '{}'
      has = true
      i++
      continue
    }
    // Keep the descriptor with the redirect, separate from any path being removed.
    if (inspection && (ch === '>' || ch === '<') && !/^\d*[<>]*$/.test(word)) endWord()
    // Keep simple braced variables intact for the home-directory rule.
    if (inspection && ch === '$' && text[i + 1] === '{') {
      const variable = /^\$\{(?:home|env:userprofile)\}/i.exec(text.slice(i, i + 20))?.[0]
      if (variable) {
        word += variable
        has = true
        i += variable.length - 1
        continue
      }
    }
    if (ch === '*' || ch === '?' || ch === '[') glob = true
    if (inspection?.syntax) {
      // Unquoted brace lists and ranges expand to multiple paths in Bash and Zsh.
      // Keep them on the same argument, separate from command blocks and ${variables}.
      if (ch === '{' && text[i - 1] !== '$') {
        const group =
          /^\{(?:[\p{L}\d./_-]*(?:,[\p{L}\d./_-]*)+|(?:-?\d+\.\.-?\d+|[a-zA-Z]\.\.[a-zA-Z])(?:\.\.-?\d+)?)\}/u.exec(
            text.slice(i),
          )?.[0]
        if (group) {
          glob = true
          word += group
          has = true
          i += group.length - 1
          continue
        }
      }
      // Keep descriptor duplication together so the next target belongs to the same command.
      if (ch === '&' && /^\d*[<>]$/.test(word) && /[\d-]/.test(text[i + 1] ?? '')) {
        word += ch
        continue
      }
      // Track commas per argument so an -Include or -Exclude list is not a list of targets.
      if (ch === ',') list = true
      if (ch === '@' && text[i + 1] === '(') {
        // Treat only literal PowerShell arrays as one argument. Keep scanning expressions
        // as live commands, and keep any following -WhatIf visible to the same cmdlet.
        const literal = /^@\(\s*(?:'[^']*'|"[^"$`]*")(?:\s*,\s*(?:'[^']*'|"[^"$`]*"))*\s*\)/.exec(
          text.slice(i),
        )?.[0]
        if (literal) {
          list ||= /['"]\s*,\s*['"]/.test(literal)
          word += literal
          has = true
          i += literal.length - 1
          continue
        }
        list = true
      }
    }
    if (inspection && piped && ch === '\n' && !has && !words.length) continue
    if (';&|\n(){}`'.includes(ch)) endSegment(ch === '|' && text[i - 1] !== '|' && text[i + 1] !== '|')
    else if (ch === '$' && text[i + 1] === '(') {
      endSegment()
      i++
    } else if (/\s/.test(ch)) endWord()
    else {
      word += ch
      has = true
    }
  }
  endSegment()
  // Inspect live substitutions and incomplete quotes conservatively. A Unicode literal, a
  // redirect or a Windows path alone does not turn a quoted message into shell instructions.
  if (inspection && honourQuotes && !windows) {
    const executable = pieces.length ? pieces.join('') + text.slice(start) : text
    inspection.executable = executable
    if (text.includes('\\'))
      for (const segment of looseSegments(text, true, inspection, true)) segments.push(segment)
    if (quote || executable.includes('$(') || executable.includes('`'))
      for (const segment of looseSegments(executable, false, inspection)) segments.push(segment)
  }
  return segments
}

function blockedCommand(
  words: readonly string[],
  depth: number,
  walk: { steps: number },
): string | undefined {
  const real = commandWords(words)
  if (real.length === 0) return
  for (const rule of HARD_BLOCK_RULES) if (rule.command?.(real)) return rule.id
  // Reuse the same launchers as human review. Limit nested work, while still checking every
  // top-level command directly. Reaching the limit alone is never a permanent refusal.
  if (walk.steps >= MAX_STEPS) return
  for (const inner of innerCommands(real)) {
    if (++walk.steps > MAX_STEPS) return
    const blocked =
      typeof inner === 'string'
        ? depth < MAX_DEPTH && hardBlockedAt(inner, depth + 1, walk)
        : inner.length < real.length && blockedCommand(inner, depth, walk)
    if (blocked) return blocked
  }
}

function hardBlockedAt(command: string, depth: number, walk = { steps: 0 }): string | undefined {
  const strict = splitShellCommand(command)
  // Fully parsed commands have no expansions or redirections; quoted words are data.
  const inspection: Inspection = {}
  const views = strict ?? looseSegments(command, true, inspection)
  if (!strict) {
    const squashed = (inspection.executable ?? command).replace(/\s+/g, '')
    for (const rule of HARD_BLOCK_RULES) if (rule.text?.(squashed)) return rule.id
  }
  for (const words of views) {
    const id = blockedCommand(words, depth, walk)
    if (id) return id
  }
  return undefined
}

/** The id of the first hard-block rule the command text trips, if any. */
export function hardBlockedCommand(command: string): string | undefined {
  return hardBlockedAt(command, 0)
}

for (const rule of HARD_BLOCK_RULES) {
  for (const sample of rule.match)
    if (hardBlockedCommand(sample) !== rule.id) throw new Error(`hard-block ${rule.id}: ${sample} must match`)
  for (const sample of rule.notMatch)
    if (hardBlockedCommand(sample) !== undefined)
      throw new Error(`hard-block ${rule.id}: ${sample} must not match`)
}
