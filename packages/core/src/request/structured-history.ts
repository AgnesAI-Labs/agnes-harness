import { isBytes, isShortRef, type StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type ContextHistory, denied } from './context-history.js'
import { sanitize, wrapNoteData } from './envelope.js'

const encode = new TextEncoder()
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function structuredBlocks(
  history: ContextHistory,
  throughSeq: number,
  summary: StructuredSummaryV1,
  nonce: string,
): { type: 'text'; text: string }[] {
  let region = 0
  const wrap = (text: string, untrusted: boolean) =>
    untrusted ? wrapNoteData(nonce, text, region++) : sanitize(text)
  const zh = /^zh(?:-|$)/i.test(summary.language)
  const output: string[] = []
  for (const quote of summary.coreQuotes) {
    const source = summary.sourceBlocks.find((b) => b.id === quote.source)
    if (!source) denied()
    const row = history.rows.get(source.origin.seq)
    if (
      !row ||
      canonicalJson(row.origin) !== canonicalJson(source.origin) ||
      row.event.trust !== source.trust ||
      row.event.seq > throughSeq ||
      !isBytes(source.bytes) ||
      !isBytes(quote.bytes) ||
      quote.bytes[0] < source.bytes[0] ||
      quote.bytes[1] > source.bytes[1]
    )
      denied()
    const block = (row.event.data as { content?: { type: string; text?: string }[] }).content?.[source.block]
    if (block?.type !== 'text' || typeof block.text !== 'string') denied()
    const bytes = encode.encode(block.text)
    if (
      source.bytes[1] > bytes.length ||
      sha256Hex(decode.decode(bytes.subarray(...source.bytes))) !== source.spanSha
    )
      denied()
    const role =
      row.event.type === 'user/message' ? 'user' : row.event.type === 'tool/result' ? 'tool' : 'assistant'
    if (role !== source.role) denied()
    if (quote.supersedes !== undefined)
      output.push((zh ? '更正来源 ' : 'Correction to source ') + quote.supersedes)
    output.push(role + ': ' + wrap(decode.decode(bytes.subarray(...quote.bytes)), source.trust !== 'trusted'))
  }
  const refBySource = new Map(summary.refTable.map((m) => [m.source, m.ref]))
  const modelText = history.recall
    ? summary.modelBlock.text.replace(/\[([0-9]+)\]/g, (_marker, n: string) => {
        const ref = refBySource.get(Number(n))
        if (!ref || !isShortRef(ref)) denied()
        return '[' + ref + ']'
      })
    : summary.modelBlock.text
  output.push(wrap(modelText, true))
  for (const effect of summary.effects)
    output.push((zh ? '操作' : 'Effect') + ' #' + effect.intentSeq + ': ' + effect.executionOutcome)
  output.push(
    (zh ? '覆盖范围' : 'Coverage') +
      ': ' +
      summary.coverage.status +
      ' (' +
      summary.coverage.omittedSources.length +
      (zh ? ' 个省略来源' : ' omitted sources') +
      ', ' +
      summary.coverage.gaps.length +
      (zh ? ' 个缺口)' : ' gaps)'),
  )
  if (summary.coverage.omittedSources.length)
    output.push((zh ? '省略来源 ' : 'Omitted sources ') + summary.coverage.omittedSources.join(', '))
  const gapLabels: Record<string, [string, string]> = {
    'unmarked-model-text': ['Uncited summary text', '摘要中有未标注来源的文字'],
    'unresolved-owner-correction': ['Unresolved owner correction', '委托人的更正未能唯一关联'],
    'partial-prior-summary': ['Incomplete earlier summary', '上一次摘要存在缺口'],
    'non-text-history': ['Non-text history omitted', '省略了非文本历史'],
  }
  for (const gap of new Set(summary.coverage.gaps))
    output.push(
      Object.hasOwn(gapLabels, gap) ? gapLabels[gap]![zh ? 1 : 0] : zh ? '未分类缺口' : 'Unspecified gap',
    )
  if (history.recall)
    output.push(
      zh
        ? '请用摘要中的历史引用查看所记录的段落及其来源。'
        : 'Use the history references to inspect the recorded passages and their sources.',
    )
  return output.map((text) => ({ type: 'text', text }))
}
