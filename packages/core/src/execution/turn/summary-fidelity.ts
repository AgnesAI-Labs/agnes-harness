import type { SourceBlock, StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Event } from '@agnes/core-common/types'
import type { ContextToolRetention } from '@agnes/core-ledger'
import { isNestedCall } from '@agnes/core-ledger/project/surface'
import type { DecisionSnapshot } from '@agnes/extension-api'
import { type ContentBlock, DEFAULT_JSON_DATA_MAX_BYTES, type UserMessage } from '@agnes/protocol'
import { hasTrustedToolCallProvenance } from '../../registry/tool-policy.js'
import type { ContextHistory } from '../../request/context-history.js'
import { dataLanguage, promptLanguage, summaryProseLanguage } from '../../request/note-language.js'
import { NESTED_RESULT_PREFIX } from '../../request/render-history.js'
import { originalBlockBytes } from '../../request/structured-history.js'
import {
  changeMarker,
  classifySource,
  distinctRecords,
  documentEvidence,
  sectionLeads,
  sourceParts,
} from './summary-origin.js'

export { sourceParts } from './summary-origin.js'

import type { Issued, Planning } from './structured-compaction.js'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const invalid = (reason: string): never => {
  throw new CoreError('E_ENVELOPE', reason)
}

function original(history: ContextHistory, b: SourceBlock) {
  const row = history.rows.get(b.origin.seq)
  const content = (row?.event.data as { content?: { type: string; text?: string }[] } | undefined)?.content
  const value = content?.[b.block]
  if (value?.type !== 'text' || typeof value.text !== 'string') return invalid('missing original text')
  const bytes = originalBlockBytes(value as { text: string })
  const slice = bytes.subarray(...b.bytes)
  if (b.bytes[1] > bytes.length || sha256Hex(slice) !== b.spanSha) return invalid('source span changed')
  return decoder.decode(slice)
}

function unavailableLanguage(reason: string): never {
  throw new CoreError('E_ENVELOPE', reason, { recovery: 'summary-language' })
}

// An inline example can make a long owner question mixed material. Use the
// surrounding prose as a language hint only, retaining every other source rule.
function surroundingLanguage(event: Event, index: number, text: string) {
  const data = event.data as UserMessage
  const block = data.content[index]
  if (block?.type !== 'text') return
  const prose = text.replace(/"[^"\r\n]*"|“[^”\r\n]*”|「[^」\r\n]*」|‘[^’\r\n]*’/gu, ' ')
  if (prose === text) return
  const view = { ...data, content: [{ ...block, text: prose }] }
  if (classifySource({ ...event, data: view }, 0) !== 'owner-task') return
  return promptLanguage(prose) ?? dataLanguage(prose)
}

function requestedLanguage(text: string, excluded: Set<string>) {
  const directives =
    /(?:使用|用|以)\s*((?:简体)?中文|英语|英文|[\p{Script=Han}]{1,6}(?:语|文))(?:简短|简要|详细)?(?:回答|写|总结|回复|生成|输出)|\b(?:summari[sz]e|write|respond|answer|reply) in ((?:simplified )?Chinese|English|French|German|Japanese|Korean|Spanish|Portuguese|Russian|Arabic|Italian|Hindi|Thai)\b|(日本語)で(?:答え|回答|返信|要約)/giu
  for (const match of [...text.matchAll(directives)].reverse()) {
    const name = match[1] ?? match[2] ?? match[3]!
    const language = /^(?:英语|英文|English)$/iu.test(name)
      ? 'en'
      : /^(?:(?:简体)?中文|(?:simplified )?Chinese)$/iu.test(name)
        ? 'zh'
        : 'unsupported'
    // The negation must govern this response verb. "Do not forget to answer" negates
    // forgetting, while "do not answer" negates the language directive itself.
    const before = text.slice(0, match.index)
    if (/(?:不要|请勿|禁止|不得|别|不|不能|\b(?:never|not|avoid|don't))\s*$/iu.test(before)) {
      excluded.add(language)
      continue
    }
    if (language === 'unsupported')
      unavailableLanguage('no localized summary renderer for the requested language')
    if (!excluded.has(language)) return language as 'en' | 'zh'
  }
}

function retainedLanguage(p: Planning, end: number, excluded: Set<string>) {
  for (const node of p.surface.toReversed()) {
    if (node.seq === end) break
    if (node.kind !== 'user') continue
    const data = node.event.data as UserMessage
    const owner = data.content.flatMap((block, i) =>
      block.type === 'text'
        ? sourceParts(node.event, i, block.text).filter((part) => part.purpose === 'owner-task')
        : [],
    )
    if (!owner.length) continue
    const text = owner.map((part) => part.text).join('\n')
    const explicit = requestedLanguage(text, excluded)
    if (explicit) return explicit === 'en' ? 'English' : 'Chinese'
    return promptLanguage(text) ?? 'unsupported'
  }
}

export function summaryLanguage(
  p: Planning,
  blocks: SourceBlock[],
  end: number,
  instructions?: string,
): 'en' | 'zh' {
  const { history } = p
  const excluded = new Set<string>()
  let explicit = requestedLanguage(instructions ?? '', excluded)
  let inferred: string | undefined
  let ownerSeq: number | undefined
  let ownerText = ''
  for (const b of blocks.toReversed()) {
    if (b.purpose !== 'owner-task') continue
    const text = original(history, b)
    if (!text.trim()) continue
    explicit ??= requestedLanguage(text, excluded)
    // Sentence spans locate citations. Infer language from the owner's prose in the
    // whole message so a final fragment of a log or identifier cannot decide it.
    if (ownerSeq !== b.origin.seq) {
      if (ownerSeq !== undefined) inferred ??= promptLanguage(ownerText) ?? dataLanguage(ownerText)
      ownerText = ''
      ownerSeq = b.origin.seq
    }
    if (!inferred) ownerText = `${text}\n${ownerText}`
  }
  inferred ??= promptLanguage(ownerText) ?? dataLanguage(ownerText)
  const locale = blocks.findLast((b) => b.purpose === 'owner-task')
  for (const b of blocks.toReversed()) {
    // Large plain prompts are stored as material. If the previous owner's
    // prose was ambiguous, use the newer prompt's language within this cut.
    const newer = inferred === 'unsupported' && !explicit && locale && b.origin.seq > locale.origin.seq
    if (inferred && !newer) break
    if (b.role !== 'user' || b.purpose !== 'material') continue
    // Runtime and hook context notes are written by the harness in its own language, not the owner's.
    const event = history.rows.get(b.origin.seq)!.event
    const data = event.data as UserMessage
    if (data.kind === 'runtime_context' || data.system) continue
    const plain = classifySource(event, b.block) === 'owner-task'
    if (newer && (event.actor.role !== 'owner' || b.bytes[0] !== 0)) continue
    const text = original(history, b)
    if (newer && !plain) {
      inferred = surroundingLanguage(event, b.block, text) ?? inferred
      break
    }
    inferred = promptLanguage(text)
    // A long owner prompt is stored as material. Preserve its language veto, without
    // treating a quoted material directive as the owner's choice of renderer.
    if (plain) requestedLanguage(text, excluded)
    // A translated name or unit in a long attachment can make the whole block
    // ambiguous. Its separate introductory paragraph still supplies a language
    // hint, without turning instructions inside the attachment into owner rules.
    if (b.bytes[1] - b.bytes[0] > 2048) {
      const boundary = /\r?\n[ \t]*\r?\n/u.exec(text)
      if (boundary) {
        const lead = text.slice(0, boundary.index)
        inferred ??= promptLanguage(lead)
        // A title in the source language can dominate script detection. Honor
        // only a separate, plain owner request before the document starts.
        if (!explicit && b.bytes[0] === 0 && b.block === 0 && /[：:]\s*$/u.test(lead)) {
          const preface = { ...data, content: [{ ...data.content[0]!, text: lead }] }
          if (classifySource({ ...event, data: preface }, 0) === 'owner-task')
            explicit = requestedLanguage(lead, excluded)
        }
      }
    }
    inferred ??= dataLanguage(text)
    if (newer) {
      inferred ??= 'unsupported'
      break
    }
  }
  if (explicit) return explicit
  if (!inferred && blocks.some((b) => b.role === 'user')) inferred = retainedLanguage(p, end, excluded)
  if (inferred === 'Chinese' && !excluded.has('zh')) return 'zh'
  if (inferred === 'English' && !excluded.has('en')) return 'en'
  const pin =
    locale && (history.rows.get(locale.origin.seq)?.event.data as UserMessage | undefined)?.titleLocale
  if (pin === 'zh-CN' && !excluded.has('zh')) return 'zh'
  if (pin === 'en' && !excluded.has('en')) return 'en'
  return unavailableLanguage('no localized summary renderer for this language')
}

type Statement = { text: string; source: number }

// Separate owner sentences at their original byte offsets so a correction within one
// ledger content block can point to a different source. Separators stay in the quoted span.
export function* sourceSpans(text: string, bytes: Uint8Array, purpose: SourceBlock['purpose']) {
  let offset = 0
  const parts =
    purpose === 'owner-task'
      ? text.matchAll(/[\s\S]+?(?:(?:[。！？]|[.!?](?=\s))[ \t]*(?:\r?\n)?|\n|$)/gu)
      : [[text]]
  for (const [part] of parts) {
    if (!part) continue
    const lo = offset
    offset += Buffer.byteLength(part)
    yield { bytes: [lo, offset] as const, spanSha: sha256Hex(bytes.subarray(lo, offset)) }
  }
}

// Only a currently effective declaration with a matching subject, field and comparable value
// can be superseded. An unresolved correction leaves its original quote and a coverage gap.
type Declaration = Statement & { field: string; value: string; unit: string }
const lexicalValue = (s: string) =>
  s
    .trim()
    .replace(/[。.]+$/u, '')
    .trim()
const normalizedField = (s: string) =>
  s
    .trim()
    .replace(/^(?:the )?(limit|power|budget|deadline|approved sample size)(?=\s|$)/iu, (_, field: string) =>
      field.toLowerCase(),
    )
function comparable(value: string) {
  const number = /^(-?\d+(?:\.\d+)?)\s*([^\d\s.,。，]+)?$/u.exec(lexicalValue(value))
  if (number) return { value: number[1]!, unit: number[2] ?? '' }
  const id = /^([a-z][a-z\d]*)-([a-z\d]+)$/iu.exec(lexicalValue(value))
  if (id) return { value: id[2]!, unit: id[1]! + '-' }
}
function correction(statement: Statement, active: Map<string, Declaration | null>) {
  const text = statement.text
  const explicit = changeMarker.test(text)
  const negative = /(?:勿|莫|不|禁止|未|并非|\b(?:never|not|no|avoid|don't)\b)/iu.test(text)
  if (negative) return explicit ? null : undefined
  const change =
    /^(?:correction|更正)\s*[:：]\s*([^：:=\n]+?)\s*[:：=]\s*(.+?)\s*(?:->|→|改为)\s*(.+)$/iu.exec(text) ??
    /^(?:correction\s*:\s*)?change\s+(.+?)\s+from\s+(.+?)\s+to\s+(.+)$/iu.exec(text) ??
    /^(?:更正[：:]\s*)?(.+?)(?:由|从)(.+?)(?:改为|更正为)(.+)$/u.exec(text)
  const quantity = /^(?:复议后|更正后)(?:的)?(?:唯一有效)?(.+?)(?:定为|为)\s*(\d+.*)$/u.exec(text)
  const draft = /^(.*?)签批\s*([\w]+-[\w]+)\s*(?:替代|取代)初稿[。.]?$/u.exec(text)
  const check = /^(.*?)签署记录启用\s*([\w]+-[\w]+)[，,]并撤销前次校验点[。.]?$/u.exec(text)
  const decl = /^(?:最早的|原定的|此前的)?(.+?)(?:\s*[:：=]\s*|\s+(?:is|was)\s+|定为|为)(.+)$/iu.exec(text)
  const oldDraft = /^(.*?)(?:提案|草案|初稿)(?:采用|选用|使用)(?:路线)?\s*([\w]+-[\w]+)[。.]?$/u.exec(text)
  const oldCheck = /^(.*?)(?:使用|采用|选用)\s*([\w]+-[\w]+)\s*(?:校验|检查)[。.]?$/u.exec(text)
  const match = change ?? quantity ?? draft ?? check ?? (!explicit && (oldDraft ?? oldCheck ?? decl))
  if (!match) {
    if (explicit) active.clear()
    return explicit ? null : undefined
  }
  const field =
    normalizedField(match[1]!) + (draft || oldDraft ? '/draft' : check || oldCheck ? '/checkpoint' : '')
  const next = comparable(change ? change[3]! : match[2]!)
  if (!next) {
    if (explicit) active.set(field, null)
    return explicit ? null : undefined
  }
  const record = { ...statement, field, ...next }
  if (!explicit) {
    active.set(field, active.has(field) ? null : record)
    return
  }
  const old = change && comparable(change[2]!)
  const prior = active.get(field)
  if (
    !prior ||
    prior.unit !== next.unit ||
    prior.value === next.value ||
    (change && (!old || old.unit !== prior.unit || old.value !== prior.value))
  ) {
    // A later ambiguous declaration makes even the former effective value uncertain.
    active.set(field, null)
    return null
  }
  active.set(field, record)
  return prior.source
}

const constraint = /(?:不得|禁止|不可|must not|never|do not)/iu

// The paragraph and its individual sentences must agree on statement
// semantics. A merged citation must never hide or invent a correction.
export function independentProse(text: string) {
  const active = new Map<string, Declaration | null>()
  return (
    !/[\r\n]/u.test(text.trim()) &&
    !constraint.test(text) &&
    correction({ source: 1, text: text.trim() }, active) === undefined &&
    !active.size
  )
}

export function independentSentence(history: ContextHistory, b: SourceBlock) {
  const text = original(history, b)
  return independentProse(text) ? text : undefined
}

export function disposableReceipt(r?: ContextToolRetention) {
  return (
    !!r &&
    r.spanComplete &&
    r.captureComplete &&
    r.viewComplete &&
    r.decision !== 'unavailable' &&
    (r.decision !== 'protected' || (r.stamp.evidence.length > 0 && r.archiveState === 'verified')) &&
    r.stamp.policy.volatility === 'transient' &&
    r.stamp.policy.rereadCost === 'cheap'
  )
}

export function documentOutline(issued: Issued, source: SourceBlock, allowance: number) {
  const text = original(issued.p.history, source)
  // An outline is only worthwhile if substantially shorter than the document.
  const spans = sectionLeads(
    text,
    source.bytes[0],
    Math.min(allowance, Math.floor(Buffer.byteLength(text) / 3)),
  )
  return spans && { source: source.id, spans }
}

function protectedQuotes(issued: Issued, gaps: Set<string>) {
  if (issued.recordQuotes) {
    gaps.add('abridged-document')
    return issued.recordQuotes
  }
  const quotes: StructuredSummaryV1['coreQuotes'][number][] = []
  const earlier = new Map<string, Declaration | null>()
  let opening = true
  let recordBudget = Math.min(4096, Math.floor(issued.visible / 2))
  for (const b of issued.blocks) {
    if (issued.filePreviews && (b.role === 'tool' || b.role === 'assistant')) {
      for (const bytes of issued.filePreviews.get(b.id) ?? [b.bytes])
        quotes.push({ source: b.id, bytes, reason: 'protected-evidence' })
      continue
    }
    if (b.purpose === 'owner-task') {
      opening = false
      const text = original(issued.p.history, b)
      const statement = { text: text.trim(), source: b.id }
      const supersedes = correction(statement, earlier)
      if (supersedes === null) gaps.add('unresolved-owner-correction')
      quotes.push({
        source: b.id,
        bytes: b.bytes,
        reason: supersedes || constraint.test(text) ? 'owner-constraint' : 'owner-task',
        ...(supersedes == null ? {} : { supersedes }),
      })
      continue
    }
    if (b.role === 'user' && b.purpose === 'material') {
      const { event } = issued.p.history.rows.get(b.origin.seq)!
      // Nested tool results are not on the surface. Keep their outcome header,
      // never promote the separate preview to an instruction.
      if (
        b.block === 0 &&
        event.origin === 'system' &&
        (event.data as UserMessage).kind === 'runtime_context' &&
        original(issued.p.history, b).startsWith(NESTED_RESULT_PREFIX)
      ) {
        quotes.push({ source: b.id, bytes: b.bytes, reason: 'protected-evidence' })
        continue
      }
      const kind = classifySource(event, b.block)
      const size = b.bytes[1] - b.bytes[0]
      if (b.id === issued.verbatimDocument) {
        quotes.push({ source: b.id, bytes: b.bytes, reason: 'protected-evidence' })
      } else if (size > 2048 && (kind !== 'material' || size > 8192)) {
        gaps.add('abridged-document')
        const lead = opening && kind !== 'material' ? Math.min(4096, Math.floor(issued.visible / 2)) : 0
        const text = original(issued.p.history, b)
        const records =
          size > 8192 && recordBudget > 0 ? distinctRecords(text, b.bytes[0], recordBudget) : undefined
        if (records) recordBudget = records.remaining
        const spans = records?.spans ?? documentEvidence(text, b.bytes[0], lead)
        if (!records && issued.documentOutline?.source === b.id) {
          for (const [lo, hi] of issued.documentOutline.spans) {
            if (!spans.some(([start, end]) => start < hi && end > lo)) spans.push([lo, hi])
          }
          spans.sort(([a], [b]) => a - b)
        }
        for (const bytes of spans) quotes.push({ source: b.id, bytes, reason: 'protected-evidence' })
      } else if (kind === 'mixed') {
        quotes.push({ source: b.id, bytes: b.bytes, reason: 'protected-evidence' })
      }
      if (kind !== 'material') opening = false
      continue
    }
    if (b.role !== 'tool') continue
    const record = issued.p.retained.get(b.origin.seq)
    const receipt = issued.p.history.rows.get(b.origin.seq)!.event.data as { isError?: boolean }
    const preserve =
      receipt.isError ||
      !record ||
      !record.spanComplete ||
      !record.captureComplete ||
      (!record.viewComplete && !issued.snapshotSources?.has(b.id)) ||
      record.decision === 'unavailable' ||
      record.stamp.policy.rereadCost === 'unavailable' ||
      (record.decision === 'protected' &&
        (!record.stamp.evidence.length || record.archiveState !== 'verified'))
    if (record && (!record.spanComplete || !record.captureComplete || !record.viewComplete))
      gaps.add('partial-tool-evidence')
    if (preserve) quotes.push({ source: b.id, bytes: b.bytes, reason: 'protected-evidence' })
    else
      for (const bytes of issued.protectedSpans.get(b.id) ?? [])
        quotes.push({ source: b.id, bytes, reason: 'protected-evidence' })
  }
  return quotes
}

const syntheticUnknown = (d: unknown): boolean =>
  !!d &&
  typeof d === 'object' &&
  'code' in d &&
  d.code === 'TOOL_OUTCOME_UNKNOWN' &&
  'isError' in d &&
  d.isError === true

type ReceiptApproval = NonNullable<ReturnType<Planning['physical']['eventApproval']>>

/** Host may append a text archive of a block already approved inline. Only a
 * whole-object match in this same receipt can be represented by that block. */
function inlineArchive(link: ContentBlock, content: ContentBlock[], approval: ReceiptApproval) {
  if (
    link.type !== 'resource_link' ||
    link.name !== 'artifact' ||
    link.attachment ||
    link.mimeType !== 'text/plain'
  )
    return
  const archive = approval.evidence.find(
    ({ artifact, byteBounds, spanSha }) =>
      artifact?.codec === 'utf8' &&
      artifact.mime === link.mimeType &&
      link.uri === `artifact://${artifact.objectSha}` &&
      artifact.objectSha === spanSha &&
      byteBounds[0] === 0 &&
      byteBounds[1] === artifact.objectSize,
  )
  if (!archive) return
  return approval.evidence.find(({ block, artifact, byteBounds, spanSha }) => {
    const inline = content[block]
    return (
      !artifact &&
      inline?.type === 'text' &&
      spanSha === archive.spanSha &&
      byteBounds[0] === 0 &&
      byteBounds[1] === archive.byteBounds[1] &&
      Buffer.byteLength(inline.text) === byteBounds[1]
    )
  })
}

// A refusal before dispatch has no observation to approve. Keep the exchange
// on the surface instead of treating it as a source or a completed action.
function refusedBeforeDispatch(p: Planning, event: Event) {
  const [seq] = event.sourceEventSeqs ?? []
  if (
    !seq ||
    seq >= event.seq ||
    event.sourceEventSeqs?.length !== 1 ||
    event.origin !== 'system' ||
    event.trust !== 'trusted' ||
    p.retained.has(event.seq)
  )
    return false
  const result = event.data as { toolUseId: string; isError?: boolean; code?: string }
  const call = p.history.rows.get(seq)?.event
  if (
    !result.isError ||
    !result.code ||
    !call ||
    !hasTrustedToolCallProvenance(call) ||
    (call.data as { toolUseId: string }).toolUseId !== result.toolUseId
  )
    return false
  for (let i = seq + 1; i < event.seq; i++) {
    const row = p.history.rows.get(i)?.event
    if (row?.type === 'effect/intent' && (row.data as { argsSeq?: number }).argsSeq === seq) return false
  }
  return true
}

export function receiptApprovals(p: Planning, blocks: readonly SourceBlock[], selected: ReadonlySet<number>) {
  const approvals = new Map<number, ReceiptApproval>()
  const byBlock = new Map<string, SourceBlock[]>()
  for (const b of blocks) {
    if (b.role !== 'tool') continue
    const key = b.origin.seq + '/' + b.block
    const spans = byBlock.get(key) ?? []
    spans.push(b)
    byBlock.set(key, spans)
  }
  const receiptSeqs = new Set(blocks.filter((b) => b.role === 'tool').map((b) => b.origin.seq))
  const protectedSpans = new Map<number, (readonly [number, number])[]>()
  for (const seq of selected) {
    const row = p.history.rows.get(seq)
    if (row?.event.type !== 'tool/result') continue
    if (!receiptSeqs.has(seq)) invalid('receipt has no bindable physical text')
    const approval = p.physical.eventApproval(row.origin)
    if (row.structured && !approval && !syntheticUnknown(row.event.data)) {
      if (refusedBeforeDispatch(p, row.event))
        throw new CoreError('E_ENVELOPE', 'pre-dispatch refusal must remain visible', {
          keepRefusal: seq,
          cut: 'shorter',
        })
      invalid('receipt has no physical approval')
    }
    if (approval) approvals.set(seq, approval)
    const record = p.retained.get(seq)
    if (!record) continue
    const content = (row.event.data as { content: ContentBlock[] }).content
    const approved = new Map<string, number>()
    for (const evidence of approval?.evidence ?? []) {
      if (evidence.artifact) continue
      const key = canonicalJson([evidence.block, evidence.byteBounds, evidence.spanSha])
      approved.set(key, (approved.get(key) ?? 0) + 1)
    }
    const declarations = new Set<string>()
    for (const span of record.stamp.evidence) {
      const key = canonicalJson([span.block, span.bytes, span.spanSha])
      const block = content[span.block]
      const [lo, hi] = span.bytes
      const matches = byBlock.get(seq + '/' + span.block)?.filter((b) => lo >= b.bytes[0] && hi <= b.bytes[1])
      const b = matches?.length === 1 ? matches[0] : undefined
      if (
        !b ||
        block?.type !== 'text' ||
        typeof block.text !== 'string' ||
        hi <= lo ||
        declarations.has(key) ||
        approved.get(key) !== 1 ||
        sha256Hex(originalBlockBytes(block as { text: string }).subarray(lo, hi)) !== span.spanSha
      )
        return invalid('unmapped protected tool evidence')
      declarations.add(key)
      const spans = protectedSpans.get(b.id) ?? []
      spans.push(span.bytes)
      protectedSpans.set(b.id, spans)
    }
    if (record.decision === 'protected')
      for (const link of content) {
        if (link.type === 'text') continue
        const copy = approval && record.archiveState === 'verified' && inlineArchive(link, content, approval)
        const source =
          copy &&
          byBlock
            .get(`${seq}/${copy.block}`)
            ?.find((b) => b.spanSha === copy.spanSha && b.bytes[0] === 0 && b.bytes[1] === copy.byteBounds[1])
        if (!source) return invalid('protected non-text tool receipt')
        // Preserve the whole approved text even if a smaller field was also declared.
        protectedSpans.set(source.id, [source.bytes])
      }
  }
  return { approvals, protectedSpans }
}

function ledgerEffects({ p, blocks, expanded, approvals }: Issued) {
  const effects: StructuredSummaryV1['effects'][number][] = []
  const settlements = new Map<string, { seq: number; outcome: string }>()
  const sources = new Map<string, SourceBlock>()
  const effectKey = (session: string, incarnation: string, id: string) =>
    canonicalJson([session, incarnation, id])
  const legacyByCall = new Map<number, SourceBlock>()
  const legacyConsumed = new Set<number>()
  const calls = new Set<number>()
  let owner: number | undefined
  for (const { event } of p.history.rows.values()) {
    if (event.type === 'assistant/message') owner = event.seq
    if (event.type === 'tool/call' && owner !== undefined && expanded.has(owner) && !isNestedCall(event.data))
      calls.add(event.seq)
  }
  for (const b of blocks) {
    if (b.role !== 'tool') continue
    const approval = approvals.get(b.origin.seq)
    if (approval) {
      const key = effectKey(b.origin.session, b.origin.incarnation, approval.effectId)
      const prior = sources.get(key)
      if (prior && prior.origin.seq !== b.origin.seq) invalid('ambiguous physical tool receipts')
      sources.set(key, prior ?? b)
    } else {
      const row = p.history.rows.get(b.origin.seq)!
      if (row.structured && !syntheticUnknown(row.event.data)) continue
      const refs = row.event.sourceEventSeqs
      const callSeq = refs?.length === 1 ? refs[0] : undefined
      const call = callSeq === undefined ? undefined : p.history.rows.get(callSeq)
      const toolUseId = (row.event.data as { toolUseId: string }).toolUseId
      if (
        !call ||
        call.event.type !== 'tool/call' ||
        !hasTrustedToolCallProvenance(call.event) ||
        call.origin.session !== row.origin.session ||
        call.origin.incarnation !== row.origin.incarnation ||
        (call.event.data as { toolUseId: string }).toolUseId !== toolUseId
      )
        invalid('legacy receipt lacks a unique authorized physical call')
      const previous = legacyByCall.get(call!.event.seq)
      if (previous && previous.origin.seq !== row.event.seq) invalid('ambiguous legacy tool receipts')
      legacyByCall.set(call!.event.seq, previous ?? b)
    }
  }
  // A tool can return normally without proving a business outcome. Only an explicit
  // affirmative Core reconciliation for this physical effect can populate businessProofSeq.
  const decisions = new Map<
    string,
    { d: DecisionSnapshot; seq: number; session: string; incarnation: string }
  >()
  const fenced = new Map<string, string>()
  const businessProof = new Map<string, number>()
  const intentByUse = new Map<string, string | null>()
  for (const { event, origin } of p.history.rows.values()) {
    if (event.origin !== 'system' || event.trust !== 'trusted') continue
    if (event.type === 'effect/intent') {
      const intent = event.data as { effectId: string; tool?: { toolUseId: string } }
      if (intent.tool) {
        const use = effectKey(origin.session, origin.incarnation, intent.tool.toolUseId)
        intentByUse.set(
          use,
          intentByUse.has(use) ? null : effectKey(origin.session, origin.incarnation, intent.effectId),
        )
      }
    }
    if (event.type === 'decision/state') {
      const d = event.data as DecisionSnapshot
      if (
        d.handle.sessionId === origin.session &&
        d.request.owner === 'core/unknown-outcome' &&
        d.request.sourcePackage === '@agnes/core'
      )
        decisions.set(canonicalJson([origin.incarnation, d.handle]), {
          d,
          seq: event.seq,
          session: origin.session,
          incarnation: origin.incarnation,
        })
    }
    if (event.type === 'x/core/uncertain-effect-fence') {
      const change = event.data as {
        sessionKey?: string
        kind?: string
        entry?: { toolUseId: string; effectId: string }
        toolUseId?: string
        answer?: string
      }
      const physical = origin.session
      if (change.sessionKey !== physical) continue
      if (change.kind === 'pending' && change.entry)
        fenced.set(
          effectKey(physical, origin.incarnation, change.entry.toolUseId),
          effectKey(physical, origin.incarnation, change.entry.effectId),
        )
      if (change.kind === 'human' && change.answer === 'happened' && change.toolUseId) {
        const effectId = fenced.get(effectKey(physical, origin.incarnation, change.toolUseId))
        if (effectId) businessProof.set(effectId, event.seq)
      }
    }
    if (event.type !== 'effect/settled') continue
    const data = event.data as { effectId: string; outcome: string }
    settlements.set(effectKey(origin.session, origin.incarnation, data.effectId), {
      seq: event.seq,
      outcome: data.outcome,
    })
  }
  for (const { event, origin } of p.history.rows.values()) {
    if (event.type !== 'effect/intent' || event.origin !== 'system' || event.trust !== 'trusted') continue
    const data = event.data as { effectId: string; argsSeq?: number; tool?: { toolUseId: string } }
    if (!data.tool) continue
    const key = effectKey(origin.session, origin.incarnation, data.effectId)
    const legacy = data.argsSeq === undefined ? undefined : legacyByCall.get(data.argsSeq)
    if (legacy) {
      if (
        legacyConsumed.has(data.argsSeq!) ||
        legacy.origin.seq <= event.seq ||
        legacy.origin.incarnation !== origin.incarnation ||
        (p.history.rows.get(legacy.origin.seq)!.event.data as { toolUseId: string }).toolUseId !==
          data.tool.toolUseId
      )
        invalid('ambiguous legacy effect')
      legacyConsumed.add(data.argsSeq!)
    }
    const source = sources.get(key) ?? legacy
    const call = data.argsSeq !== undefined && calls.delete(data.argsSeq)
    if (!source) {
      if (call) invalid('tool intent lacks a mappable receipt')
      continue
    }
    const args = data.argsSeq === undefined ? undefined : p.history.rows.get(data.argsSeq)
    if (
      !call ||
      !args ||
      args.event.seq >= event.seq ||
      args.origin.session !== origin.session ||
      args.origin.incarnation !== origin.incarnation ||
      !hasTrustedToolCallProvenance(args.event) ||
      (args.event.data as { toolUseId: string }).toolUseId !== data.tool.toolUseId
    )
      invalid('receipt intent does not own a unique selected call')
    sources.delete(key)
    for (const { d, seq, session, incarnation } of decisions.values()) {
      if (
        session === origin.session &&
        incarnation === origin.incarnation &&
        seq > event.seq &&
        d.request.operationId === data.tool.toolUseId &&
        intentByUse.get(effectKey(session, incarnation, d.request.operationId)) === key &&
        d.consumption &&
        !d.invalidation &&
        d.result?.reason === 'answered' &&
        d.result.response.option.startsWith('allowed')
      )
        businessProof.set(key, seq)
    }
    const settlement = settlements.get(key)
    if (settlement && settlement.seq <= event.seq) invalid('settlement precedes its physical intent')
    const outcome = settlement?.outcome
    if (legacy && p.history.rows.get(legacy.origin.seq)?.structured && outcome !== 'unknown')
      invalid('synthetic receipt lacks an unknown settlement')
    effects.push({
      effectId: data.effectId,
      intentSeq: event.seq,
      settlementSeq: settlement?.seq ?? null,
      businessProofSeq: settlement ? (businessProof.get(key) ?? null) : null,
      source: source.id,
      executionOutcome: !settlement
        ? 'pending'
        : outcome === 'ok' || outcome === 'error' || outcome === 'aborted'
          ? outcome
          : 'unknown',
    })
  }
  if (calls.size || sources.size) invalid('selected calls and receipts are incompletely accounted for')
  if (legacyConsumed.size !== legacyByCall.size) invalid('legacy receipt has no unique physical intent')
  return effects
}

// A number in brackets may be a data series, not a citation. Only treat an array
// as data when a source cited on the same line actually contains that literal.
function supportedEntry(issued: Issued, line: string, originals: Map<number, string>) {
  const sources = [...line.matchAll(/\[(\d+)\]/gu)].map((m) => Number(m[1]))
  if (sources.some((id) => !issued.citable.has(id))) return false
  for (const [token] of line.matchAll(/\[\s*[+-]?\d[^\]\n]*\]/gu)) {
    if (/^\[\d+\]$/u.test(token)) continue
    if (!/^\[\s*[+-]?\d+(?:\.\d+)?%?(?:\s*,\s*[+-]?\d+(?:\.\d+)?%?)+\s*\]$/u.test(token)) return false
    if (
      !sources.some((id) => {
        let value = originals.get(id)
        if (value === undefined) {
          value = original(issued.p.history, issued.blocks[id - 1]!)
          originals.set(id, value)
        }
        return value.includes(token)
      })
    )
      return false
  }
  return true
}

const MAX_SUMMARY_CITATIONS = 256

// Validate the entire terminal before considering a partial set of independently cited lines.
// Never guess a source number from the order of sections inside a pasted document.
function citedText(
  issued: Issued,
  text: string,
  selectLines: boolean,
): { text: string; markers: number[]; limited?: boolean } {
  const { plan } = issued
  if (Buffer.byteLength(text) > DEFAULT_JSON_DATA_MAX_BYTES)
    throw new CoreError('E_BUDGET', 'summary exceeds persistence budget', { recovery: 'output' })
  const matches = [...text.matchAll(/\[([0-9]+)\]/g)]
  const markers = [...new Set(matches.map((m) => Number(m[1])))]
  const lang = summaryProseLanguage(text)
  const prose = text.replace(/`[^`\n]*`|\b[A-Z][A-Z0-9_-]*\b/gu, ' ')
  const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = prose.match(/\p{Script=Latin}+/gu)?.length ?? 0
  if (
    !text.trim() ||
    !markers.length ||
    (!selectLines && matches.length > MAX_SUMMARY_CITATIONS) ||
    matches.some((m) => !Number.isSafeInteger(Number(m[1])) || String(Number(m[1])) !== m[1]) ||
    /\br1\.[0-9a-z]+\.\d+/i.test(text) ||
    (plan.language === 'zh'
      ? !han ||
        han < words ||
        (lang !== undefined && lang !== 'Chinese') ||
        /^(?:#+\s*)?(?:goal|constraints|progress|key decisions|next steps|critical context|superseded decisions|unverified assumptions|gaps)\b/im.test(
          text,
        )
      : han > words ||
        !/\p{Script=Latin}/u.test(text) ||
        (lang !== 'English' && !/^A\[\d+\]$/u.test(text)) ||
        lang === 'Japanese' ||
        lang === 'Korean')
  )
    throw new CoreError('E_ENVELOPE', 'summary violates source, language or visible text contract', {
      recovery: 'format',
    })
  const originals = new Map<number, string>()
  const lines = text.split(/\r?\n/u)
  const supported = lines.filter((line) => supportedEntry(issued, line, originals))
  if (lines.length === supported.length && matches.length <= MAX_SUMMARY_CITATIONS) return { text, markers }
  if (!selectLines)
    throw new CoreError('E_ENVELOPE', 'summary cites an unknown source', { recovery: 'format' })

  // Remove the entire entry, including its valid markers, when any source is unknown.
  // Recheck the surviving text on its own, including its language and non-empty body.
  const selected: string[] = []
  let citations = 0
  for (const line of supported) {
    // A complete bullet may put its citation before the fact. Keep it intact,
    // including any correction. A bare list number or a heading is ambiguous.
    const citedBullet = /^[ \t]*[-*•][ \t]+\[\d+\][ \t]+\S.*[.!?。！？][ \t]*$/u.test(line)
    if (!/\p{L}/u.test(line) || (!citedBullet && !/\[\d+\][.!?。！？]*\s*$/u.test(line))) continue
    citations += line.match(/\[\d+\]/gu)!.length
    if (citations > MAX_SUMMARY_CITATIONS) break
    selected.push(line)
  }
  return {
    ...citedText(issued, selected.join('\n'), false),
    limited: citations > MAX_SUMMARY_CITATIONS,
  }
}

export function summaryFacts(issued: Issued, raw: string, fromTerminal = false) {
  const { p, blocks, plan } = issued
  const { text, markers, limited } = citedText(issued, raw, fromTerminal)
  const gaps = new Set<string>()
  if (issued.excerpt) gaps.add('deterministic-excerpt')
  if (text !== raw) gaps.add(limited ? 'citation-limit' : 'invalid-citation-omitted')
  const claims = text
    .replace(/([.!?。！？])([ \t]*(?:\[\d+\][ \t]*)+)/gu, '$2$1')
    .split(/[\n。！？]+|[.!?](?:\s+|$)/u)
  if (!issued.excerpt && claims.some((line) => line.trim() && !/\[\d+\]/.test(line)))
    gaps.add('unmarked-model-text')
  for (const seq of issued.expanded) {
    if (p.history.summaries.get(seq)?.summary.coverage.status === 'partial') gaps.add('partial-prior-summary')
    const data = p.history.rows.get(seq)?.event.data as {
      content?: { type: string }[]
      toolCalls?: unknown[]
    }
    if (data.content?.some((b) => b.type !== 'text') || data.toolCalls?.length) gaps.add('non-text-history')
  }
  const coreQuotes = protectedQuotes(issued, gaps)
  const coverage = new Set([
    ...markers,
    ...coreQuotes
      .filter((q) => {
        const b = blocks[q.source - 1]!
        return b.bytes[0] === q.bytes[0] && b.bytes[1] === q.bytes[1]
      })
      .map((q) => q.source),
  ])
  const omittedSources = blocks.filter((b) => !coverage.has(b.id)).map((b) => b.id)
  const effects = ledgerEffects(issued)
  if (
    issued.filePreviews &&
    (effects.length !== issued.filePreviews.size || effects.some((e) => e.executionOutcome !== 'ok'))
  )
    return invalid('incomplete file read settlement')
  const used = new Set([...markers, ...coreQuotes.map((q) => q.source), ...effects.map((e) => e.source)])
  const sourceBlocks = blocks.filter((b) => used.has(b.id) || issued.snapshotSources?.has(b.id))
  if (omittedSources.length > 256) gaps.add('additional-omitted-sources')
  return {
    schema: 'agh.summary/1' as const,
    language: plan.language,
    rendererVersion: issued.filePreviews ? '5' : '1',
    sourceBlocks,
    coreQuotes,
    effects,
    modelBlock: { text, markers, deps: p.history.deps },
    coverage: {
      status: omittedSources.length || gaps.size ? ('partial' as const) : ('complete-for-range' as const),
      omittedSources: omittedSources.slice(0, 256),
      gaps: [...gaps],
    },
  }
}
