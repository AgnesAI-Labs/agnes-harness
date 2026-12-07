import type { ResultStamp, SourceBlock, StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Event } from '@agnes/core-common/types'
import { type ContextApproval, checkPhysicalRow, privateFields } from '@agnes/core-ledger'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RequestBody, UserMessage } from '@agnes/protocol'
import type { ContextHistory, PhysicalRow } from '../../request/context-history.js'
import { deriveRequest } from '../../request/derive.js'
import { promptLanguage } from '../../request/note-language.js'
import { toProviderRequest } from '../../request/to-provider.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { estimateTokens, resolveModel, wireInputUpperBound } from './inference.js'
import { surfaceProducers } from './message-producers.js'
import type { Issued, Planning } from './structured-compaction.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const invalid = (reason: string): never => {
  throw new CoreError('E_ENVELOPE', reason)
}

export function sourcePurpose(event: Event, index: number): SourceBlock['purpose'] {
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
    /^\s*(?:>\s|(?:system|user|assistant|tool|系统|用户|助手)\s*[:：]|<\/?(?:transcript|material|untrusted)\b)/imu.test(
      block.text,
    )
  )
    invalid('owner message contains unseparated quoted material')
  return 'owner-task'
}

function original(history: ContextHistory, b: SourceBlock) {
  const row = history.rows.get(b.origin.seq)
  const content = (row?.event.data as { content?: { type: string; text?: string }[] } | undefined)?.content
  const value = content?.[b.block]
  if (value?.type !== 'text' || typeof value.text !== 'string') return invalid('missing original text')
  const bytes = encoder.encode(value.text)
  const slice = bytes.subarray(...b.bytes)
  if (b.bytes[1] > bytes.length || sha256Hex(slice) !== b.spanSha) return invalid('source span changed')
  return decoder.decode(slice)
}

function requestedLanguage(text: string) {
  if (
    /(?:用|以|使用)\s*(?:简体)?中文(?:回答|写|总结|回复|生成|输出)|(?:summari[sz]e|write|respond|answer|reply) in (?:simplified )?Chinese/iu.test(
      text,
    )
  )
    return 'zh'
  if (
    /(?:用|以|使用)\s*英(?:语|文)(?:回答|写|总结|回复|生成|输出)|(?:summari[sz]e|write|respond|answer|reply) in English/iu.test(
      text,
    )
  )
    return 'en'
  if (
    /(?:用|以)(?:[\p{Script=Han}]{1,6})(?:语|文)(?:回答|写|总结|回复|生成|输出)|(?:summari[sz]e|write|respond|answer|reply) in (?:French|German|Japanese|Korean|Spanish|Portuguese|Russian|Arabic|Italian|Hindi|Thai)\b/iu.test(
      text,
    )
  )
    return invalid('no localized summary renderer for the requested language')
}

export function summaryLanguage(history: ContextHistory, blocks: SourceBlock[], instructions?: string) {
  let explicit = requestedLanguage(instructions ?? '')
  let inferred: string | undefined
  for (const b of blocks.toReversed()) {
    if (b.purpose !== 'owner-task') continue
    const text = original(history, b)
    explicit ??= requestedLanguage(text)
    inferred ??=
      promptLanguage(text) ??
      (/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}\p{Script=Han}]/u.test(text)
        ? 'unsupported'
        : undefined)
  }
  if (explicit) return explicit
  if (inferred === 'Chinese') return 'zh'
  if (inferred && inferred !== 'English') return invalid('no localized summary renderer for this language')
  const locale = blocks.filter((b) => b.purpose === 'owner-task').at(-1)
  const pin =
    locale && (history.rows.get(locale.origin.seq)?.event.data as UserMessage | undefined)?.titleLocale
  return !inferred && pin === 'zh-CN' ? 'zh' : 'en'
}

type Statement = { text: string; source: number }

// Separate owner sentences at their original byte offsets so a correction within one
// ledger content block can point to a different source. Separators stay in the quoted span.
export function sourceSpans(text: string, purpose: SourceBlock['purpose']) {
  const parts =
    purpose === 'owner-task' ? text.split(/(?<=[。！？\n])|(?<=[.!?])(?=\s+[A-Z])/u).filter(Boolean) : [text]
  let offset = 0
  return parts.map((part) => {
    const lo = offset
    offset += encoder.encode(part).length
    return { bytes: [lo, offset] as const, spanSha: sha256Hex(part) }
  })
}

// Match explicit fields and declared values. An implicit "previous" is safe only with one
// earlier declaration of the named field or referent; time/order alone does not identify it.
function correctionTargets(current: Statement, earlier: Statement[]): Statement[] | undefined {
  const text = current.text
  const assignment =
    /^(?:correction|更正)\s*[:：]\s*([^：:=\n]+?)\s*[:：=]\s*(.+?)\s*(?:->|→|改为)\s*(.+)$/iu.exec(text) ??
    /^(?:correction\s*:\s*)?change\s+(.+?)\s+from\s+(.+?)\s+to\s+(.+)$/iu.exec(text) ??
    /^(?:更正[：:]\s*)?(.+?)(?:由|从)(.+?)(?:改为|更正为)(.+)$/u.exec(text)
  if (assignment) {
    const normalize = (value: string) =>
      value
        .trim()
        .replace(/[。.]$/u, '')
        .trim()
        .replace(/^the /iu, '')
    const [, field, old, next] = assignment.map(normalize)
    if (!field || !old || old === next || /(?:不得|禁止|并非|do not|never)/iu.test(field)) return []
    return earlier.filter((s) => {
      const pair = /^(.+?)(?:\s*[:：=]\s*|\s+(?:is|was)\s+|定为|为)(.+)$/iu.exec(s.text)
      return pair && normalize(pair[1]!).toLowerCase() === field.toLowerCase() && normalize(pair[2]!) === old
    })
  }
  const quantity =
    /^(?:复议后|更正后)(?:的)?(?:唯一有效)?([^\s，。]+?)(?:定为|为)\s*(\d+(?:\.\d+)?)\s*([^\d\s。，]+)[。]?$/.exec(
      text,
    )
  if (quantity) {
    return earlier.filter((s) => {
      const m =
        /^(?:最早的|原定的|此前的)?([^\s，。]+?)(?:定为|为)\s*(\d+(?:\.\d+)?)\s*([^\d\s。，]+)[。]?$/.exec(
          s.text,
        )
      return m && m[1] === quantity[1] && m[2] !== quantity[2] && m[3] === quantity[3]
    })
  }
  // A named old value can identify a unique draft or checkpoint. A bare "previous"
  // is ambiguous across two drafts, even when one was recorded more recently.
  const referents = [
    {
      replacement: /(?:替代|取代|替换|撤销)(?:原|此前的|旧的?)?(?:初稿|草案|提案)(?:[，。；]|$)/u,
      declaration: /(?:提案|草案|初稿).*(?:采用|选用|使用)/u,
    },
    {
      replacement: /(?:撤销|替代|取代)(?:前次|此前的|原|旧的?)(?:校验点|检查点)(?:[，。；]|$)/u,
      declaration: /(?:使用|采用|选用).*(?:校验|检查)/u,
    },
  ]
  const ids = (line: string) => line.match(/(?<![\w-])[A-Za-z]+[A-Za-z0-9]*-[A-Za-z0-9]+(?![\w-])/gu) ?? []
  for (const { replacement, declaration } of referents) {
    if (!replacement.test(text)) continue
    const next = ids(text)
    if (next.length !== 1 || /(?:禁止|不得|并非|不再|不予|未曾|不要)/u.test(text)) return []
    const prior = earlier.filter((s) => declaration.test(s.text))
    if (prior.length !== 1) return []
    const old = prior[0]!
    const values = ids(old.text)
    if (
      values.length !== 1 ||
      values[0] === next[0] ||
      /(?:禁止|不得|并非|不再|未|不采用|不使用)/u.test(old.text)
    )
      return []
    return prior
  }
  return /(?:^correction\b|^更正|复议后|替代初稿|撤销前次|supersedes\b)/iu.test(text) ? [] : undefined
}

type Retention = {
  sourceEventId: string
  stamp: ResultStamp
  spanComplete: boolean
  captureComplete: boolean
  decision: string
}
export function receiptStamps(history: ContextHistory) {
  const receipts = new Map<string, PhysicalRow>()
  const retained = new Map<number, Retention>()
  for (const row of history.rows.values()) {
    const { event, origin } = row
    if (event.type === 'tool/result') receipts.set(event.id, row)
    if (event.type !== 'x/core/tool-retention' || event.origin !== 'system' || event.trust !== 'trusted')
      continue
    const data = event.data as unknown as Retention
    const receipt = receipts.get(data.sourceEventId)
    if (
      !receipt ||
      origin.session !== receipt.origin.session ||
      origin.incarnation !== receipt.origin.incarnation ||
      origin.lane !== receipt.origin.lane ||
      retained.has(receipt.event.seq) ||
      !data.stamp?.policy ||
      !Array.isArray(data.stamp.evidence)
    )
      return invalid('retention record is not uniquely bound to a physical receipt')
    retained.set(receipt.event.seq, data)
  }
  return retained
}

export function disposableReceipt(r?: Retention) {
  return (
    !!r &&
    r.spanComplete &&
    r.captureComplete &&
    r.decision !== 'unavailable' &&
    r.stamp.policy.volatility === 'transient' &&
    r.stamp.policy.rereadCost === 'cheap'
  )
}

export function planningNodeData(node: SurfaceNode, planning?: Planning) {
  const data = structuredClone(node.event.data)
  if (!planning || node.kind !== 'tool_result' || !data || typeof data !== 'object' || Array.isArray(data))
    return data
  const record = planning.retained.get(node.seq)
  // A tool-supplied field is never authority for a cheap cut.
  delete data.resultPolicy
  if (disposableReceipt(record)) data.resultPolicy = { volatility: 'transient', rereadCost: 'cheap' }
  return data
}

function protectedQuotes(issued: Issued, gaps: Set<string>) {
  const quotes: StructuredSummaryV1['coreQuotes'][number][] = []
  const earlier: Statement[] = []
  for (const b of issued.blocks) {
    const text = original(issued.p.history, b)
    if (b.purpose === 'owner-task') {
      const statement = { text: text.trim(), source: b.id }
      const targets = correctionTargets(statement, earlier)
      if (targets && targets.length !== 1) gaps.add('unresolved-owner-correction')
      const supersedes = targets?.length === 1 ? targets[0]!.source : undefined
      quotes.push({
        source: b.id,
        bytes: b.bytes,
        reason:
          supersedes || /(?:不得|禁止|不可|must not|never|do not)/iu.test(text)
            ? 'owner-constraint'
            : 'owner-task',
        ...(supersedes === undefined ? {} : { supersedes }),
      })
      earlier.push(statement)
      continue
    }
    if (b.role !== 'tool') continue
    const record = issued.p.retained.get(b.origin.seq)
    const receipt = issued.p.history.rows.get(b.origin.seq)!.event.data as { isError?: boolean }
    // Older approved receipts can point at an exact immutable snapshot. Unclassified
    // bytes without such a binding, and error receipts, remain visible in full.
    if (
      receipt.isError ||
      (record
        ? !record.spanComplete ||
          !record.captureComplete ||
          record.decision === 'unavailable' ||
          record.stamp.policy.rereadCost === 'unavailable'
        : !issued.archived.has(b.id))
    ) {
      quotes.push({ source: b.id, bytes: b.bytes, reason: 'protected-evidence' })
    }
    if (!record) continue
    if (!record.spanComplete || !record.captureComplete) gaps.add('partial-tool-evidence')
    const approval = issued.approvals.get(b.origin.seq)
    for (const span of record.stamp.evidence.filter((span) => span.block === b.block)) {
      const [lo, hi] = span.bytes
      const bytes = encoder.encode(text)
      if (
        lo < b.bytes[0] ||
        hi > b.bytes[1] ||
        hi <= lo ||
        sha256Hex(bytes.subarray(lo - b.bytes[0], hi - b.bytes[0])) !== span.spanSha ||
        !approval?.evidence.some(
          (e) =>
            !e.artifact &&
            e.block === b.block &&
            e.byteBounds[0] === lo &&
            e.byteBounds[1] === hi &&
            e.spanSha === span.spanSha,
        )
      )
        return invalid('protected evidence differs from its approved receipt bytes')
      if (!quotes.some((q) => q.source === b.id && q.bytes[0] <= lo && q.bytes[1] >= hi))
        quotes.push({ source: b.id, bytes: span.bytes, reason: 'protected-evidence' })
    }
  }
  return quotes
}

// The public scan intentionally strips the private approval. Read only the exact tool
// rows already authorized in the frozen range and check their physical owner and digest.
export async function receiptApprovals(s: SessionImpl, p: Planning, blocks: readonly SourceBlock[]) {
  const approvals = new Map<number, ContextApproval>()
  for (const b of blocks) {
    if (b.role !== 'tool' || approvals.has(b.origin.seq)) continue
    p.history.check()
    const [row] = await s.d.log.storage.scanIntegrity(b.origin.session, {
      fromSeq: b.origin.seq,
      toSeq: b.origin.seq,
      limit: 1,
    })
    if (
      !row ||
      row.sessionKey !== b.origin.session ||
      row.event.id !== b.origin.eventId ||
      row.event.seq !== b.origin.seq ||
      row.integrity?.digest !== b.objectDigest
    )
      return invalid('receipt no longer matches its authorized physical source')
    checkPhysicalRow(row)
    const approval = privateFields(row.event)?.approval
    if (approval) approvals.set(b.origin.seq, approval)
  }
  p.history.check()
  return approvals
}

function ledgerEffects({ p, blocks, selected, approvals }: Issued) {
  const effects: StructuredSummaryV1['effects'][number][] = []
  const settlements = new Map<string, { seq: number; outcome: string }>()
  const sources = new Map<string, SourceBlock>()
  const effectKey = (session: string, incarnation: string, id: string) =>
    canonicalJson([session, incarnation, id])
  for (const b of blocks) {
    if (b.role !== 'tool') continue
    const approval = approvals.get(b.origin.seq)
    if (approval) {
      const key = effectKey(b.origin.session, b.origin.incarnation, approval.effectId)
      if (!sources.has(key)) sources.set(key, b)
    }
  }
  // A tool can return normally without proving a business outcome. Only an explicit
  // affirmative Core reconciliation for this physical effect can populate businessProofSeq.
  const fenced = new Map<string, string>()
  const businessProof = new Map<string, number>()
  for (const { event, origin } of p.history.rows.values()) {
    if (event.origin !== 'system' || event.trust !== 'trusted') continue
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
    const source = sources.get(key)
    const call = p.budget?.calls.find(
      (c) => c.toolUseId === data.tool?.toolUseId && selected.has(c.assistantSeq),
    )
    if (!source) {
      if (call) invalid('tool intent lacks a mappable receipt')
      continue
    }
    const settlement = settlements.get(key)
    const outcome = settlement?.outcome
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
  return effects
}

export function summaryFacts(issued: Issued, text: string, minimum = false) {
  const { p, blocks, plan } = issued
  const matches = [...text.matchAll(/\[([0-9]+)\]/g)]
  const ids = issued.citable ?? new Set(blocks.map((b) => b.id))
  const markers = [...new Set(matches.map((m) => Number(m[1])))]
  if (!minimum) {
    const lang = promptLanguage(text)
    const prose = text.replace(/`[^`\n]*`|\b[A-Z][A-Z0-9_-]*\b/gu, ' ')
    const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0
    const words = prose.match(/\p{Script=Latin}+/gu)?.length ?? 0
    if (
      !text.trim() ||
      !markers.length ||
      matches.length > 32 ||
      [...text.matchAll(/\[\s*[+-]?\d[^\]\n]*\]/gu)].some(([marker]) => !/^\[\d+\]$/.test(marker)) ||
      matches.some((m) => !ids.has(Number(m[1])) || String(Number(m[1])) !== m[1]) ||
      encoder.encode(text).length > 4096 ||
      estimateTokens(text) > (issued.modelRoom ?? plan.maxSummaryTokens) ||
      /\br1\.[0-9a-z]+\.\d+/i.test(text) ||
      (plan.language === 'zh'
        ? !han ||
          han < words ||
          (lang !== undefined && lang !== 'Chinese') ||
          /^(?:#+\s*)?(?:goal|constraints|progress|key decisions|next steps|critical context)\b/im.test(text)
        : han > words ||
          !/\p{Script=Latin}/u.test(text) ||
          (words > 4 && lang !== 'English') ||
          lang === 'Japanese' ||
          lang === 'Korean')
    )
      invalid('summary violates source, language or visible text contract')
  }
  const gaps = new Set<string>()
  if (issued.excerpt) gaps.add('deterministic-excerpt')
  const claims = text
    .replace(/([.!?。！？])([ \t]*(?:\[\d+\][ \t]*)+)/gu, '$2$1')
    .split(/[\n。！？]+|[.!?](?:\s+|$)/u)
  if (!minimum && claims.some((line) => line.trim() && !/\[\d+\]/.test(line))) gaps.add('unmarked-model-text')
  for (const seq of issued.selected) {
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
  return {
    schema: 'agh.summary/1' as const,
    language: plan.language,
    rendererVersion: '1',
    sourceBlocks: blocks,
    coreQuotes,
    effects: ledgerEffects(issued),
    modelBlock: { text, markers, deps: p.history.deps },
    coverage: {
      status: omittedSources.length || gaps.size ? ('partial' as const) : ('complete-for-range' as const),
      omittedSources,
      gaps: [...gaps],
    },
  }
}

// The existing wire check rejects uncalibrated media. Byte fallback tokenizers can
// spend several tokens on one UTF-16 unit, so count the serialized UTF-8 representation.
export function structuredInputBound(wire: RequestBody) {
  if (wireInputUpperBound(wire) === null) return null
  return encoder.encode(JSON.stringify({ system: wire.system, messages: wire.messages, tools: wire.tools }))
    .byteLength
}

// Simulate both primary surfaces with the same prefix, producer/nonce rules, tool pairing
// and output reserve. A synthetic summary node exercises derive's real assistant bridge.
// Only the renderer supplies its final content. These projections never reach a provider.
export async function primaryProjection(
  s: SessionImpl,
  p: Planning,
  surface: readonly SurfaceNode[],
  content?: { type: 'text'; text: string }[],
) {
  const budget = p.budget!
  const target = resolveModel(s, 'primary')
  const producers = await surfaceProducers(s, surface)
  for (const n of surface) {
    const parts = (
      n.event.data as { content?: { type: string; mimeType?: string; attachment?: { image?: unknown } }[] }
    ).content
    if (
      parts?.some(
        (b) =>
          b.type === 'image' ||
          b.attachment?.image ||
          (b.type === 'resource_link' && b.mimeType?.startsWith('image/')),
      )
    )
      throw new CoreError('E_BUDGET', 'primary media budget requires an image-capable counter')
  }
  const result = deriveRequest({
    history: p.history,
    kind: 'turn',
    merged: { sections: [], tools: [], runtimeContext: {}, conflicts: [] },
    disclosed: [],
    surface,
    producers,
    toolCalls: budget.calls,
    model: { slot: 'primary', ...target },
    contract: s.d.contractForModel?.(target) ?? s.d.contract,
    nonce: s.turn!.nonce,
    envelopeNonceFor: (seq) => s.envelopeNonceFor(seq),
    envelopeCache: s.envelopeCache,
  })
  const wire = toProviderRequest(result.request, {
    sessionKey: s.key,
    derivedHash: result.header.derived_hash,
  })
  const slot = result.request.messages.findIndex((m) => m.seq === -1)
  if (slot >= 0 && content) wire.messages[slot] = { role: 'assistant', content }
  const projected = {
    ...wire,
    sections: budget.prefix.sections,
    system: budget.prefix.sections.map((x) => x.text).join('\n\n'),
    tools: budget.prefix.tools as typeof wire.tools,
  }
  const tokens = structuredInputBound(projected)
  if (tokens === null) throw new CoreError('E_BUDGET', 'primary media has no calibrated bound')
  return {
    tokens,
    hash: sha256Hex(canonicalJson([projected, resolvedModelRecord(s.d.provider, target) ?? null])),
  }
}
export async function measureProjection(
  s: SessionImpl,
  issued: Issued,
  content: { type: 'text'; text: string }[],
) {
  const { p, selected } = issued
  const before = await primaryProjection(s, p, p.surface)
  const start = p.surface.findIndex((n) => selected.has(n.seq))
  const first = p.surface[start]!
  const placeholder: SurfaceNode = {
    kind: 'summary',
    pinned: false,
    seq: -1,
    event: {
      ...first.event,
      seq: -1,
      type: 'assistant/message',
      origin: 'system',
      trust: 'trusted',
      data: { content: [] },
    },
  }
  const after = await primaryProjection(
    s,
    p,
    [
      ...p.surface.slice(0, start),
      placeholder,
      ...p.surface.slice(start).filter((n) => !selected.has(n.seq)),
    ],
    content,
  )
  const visible = content.reduce((n, b) => n + encoder.encode(b.text).length, 0)
  if (visible > issued.visible)
    throw new CoreError('E_BUDGET', `visible summary budget exceeded (${visible} > ${issued.visible})`)
  if (after.tokens > p.room)
    throw new CoreError('E_BUDGET', `primary budget exceeded (${after.tokens} > ${p.room})`)
  if (after.tokens >= before.tokens)
    throw new CoreError(
      'E_BUDGET',
      `replacement saves no primary context (${after.tokens} >= ${before.tokens})`,
    )
  return { ...after, before: before.tokens, visibleTokens: visible }
}
