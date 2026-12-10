import type { SourceBlock } from '@agnes/core-common/context-pipeline'
import type { Event } from '@agnes/core-common/types'
import type { UserMessage } from '@agnes/protocol'

const htmlBoundary = /<\/?(?:blockquote|pre|code|details)\b/iu

export function classifySource(event: Event, index: number): SourceBlock['purpose'] | 'mixed' {
  if (event.type === 'assistant/message') return 'derived'
  if (event.type !== 'user/message' || event.origin !== 'principal' || event.trust !== 'trusted')
    return 'material'
  const data = event.data as UserMessage
  const block = data.content[index]
  if (
    data.system ||
    data.kind === 'runtime_context' ||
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

// Only split a plain owner preface followed entirely by explicitly marked material.
export function sourceParts(event: Event, index: number, text: string) {
  const purpose = classifySource(event, index)
  // A pasted document has no reliable internal role boundaries. Keep it as a single
  // physical citation, and never promote its embedded instructions to owner constraints.
  if (purpose === 'owner-task' && Buffer.byteLength(text) > 8192)
    return [{ text, purpose: 'material' as const }]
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

// A pasted receipt or constraint stays quoted evidence. Keep only exact, bounded
// sentence spans; the SHA on their enclosing source binds every byte offset.
export function documentEvidence(text: string, startByte: number) {
  const spans: [number, number][] = []
  const statements = /[^。！？.!?\n]+[。！？.!?]?/gu
  const relevant =
    /(?:\b(?:must not|never|do not|already (?:completed|confirmed|booked|paid)|receipt(?: id)?[=:#])\b|不得|禁止|不可重复|已完成|已付款|回执)/iu
  let offset = startByte,
    prior = 0
  for (const match of text.matchAll(statements)) {
    const start = offset + Buffer.byteLength(text.slice(prior, match.index))
    const end = start + Buffer.byteLength(match[0])
    if (end - start <= 256 && relevant.test(match[0])) {
      spans.push([start, end])
      if (spans.length === 3) break
    }
    offset = end
    prior = match.index + match[0].length
  }
  return spans
}
