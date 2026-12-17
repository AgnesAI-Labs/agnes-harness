import { createHash } from 'node:crypto'
import type { Chunk } from '@agnes/lexical-search'
import type { Turn } from './types.js'

/** Longest passage, in UTF-16 code units. */
export const PASSAGE_CHARS = 600
/** A long line is not cut at whitespace before this offset. */
const EARLIEST_SPACE = 300

/** Strips a byte order mark and turns CRLF into LF. */
export function normalizeText(text: string): string {
  return (text.startsWith('﻿') ? text.slice(1) : text).replace(/\r\n/g, '\n')
}

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function cutLine(line: string): string[] {
  const pieces: string[] = []
  let rest = line
  while (rest.length > PASSAGE_CHARS) {
    let cut = -1
    for (let i = PASSAGE_CHARS; i >= EARLIEST_SPACE; i--) {
      if (/\s/u.test(rest[i] ?? '')) {
        cut = i
        break
      }
    }
    if (cut >= 0) {
      pieces.push(rest.slice(0, cut))
      rest = rest.slice(cut + 1)
      continue
    }
    // A hard cut never separates a surrogate pair.
    const code = rest.charCodeAt(PASSAGE_CHARS - 1)
    const hard = code >= 0xd800 && code <= 0xdbff ? PASSAGE_CHARS - 1 : PASSAGE_CHARS
    pieces.push(rest.slice(0, hard))
    rest = rest.slice(hard)
  }
  pieces.push(rest)
  return pieces.filter((piece) => piece.trim() !== '')
}

/** Splits `lines` (numbered from `first`) into passages: blank lines separate paragraphs. */
export function splitLines(lines: readonly string[], first: number): Chunk[] {
  const chunks: Chunk[] = []
  let open: { lines: string[]; start: number } | undefined
  const flush = () => {
    if (open)
      chunks.push({
        text: open.lines.join('\n'),
        lineStart: open.start,
        lineEnd: open.start + open.lines.length - 1,
      })
    open = undefined
  }
  const paragraph: { text: string; line: number }[] = []
  const emitParagraph = () => {
    for (const { text, line } of paragraph) {
      if (text.length > PASSAGE_CHARS) {
        flush()
        for (const piece of cutLine(text)) chunks.push({ text: piece, lineStart: line, lineEnd: line })
        continue
      }
      const size = open ? open.lines.join('\n').length + 1 + text.length : text.length
      if (open && size > PASSAGE_CHARS) flush()
      if (open) open.lines.push(text)
      else open = { lines: [text], start: line }
    }
    flush()
    paragraph.length = 0
  }
  for (const [i, text] of lines.entries()) {
    if (text.trim() === '') emitParagraph()
    else paragraph.push({ text, line: first + i })
  }
  emitParagraph()
  return chunks
}

export function splitDocument(text: string): Chunk[] {
  return splitLines(text.split('\n'), 1)
}

export type RenderedTurn = { role: 'user' | 'assistant'; lineStart: number; lineEnd: number }

/** One `[user]` or `[assistant]` line per turn, its text below, one blank line between turns. */
export function renderTurns(turns: readonly Turn[]): { text: string; turns: RenderedTurn[] } {
  const lines: string[] = []
  const ranges: RenderedTurn[] = []
  for (const turn of turns) {
    if (lines.length > 0) lines.push('')
    const lineStart = lines.length + 1
    lines.push(`[${turn.role}]`)
    const body = normalizeText(turn.text).replace(/\n+$/, '')
    if (body !== '') lines.push(...body.split('\n'))
    ranges.push({ role: turn.role, lineStart, lineEnd: lines.length })
  }
  return { text: lines.join('\n'), turns: ranges }
}

/** Passages of a rendered conversation: each turn's text lines are split on their own. */
export function splitConversation(text: string, turns: readonly Omit<RenderedTurn, 'role'>[]): Chunk[] {
  const lines = text.split('\n')
  return turns.flatMap((turn) => splitLines(lines.slice(turn.lineStart, turn.lineEnd), turn.lineStart + 1))
}

/** sha256 of `[[role, normalizedText], …]`, so different turn boundaries never hash alike. */
export function conversationHash(turns: readonly Turn[]): string {
  return sha256(JSON.stringify(turns.map((turn) => [turn.role, normalizeText(turn.text)])))
}
