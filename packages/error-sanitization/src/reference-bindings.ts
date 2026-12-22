const referenceBinding = /(?:"secret:\/\/[^"\s]+"|'secret:\/\/[^'\s]+'|secret:\/\/[^\s"'=:]+)\s*[:=]\s*/g
export function quotedValueEnd(text: string, start: number): number {
  const quote = text[start]
  let at = start + 1
  while (at < text.length && text[at] !== quote) at += text[at] === '\\' && at + 1 < text.length ? 2 : 1
  return at
}
function containerEnd(text: string, start: number): number {
  const closers = [text[start] === '{' ? '}' : ']']
  let at = start + 1
  while (at < text.length && closers.length) {
    const c = text[at++]!
    if (c === '"' || c === "'") at = Math.min(text.length, quotedValueEnd(text, at - 1) + 1)
    else if (c === '{' || c === '[') closers.push(c === '{' ? '}' : ']')
    else if ((c === '}' || c === ']') && closers.pop() !== c) return text.length
  }
  return at
}
// A quote in JSON encoded inside another string is itself preceded by 1, 3, ... slashes.
// Only delimiters at the opening quote's depth close the value. Deeper quotes are content.
function bindingString(text: string, start: number) {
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

export function redactReferenceBindings(text: string, placeholder = '[REDACTED:secret]') {
  const pieces: string[] = []
  let cut = 0,
    count = 0
  referenceBinding.lastIndex = 0
  for (let match = referenceBinding.exec(text); match; match = referenceBinding.exec(text)) {
    const start = referenceBinding.lastIndex
    let end = start
    const quote = text[start]
    const string = bindingString(text, start)
    if (string) {
      pieces.push(text.slice(cut, string.from), placeholder + string.suffix)
      cut = string.to
      count++
      referenceBinding.lastIndex = string.next
      continue
    }
    if (quote === '{' || quote === '[') {
      end = containerEnd(text, start)
    } else {
      while (end < text.length && !/[\s"'\],;}]/.test(text[end]!)) end++
    }
    if (end === start) continue
    let opening = match.index
    while (opening > 0 && text[opening - 1] === '\\') opening--
    const delimiter = text.slice(opening, match.index) + '"'
    pieces.push(
      text.slice(cut, start),
      match[0].startsWith('"')
        ? opening === match.index
          ? JSON.stringify(placeholder)
          : delimiter + placeholder + delimiter
        : placeholder,
    )
    count++
    cut = end
    referenceBinding.lastIndex = end
  }
  return { text: pieces.join('') + text.slice(cut), count }
}
