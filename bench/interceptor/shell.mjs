/**
 * A small reader for shell text: which programs a command runs, with which words, and where their
 * input and output go. It keeps quoting, comments, here-documents, substitutions and simple
 * variables apart, so a name in prose is never taken for a program. It does not run or validate
 * anything, and text it cannot follow comes out as ordinary words.
 *
 * A command is `{ words, assigned, files, stdin, next, captured }`:
 * - `words`: the program and its arguments, quotes removed and known variables filled in;
 * - `assigned`: the values of `NAME=value` in front of the program or alone;
 * - `files`: the paths its output is written to, `/dev/null` and error output left out;
 * - `stdin`: the text of its here-documents and here-strings, if any;
 * - `next`: the command its output is piped into, if any;
 * - `captured`: the command that receives its output through `$(…)`, or true when nothing does.
 */

const MAX_DEPTH = 6
/** What variables may add to one command in all, so text that doubles itself stays small. */
const MAX_EXPANSION = 64 * 1024
const KEYWORDS = new Set(
  'if then elif else fi for while until do done case esac in select function time coproc ! { }'.split(' '),
)
const NAME = /^[A-Za-z_]\w*$/

/** The end of a quoted or bracketed part that starts at `i`; quotes and nesting are respected. */
function closing(text, i, open, close) {
  let depth = 1
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return text.length
      i = end
    } else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++
    } else if (c === open) depth++
    else if (c === close && --depth === 0) return i
  }
  return text.length
}

export function readShell(text, vars = new Map(), depth = 0) {
  const commands = []
  const pending = []
  let i = 0
  let pipeline = []
  let command
  let loop
  let expanded = 0

  const fresh = () => ({ words: [], assigned: [], files: [], stdin: undefined, captured: false })
  const endCommand = () => {
    if (!command) return
    const { words } = command
    // `for x in a b` gives its variable every value: what is run for one is judged for all.
    if (loop && words[0] === loop) vars.set(loop, words.slice(words[1] === 'in' ? 2 : 1).join(' '))
    else if (words.length || command.assigned.length || command.stdin || command.files.length) {
      commands.push(command)
      pipeline.push(command)
    }
    loop = undefined
    command = undefined
  }
  const endPipeline = () => {
    endCommand()
    for (const [at, one] of pipeline.entries()) one.next = pipeline[at + 1]
    pipeline = []
  }
  const nested = (inner, receiver) => {
    if (depth >= MAX_DEPTH) return
    for (const one of readShell(inner, new Map(vars), depth + 1)) {
      if (!one.captured) one.captured = receiver
      commands.push(one)
    }
  }
  const expand = (name) => {
    const value = vars.get(name) ?? ''
    expanded += value.length
    return expanded > MAX_EXPANSION ? '' : value
  }

  /** `$…` or a backtick at `i`. Returns the text it stands for and moves past it. */
  const substitution = (receiver) => {
    if (text[i] === '`') {
      const end = closing(text, i + 1, '\0', '`')
      nested(text.slice(i + 1, end), receiver)
      i = end + 1
      return ''
    }
    if (text.startsWith('$((', i)) {
      i = closing(text, i + 2, '(', ')') + 1
      return ''
    }
    if (text.startsWith('$(', i)) {
      const end = closing(text, i + 2, '(', ')')
      nested(text.slice(i + 2, end), receiver)
      i = end + 1
      return ''
    }
    if (text.startsWith('${', i)) {
      const end = closing(text, i + 2, '{', '}')
      const [, name, fallback] = /^([A-Za-z_]\w*)(?::?[-=](.*))?/s.exec(text.slice(i + 2, end)) ?? []
      i = end + 1
      return name ? expand(name) || (fallback ?? '') : ''
    }
    const name = /^\$([A-Za-z_]\w*)/.exec(text.slice(i, i + 80))?.[1]
    i += name ? name.length + 1 : 1
    return name ? expand(name) : '$'
  }

  /** One word at `i`. `split` holds more than one when an unquoted variable has several values. */
  const word = (receiver) => {
    let value = ''
    let quoted = false
    const split = []
    while (i < text.length) {
      const c = text[i]
      if (/[\s;&|()<>]/.test(c)) break
      if (c === '\\') {
        if (text[i + 1] !== '\n') value += text[i + 1] ?? ''
        i += 2
      } else if (c === "'") {
        const end = text.indexOf("'", i + 1)
        value += text.slice(i + 1, end < 0 ? text.length : end)
        i = end < 0 ? text.length : end + 1
        quoted = true
      } else if (c === '$' && text[i + 1] === "'") {
        i += 2
        const start = i
        while (i < text.length && text[i] !== "'") i += text[i] === '\\' ? 2 : 1
        value += escapes(text.slice(start, i++))
        quoted = true
      } else if (c === '"') {
        i++
        const start = i
        const parts = []
        let from = start
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\') {
            parts.push(text.slice(from, i), text[i + 1] === '\n' ? '' : (text[i + 1] ?? ''))
            i += 2
            from = i
          } else if (text[i] === '$' || text[i] === '`') {
            parts.push(text.slice(from, i), substitution(receiver))
            from = i
          } else i++
        }
        value += parts.join('') + text.slice(from, i++)
        quoted = true
      } else if (c === '$' || c === '`') {
        const [first = '', ...more] = substitution(receiver).split(/\s+/)
        value += first
        for (const next of more) {
          split.push(value)
          value = next
        }
      } else {
        // A run of plain characters at once: a word can be megabytes long.
        const run = /[^\s;&|()<>\\'"$`]+/y
        run.lastIndex = i
        const plain = run.exec(text)?.[0] ?? c
        value += plain
        i += plain.length
      }
    }
    split.push(value)
    return { value, split, quoted }
  }

  const heredocs = () => {
    for (const { receiver, end, strip } of pending.splice(0)) {
      const lines = []
      while (i < text.length) {
        const stop = text.indexOf('\n', i)
        const line = text.slice(i, stop < 0 ? text.length : stop)
        i = stop < 0 ? text.length : stop + 1
        const plain = (strip ? line.replace(/^\t+/, '') : line).replace(/\r$/, '')
        if (plain === end) break
        lines.push(plain)
      }
      receiver.stdin = `${receiver.stdin ?? ''}${lines.join('\n')}\n`
    }
  }

  while (i < text.length) {
    const c = text[i]
    if (c === '\n' || c === '\r') {
      i++
      endPipeline()
      if (c === '\n') heredocs()
    } else if (c === ' ' || c === '\t' || /\s/.test(c)) i++
    else if (c === '\\' && text[i + 1] === '\n') i += 2
    else if (c === '#') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
    } else if (c === ';' || c === '(' || c === ')' || c === '&') {
      if (c === '&' && text[i + 1] === '>') {
        i += text[i + 2] === '>' ? 3 : 2
        redirectTo()
      } else {
        i++
        endPipeline()
      }
    } else if (c === '|') {
      i += text[i + 1] === '|' || text[i + 1] === '&' ? 2 : 1
      if (text[i - 1] === '|' && text[i - 2] === '|') endPipeline()
      else endCommand()
    } else if ((c === '<' || c === '>') && text[i + 1] === '(') {
      const end = closing(text, i + 2, '(', ')')
      command ??= fresh()
      nested(text.slice(i + 2, end), command)
      i = end + 1
    } else if (c === '<' || c === '>') redirect()
    else {
      command ??= fresh()
      const { value, split, quoted } = word(command)
      if (/^\d$/.test(value) && !quoted && (text[i] === '<' || text[i] === '>')) redirect(value === '2')
      else if (!command.words.length && !quoted && KEYWORDS.has(value)) {
        if (value === 'for' || value === 'select') {
          loop = /^\s*(\w+)/.exec(text.slice(i, i + 200))?.[1]
        }
      } else {
        const equals = command.words.length ? -1 : value.indexOf('=')
        const name = equals > 0 ? value.slice(0, equals).replace(/\+$/, '') : ''
        if (name && NAME.test(name)) {
          vars.set(name, value.slice(equals + 1))
          command.assigned.push(value.slice(equals + 1))
        } else for (const part of split) if (part || quoted) command.words.push(part)
      }
    }
  }
  endPipeline()
  return commands

  function redirectTo(errors) {
    while (text[i] === ' ' || text[i] === '\t') i++
    command ??= fresh()
    const { value } = word(command)
    if (value && value !== '/dev/null' && !errors) command.files.push(value)
  }

  function redirect(errors) {
    command ??= fresh()
    if (text.startsWith('<<<', i)) {
      i += 3
      while (text[i] === ' ') i++
      command.stdin = `${command.stdin ?? ''}${word(command).value}\n`
    } else if (text.startsWith('<<', i)) {
      const strip = text[i + 2] === '-'
      i += strip ? 3 : 2
      while (text[i] === ' ' || text[i] === '\t') i++
      const { value } = word(command)
      if (value) pending.push({ receiver: command, end: value, strip })
    } else if (text[i] === '<') {
      i++
      while (text[i] === ' ' || text[i] === '\t' || text[i] === '&') i++
      word(command)
    } else {
      i++
      if (text[i] === '>' || text[i] === '|') i++
      if (text[i] === '&') {
        i++
        word(command)
      } else redirectTo(errors)
    }
  }
}

/** Backslash escapes as `printf` and `$'…'` read them, as far as they separate lines and words. */
export function escapes(text) {
  return text.replace(/\\([nrt\\'"])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c)
}
