import { matchLocations } from './edit-feedback.js'

const NUMBERED = /^([0-9]+)\t/

/** The numbers `read` put before the lines of `text`: undefined where no line has one, null where they are not all there. */
function lineNumbers(text: string): number[] | null | undefined {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const found = lines.flatMap((line) => NUMBERED.exec(line)?.[1] ?? []).map(Number)
  return found.length === 0 ? undefined : found.length === lines.length ? found : null
}

const strip = (text: string) =>
  text
    .split('\n')
    .map((line) => line.replace(NUMBERED, ''))
    .join('\n')

/**
 * Both texts of an edit without the line numbers of `read`, where they were plainly copied with them:
 * a run of numbers in the search, and in the replacement none or numbers that continue it. Anything
 * else could be a number of the file itself, so it is left to be refused.
 */
export function withoutLineNumbers(oldText: string, newText: string) {
  const from = lineNumbers(oldText)
  if (!from?.every((n, i) => n === from[0]! + i)) return
  const search = strip(oldText)
  if (!search.trim() || lineNumbers(search) !== undefined) return
  const to = lineNumbers(newText)
  if (to === undefined) return { oldText: search, newText }
  if (to && to[0] === from[0] && to.every((n, i) => i === 0 || n >= to[i - 1]!))
    return { oldText: search, newText: strip(newText) }
}

/** Whether `at` begins a line of `text`; a byte order mark is not part of the first one. */
export const startsLine = (text: string, at: number) =>
  at === 0 || text[at - 1] === '\n' || (at === 1 && text[0] === '\uFEFF')

// One character for one character, so an index in the folded text is the same index in the file.
const fold = (text: string) =>
  text
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ')

// A quoted text is one piece, so a quote is never kept beside a new one that should pair with it.
const PIECE = /"[^"\n]*"|'[^'\n]*'|[\p{L}\p{N}\p{M}_]+|\s+|./gsu

function pieces(text: string): string[] {
  return Array.from(fold(text).matchAll(PIECE), ({ 0: piece, index }) =>
    text.slice(index, index + piece.length),
  )
}

const MAX_COMPARISONS = 4_000_000

/** Which piece of `from`, if any, each piece of `to` repeats; undefined where that is too much to compare. */
function repeated(from: string[], to: string[]): (number | undefined)[] | undefined {
  const kept: (number | undefined)[] = Array(to.length).fill(undefined)
  let head = 0
  while (head < from.length && head < to.length && from[head] === to[head]) {
    kept[head] = head
    head++
  }
  let [i, j] = [from.length, to.length]
  while (i > head && j > head && from[i - 1] === to[j - 1]) kept[--j] = --i
  const [rows, columns] = [i - head, j - head]
  if (rows * columns > MAX_COMPARISONS) return
  const width = columns + 1
  const longest = new Uint16Array((rows + 1) * width)
  for (let r = rows - 1; r >= 0; r--)
    for (let c = columns - 1; c >= 0; c--)
      longest[r * width + c] =
        from[head + r] === to[head + c]
          ? longest[(r + 1) * width + c + 1]! + 1
          : Math.max(longest[(r + 1) * width + c]!, longest[r * width + c + 1]!)
  for (let r = 0, c = 0; r < rows && c < columns; ) {
    if (from[head + r] === to[head + c]) kept[head + c++] = head + r++
    else if (longest[(r + 1) * width + c]! >= longest[r * width + c + 1]!) r++
    else c++
  }
  return kept
}

/**
 * Where `oldText` is in `text` when quotes, dashes and spaces of any kind count as the plain ones.
 * What the replacement repeats from `oldText` keeps the characters it has in the file.
 */
export function matchVariants(text: string, oldText: string, newText: string) {
  // Punctuation alone is no anchor, and an edit that repeats itself would change nothing in the file.
  if (!/[\p{L}\p{N}]/u.test(oldText) || oldText === newText) return
  const [folded, search] = [fold(text), fold(oldText)]
  const found = matchLocations(folded, search)
  if (!found.count) return
  const at = folded.indexOf(search)
  const region = text.slice(at, at + search.length)
  const [from, to] = [pieces(oldText), pieces(newText)]
  const kept = repeated(from, to)
  if (!kept) return
  const starts: number[] = []
  for (let start = 0, i = 0; i < from.length; start += from[i++]!.length) starts.push(start)
  const replacement = to.map((piece, i) => {
    const start = kept[i] === undefined ? undefined : starts[kept[i]!]
    return start === undefined ? piece : region.slice(start, start + piece.length)
  })
  return { ...found, at, oldText: region, newText: replacement.join('') }
}
