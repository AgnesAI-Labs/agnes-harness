import type { StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { UserMessage } from '@agnes/protocol'
import { classifySource } from '../execution/turn/summary-origin.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'

/** Renderer 2 adds bounded counts, never synthetic quotes or additional reference selections.
 * Accept one complete, cited plaintext source. Recheck it on replay, including after a fork. */
export function listFrequencies(history: ContextHistory, throughSeq: number, summary: StructuredSummaryV1) {
  if (summary.effects.length || !summary.coverage.gaps.includes('abridged-document')) return
  const documents = summary.sourceBlocks.filter(
    (b) => b.role === 'user' && b.purpose === 'material' && b.bytes[1] - b.bytes[0] > 8192,
  )
  const source = documents[0]
  if (
    !source ||
    documents.length !== 1 ||
    !summary.modelBlock.markers.includes(source.id) ||
    source.block !== 0 ||
    source.bytes[0] !== 0 ||
    source.bytes[1] > 1024 * 1024 ||
    source.origin.seq > throughSeq
  )
    return
  const row = history.rows.get(source.origin.seq)
  if (
    !row ||
    canonicalJson(row.origin) !== canonicalJson(source.origin) ||
    row.event.trust !== source.trust ||
    row.event.actor.role !== 'owner' ||
    classifySource(row.event, 0) !== 'owner-task'
  )
    return
  const { content } = row.event.data as UserMessage
  const block = content[0]
  if (content.length !== 1 || block?.type !== 'text') return
  const text = block.text
  if (
    Buffer.byteLength(text) !== source.bytes[1] ||
    sha256Hex(text) !== source.spanSha ||
    sanitize(text) !== text
  )
    return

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
    const kind = /^\p{N}+$/u.test(label) ? 'number' : /^\p{L}+$/u.test(label) ? 'word' : 'code'
    shape ??= kind
    if (kind !== shape) return
    counts.set(label, (counts.get(label) ?? 0) + 1)
    total++
    if (counts.size > 32768 || total > 262144) return
  }
  if (total < 512 || total - counts.size < total / 4) return

  // Keep whole frequency groups, including ties. Equal counts stay in first-seen order.
  const ordered = [...counts].sort((a, b) => b[1] - a[1])
  const entries: string[] = []
  let room = Math.min(1024, Math.floor(source.bytes[1] / 16))
  for (const [label, count] of ordered) {
    const entry = `${label}=${count}`
    room -= Buffer.byteLength(entry) + 2
    if (room < 0) break
    entries.push(entry)
  }
  while (entries.length && ordered[entries.length - 1]![1] === ordered[entries.length]?.[1]) entries.pop()
  if (!entries.length) return
  const partial = entries.length < counts.size
  const scope =
    summary.language === 'zh'
      ? `列表频次（区分大小写，按项计数）${total} 项，${partial ? `仅列出 ${entries.length} 种，共 ` : '全部 '}${counts.size} 种`
      : `List frequencies (case-sensitive), ${total} items, ${partial ? `showing ${entries.length} of ` : 'all '}${counts.size} distinct ${counts.size === 1 ? 'value' : 'values'}`
  return `${scope} [${source.id}]\n${entries.join(', ')}`
}
