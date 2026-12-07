import { checkSpanBudget } from './redaction-budget.js'

const referenceBinding = /(?:"secret:\/\/[^"\s]+"|'secret:\/\/[^'\s]+'|secret:\/\/[^\s"'=:]+)\s*[:=]\s*/g
const JSON_LITERAL = /^(?:-?\d[\d.eE+-]*|true|false|null)$/

export function containerValueEnd(text: string, from: number, escaping = '', maxSpans = Infinity) {
  const closers = [text[from] === '{' ? '}' : ']']
  const quotePeriod = 2 * (escaping.length + 1)
  let quote = '',
    slashes = 0
  let to = from + 1
  for (; to < text.length && closers.length; to++) {
    const c = text[to]!
    if (c === '\\') {
      slashes++
      continue
    }
    const delimiter = slashes % quotePeriod === escaping.length
    slashes = 0
    if (quote) {
      if (c === quote && delimiter) quote = ''
    } else if ((c === '"' || c === "'") && delimiter) quote = c
    else if (c === '{' || c === '[') {
      checkSpanBudget(closers.length, maxSpans)
      closers.push(c === '{' ? '}' : ']')
    } else if (c === '}' || c === ']') {
      if (closers.pop() !== c) {
        to = text.length
        break
      }
    }
  }
  while (to < text.length && !/[\s,;}\]"']/.test(text[to]!)) to++
  return to
}

// A quote in JSON encoded inside another string is itself preceded by 1, 3, ... slashes.
// Only delimiters at the opening quote's depth close the value. Deeper quotes are content.
export function bindingString(text: string, start: number) {
  let open = start
  while (text[open] === '\\') open++
  const quote = text[open]
  if (quote !== '"' && quote !== "'") return undefined
  const depth = open - start
  const period = 2 * (depth + 1)
  let slashes = 0
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i]
    if (c === quote && slashes % period === depth)
      return { from: open + 1, to: i - depth, next: i + 1, suffix: '' }
    slashes = c === '\\' ? slashes + 1 : 0
  }
  return { from: open + 1, to: text.length, next: text.length, suffix: text.slice(start, open + 1) }
}

export function* referenceBindingEdits(
  text: string,
  placeholder = '[REDACTED:secret]',
  maxSpans = Infinity,
): Generator<{ from: number; to: number; replacement: string; kind: 'secret' }> {
  const pattern = new RegExp(referenceBinding)
  let at = 0,
    enclosing = ''
  // A numeric binding in a surrounding JSON string already has its quotes. Advance the
  // quote state monotonically even when that string contains several bindings.
  function insideString(position: number) {
    while (at < position) {
      const c = text[at++]!
      if (enclosing && c === '\\') at++
      else if (c === enclosing) enclosing = ''
      else if (!enclosing && (c === '"' || c === "'")) enclosing = c
    }
    return !!enclosing
  }
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = pattern.lastIndex
    let end = start
    const quote = text[start]
    const string = bindingString(text, start)
    if (string) {
      yield { from: string.from, to: string.to, replacement: placeholder + string.suffix, kind: 'secret' }
      pattern.lastIndex = string.next
      continue
    }
    if (quote === '{' || quote === '[') {
      const to = containerValueEnd(text, start, '', maxSpans)
      const value = text.slice(start, to)
      if (value !== placeholder)
        yield {
          from: start,
          to,
          replacement: insideString(match.index) ? placeholder : JSON.stringify(placeholder),
          kind: 'secret',
        }
      pattern.lastIndex = to
      continue
    }
    while (end < text.length && !/[\s"'\],;}]/.test(text[end]!)) end++
    if (end === start) continue
    const value = text.slice(start, end)
    let opening = match.index
    while (opening > 0 && text[opening - 1] === '\\') opening--
    const delimiter = text.slice(opening, match.index) + '"'
    const quotedKey = match[0].startsWith('"')
    const replacement =
      JSON_LITERAL.test(value) && (quotedKey || !insideString(match.index))
        ? delimiter + placeholder + delimiter
        : placeholder
    yield { from: start, to: end, replacement, kind: 'secret' }
    pattern.lastIndex = end
  }
}

export function redactReferenceBindings(text: string, placeholder = '[REDACTED:secret]') {
  const pieces: string[] = []
  let cut = 0,
    count = 0
  for (const edit of referenceBindingEdits(text, placeholder)) {
    pieces.push(text.slice(cut, edit.from), edit.replacement)
    count++
    cut = edit.to
  }
  return { text: pieces.join('') + text.slice(cut), count }
}
