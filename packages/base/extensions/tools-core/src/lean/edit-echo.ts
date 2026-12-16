/**
 * What a successful edit shows of its result: the changed lines as the file now holds them, numbered
 * the way `read` numbers them, with a few lines around each. Without it the model reads the file
 * again after most edits, to check the change or to quote the new text in its next one.
 */
const CONTEXT_LINES = 3
const MAX_ECHO_BYTES = 2048
const MAX_LINE_CHARS = 300

type Planned = { oldText: string; newText: string; at: number }

/** Where each replacement sits in the final text. Edits apply in order, each to the text the earlier ones left. */
function finalRanges(planned: readonly Planned[]): [number, number][] {
  const ranges: [number, number][] = []
  for (const { oldText, newText, at } of planned) {
    const shift = newText.length - oldText.length
    for (const range of ranges)
      if (range[0] >= at + oldText.length) {
        range[0] += shift
        range[1] += shift
      } else if (range[1] > at) range[1] = Math.max(range[0], range[1] + shift)
    ranges.push([at, at + newText.length])
  }
  return ranges
}

export function editEcho(text: string, planned: readonly Planned[]): string {
  if (!planned.length) return ''
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (!lines.length) return '\nThe file is now empty.'
  const starts: number[] = []
  for (let offset = 0, i = 0; i < lines.length; offset += lines[i]!.length + 1, i++) starts.push(offset)
  // The index of the line holding a character offset.
  const lineOf = (offset: number) => {
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (starts[mid]! <= offset) low = mid
      else high = mid - 1
    }
    return low
  }
  const windows = finalRanges(planned)
    .map(([from, to]): [number, number] => [
      Math.max(0, lineOf(from) - CONTEXT_LINES),
      Math.min(lines.length - 1, lineOf(Math.max(from, to - 1)) + CONTEXT_LINES),
    ])
    .sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const window of windows) {
    const last = merged.at(-1)
    if (last && window[0] <= last[1] + 1) last[1] = Math.max(last[1], window[1])
    else merged.push([...window])
  }
  const row = (i: number) => {
    const line = lines[i]!
    return `${i + 1}\t${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} [line cut]` : line}`
  }
  const blocks: string[] = []
  let used = 0
  for (const [from, to] of merged) {
    const block = Array.from({ length: to - from + 1 }, (_, k) => row(from + k)).join('\n')
    const cost = Buffer.byteLength(block) + 1
    // A change too large to show is named by its lines, so the model can read just that range.
    if (used + cost > MAX_ECHO_BYTES) blocks.push(`[lines ${from + 1}-${to + 1} changed, not shown]`)
    else {
      blocks.push(block)
      used += cost
    }
  }
  return `\nThe file now reads as follows around ${merged.length === 1 ? 'the change' : 'each change'} (line number, tab, text); there is no need to read it again:\n${blocks.join('\n...\n')}`
}
