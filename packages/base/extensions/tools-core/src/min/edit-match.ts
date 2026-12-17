import { matchLocations } from './edit-feedback.js'

const indent = (line: string) => /^[ \t]*/.exec(line)![0]

function commonIndent(lines: string[]) {
  const prefixes = lines.filter((line) => line.trim()).map(indent)
  let base = prefixes[0] ?? ''
  for (const prefix of prefixes) {
    let i = 0
    while (i < base.length && base[i] === prefix[i]) i++
    base = base.slice(0, i)
  }
  return base
}

function indentationUnit(lines: string[], base: string) {
  const levels = lines
    .filter((line) => line.trim())
    .map((line) => indent(line).slice(base.length))
    .filter(Boolean)
  return levels.sort((a, b) => a.length - b.length)[0]
}

function reindent(line: string, source: string, target: string, from?: string, to?: string) {
  if (!line) return line
  let rest = line.startsWith(source) ? line.slice(source.length) : line.trimStart()
  let prefix = target
  if (from && to && from !== to) {
    while (rest.startsWith(from)) {
      prefix += to
      rest = rest.slice(from.length)
    }
  }
  return prefix + rest
}

// Preserve negative indentation deltas only when both blocks establish the same number
// of complete levels. The replacement alone cannot establish an indentation unit.
function replacementLine(line: string, source: string, target: string, from?: string, to?: string) {
  if (!line.trim() || line.startsWith(source)) return reindent(line, source, target, from, to)
  const leading = indent(line)
  if (!source.startsWith(leading) || !from || !to) return
  let removed = source.slice(leading.length)
  let prefix = target
  while (removed.startsWith(from) && prefix.endsWith(to)) {
    removed = removed.slice(from.length)
    prefix = prefix.slice(0, -to.length)
  }
  if (!removed) return prefix + line.trimStart()
}

export type EditMatch = {
  count: number
  lines: number[]
  at: number
  oldText: string
  newText: string
  /** Set when the match needed more than whitespace: the success text names it. */
  note?: string
}

const TOO_LARGE = (text: string, oldText: string) => text.length > 256 * 1024 || oldText.length > 8192

// Layers 1 to 3. Exact text first; then complete lines, ignoring trailing whitespace; then complete
// lines aligned on their common indentation, with the replacement aligned the same way. Internal
// whitespace and relative block structure carry meaning in source code and are never ignored. An
// empty search cannot establish an anchor.
function matchLines(text: string, oldText: string, newText: string): EditMatch {
  const exact = matchLocations(text, oldText)
  const result: EditMatch = { ...exact, at: text.indexOf(oldText), oldText, newText }
  if (exact.count || !oldText.trim() || TOO_LARGE(text, oldText)) return result
  const endsLine = oldText.endsWith('\n')
  const wanted = oldText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const rows = text.split('\n')
  if (wanted.length > 80 || rows.length > 20000) return result
  const body = rows.map((line) => line.replace(/[ \t\r]+$/, ''))
  const requested = wanted.map((line) => line.replace(/[ \t]+$/, ''))
  const base = commonIndent(requested)
  const inputUnit = indentationUnit(requested, base)
  const replacement = newText.replace(/\r\n/g, '\n').split('\n')
  for (const align of [false, true]) {
    let offset = 0
    for (const [i, row] of rows.entries()) {
      const start = offset
      offset += row.length + 1
      const last = i + wanted.length - 1
      if (last >= rows.length) break
      if (endsLine && last === rows.length - 1) continue
      if (body[i]!.trimStart() !== requested[0]!.trimStart()) continue
      const block = body.slice(i, last + 1)
      const target = align ? commonIndent(block) : ''
      const source = align ? base : ''
      const targetUnit = align ? indentationUnit(block, target) : undefined
      if (!requested.every((line, j) => reindent(line, source, target, inputUnit, targetUnit) === block[j]))
        continue
      result.count++
      if (result.lines.length < 20) result.lines.push(i + 1)
      if (result.count !== 1) continue
      const region = rows.slice(i, last + 1).join('\n')
      result.oldText = endsLine ? `${region}\n` : region.replace(/\r$/, '')
      result.at = start
      const eol = region.includes('\r\n') || rows[i]!.endsWith('\r') ? '\r\n' : '\n'
      const mapped = replacement.map((line) => replacementLine(line, source, target, inputUnit, targetUnit))
      if (mapped.includes(undefined)) return { ...result, count: 0, lines: [], at: -1 }
      result.newText = mapped.join(eol)
    }
    if (result.count) break
  }
  return result
}

const NUMBERED = /^[0-9]+\t/

// Layer 4. `read` starts every line with its number and a tab. Text copied with them matches nothing,
// so when every line of the search carries one, both the search and the replacement lose theirs.
function withoutLineNumbers(
  oldText: string,
  newText: string,
): { oldText: string; newText: string } | undefined {
  const lines = oldText.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (!lines.length || !lines.every((line) => NUMBERED.test(line))) return undefined
  const strip = (value: string) =>
    value
      .split('\n')
      .map((line) => line.replace(NUMBERED, ''))
      .join('\n')
  return { oldText: strip(oldText), newText: strip(newText) }
}

// Layer 5. Each of these is replaced by one character, so an index in the folded text is the same
// index in the original and the matched region can be cut out of the file as it stands.
const FOLDS: readonly [RegExp, string][] = [
  [/[\u2018\u2019\u201a\u201b\u2032]/g, "'"],
  [/[\u201c\u201d\u201e\u201f\u2033]/g, '"'],
  [/[\u2010-\u2015\u2212]/g, '-'],
  [/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' '],
]
const fold = (value: string) => FOLDS.reduce((out, [from, to]) => out.replace(from, to), value)

/**
 * Where `oldText` is in `text`, by the first of five layers that finds it. A layer that finds it more
 * than once ends the search as ambiguous: a later, looser layer never picks among the hits of an
 * earlier one. The returned `oldText` is the region of the file to replace and `newText` what goes in
 * its place; everything outside the region is left as it is.
 */
export function matchEdit(text: string, oldText: string, newText: string): EditMatch {
  const direct = matchLines(text, oldText, newText)
  if (direct.count || !oldText.trim() || TOO_LARGE(text, oldText)) return direct
  const bare = withoutLineNumbers(oldText, newText)
  if (bare?.oldText.trim()) {
    const stripped = matchLines(text, bare.oldText, bare.newText)
    if (stripped.count) return { ...stripped, note: 'removing line-number prefixes' }
  }
  const folded = fold(text)
  const needle = fold(oldText)
  const found = matchLocations(folded, needle)
  if (!found.count) return direct
  const at = folded.indexOf(needle)
  return {
    ...found,
    at,
    oldText: text.slice(at, at + needle.length),
    newText,
    note: 'normalizing quotes',
  }
}
