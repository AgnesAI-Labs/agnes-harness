/**
 * Reads program text: `code` is the text without its comments, `bare` is that without the contents
 * of its strings, and `strings` holds those contents, documentation strings left out.
 */

const HASH = /^(?:py|pyi|rb|pl|pm|r|jl|sh|bash|zsh|ya?ml|toml|cfg|conf|ini|mk|cmake|ex|exs|nix|tcl)$/i
const SLASH = /^(?:[cm]?[jt]sx?|c|h|cc|cpp|cxx|hpp|hh|java|kt|kts|go|rs|swift|scala|cs|php|dart|zig|proto)$/i

/** `language` is a file extension or an interpreter's name; without one, only whole-line comments go. */
export function readSource(text, language = '') {
  const hash = HASH.test(language)
  const slash = SLASH.test(language)
  const unknown = !hash && !slash
  const python = /^pyi?$/i.test(language) || unknown
  const code = []
  const bare = []
  const strings = []
  let from = 0
  let i = 0
  const keep = (to) => {
    code.push(text.slice(from, to))
    bare.push(text.slice(from, to))
  }
  const skip = (to) => {
    keep(i)
    code.push('\n')
    bare.push('\n')
    from = i = to
  }
  const mark = /["'`#]|\/[/*]/g
  while (i < text.length) {
    mark.lastIndex = i
    const found = mark.exec(text)
    if (!found) break
    i = found.index
    const c = text[i]
    if (c === '#' || c === '/') {
      const block = text[i + 1] === '*' && c === '/'
      const lineStart = /(?:^|\n)[ \t]*$/.test(text.slice(Math.max(0, i - 80), i))
      const comment = c === '#' ? hash || (unknown && lineStart) : slash || (unknown && lineStart)
      if (!comment) {
        i++
        continue
      }
      const end = text.indexOf(block ? '*/' : '\n', i + 1)
      skip(end < 0 ? text.length : end + (block ? 2 : 0))
      continue
    }
    const triple = python && c !== '`' && text.startsWith(c.repeat(3), i)
    // A backtick quotes a string in JavaScript, Go and shell, not in Python.
    if (c === '`' && !slash) {
      i++
      continue
    }
    const open = triple ? 3 : 1
    const start = i + open
    let end = start
    for (; end < text.length; end++) {
      const at = text[end]
      if (at === '\\') end++
      else if (triple ? at === c && text.startsWith(c.repeat(3), end) : at === c) break
      // An ordinary string ends with its line, so an apostrophe in prose hides at most that line.
      else if (at === '\n' && !triple && c !== '`') break
    }
    end = Math.min(end, text.length)
    // A triple-quoted string that stands alone is documentation, not a value.
    if (!(triple && /(?:^|\n)[ \t]*[rbfuRBFU]{0,2}$/.test(text.slice(Math.max(0, i - 80), i))))
      strings.push(text.slice(start, end))
    code.push(text.slice(from, end))
    bare.push(text.slice(from, start))
    from = end
    i = end + (text[end] === '\n' ? 0 : open)
    code.push(text.slice(from, i))
    bare.push(text.slice(from, i))
    from = i
  }
  keep(text.length)
  return { code: code.join(''), bare: bare.join(''), strings }
}
