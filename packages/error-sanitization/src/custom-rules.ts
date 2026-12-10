type Rule = { pattern: string; flags?: string; replace: string }
const STEP = 16 * 1024
// A flat expression of single-character atoms, with at most one trailing repetition.
// Such a pattern has no backtracking choice between two variable-length subexpressions.
const atom = /(?:\[(?:\\.|[^\]\\])+\]|\\(?:[dDsSwW]|[^a-zA-Z0-9])|[^\\()[\]{}*+?|^$])/gy

export function prepareCustomRule(rule: Rule) {
  if (!rule.pattern || rule.pattern.length > 256 || !/^[gimsu]*$/.test(rule.flags ?? ''))
    throw new Error('Unsupported custom redaction pattern')
  const flags = (rule.flags ?? '').replaceAll('g', '') + 'g'
  const parts = []
  let position = 0
  while (position < rule.pattern.length) {
    atom.lastIndex = position
    const part = atom.exec(rule.pattern)
    if (!part) break
    parts.push(part[0])
    position = atom.lastIndex
  }
  const suffix = rule.pattern.slice(position)
  if (
    !parts.length ||
    (suffix !== '' && suffix !== '+' && suffix !== '*') ||
    (parts.length === 1 && suffix === '*')
  )
    throw new Error('Unsupported custom redaction pattern')
  const pattern = new RegExp(rule.pattern, flags)
  const continuation = suffix ? new RegExp('^(?:' + parts.at(-1) + ')+', flags.replace('g', '')) : undefined
  return (text: string) => {
    let hits = 0
    if (text.length <= 2 * STEP)
      return {
        text: text.replace(pattern, () => {
          hits++
          return rule.replace
        }),
        count: hits,
      }
    // Overlap by the longest finite prefix. Extend a trailing run in bounded windows.
    const chunks: string[] = []
    let cursor = 0
    let copied = 0
    while (cursor < text.length) {
      let end = Math.min(cursor + STEP, text.length)
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
      const overlap = parts.length * 2 + 2
      const segment = text.slice(cursor, end + overlap)
      let next = end
      for (const match of segment.matchAll(pattern)) {
        const start = cursor + match.index
        if (start >= end) break
        let stop = start + match[0].length
        if (continuation && stop === cursor + segment.length) {
          while (stop < text.length) {
            const more = continuation.exec(text.slice(stop, stop + STEP))
            if (!more) break
            stop += more[0].length
          }
        }
        chunks.push(text.slice(copied, start), rule.replace)
        copied = stop
        hits++
        next = Math.max(next, stop)
      }
      cursor = next
    }
    return { text: chunks.join('') + text.slice(copied), count: hits }
  }
}
