import { redactionEdits } from '@agnes/extension-api'

const high = (c: number) => c >= 0xd800 && c <= 0xdbff
const low = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** The output budget is in UTF-16 units. A marker that cannot fit is omitted atomically. */
export function redactedRanges(
  text: string,
  edits: ReturnType<typeof redactionEdits> = redactionEdits(text),
) {
  return (start: number, end: number, budget = end - start) => {
    let lo = Math.max(0, start)
    let hi = Math.min(end, text.length)
    if (low(text.charCodeAt(lo)) && high(text.charCodeAt(lo - 1))) lo++
    if (high(text.charCodeAt(hi - 1)) && low(text.charCodeAt(hi))) hi--
    if (hi <= lo || budget <= 0) return ''
    let a = 0,
      b = edits.length
    while (a < b) {
      const mid = Math.floor((a + b) / 2)
      if (edits[mid]!.to <= lo) a = mid + 1
      else b = mid
    }
    const pieces: { value: string; marker: boolean }[] = []
    let cursor = lo,
      spare = budget
    for (let i = a; i < edits.length; i++) {
      const e = edits[i]!
      if (e.from >= hi) break
      if (e.from > cursor) pieces.push({ value: text.slice(cursor, e.from), marker: false })
      if (e.replacement.length <= spare) {
        pieces.push({ value: e.replacement, marker: true })
        spare -= e.replacement.length
      }
      cursor = Math.max(cursor, e.to)
    }
    if (cursor < hi) pieces.push({ value: text.slice(cursor, hi), marker: false })
    return pieces
      .map(({ value, marker }) => {
        if (marker) return value
        let n = Math.min(spare, value.length)
        if (high(value.charCodeAt(n - 1)) && low(value.charCodeAt(n))) n--
        spare -= n
        return value.slice(0, n)
      })
      .join('')
  }
}
