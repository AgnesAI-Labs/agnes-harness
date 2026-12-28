import { matchLocations } from './edit-feedback.js'
import { closesLine, matchVariants, startsLine, withoutLineNumbers } from './edit-variants.js'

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

type EditMatch = { count: number; lines: number[]; at: number; oldText: string; newText: string }

const canRelax = (text: string, oldText: string) =>
  oldText.trim() !== '' && text.length <= 256 * 1024 && oldText.length <= 8192

// What `read` numbers are whole lines. A copy can stop inside its last line; then the number has to be
// that of the place, which a file edited since no longer guarantees for whole lines.
const isCopiedPlace = (text: string, copied: string, { at, oldText, lines }: EditMatch) =>
  startsLine(text, at) && (closesLine(text, at + oldText.length) || Number.parseInt(copied, 10) === lines[0])

/**
 * Where `oldText` is in `text`, by the first way of looking that finds it: the exact text, whole lines
 * whose spacing differs, the text without the line numbers of `read`, and other quotes, dashes or
 * spaces. A way that finds it more than once ends the search as ambiguous. The returned `oldText` is
 * the text of the file to replace, and `newText` what goes in its place.
 */
export function matchEdit(text: string, oldText: string, newText: string): EditMatch {
  const direct = matchLines(text, oldText, newText)
  // A changed `oldText` is a place found by its lines whose replacement could not be indented to fit.
  if (direct.count || direct.oldText !== oldText || !canRelax(text, oldText)) return direct
  const bare = withoutLineNumbers(oldText, newText)
  const unnumbered = bare && matchLines(text, bare.oldText, bare.newText)
  if (unnumbered && (unnumbered.count > 1 || (unnumbered.count && isCopiedPlace(text, oldText, unnumbered))))
    return unnumbered
  return matchVariants(text, oldText, newText) ?? direct
}

// Only compare complete lines. Internal whitespace, quotes and relative block structure
// carry meaning in source code. An empty search cannot establish an anchor.
function matchLines(text: string, oldText: string, newText: string): EditMatch {
  const exact = matchLocations(text, oldText)
  const result = { ...exact, at: text.indexOf(oldText), oldText, newText }
  if (exact.count || !canRelax(text, oldText)) return result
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
