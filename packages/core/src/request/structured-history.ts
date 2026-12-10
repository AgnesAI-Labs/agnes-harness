import { isBytes, isShortRef, type StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { sourceParts } from '../execution/turn/summary-origin.js'
import { type ContextHistory, denied } from './context-history.js'
import { sanitize, wrapNoteData } from './envelope.js'

const encode = new TextEncoder()
const encoded = new WeakMap<object, { text: string; bytes: Uint8Array }>()
export function originalBlockBytes(block: { text: string }) {
  let cached = encoded.get(block)
  if (cached?.text !== block.text) {
    cached = { text: block.text, bytes: encode.encode(block.text) }
    encoded.set(block, cached)
  }
  return cached.bytes
}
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
  const byId = new Map(summary.sourceBlocks.map((b) => [b.id, b]))
  const ownerSpans = new Map<string, readonly (readonly [number, number])[]>()
  for (const quote of summary.coreQuotes) {
    const source = byId.get(quote.source)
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
    const bytes = originalBlockBytes(block as { text: string })
    if (source.bytes[1] > bytes.length || sha256Hex(bytes.subarray(...source.bytes)) !== source.spanSha)
      denied()
    const role =
      row.event.type === 'user/message' ? 'user' : row.event.type === 'tool/result' ? 'tool' : 'assistant'
    if (role !== source.role) denied()
    let material = false
    if (role === 'user') {
      const key = source.origin.seq + '/' + source.block
      let spans = ownerSpans.get(key)
      if (!spans) {
        let offset = 0
        try {
          spans = sourceParts(row.event, source.block, block.text).flatMap((part) => {
            const start = offset
            offset += Buffer.byteLength(part.text)
            return part.purpose === 'owner-task' ? [[start, offset] as const] : []
          })
        } catch {
          spans = []
        }
        ownerSpans.set(key, spans)
      }
      material =
        source.purpose !== 'owner-task' ||
        !spans.some(([lo, hi]) => source.bytes[0] >= lo && source.bytes[1] <= hi)
    }
    if (!material && quote.supersedes !== undefined)
      output.push((zh ? '更正来源 ' : 'Correction to source ') + quote.supersedes)
    output.push(
      (material
        ? zh
          ? '引用材料'
          : 'Quoted material'
        : zh
          ? { user: '委托人', tool: '工具', assistant: '助手' }[role]
          : role) +
        ': ' +
        wrap(decode.decode(bytes.subarray(...quote.bytes)), material || source.trust !== 'trusted'),
    )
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
  for (const effect of summary.effects) {
    const outcome = effect.executionOutcome
    const status = zh
      ? { pending: '待结算', unknown: '未知', ok: '正常返回', error: '出错', aborted: '中止' }[outcome]
      : outcome
    output.push(
      (zh ? '操作 #' : 'Effect #') +
        effect.intentSeq +
        (zh ? ' 执行结算：' : ' execution settlement: ') +
        status,
    )
    output.push(
      effect.businessProofSeq === null
        ? zh
          ? '业务结果未经证实。'
          : 'Business outcome unverified.'
        : (zh ? '业务结果经人工核对，依据 #' : 'Human-confirmed business outcome, evidence #') +
            effect.businessProofSeq,
    )
    if (outcome === 'unknown' || outcome === 'pending' || effect.businessProofSeq !== null)
      output.push(zh ? '禁止重复执行此操作。' : 'Do not repeat this operation.')
  }
  const status = summary.coverage.status
  output.push(
    (zh ? '覆盖范围：' : 'Coverage: ') +
      (zh ? (status === 'partial' ? '部分覆盖' : '所选范围完整') : status) +
      ' (' +
      summary.coverage.omittedSources.length +
      (zh ? ' 个省略来源，' : ' omitted sources, ') +
      summary.coverage.gaps.length +
      (zh ? ' 个缺口)' : ' gaps)'),
  )
  if (summary.coverage.omittedSources.length)
    output.push((zh ? '省略来源 ' : 'Omitted sources ') + summary.coverage.omittedSources.join(', '))
  const gapLabels: Record<string, [string, string]> = {
    'unmarked-model-text': ['Uncited summary text', '摘要中有未标注来源的文字'],
    'unresolved-owner-correction': ['Unresolved owner correction', '委托人的更正未能唯一关联'],
    'partial-prior-summary': ['Incomplete earlier summary', '上一次摘要存在缺口'],
    'abridged-document': ['The source document is abridged', '已节略原文'],
    'additional-omitted-sources': ['Additional source references omitted', '另有未列出的省略来源'],
    'deterministic-excerpt': ['Deterministic excerpt', '确定性节选'],
    'partial-tool-evidence': ['Incomplete tool evidence', '工具证据不完整'],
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
