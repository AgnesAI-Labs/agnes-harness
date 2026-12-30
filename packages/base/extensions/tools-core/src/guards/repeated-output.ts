/** Final screen retained verbatim before the ordinary byte/line truncation guard. */
export const OUTPUT_SCREEN_LINES = 40

// Only numeric fields change. Punctuation, whitespace and all other text must match, including
// paths and diagnostic wording. Never merge separate runs, even if their fingerprints match.
const fingerprint = (line: string) => JSON.stringify(line.split(/\d+/))
const diagnostic = /\b(?:error\w*|fail\w*|fatal|exception|panic|warning|warn)\b/i
const status = /\b(?:exit|status|completed|killed|running)\b/i

/** A complete JSON document, or a stream beginning with a JSON Lines object or array. */
function isJsonDocument(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false
  const trimmed = text.trim()
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    // Numeric fields of separate records are data. A bracketed log prefix alone is not a record.
    const end = trimmed.indexOf('\n')
    if (end < 0) return false
    try {
      JSON.parse(trimmed.slice(0, end))
      return true
    } catch {
      return false
    }
  }
}

/**
 * Whether a command's output may be collapsed, decided from its raw streams: once an exit line or a
 * job receipt is added, a JSON result no longer parses and its numeric lines look like progress.
 * `partial` is output with something missing (read from a cursor, or cut by the capture limit); what
 * its lines belong to cannot be told, and no stored copy would have all of it.
 */
export function canCollapse(streams: { stdout: string; stderr: string }, partial: boolean): boolean {
  return !partial && !isJsonDocument(streams.stdout) && !isJsonDocument(streams.stderr)
}

export function collapseRepeatedLines(text: string, evidenceFields?: ReadonlySet<string>): string {
  if (isJsonDocument(text)) return text
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const boundary = Math.max(0, lines.length - OUTPUT_SCREEN_LINES)
  const seenErrors = new Set<string>()
  const output: string[] = []
  let i = 0
  while (i < boundary) {
    const first = lines[i]!
    const key = fingerprint(first)
    let end = i + 1
    while (end < boundary && fingerprint(lines[end]!) === key) end++
    let omitted = 0
    const flush = () => {
      if (omitted) output.push(`… repeated ${omitted} times …\n`)
      omitted = 0
    }
    for (let j = i; j < end; j++) {
      const line = lines[j]!
      const error = diagnostic.test(line)
      const equal = evidenceFields?.size ? line.indexOf('=') : -1
      const keep =
        (equal > 0 && evidenceFields?.has(line.slice(0, equal))) ||
        j === i ||
        status.test(line) ||
        (error && !seenErrors.has(line))
      if (error) seenErrors.add(line)
      if (keep) {
        flush()
        output.push(line)
      } else omitted++
    }
    flush()
    i = end
  }
  output.push(lines.slice(boundary).join(''))
  const result = output.join('')
  const encoder = new TextEncoder()
  return encoder.encode(result).length < encoder.encode(text).length ? result : text
}
