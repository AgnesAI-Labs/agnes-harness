import { secretPageEdits } from './read-page-evidence.js'

const CONTEXT_LINES = 3
const MAX_ECHO_BYTES = 2048

type Planned = { oldText: string; newText: string; at: number }

/** Where the characters that differ end up. Edits apply in order, each to the text the earlier ones left. */
function changedRanges(planned: readonly Planned[]): [from: number, to: number][] {
  const ranges: [number, number][] = []
  for (const { oldText, newText, at: start } of planned) {
    let head = 0
    while (head < oldText.length && oldText[head] === newText[head]) head++
    let [oldEnd, newEnd] = [oldText.length, newText.length]
    while (oldEnd > head && newEnd > head && oldText[oldEnd - 1] === newText[newEnd - 1]) {
      oldEnd--
      newEnd--
    }
    if (oldEnd === head && newEnd === head) continue
    const [at, removedTo, addedTo] = [start + head, start + oldEnd, start + newEnd]
    // An offset inside the text this edit replaced has no place of its own any more; this range covers it.
    const moved = (offset: number) =>
      offset <= at ? offset : offset >= removedTo ? offset + addedTo - removedTo : at
    for (const range of ranges) [range[0], range[1]] = [moved(range[0]), moved(range[1])]
    ranges.push([at, addedTo])
  }
  return ranges
}

/**
 * What a successful edit adds to its result where the preset asks for it: the changed lines as the
 * file now holds them, numbered as `read` numbers them, so the model need not read the file again to
 * check the change or to quote the new text. Empty where that would be long, or where `read` would
 * not show the lines as they are.
 */
export function editEcho(text: string, planned: readonly Planned[]): string {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const ranges = changedRanges(planned)
  if (!lines.length || !ranges.length) return ''
  const starts: number[] = []
  for (let offset = 0, i = 0; i < lines.length; offset += lines[i++]!.length + 1) starts.push(offset)
  const lineAt = (offset: number) =>
    Math.max(
      0,
      starts.findLastIndex((start) => start <= offset),
    )
  const shown = new Set<number>()
  for (const [from, to] of ranges) {
    const last = Math.min(lines.length - 1, lineAt(Math.max(from, to - 1)) + CONTEXT_LINES)
    for (let i = Math.max(0, lineAt(from) - CONTEXT_LINES); i <= last; i++) shown.add(i)
  }
  const numbers = [...shown].sort((a, b) => a - b)
  const rows = numbers.map((i) => `${i + 1}\t${i === 0 ? lines[0]!.replace(/^\uFEFF/, '') : lines[i]}`)
  const body = rows.join('\n')
  if (Buffer.byteLength(body) > MAX_ECHO_BYTES || hidesSecret(text, numbers, starts, lines)) return ''
  return `\nThe file now reads as follows around the change (line number, tab, text); there is no need to read it again:\n${body}`
}

function hidesSecret(text: string, numbers: number[], starts: number[], lines: string[]): boolean {
  try {
    const secrets = secretPageEdits(text)
    return numbers.some((i) =>
      secrets.some(({ from, to }) => from < starts[i]! + lines[i]!.length && to > starts[i]!),
    )
  } catch (error) {
    // Too much to check, which read reports as well.
    if (error instanceof RangeError) return true
    throw error
  }
}
