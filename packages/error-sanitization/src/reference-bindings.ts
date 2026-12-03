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
      end = quotedValueEnd(text, start)
      if (end < text.length) end++
    } else if (quote === '{' || quote === '[') {
      end = containerEnd(text, start)
    } else {
      while (end < text.length && !/[\s"'\],;}]/.test(text[end]!)) end++
    }
    if (end === start) continue
    const delimiter = quote === '"' || quote === "'" ? quote : ''
    const jsonValue = match[0][0] === '"' && !delimiter
    pieces.push(
      text.slice(cut, start),
      jsonValue ? JSON.stringify(placeholder) : delimiter + placeholder + delimiter,
    )
    count++
    cut = end
    referenceBinding.lastIndex = end
  }
  return { text: pieces.join('') + text.slice(cut), count }
}
