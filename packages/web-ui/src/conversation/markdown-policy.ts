/** Static transcript policy; no DOM insertion or navigation happens in this module. */
export function escapeMarkdownHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function decodeMarkdownEntities(text: string): string {
  if (!text.includes('&')) return text
  const escapedTags = text.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return new DOMParser().parseFromString(escapedTags, 'text/html').documentElement.textContent ?? text
}

function hasControl(text: string, includeSpace = true): boolean {
  const min = includeSpace ? 0x20 : 0x1f
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code <= min || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

/** The old renderer accepts only absolute HTTP(S) destinations and safe heading fragments. */
export function safeMarkdownHref(raw: string): string | undefined {
  const decoded = decodeMarkdownEntities(raw)
  if (decoded.startsWith('#')) {
    try {
      return hasControl(decoded) || hasControl(decodeURIComponent(decoded.slice(1))) ? undefined : decoded
    } catch {
      return undefined
    }
  }
  if (hasControl(decoded)) return undefined
  try {
    const url = new URL(decoded)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

export function safePluginDocsHref(raw: string): string | undefined {
  if (hasControl(raw)) return undefined
  const decoded = decodeMarkdownEntities(raw)
  const authority = /^https:\/\/([^/?#\\]+)/i.exec(decoded)?.[1]
  if (!authority || authority.includes('@') || decoded.includes('\\') || decoded.includes('#'))
    return undefined
  try {
    if (
      (decoded !== raw && hasControl(decoded)) ||
      (decoded.includes('%') && hasControl(decodeURIComponent(decoded), false))
    )
      return undefined
    return new URL(decoded).href
  } catch {
    return undefined
  }
}

/** Keep an escaped tag together so GFM cannot autolink an URL-shaped attribute inside it. */
export function protectEscapedMarkdownTags(source: string): {
  content: string
  literals: ReadonlyMap<string, string>
} {
  const { content, literals } = scanEscapedMarkdownTags(source)
  return { content, literals }
}

export interface MarkdownTagSnapshot {
  source: string
  offset: number
  prefix: string
  index: number
  content: string
  literals: ReadonlyMap<string, string>
  fence: { char: string; length: number } | undefined
  inlineTicks: number
}

function uniqueLiteralPrefix(source: string) {
  // XMarkdown can split a token at an underscore while buffering unfinished emphasis.
  const prefix = '\uE000AGHLITERAL'
  if (!source.includes(prefix)) return prefix
  const used = new Set<string>()
  for (const match of source.matchAll(/\uE000AGHLITERAL\d+Z/g)) used.add(match[0])
  let id = 0
  while (used.has(`${prefix}${id}Z`)) id++
  return `${prefix}${id}Z`
}

export function scanEscapedMarkdownTags(source: string, previous?: MarkdownTagSnapshot) {
  const stable =
    previous &&
    source.length > previous.source.length &&
    source.startsWith(previous.source) &&
    !source.includes(previous.prefix, previous.source.length - previous.prefix.length + 1)
      ? previous
      : undefined
  const prefix = stable?.prefix ?? uniqueLiteralPrefix(source)
  let offset = stable?.offset ?? 0
  let index = stable?.index ?? 0
  let content = stable?.content ?? ''
  let fence = stable?.fence
  let inlineTicks = stable?.inlineTicks ?? 0
  let literals: ReadonlyMap<string, string> = stable?.literals ?? new Map()
  let writable: Map<string, string> | undefined
  const checkpoint = (): MarkdownTagSnapshot => ({
    source,
    offset,
    prefix,
    index,
    content,
    literals,
    fence,
    inlineTicks,
  })
  let snapshot: MarkdownTagSnapshot | undefined
  for (const line of source.slice(offset).match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!line) continue
    if (line.endsWith('\n')) offset += line.length
    else {
      // The last line can change on append; snapshot before it and copy the map only on its first write.
      snapshot = checkpoint()
      writable = undefined
    }
    const fenceMark = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line)
    if (fence) {
      content += line
      if (
        fenceMark &&
        fenceMark[1]?.[0] === fence.char &&
        fenceMark[1].length >= fence.length &&
        !fenceMark[2]?.trim()
      )
        fence = undefined
      continue
    }
    if (fenceMark && !inlineTicks) {
      fence = { char: fenceMark[1]?.[0] ?? '', length: fenceMark[1]?.length ?? 0 }
      content += line
      continue
    }
    for (let cursor = 0; cursor < line.length; ) {
      if (line[cursor] === '`') {
        const run = /^`+/.exec(line.slice(cursor))?.[0] ?? '`'
        if (inlineTicks === run.length) inlineTicks = 0
        else if (!inlineTicks && line.indexOf(run, cursor + run.length) >= 0) inlineTicks = run.length
        content += run
        cursor += run.length
        continue
      }
      if (!inlineTicks && line[cursor] === '\\' && line[cursor + 1] === '<') {
        const match = /^\\<[^>\n]*(?:>|(?=\n|$))/.exec(line.slice(cursor))
        if (match) {
          const key = `${prefix}${index++}\uE001`
          if (!writable) {
            writable = new Map(literals)
            literals = writable
          }
          writable.set(key, match[0].slice(1))
          content += key
          cursor += match[0].length
          continue
        }
      }
      content += line[cursor++]
    }
  }
  return { content, literals, snapshot: snapshot ?? checkpoint() }
}
