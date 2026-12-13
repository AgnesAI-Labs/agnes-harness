import { isBytes, type SourceBlock, type StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import type * as Stored from '@agnes/protocol/gen/context-pipeline'
import type { ContextHistory } from './context-history.js'
import { completeDocument, longMaterial } from './list-frequencies.js'

// Odd cells are words or identifiers, even cells are the exact separators.
// Substitute only whole cells. A change of punctuation, units or columns
// must never turn one row into a value belonging to a different row.
function cells(line: string) {
  if (line.length > 512 || /[{}[\]\t]|\br1\.[a-z0-9]+\.\d+\b/iu.test(line)) return
  const parts = line.split(/([\p{L}\p{N}][\p{L}\p{M}\p{N}_]*(?:[-./][\p{L}\p{M}\p{N}_]+)*)/gu)
  if (parts.length >= 5 && parts.length <= 65) return parts
}

/** Encode a contiguous series as one exact template plus its fields in
 * original order, preserving duplicate rows. No text from the question is
 * involved. The final projection, including framing, must still fit. */
export function tableLayout(
  history: ContextHistory,
  through: number,
  source: SourceBlock | Stored.SourceBlock,
  zh: boolean,
) {
  if (!longMaterial(source) || !isBytes(source.bytes) || source.bytes[1] > 256 * 1024) return
  const doc = completeDocument(history, through, source)
  if (!doc) return
  const lines: RegExpExecArray[] = []
  for (const m of doc.text.matchAll(/[^\r\n]+/gu)) {
    if (lines.length >= 8192) return
    lines.push(m)
  }
  if (lines.length < 32) return
  const mid = Math.floor(lines.length / 2)
  const sample = cells(lines[mid]![0])
  if (!sample) return
  const varying = new Set<number>()
  const rows = new Map<number, string[]>()
  const include = (i: number) => {
    const parts = cells(lines[i]![0])
    if (!parts || parts.length !== sample.length) return false
    for (let j = 0; j < parts.length; j += 2) if (sample[j] !== parts[j]) return false
    for (let j = 1; j < parts.length; j += 2) if (sample[j] !== parts[j]) varying.add(j)
    rows.set(i, parts)
    return true
  }
  let first = mid
  let last = mid
  while (first > 0 && include(first - 1)) first--
  while (last < lines.length && include(last)) last++
  if (rows.size < 32 || !varying.size || varying.size > 4) return
  const start = lines[first]!.index
  const end = lines[last - 1]!.index + lines[last - 1]![0].length
  const head = Buffer.byteLength(doc.text.slice(0, start))
  const tail = doc.text.slice(end)
  if (
    head > 4096 ||
    Buffer.byteLength(tail) > 512 ||
    (tail.trim() && !/^\r?\n[ \t]*\r?\n/u.test(tail)) ||
    !doc.plainThrough(end)
  )
    return

  const order = [...varying].sort((a, b) => a - b)
  const pattern = [...sample]
  for (const [i, cell] of order.entries()) pattern[cell] = '{' + (i + 1) + '}'
  const size = Buffer.byteLength(doc.text.slice(start, end))
  const scope = '[' + source.id + '] UTF-8 [' + head + ',' + (head + size) + ')'
  const title = zh
    ? '行模板 ' + scope + '，按原顺序，每行按编号依次代入制表符分隔的字段'
    : 'Row template ' + scope + '. Substitute tab-separated fields in placeholder order, one record per line.'
  const output = [title, pattern.join('')]
  for (let i = first; i < last; i++) {
    const row = rows.get(i)!
    output.push(order.map((index) => row[index]).join('\t'))
  }
  const text = output.join('\n')
  if (Buffer.byteLength(text) <= Math.min(65536, size / 2)) {
    // The ordinary table describes records. Replacing the entire message locally
    // requires exact line separators as well, including the last line ending.
    const exact =
      lines
        .slice(first, last)
        .map((m) => m[0])
        .join('\n') === doc.text.slice(start, end)
    return { text, head, end: head + size, exact }
  }
}

export function recordTable(...args: Parameters<typeof tableLayout>) {
  return tableLayout(...args)?.text
}

export function verifiedTable(
  history: ContextHistory,
  through: number,
  summary: StructuredSummaryV1 | Stored.StructuredSummaryV1,
) {
  const documents = summary.sourceBlocks.filter(longMaterial)
  const source = documents[0]
  if (
    !source ||
    documents.length !== 1 ||
    summary.effects.length ||
    !summary.coverage.gaps.includes('abridged-document') ||
    (!summary.modelBlock.markers.includes(source.id) &&
      !summary.refTable.some((m) => m.source === source.id && m.ref))
  )
    return
  return recordTable(history, through, source, summary.language === 'zh')
}

// Repeat only a unique cell match from the table already rendered on the
// active surface. Do not consult an omitted range or interpolate free text
// from a tool response. The repeated row retains its untrusted boundary.
export function matchingTableRow(
  history: ContextHistory,
  through: number,
  summary: Stored.StructuredSummaryV1,
  seq: number,
  term: string,
) {
  if (summary.sourceBlocks.find(longMaterial)?.origin.seq !== seq) return
  const table = verifiedTable(history, through, summary)
  if (!table) return
  const [, pattern, ...rows] = table.split('\n')
  const matches = rows.filter((row) => row.split('\t').includes(term))
  if (matches.length === 1) return pattern + '\n' + matches[0]
}
