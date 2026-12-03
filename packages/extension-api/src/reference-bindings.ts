const referenceBinding = /(?:"secret:\/\/[^"\s]+"|'secret:\/\/[^'\s]+'|secret:\/\/[^\s"'=:]+)\s*[:=]\s*/g
const JSON_LITERAL = /^(?:-?\d[\d.eE+-]*|true|false|null)$/

export function containerValueEnd(text: string, from: number, escaping = '') {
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
    else if (c === '{' || c === '[') closers.push(c === '{' ? '}' : ']')
    else if (c === '}' || c === ']') {
      if (closers.pop() !== c) {
        to = text.length
        break
      }
    }
  }
  while (to < text.length && !/[\s,;}\]"']/.test(text[to]!)) to++
  return to
}

export function* referenceBindingEdits(
  text: string,
  placeholder = '[REDACTED:secret]',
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
    if (quote === '"' || quote === "'") {
      end++
      while (end < text.length && text[end] !== quote)
        end += text[end] === '\\' && end + 1 < text.length ? 2 : 1
      if (end < text.length) {
        yield { from: start + 1, to: end, replacement: placeholder, kind: 'secret' }
        pattern.lastIndex = end + 1
      } else {
        yield { from: start + 1, to: end, replacement: placeholder + quote, kind: 'secret' }
        pattern.lastIndex = end
      }
      continue
    }
    if (quote === '{' || quote === '[') {
      const to = containerValueEnd(text, start)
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
    const replacement =
      JSON_LITERAL.test(value) && !insideString(match.index) ? `"${placeholder}"` : placeholder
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
