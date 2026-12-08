import type { MemoryFile } from '@agnes/extension-api'
import type { Chunk } from '@agnes/lexical-search'
import { type MemoryView, mapViewSpanToRawLines } from './view.js'

type Section = { level: number; text: string; body: boolean }
type Item = Chunk & { path: string; heading?: Section }

const HEADING = /^[ \t]{0,3}(#{1,6})(?:\s|$)/u
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/u

/** A heading line without its opening `#` run, an optional closing `#` run and surrounding whitespace. */
function section(line: string, marks: string): Section {
  const text = line
    .replace(/^[ \t]*#+/u, '')
    .replace(/(?:^|[ \t])#+\s*$/u, '')
    .trim()
  return { level: marks.length, text, body: false }
}

/**
 * Splits the visible raw segments into paragraphs of at most 600 characters. Each paragraph carries
 * the path of headings above it as its `title`. A heading line is a chunk of its own only when its
 * section (up to the next heading of the same or a higher level) has no paragraph.
 */
export function chunkView(file: MemoryFile, view: MemoryView): Array<Chunk & { path: string }> {
  const items: Item[] = []
  // The heading path continues across segments; inserted notices (no raw text) never change it.
  const stack: Section[] = []
  for (const segment of view.segments) {
    if (segment.raw === undefined || !segment.length) continue
    const first = mapViewSpanToRawLines(file.content, view, segment.view, segment.view + 1)
    if (!first) continue
    const content = view.content.slice(segment.view, segment.view + segment.length)
    // Within this single raw segment, offsets advance together. Count each line break
    // once instead of rescanning the entire file prefix for every paragraph.
    let line = first.lineStart
    let offset = 0
    const lineAt = (position: number) => {
      while (offset < position) {
        if (content[offset] === '\n') line++
        offset++
      }
      return line
    }
    let start = 0
    const emit = (end: number, heading?: Section) => {
      while (end > start && /\s/u.test(content.charAt(end - 1))) end--
      while (start < end && /\s/u.test(content.charAt(start))) start++
      if (!heading && start < end) for (const open of stack) open.body = true
      const title = stack.flatMap((open) => (open.text ? [open.text] : [])).join(' / ')
      while (start < end) {
        let next = Math.min(end, start + 600)
        if (next < end && /[\uD800-\uDBFF]/u.test(content.charAt(next - 1))) next--
        items.push({
          path: file.path,
          lineStart: lineAt(start),
          lineEnd: lineAt(next - 1),
          text: content.slice(start, next),
          ...(heading ? { heading } : title ? { title } : {}),
        })
        start = next
      }
    }
    // Consecutive nonblank body lines form one paragraph; a heading line ends it. Inside a fenced
    // code block a `#` line still ends the paragraph, but it is body text and leaves the path alone.
    let fence: string | undefined
    for (const line of content.matchAll(/[^\n]*(?:\n|$)/gu)) {
      const opener = FENCE.exec(line[0])?.[1]
      if (opener && (fence === undefined || (opener[0] === fence[0] && opener.length >= fence.length)))
        fence = fence === undefined ? opener : undefined
      const marks = HEADING.exec(line[0])?.[1]
      if (line[0].trim() && marks === undefined) continue
      emit(line.index)
      start = line.index
      if (marks !== undefined && fence !== undefined) emit(start + line[0].length)
      else if (marks !== undefined) {
        const heading = section(line[0], marks)
        // Cut the heading's own chunk now: line numbers only move forward. It is kept only if
        // no paragraph turns up in its section.
        emit(start + line[0].length, heading)
        while ((stack.at(-1)?.level ?? 0) >= heading.level) stack.pop()
        stack.push(heading)
      }
      start = line.index + line[0].length
    }
    emit(content.length)
  }
  return items.flatMap(({ heading, ...chunk }) => (heading?.body ? [] : [chunk]))
}
