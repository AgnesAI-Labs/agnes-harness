const PAIRS: Array<[string, string]> = [
  ['{', '}'],
  ['[', ']'],
  ['(', ')'],
]

// A large reduction triggers inspection for an incomplete copy.
const MIN_RATIO = 0.4

// A conservative lexical scan, not a language parser. Literal contents cannot establish missing
// syntax. Compare with the original so templates/fragments retain their existing imbalance.
function unbalanced(s: string): string[] {
  let code = '',
    quote = '',
    comment = false,
    blockComment = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] ?? ''
    if (comment) {
      if (ch === '\n') comment = false
      continue
    }
    if (blockComment) {
      if (s.startsWith('*/', i)) {
        blockComment = false
        i++
      }
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (quote) {
      if (s.startsWith(quote, i)) {
        i += quote.length - 1
        quote = ''
      }
      continue
    }
    if (ch === '#' || s.startsWith('//', i)) {
      comment = true
      continue
    }
    if (s.startsWith('/*', i)) {
      blockComment = true
      i++
      continue
    }
    if (ch === "'" && /\w/.test(s[i - 1] ?? '') && /\w/.test(s[i + 1] ?? '')) {
      code += ch
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = s.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch
      i += quote.length - 1
      continue
    }
    // Slash literals can also start statements after a control condition. Do not guess the
    // language/grammar from preceding tokens. Require a closed span with balanced regex groups
    // and character classes, so an incomplete division expression is still checked as code.
    if (ch === '/') {
      let inClass = false,
        groups = 0,
        end = i + 1
      for (; end < s.length && s[end] !== '\n'; end++) {
        if (s[end] === '\\') {
          end++
          continue
        }
        if (s[end] === '[') inClass = true
        if (s[end] === ']') inClass = false
        if (!inClass && s[end] === '(') groups++
        if (!inClass && s[end] === ')' && --groups < 0) break
        if (s[end] === '/' && !inClass) break
      }
      if (s[end] === '/' && !inClass && groups === 0) {
        i = end
        code += 'x'
        continue
      }
    }
    code += ch
  }
  const bad: string[] = []
  for (const [open, close] of PAIRS) if (code.split(open).length > code.split(close).length) bad.push(open)
  // Single apostrophes and unmatched backticks are ordinary prose too. Preserve the original
  // double-quote signal without introducing a new language-specific quote refusal.
  if (quote.startsWith('"')) bad.push('"')
  return bad
}

function suspiciousShrink(oldText: string, newText: string, path = '') {
  const trimmed = newText.trim()
  if (!trimmed || oldText.trimStart().startsWith(trimmed)) return true
  const last = trimmed.split('\n').at(-1)!.trim()
  if (
    /^(?:(?:#|\/\/|\/\*)\s*)?(?:\.{3}|…|(?:rest|remainder) (?:of (?:the )?file )?(?:unchanged|omitted))\s*(?:\*\/)?$/i.test(
      last,
    )
  )
    return true
  if (!/\.(?:py|[cm]?[jt]sx?|c|cpp|h|rs|go)$/i.test(path)) return false
  if (/[=\\]$/.test(last)) return true
  const comment = /\.py$/i.test(path) ? /^\s*#/ : /^\s*\/\//
  return trimmed.split('\n').every((line) => !line.trim() || comment.test(line))
}

export type Truncation =
  | { truncated: false }
  | { truncated: true; kind: 'shrink' | 'unbalanced'; reason: string }

export function looksTruncated(
  oldText: string,
  newText: string,
  opts: { allowShrink?: boolean; path?: string } = {},
): Truncation {
  // Nothing to compare against: writing into a file that is empty or absent cannot lose anything.
  if (oldText.length === 0) return { truncated: false }
  if (
    !opts.allowShrink &&
    newText.length < MIN_RATIO * oldText.length &&
    suspiciousShrink(oldText, newText, opts.path)
  )
    return {
      truncated: true,
      kind: 'shrink',
      reason: `new content is ${Math.round((100 * newText.length) / oldText.length)}% of the original`,
    }
  const before = new Set(unbalanced(oldText))
  // Brackets alone are weak evidence in a growing file: apostrophes, lifetimes, prose and
  // heredocs can fool any language-agnostic lexer. Require actual loss of content. Keep the
  // existing unfinished double-quote signal at EOF even when the rewrite grows.
  for (const ch of unbalanced(newText))
    if ((newText.length < oldText.length || ch === '"') && !before.has(ch))
      return { truncated: true, kind: 'unbalanced', reason: `unbalanced ${ch}` }
  return { truncated: false }
}
