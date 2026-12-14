import { isBytes, type SourceBlock, type StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { UserMessage } from '@agnes/protocol'
import type { SourceBlock as StoredBlock } from '@agnes/protocol/gen/context-pipeline'
import { classifySource } from '../execution/turn/summary-origin.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'

// A short brief may end on the same line as a pasted series. Recognize the
// boundary only at a sentence or line break. An isolated note after a blank
// line is outside the series. Keep offsets into the original string.
function dataLine(text: string) {
  const tail = /\r?\n[ \t]*\r?\n/u.exec(text)
  const end = tail?.index ?? text.length
  if (Buffer.byteLength(text.slice(end)) > 512) return
  const line = text.slice(0, end).trimEnd()
  const boundary = /(?:(?<=[\p{L}\p{N}])[.!?:。！？：](?=\s)|\r?\n)[ \t]*/gu
  let start = 0
  for (const match of line.slice(0, 512).matchAll(boundary)) start = match.index + match[0].length
  const body = line.slice(start).trimStart()
  if (Buffer.byteLength(body) < 8192 || /[\r\n]/u.test(body)) return
  const lead = line.slice(0, line.length - body.length)
  if (Buffer.byteLength(lead) > 512 || /(?:^|\s)[\p{P}\p{S}]+(?=\s)/u.test(lead)) return
  return { body, lead, end: line.length }
}

export function completeDocument(
  history: ContextHistory,
  throughSeq: number,
  source: SourceBlock | StoredBlock,
) {
  if (
    !isBytes(source.bytes) ||
    source.block !== 0 ||
    source.bytes[0] !== 0 ||
    source.bytes[1] > 1024 * 1024 ||
    source.origin.seq > throughSeq
  )
    return
  const row = history.rows.get(source.origin.seq)
  if (
    row?.event.type !== 'user/message' ||
    canonicalJson(row.origin) !== canonicalJson(source.origin) ||
    row.event.trust !== source.trust ||
    row.event.actor.role !== 'owner'
  )
    return
  const { content } = row.event.data as UserMessage
  const block = content[0]
  if (content.length !== 1 || block?.type !== 'text' || block.reference) return
  const text = block.text
  if (
    Buffer.byteLength(text) !== source.bytes[1] ||
    sha256Hex(text) !== source.spanSha ||
    sanitize(text) !== text
  )
    return
  const kind = classifySource(row.event, 0)
  if (kind === 'material') return
  const plainThrough = (end: number) => {
    if (kind === 'owner-task') return true
    const data = {
      ...(row.event.data as UserMessage),
      content: [{ ...block, text: text.slice(0, end) }],
    }
    return classifySource({ ...row.event, data }, 0) === 'owner-task'
  }
  return { text, kind, plainThrough }
}

function sourceText(history: ContextHistory, throughSeq: number, source: SourceBlock) {
  const sourceData = completeDocument(history, throughSeq, source)
  if (!sourceData) return
  const line = dataLine(sourceData.text)
  // Only a separate trailing note can be mixed. Never count text from a
  // transcript, quoted list, fenced block or role-prefixed data line.
  if (sourceData.kind === 'mixed' && (!line || !sourceData.plainThrough(line.end))) return
  return { ...sourceData, line }
}

const labelKind = (label: string) =>
  /^\p{N}+$/u.test(label) ? 'number' : /^\p{L}+$/u.test(label) ? 'word' : 'code'

function flatList(text: string) {
  // An optional single heading ends at the line break. Consume the entire remaining
  // input with one delimiter convention. Numbering must be consecutive from one.
  const body = text.replace(/^[^\r\n]{1,256}[:：][ \t]*\r?\n/u, '').trim()
  if (body.endsWith(',')) return
  const numbered = /^1([.)])/u.exec(body)?.[1]
  const delimiter = (s: string) => (s.includes(',') ? 'comma' : s.includes('\n') ? 'line' : 'space')
  const separator = delimiter(body)
  const item =
    /(?:(\d{1,6})([.)])[ \t]+)?([\p{L}\p{N}][\p{L}\p{N}_-]{0,47})([ \t\r\n]*,[ \t\r\n]*|[ \t\r\n]+|$)/uy
  const counts = new Map<string, number>()
  let shape: string | undefined
  let total = 0
  while (item.lastIndex < body.length) {
    const match = item.exec(body)
    if (!match || match[2] !== numbered || (numbered && match[1] !== String(total + 1))) return
    if (match[4] && delimiter(match[4]) !== separator) return
    const label = match[3]!
    const kind = labelKind(label)
    shape ??= kind
    if (kind !== shape) return
    counts.set(label, (counts.get(label) ?? 0) + 1)
    total++
    if (counts.size > 32768 || total > 262144) return
  }
  return { counts, total }
}

// Fixed-width label streams can include repeated punctuation cells. Require
// one consistent separator cell and consume the entire data line. Report the
// range and the number of skipped cells, without interpreting their meaning.
function labelSeries(line: NonNullable<ReturnType<typeof dataLine>>) {
  const counts = new Map<string, number>()
  let punctuation: string | undefined
  let width: number | undefined
  let shape: string | undefined
  let skipped = 0
  let total = 0
  for (const [cell] of line.body.matchAll(/\S+/gu)) {
    if (/^(\p{P})\1{0,7}$/u.test(cell)) {
      punctuation ??= cell
      if (punctuation !== cell) return
      skipped++
    } else {
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,47}$/u.test(cell)) return
      const kind = labelKind(cell)
      shape ??= kind
      const size = Array.from(cell).length
      width ??= size
      if (size !== width || shape !== kind) return
      counts.set(cell, (counts.get(cell) ?? 0) + 1)
      total++
    }
    if (counts.size > 32768 || total + skipped > 262144) return
  }
  if (skipped < 2) return
  const start = Buffer.byteLength(line.lead)
  return { counts, total, skipped, start, end: start + Buffer.byteLength(line.body) }
}

function table(
  list: { counts: Map<string, number>; total: number },
  room: number,
  zh: boolean,
  citation: string,
) {
  const { counts, total } = list
  if (total < 512 || total - counts.size < total / 4) return
  // Keep whole frequency groups, including ties. Equal counts stay in first-seen order.
  const ordered = [...counts].sort((a, b) => b[1] - a[1])
  const entries: string[] = []
  for (const [label, count] of ordered) {
    const entry = `${label}=${count}`
    room -= Buffer.byteLength(entry) + 2
    if (room < 0) break
    entries.push(entry)
  }
  while (entries.length && ordered[entries.length - 1]![1] === ordered[entries.length]?.[1]) entries.pop()
  if (!entries.length) return
  const partial = entries.length < counts.size
  const scope = zh
    ? `列表频次（区分大小写，按项计数）${total} 项，${partial ? `仅列出 ${entries.length} 种，共 ` : '全部 '}${counts.size} 种`
    : `List frequencies (case-sensitive), ${total} items, ${partial ? `showing ${entries.length} of ` : 'all '}${counts.size} distinct ${counts.size === 1 ? 'value' : 'values'}`
  return `${scope} ${citation}\n${entries.join(', ')}`
}

export function longMaterial(b: SourceBlock | StoredBlock) {
  return b.role === 'user' && b.purpose === 'material' && isBytes(b.bytes) && b.bytes[1] - b.bytes[0] > 8192
}

/** Renderer 2 adds bounded counts, never synthetic quotes or additional reference selections.
 * Recheck every complete, cited plaintext source on replay, including after a fork. */
export function listFrequencies(history: ContextHistory, throughSeq: number, summary: StructuredSummaryV1) {
  return summary.rendererVersion === '3'
    ? numberedFrequencies(history, throughSeq, summary)
    : frequencyEvidence(history, throughSeq, summary)?.text
}

function numberedRow(text: string) {
  for (const row of text.matchAll(/[^\r\n]+/gu)) {
    if (row.index > 4096) return
    if (Buffer.byteLength(row[0]) >= 8192) return row
  }
}

// A short example before a long enumerated run isn't part of the data.
// Across messages, require one uninterrupted numbering and a homogeneous
// sequence of complete cells. Keep the exact contributing ranges visible.
export function numberedFrequencies(
  history: ContextHistory,
  throughSeq: number,
  summary: StructuredSummaryV1,
) {
  if (summary.effects.length || !summary.coverage.gaps.includes('abridged-document')) return
  const documents = summary.sourceBlocks.filter(longMaterial)
  if (!documents.length || documents.length > 8) return
  const runs: string[] = []
  const scopes: string[] = []
  let remaining = 1024 * 1024
  let previous = 0
  for (const source of documents) {
    remaining -= source.bytes[1]
    if (remaining < 0 || source.origin.seq <= previous) return
    previous = source.origin.seq
    if (
      !summary.modelBlock.markers.includes(source.id) &&
      !summary.refTable.some((m) => m.source === source.id && m.ref)
    )
      return
    const doc = completeDocument(history, throughSeq, source)
    if (!doc) return
    const row = numberedRow(doc.text)
    if (!row) return
    const end = row.index + row[0].length
    if (
      Buffer.byteLength(doc.text.slice(0, row.index)) > 4096 ||
      Buffer.byteLength(doc.text.slice(end)) > 512 ||
      !doc.plainThrough(end)
    )
      return
    const run = row[0].trim()
    const start = Buffer.byteLength(doc.text.slice(0, row.index + row[0].length - row[0].trimStart().length))
    scopes.push(`[${source.id}] UTF-8 [${start},${start + Buffer.byteLength(run)})`)
    runs.push(run)
  }
  if (!/^1[.)][ \t]/u.test(runs[0]!)) return
  const list = flatList(runs.join(' '))
  return list && table(list, 1024, /^zh(?:-|$)/iu.test(summary.language), scopes.join(', '))
}

export function frequencyEvidence(history: ContextHistory, throughSeq: number, summary: StructuredSummaryV1) {
  if (summary.effects.length || !summary.coverage.gaps.includes('abridged-document')) return
  const documents = summary.sourceBlocks.filter(longMaterial)
  if (!documents.length || documents.length > 8) return
  const zh = /^zh(?:-|$)/iu.test(summary.language)
  const tables: string[] = []
  let brief: StructuredSummaryV1['coreQuotes'][number] | undefined
  let bytes = 1024 * 1024
  for (const source of documents) {
    if (
      !summary.modelBlock.markers.includes(source.id) &&
      !summary.refTable.some((m) => m.source === source.id && m.ref)
    )
      continue
    bytes -= source.bytes[1]
    if (bytes < 0) return
    const input = sourceText(history, throughSeq, source)
    if (!input) return
    const room = Math.min(Math.floor(1024 / documents.length), Math.floor(source.bytes[1] / 16))
    const citation = `[${source.id}]`
    if (input.kind === 'owner-task') {
      const flat = flatList(input.text)
      if (flat) {
        const text = table(flat, room, zh, citation)
        if (!text) return
        tables.push(text)
        continue
      }
    }
    const series = input.line && labelSeries(input.line)
    if (!series) return
    if (
      source === documents[0] &&
      series.start &&
      input.line?.lead.trim() &&
      !summary.coreQuotes.some((q) => q.source === source.id && q.bytes[0] < series.start)
    )
      brief = { source: source.id, bytes: [0, series.start], reason: 'protected-evidence' }
    const scope =
      citation +
      ` UTF-8 [${series.start},${series.end})` +
      (zh ? `，排除 ${series.skipped} 个标点项` : `, excluding ${series.skipped} punctuation cells`)
    const rendered = table(series, Math.floor(room / 2), zh, scope)
    if (!rendered) return
    tables.push(rendered)
  }
  if (!tables.length) return
  if (tables.length > 1)
    tables.unshift(zh ? '仅按所示来源分别计数。' : 'Counts are separate for each source shown.')
  return { text: tables.join('\n'), brief }
}
