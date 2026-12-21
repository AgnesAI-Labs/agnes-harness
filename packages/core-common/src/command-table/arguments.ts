export const program = (word: string): string =>
  (word.replace(/^\\/, '').split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd|com)$/, '')

/** Options before `--`, each with its value; operands, with every word after `--`, and their indexes. */
export type Parsed = {
  options: Array<[name: string, value: string | undefined]>
  operands: string[]
  at: number[]
}

/**
 * Whether the long option word `written` may stand for `full`: getopt_long, git's parse-options and
 * npm accept any prefix of a long option. Two letters after `--` are enough here even where the real
 * tool would call the prefix ambiguous: a false match is the safe side.
 */
export const abbreviates = (written: string, full: string, shortest = 4) =>
  written === full ||
  (full.startsWith('--') &&
    written.startsWith('--') &&
    written.length >= shortest &&
    full.startsWith(written))

/**
 * Splits the words after the program. A `valued` option takes the next word, or the rest of its own
 * word when written `-Xvalue` or `--name=value`. A short cluster such as `-sX POST` gives each letter,
 * and the first valued letter takes the value. A prefix of a valued long option is given the next word
 * as its value, and that word is still read as an operand: it could be either.
 */
export function parse(words: readonly string[], valued: readonly string[]): Parsed {
  const parsed: Parsed = { options: [], operands: [], at: [] }
  for (let i = 1; i < words.length; i++) {
    const word = words[i] as string
    if (word === '--') {
      for (let j = i + 1; j < words.length; j++) {
        parsed.operands.push(words[j] as string)
        parsed.at.push(j)
      }
      break
    }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=')
      if (eq > 0) parsed.options.push([word.slice(0, eq), word.slice(eq + 1)])
      else if (valued.includes(word)) parsed.options.push([word, words[++i]])
      else
        parsed.options.push([word, valued.some((name) => abbreviates(word, name)) ? words[i + 1] : undefined])
    } else if (word.startsWith('-') && word.length > 1) {
      if (valued.includes(word)) {
        parsed.options.push([word, words[++i]])
        continue
      }
      for (let j = 1; j < word.length; j++) {
        const name = `-${word[j]}`
        if (valued.includes(name)) {
          parsed.options.push([name, j + 1 < word.length ? word.slice(j + 1) : words[++i]])
          break
        }
        parsed.options.push([name, undefined])
      }
    } else {
      parsed.operands.push(word)
      parsed.at.push(i)
    }
  }
  return parsed
}

/** Whether an option exempting a command (`git config --get`) is given, by its exact name only. */
export const has = (parsed: Parsed, names: readonly string[]) =>
  parsed.options.some(([name]) => names.includes(name))
/** Matching options with their values, where a prefix of a long option counts as it. */
export const written = (parsed: Parsed, names: readonly string[]) =>
  parsed.options.filter(([name]) => names.some((full) => abbreviates(name, full)))
export const valuesOf = (parsed: Parsed, names: readonly string[]) =>
  written(parsed, names).map(([, value]) => value ?? '')
export const hasAny = (parsed: Parsed, names: readonly string[]) => written(parsed, names).length > 0

export const GIT_VALUED = [
  ...['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'],
  '--attr-source',
]

/**
 * Shell text in one of the options `names` at `words[i]`: `-c text`, `-ctext`, a short cluster that
 * ends in the letter (`-qc text`), or `--name=text`, a long name possibly abbreviated (`--exe`).
 * `used` is how many words it took.
 */
function textOption(
  words: readonly string[],
  i: number,
  names: readonly string[],
): { text: string; used: number } | undefined {
  const word = words[i] as string
  const next = words[i + 1]
  for (const name of names) {
    if (word === name) return next === undefined ? undefined : { text: next, used: 2 }
    if (name.startsWith('--')) {
      const eq = word.indexOf('=')
      if (eq > 0 && abbreviates(word.slice(0, eq), name)) return { text: word.slice(eq + 1), used: 1 }
      if (eq < 0 && abbreviates(word, name) && next !== undefined) return { text: next, used: 2 }
      continue
    }
    if (word.startsWith(name) && word.length > name.length) return { text: word.slice(name.length), used: 1 }
    if (/^-[A-Za-z]+$/.test(word) && word.endsWith(name.slice(1)) && next !== undefined)
      return { text: next, used: 2 }
  }
  return undefined
}

/** Commands git runs for you: `submodule foreach` and `rebase --exec`. */
function gitCommands(words: readonly string[]): (readonly string[] | string)[] {
  const [sub, action] = parse(words, GIT_VALUED).operands
  if (sub === 'submodule' && action === 'foreach') {
    const rest = words.slice(words.indexOf('foreach') + 1).filter((word) => !word.startsWith('--'))
    return rest.length === 1 ? [rest[0] as string] : rest.length > 0 ? [rest] : []
  }
  if (sub !== 'rebase') return []
  const inner: (readonly string[] | string)[] = []
  for (let i = 1; i < words.length; i++) {
    const text = textOption(words, i, ['--exec', '-x'])
    if (!text) continue
    inner.push(text.text)
    i += text.used - 1
  }
  return inner
}

export const MAX_DEPTH = 3
export const MAX_STEPS = 256

/** A command a wrapper runs: its words, or shell text to parse again one level deeper. */
type Inner = readonly string[] | string

type Wrapper = {
  /** The subcommand that makes the program a launcher (`npm exec`, `uv run`). */
  sub?: readonly string[]
  valued?: readonly string[]
  /** Options whose value is shell text (`su -c 'cmd'`). */
  text?: readonly string[]
  /** Operands between the options and the command (`timeout 30`, `flock file`). */
  skip?: number
  /** Words that end the command (`parallel ... :::`). */
  until?: readonly string[]
  /** `NAME=value` words among the options (`env A=1 cmd`). */
  assignments?: boolean
}

/** Programs that run a command given after their own options. */
const WRAPPERS: Record<string, Wrapper> = {
  sudo: {
    valued: ['-u', '-g', '-h', '-p', '-C', '-r', '-t', '-U', '-D', '-R', '--user', '--group', '--chdir'],
  },
  doas: { valued: ['-u', '-C'] },
  env: { valued: ['-u', '-C', '--unset', '--chdir'], assignments: true },
  command: {},
  exec: { valued: ['-a'] },
  nohup: {},
  nice: { valued: ['-n', '--adjustment'] },
  timeout: { valued: ['-s', '-k', '--signal', '--kill-after'], skip: 1 },
  time: { valued: ['-o', '-f', '--output', '--format'] },
  busybox: {},
  setsid: {},
  stdbuf: { valued: ['-i', '-o', '-e'] },
  flock: { valued: ['-w', '--timeout', '-E', '--conflict-exit-code'], text: ['-c', '--command'], skip: 1 },
  xcrun: { valued: ['-sdk', '--sdk', '--toolchain'] },
  watch: { valued: ['-n', '--interval'] },
  parallel: { valued: ['-j', '--jobs', '-S', '--sshlogin'], until: [':::', '::::', ':::+', '::::+'] },
  script: {
    valued: ['-t', '-T', '-I', '-O', '-B', '-E', '--log-in', '--log-out', '--log-io', '--log-timing'],
    text: ['-c', '--command'],
    skip: 1,
  },
  su: {
    valued: ['-s', '--shell', '-g', '-G', '--group', '-w'],
    text: ['-c', '--command', '--session-command'],
  },
  xargs: { valued: ['-I', '-n', '-P', '-L', '-d', '-s', '-E', '-a'] },
  npx: { valued: ['-p', '--package'], text: ['-c', '--call'] },
  bunx: { valued: ['-p', '--package'] },
  uvx: { valued: ['--from', '--with', '--python', '-p'] },
  mise: {
    sub: ['exec', 'x'],
    valued: ['-C', '--cd', '-E', '--env', '-j', '--jobs'],
    text: ['-c', '--command'],
  },
  pnpm: { sub: ['exec', 'dlx'], valued: ['--filter', '-F', '-C', '--dir', '--package'] },
  yarn: { sub: ['exec', 'dlx'], valued: ['-p', '--package'] },
  bun: { sub: ['x'] },
  npm: {
    sub: ['exec', 'x'],
    valued: ['-w', '--workspace', '--prefix', '-p', '--package'],
    text: ['-c', '--call'],
  },
  uv: {
    sub: ['run'],
    valued: ['--with', '--python', '-p', '--project', '--directory', '--package', '--from'],
  },
  poetry: { sub: ['run'], valued: ['-C', '--directory', '-P', '--project'] },
  bundle: { sub: ['exec'] },
  direnv: { sub: ['exec'], skip: 1 },
  op: { sub: ['run'], valued: ['--env-file', '--account'] },
}

function unwrapped(words: readonly string[], spec: Wrapper): Inner[] {
  const inner: Inner[] = []
  let i = 1
  /** The command that starts at `start`, past the operands `skip` names and up to an `until` word. */
  const take = (start: number) => {
    // `mise exec node@24 -- git push`: tool specs come before `--`.
    const dash = program(words[0] ?? '') === 'mise' ? words.indexOf('--', start) : -1
    const from = dash >= 0 ? dash + 1 : start + (spec.skip ?? 0)
    const stop = spec.until ? words.findIndex((word, j) => j >= from && spec.until?.includes(word)) : -1
    const command = words.slice(from, stop >= 0 ? stop : words.length)
    // `watch 'git push'`: one quoted word is shell text.
    if (command.length === 1 && /\s/.test(command[0] as string)) inner.push(command[0] as string)
    else if (command.length > 0) inner.push(command)
  }
  const skipOptions = () => {
    while (i < words.length) {
      const word = words[i] as string
      if (word === '--') {
        i++
        return
      }
      const text = spec.text && textOption(words, i, spec.text)
      if (text) {
        inner.push(text.text)
        i += text.used
      } else if (word.startsWith('-') && word.length > 1) {
        const valued = spec.valued?.some((name) => abbreviates(word, name)) === true
        // A prefix of a valued option (`sudo --us root`) may not take a value: the next word may be the command.
        if (valued && !spec.valued?.includes(word) && !/^-/.test(words[i + 1] ?? '-')) take(i + 1)
        i += valued ? 2 : 1
      } else if (spec.assignments && /^[A-Za-z_]\w*=/.test(word)) i++
      else return
    }
  }
  if (spec.sub) {
    skipOptions()
    if (!spec.sub.includes(words[i] ?? '')) return []
    i++
  }
  skipOptions()
  take(i)
  return inner
}

const POSIX_SHELLS = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'yash',
  'fish',
  'tcsh',
  'csh',
])

/**
 * The shell text a POSIX-style shell runs: the operand after each flag cluster with `c` or `C` (fish
 * runs `-C` init text as well as `-c`), and every `--command` or `--init-command`. Operands after
 * those are positional arguments, not commands.
 */
function shellPayloads(words: readonly string[]): string[] {
  const payloads: string[] = []
  let pending = 0
  for (let i = 1; i < words.length; i++) {
    const word = words[i] as string
    if (word === '--') {
      for (let j = i + 1; j < words.length && pending > 0; j++, pending--) payloads.push(words[j] as string)
      break
    }
    const long = textOption(words, i, ['--command', '--init-command'])
    if (long) {
      payloads.push(long.text)
      i += long.used - 1
      continue
    }
    if (/^-[A-Za-z]*[cC][A-Za-z]*$/.test(word)) pending += /c/.test(word) && /C/.test(word) ? 2 : 1
    // `-o pipefail`, `-eo pipefail`: the option name is the next word.
    if (/^[-+][A-Za-z]*[oO]$/.test(word) || abbreviates(word, '--rcfile') || abbreviates(word, '--init-file'))
      i++
    else if (!/^[-+]/.test(word)) {
      if (pending === 0) break
      payloads.push(word)
      pending--
    }
  }
  return payloads
}

/** `find ... -exec cmd {} ;`: every command after an exec action, up to its terminator. */
function findCommands(words: readonly string[]): Inner[] {
  const inner: Inner[] = []
  for (let i = 1; i < words.length; i++) {
    if (!['-exec', '-execdir', '-ok', '-okdir'].includes(words[i] as string)) continue
    const end = words.findIndex((word, j) => j > i && (word === ';' || word === '+'))
    inner.push(words.slice(i + 1, end > i ? end : words.length))
    if (end > i) i = end
  }
  return inner
}

/** Everything `words` runs besides itself: launched commands and shell text it hands on. */
export function innerCommands(words: readonly string[], preserveDeleteArgs = false): Inner[] {
  const name = program(words[0] ?? '')
  if (POSIX_SHELLS.has(name)) return shellPayloads(words)
  if (name === 'pwsh' || name === 'powershell') {
    const flag = words.findIndex((word, i) => i > 0 && /^-(?:c|com|comm|comma|comman|command)$/i.test(word))
    return flag > 0 ? [words.slice(flag + 1).join(' ')] : []
  }
  if (name === 'cmd') {
    const flag = words.findIndex((word, i) => i > 0 && /^\/[ck]$/i.test(word))
    // Preserve quoted DOS filenames when counting targets. A single /c script still
    // needs to be scanned as command text, as do the independent outward rules.
    if (preserveDeleteArgs && flag > 0 && /^(?:del|erase|rd|rmdir)$/i.test(words[flag + 1] ?? ''))
      return [words.slice(flag + 1)]
    return flag > 0 ? [words.slice(flag + 1).join(' ')] : []
  }
  if (name === 'eval') return words.length > 1 ? [words.slice(1).join(' ')] : []
  if (name === 'env')
    for (let i = 1; i < words.length; i++) {
      const split = textOption(words, i, ['-S', '--split-string'])
      if (split) return [[split.text, ...words.slice(i + split.used)].join(' ')]
    }
  if (name === 'find') return findCommands(words)
  if (name === 'git') return gitCommands(words)
  if (name === 'rtk') return [words.slice(words[1] === 'proxy' ? 2 : 1)]
  const spec = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined
  return spec ? unwrapped(words, spec) : []
}

/**
 * Words that can lead a command without being it: keywords that open or continue a compound command,
 * `!`, and the shell's command modifiers.
 */
const TRANSPARENT = new Set([
  ...['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '('],
  ...['builtin', 'coproc', 'noglob', 'nocorrect'],
])

export function commandWords(words: readonly string[]): readonly string[] {
  let first = 0
  while (first < words.length) {
    const word = words[first] as string
    // `> out git push`: a bare redirection operator takes the next word as its target.
    if (/^\d*(?:[<>]+|&>+|[<>]&)$/.test(word)) first += 2
    else if (TRANSPARENT.has(word) || /^[A-Za-z_]\w*\+?=/.test(word) || /^\d*(?:[<>]|&>)/.test(word)) first++
    // The stray `1` a loose split leaves from `2>&1`.
    else if (/^\d+$/.test(word)) first++
    else break
  }
  return first === 0 ? words : words.slice(first)
}
