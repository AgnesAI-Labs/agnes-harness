import { isHarnessNote } from '@agnes/protocol'
import type { SourceBlock } from '@agnes/core-common/context-pipeline'
import type { Event } from '@agnes/core-common/types'
import type { UserMessage } from '@agnes/protocol'

// A possible change warrants keeping its wording beside an earlier claim.
// Only the summary verifier can decide whether it supersedes that claim.
export const changeMarker =
  /(?:\bcorrection\b|\bchange\b.*\bfrom\b|supersedes\b|更正|复议后|替代|取代|替换|撤销|改为)/iu

const htmlBoundary = /<\/?(?:blockquote|pre|code|details)\b/iu
const sourceIntro =
  /(?:(?:下面|附上|粘贴|以下是|下列是)[^\n。！？]{0,20}(?:记录|日志|原文|资料|数据|材料|收到的)|(?:以下|下列|相关|背景|参考)(?:资料|材料)|(?:材料|资料|记录)(?:在下|见下|如下)|\b(?:material|records?|logs?|excerpt|pasting)\b)/iu
const recordHeader =
  /^(?:发件人[：:]|From:|\[[^\n\]]*\b(?:log|notes|journal|report|tracker)\b[^\n\]]*\]|【[^\n】]*(?:日志|纪要|记录|简报|报表|摘录)[^\n】]*】|\d{4}-\d\d-\d\d[ T]\d\d:)/iu

function recordIntro(text: string) {
  const split = /\r?\n[ \t]*\r?\n/u.exec(text)
  if (!split) return 0
  const lead = text.slice(0, split.index)
  if (!lead || Buffer.byteLength(lead) > 2048) return 0
  const body = text.slice(split.index + split[0].length)
  if (Buffer.byteLength(body) <= 2048) return 0
  // A report or table can follow a complete sentence. Keep the introduction
  // separate even then, without treating an ordinary list of requests as data.
  if (recordHeader.test(body) || /^\|[^\r\n]+\|\r?\n\|[ :|-]+\|/mu.test(body)) return split.index
  const headings = body.match(/^(?:【[^】\n]+】|\[[^\]\n]+\])[ \t]*\r?$/gmu)
  if (headings && headings.length > 1 && body.startsWith(headings[0]!)) return split.index
  return /[：:][ \t]*$/u.test(lead) && sourceIntro.test(lead) ? split.index : 0
}

export function classifySource(event: Event, index: number): SourceBlock['purpose'] | 'mixed' {
  if (event.type === 'assistant/message') return 'derived'
  if (
    event.type !== 'user/message' ||
    event.origin !== 'principal' ||
    event.actor.role !== 'owner' ||
    event.trust !== 'trusted'
  )
    return 'material'
  const data = event.data as UserMessage
  const block = data.content[index]
  if (
    data.system ||
    isHarnessNote(data.kind) ||
    block?.type !== 'text' ||
    block.reference ||
    /^\s*\/compact(?:\s|$)/u.test(block.text)
  )
    return 'material'
  // Mixed transcripts have no inner role authority. Keeping the original preserves their original frame.
  if (
    htmlBoundary.test(block.text) ||
    /(?:```|~~~|[“”‘’「」『』"]|(?:^|\s)'[^'\n]+?'|(?:以下|下列|附上)(?:来信|原文|转录|材料|邮件)|(?:原文|来信|转录|来函|对方说)[：:]|(?:quoted|forwarded|pasted) (?:message|text|email|letter)|(?:following|below|attached) (?:email|letter|message|transcript|excerpt)|(?:message|email|transcript|excerpt)\s*[:：]|(?:请核对|请审核|请阅读)(?:以下|下列|这封)(?:邮件|来函|记录|内容))/imu.test(
      block.text,
    ) ||
    /^(?: {4}|[ ]*\t)/mu.test(block.text) ||
    /^\s*(?:>|(?:system|user|assistant|tool|系统|用户|助手)\s*[:：]|<\/?(?:transcript|material|untrusted)\b)/imu.test(
      block.text,
    )
  )
    return 'mixed'
  return 'owner-task'
}

// Keep long runs of pasted records as one physical citation. A paragraph introducing
// them can retain its original authority only if the entire block was plain owner text.
export function sourceParts(event: Event, index: number, text: string) {
  const purpose = classifySource(event, index)
  if (purpose === 'owner-task') {
    const size = Buffer.byteLength(text)
    if (size > 8192) return [{ text, purpose: 'material' as const }]
    const start = size > 2048 && recordIntro(text)
    if (start)
      return [
        { text: text.slice(0, start), purpose },
        { text: text.slice(start), purpose: 'material' as const },
      ]
  }
  if (purpose !== 'mixed') return [{ text, purpose }]
  const html = htmlBoundary.exec(text)
  if (html) {
    // Retain owner authority only for a plain preface. Enclose the complete HTML span,
    // including nested tags and multiline attributes. Ambiguous boundaries keep the original.
    const preface = text.slice(0, html.index)
    const material = text.slice(html.index)
    const clean = { ...event, data: { content: [{ type: 'text', text: preface }] } }
    const tags = /<(\/?)(blockquote|pre|code|details)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu
    const stack: string[] = []
    let end = 0
    for (const tag of material.matchAll(tags)) {
      const between = material.slice(end, tag.index)
      if ((!stack.length && between.trim()) || htmlBoundary.test(between)) break
      if (tag[1] && stack.pop() !== tag[2]!.toLowerCase()) break
      if (!tag[1]) stack.push(tag[2]!.toLowerCase())
      end = tag.index + tag[0].length
    }
    if (end && !stack.length && !material.slice(end).trim() && classifySource(clean, 0) === 'owner-task')
      return [
        ...(preface ? [{ text: preface, purpose: 'owner-task' as const }] : []),
        { text: material, purpose: 'material' as const },
      ]
    return [{ text, purpose: 'material' as const }]
  }
  const start = /^(?: {0,3}>| {4}| *\t)/mu.exec(text)?.index
  if (start !== undefined && start > 0) {
    const preface = text.slice(0, start)
    const material = text.slice(start)
    const clean = { ...event, data: { content: [{ type: 'text', text: preface }] } }
    if (
      classifySource(clean, 0) === 'owner-task' &&
      material.split('\n').every((line) => !line.trim() || /^(?: {0,3}>| {4}| *\t)/u.test(line))
    )
      return [
        { text: preface, purpose: 'owner-task' as const },
        { text: material, purpose: 'material' as const },
      ]
  }
  return [{ text, purpose: 'material' as const }]
}

// A long log can contain just a handful of different records. Keep one exact occurrence
// of each in source order if the entire set fits. These are samples, never a count or
// an assertion about current state. A high-cardinality log uses ordinary compaction.
export function distinctRecords(text: string, startByte: number, budgetBytes: number) {
  const seen = new Set<string>()
  const spans: [number, number][] = []
  let offset = startByte
  let prior = 0
  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    const line = match[0]
    if (!line.trim() || seen.has(line)) continue
    const bytes = Buffer.byteLength(line)
    // Charge the citation and untrusted envelope as well as the original text.
    budgetBytes -= bytes + 192
    if (budgetBytes < 0) return
    offset += Buffer.byteLength(text.slice(prior, match.index))
    spans.push([offset, offset + bytes])
    seen.add(line)
    prior = match.index + line.length
    offset += bytes
  }
  return spans.length ? { spans, remaining: budgetBytes } : undefined
}

// Keep a heading with its opening fact, never an isolated name. The proposed
// budget includes space for framing. Admission measures the actual rendered
// passages, and a large single paragraph still follows the usual summary path.
export function sectionLeads(text: string, startByte: number, room: number) {
  const framing = 192
  const allowance = room
  const candidates: [number, number][] = []
  let prior = 0
  let offset = startByte
  for (const heading of text.matchAll(/^[^\s|][^\r\n|]{0,94}[^.!?;:。！？；：,\s|][ \t]*\r?\n/gmu)) {
    const next = heading.index + heading[0].length
    const sentence = /^[^\r\n]{24,384}?(?:[.!?](?=\s|$)|[。！？])/u.exec(text.slice(next, next + 388))
    if (!sentence) continue
    const length = Buffer.byteLength(heading[0]) + Buffer.byteLength(sentence[0])
    if (length + framing > room) continue
    offset += Buffer.byteLength(text.slice(prior, heading.index))
    candidates.push([offset, offset + length])
    prior = heading.index
  }
  if (candidates.length < 3) return
  // Start at the ends and bisect the remaining intervals breadth first. An
  // expensive early chapter must not crowd out every later correction.
  const spans: [number, number][] = []
  const take = (index: number) => {
    const span = candidates[index]!
    const cost = span[1] - span[0] + framing
    if (cost > room) return
    spans.push(span)
    room -= cost
  }
  take(0)
  take(candidates.length - 1)
  const ranges: [number, number][] = [[1, candidates.length - 2]]
  for (const [lo, hi] of ranges) {
    if (room <= framing) break
    const mid = Math.floor((lo + hi) / 2)
    take(mid)
    if (lo < mid) ranges.push([lo, mid - 1])
    if (mid < hi) ranges.push([mid + 1, hi])
  }
  if (spans.length < 3) {
    // Two long introductions can crowd out an otherwise useful outline.
    const size = ([lo, hi]: [number, number]) => hi - lo + framing
    const shortest = candidates.sort((a, b) => size(a) - size(b)).slice(0, 3)
    if (shortest.reduce((total, span) => total + size(span), 0) > allowance) return
    return shortest.sort(([a], [b]) => a - b)
  }
  return spans.sort(([a], [b]) => a - b)
}

// A short aside between (or after) dense reports often disambiguates two
// contacts or changes a standing rule. Keep the complete paragraph as evidence,
// including any exception after a full stop. Never assign it owner authority.
function reportAsides(text: string, startByte: number, lead: number) {
  const spans: [number, number][] = []
  let from = 0
  let inReports = false
  for (const sep of text.matchAll(/\r?\n[ \t]*\r?\n|$/gu)) {
    const part = text.slice(from, sep.index)
    const length = Buffer.byteLength(part)
    if (length >= 512 && part.includes('\n')) inReports = true
    else if (inReports && from >= lead && part.trim() && length <= 512 && !/[\r\n]/u.test(part)) {
      const offset = startByte + Buffer.byteLength(text.slice(0, from))
      spans.push([offset, offset + length])
      if (spans.length === 2) break
    }
    from = sep.index + sep[0].length
  }
  return spans
}

// Quote the opening brief through a paragraph boundary so lists and tables stay
// together. This changes visibility only. Embedded roles still have no authority.
export function documentEvidence(text: string, startByte: number, leadBytes: number) {
  const spans: [number, number][] = []
  let lead = recordIntro(text)
  for (const match of text.slice(0, leadBytes).matchAll(/\r?\n[ \t]*\r?\n/gu)) {
    const end = match.index + match[0].length
    if (Buffer.byteLength(text.slice(0, end)) > leadBytes) break
    lead = end
  }
  if (lead) spans.push([startByte, startByte + Buffer.byteLength(text.slice(0, lead))])
  const asides = reportAsides(text, startByte, lead)
  const statements = /[\s\S]+?(?:[。！？]|[.!?](?=\s)|\n|$)/gu
  const relevant =
    /(?:\b(?:must|never|do not|already (?:completed|confirmed|booked|paid)|receipt(?: id)?[=:#])\b|必须|不许|不得|禁止|不可重复|已完成|已付款|回执)/iu
  let offset = startByte,
    prior = 0
  for (const match of text.matchAll(statements)) {
    const start = offset + Buffer.byteLength(text.slice(prior, match.index))
    const end = start + Buffer.byteLength(match[0])
    if (match.index >= lead && end - start <= 256 && relevant.test(match[0])) {
      if (!asides.some(([lo, hi]) => lo < end && hi > start)) spans.push([start, end])
      if (spans.length === (lead ? 4 : 3)) break
    }
    offset = end
    prior = match.index + match[0].length
  }
  return spans.concat(asides).sort(([a], [b]) => a - b)
}
