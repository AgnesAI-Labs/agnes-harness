type UrlSpan = { start: number; end: number; markdown: boolean }

function* urlSpans(text: string): Generator<UrlSpan> {
  const protocol = /(?:https?|wss?|ssh|git):\/\//gi
  const ordinary = /[^\s"'<>]+/y
  for (let m = protocol.exec(text); m; m = protocol.exec(text)) {
    const start = m.index
    let end = protocol.lastIndex
    const markdown = text.slice(Math.max(0, start - 2), start) === ']('
    if (markdown) {
      let depth = 0
      while (end < text.length && !/[\s"'<>]/.test(text[end]!)) {
        const c = text[end]!
        if (c === '\\' && /[()\\]/.test(text[end + 1] ?? '')) end++
        else if (c === '(') depth++
        else if (c === ')' && depth-- === 0) break
        end++
      }
    } else {
      ordinary.lastIndex = end
      if (ordinary.test(text)) end = ordinary.lastIndex
    }
    protocol.lastIndex = end
    yield { start, end, markdown }
  }
}

/** Keep a generic assignment inside its Markdown destination. Each ordered scan gets its own cursor. */
export function markdownDestinations(text: string) {
  const links = text.includes('](') ? Array.from(urlSpans(text)).filter((link) => link.markdown) : []
  return () => {
    let index = 0
    return (start: number, end: number) => {
      while (index < links.length && links[index]!.end <= start) index++
      const link = links[index]
      return link && link.start <= start ? Math.min(end, link.end) : end
    }
  }
}

const redactQueryPair = (pair: string, placeholder: string): string =>
  pair.includes('=') ? `${pair.slice(0, pair.indexOf('=') + 1)}${placeholder}` : pair && placeholder

function stripUrlSecrets(match: string, offset: number, text: string, placeholder: string): string {
  // In mixed console text, an escaped quote terminating a serialized URL can border the match.
  // Keep its escape sequence outside the query and fragment rewrite.
  let end = match.length
  if (text[offset + end] === '"' || text[offset + end] === "'") while (match[end - 1] === '\\') end--
  const escapedQuote = match.slice(end)
  const hashIndex = match.slice(0, end).indexOf('#')
  const url = match.slice(0, hashIndex < 0 ? end : hashIndex)
  const queryIndex = url.indexOf('?')
  const [path, query] = queryIndex < 0 ? [url] : [url.slice(0, queryIndex), url.slice(queryIndex + 1)]
  const kept =
    query === undefined
      ? path
      : `${path}?${query
          .split('&')
          .map((pair) => redactQueryPair(pair, placeholder))
          .join('&')}`
  return (hashIndex < 0 ? kept : `${kept}#${placeholder}`) + escapedQuote
}

export function redactUrlQueries(text: string, placeholder: string) {
  const parts: string[] = []
  let cursor = 0
  let count = 0
  for (const { start, end } of urlSpans(text)) {
    const url = text.slice(start, end)
    const safe = stripUrlSecrets(url, start, text, placeholder)
    if (safe === url) continue
    parts.push(text.slice(cursor, start), safe)
    cursor = end
    count++
  }
  return { text: parts.join('') + text.slice(cursor), count }
}
