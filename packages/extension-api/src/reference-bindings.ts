const referenceBinding = /(?:"secret:\/\/[^"\s]+"|'secret:\/\/[^'\s]+'|secret:\/\/[^\s"'=:]+)\s*[:=]\s*/g
const JSON_LITERAL = /^(?:-?\d[\d.eE+-]*|true|false|null)$/

export function* referenceBindingEdits(
  text: string,
  placeholder = '[REDACTED:secret]',
): Generator<{ from: number; to: number; replacement: string; kind: 'secret' }> {
  const pattern = new RegExp(referenceBinding)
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
    if (quote === '{' || quote === '[') continue
    while (end < text.length && !/[\s,;}]/.test(text[end]!)) end++
    if (end === start) continue
    const value = text.slice(start, end)
    const replacement = JSON_LITERAL.test(value) ? `"${placeholder}"` : placeholder
    yield { from: start, to: end, replacement, kind: 'secret' }
    pattern.lastIndex = end
  }
}

export function redactReferenceBindings(text: string, placeholder = '[REDACTED:secret]') {
  const pieces: string[] = []
  let cut = 0,
    count = 0
  referenceBinding.lastIndex = 0
  for (let match = referenceBinding.exec(text); match; match = referenceBinding.exec(text)) {
    const start = referenceBinding.lastIndex
    let end = start
    const quote = text[start]
    if (quote === '"' || quote === "'") {
      end++
      while (end < text.length && text[end] !== quote)
        end += text[end] === '\\' && end + 1 < text.length ? 2 : 1
      if (end < text.length) end++
    } else {
      while (end < text.length && !/[\s,;}]/.test(text[end]!)) end++
    }
    if (end === start) continue
    const delimiter = quote === '"' || quote === "'" ? quote : ''
    pieces.push(text.slice(cut, start), delimiter + placeholder + delimiter)
    count++
    cut = end
    referenceBinding.lastIndex = end
  }
  return { text: pieces.join('') + text.slice(cut), count }
}
