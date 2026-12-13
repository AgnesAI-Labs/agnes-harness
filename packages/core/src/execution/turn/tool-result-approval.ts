import type { AuthDep, Bytes } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import type { EventInput } from '@agnes/core-common/types'
import { projectRetention, retentionCost, toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { ToolResult } from '@agnes/extension-api'
import type { ArtifactRef, ContentBlock } from '@agnes/protocol'
import type { SessionImpl } from '../../step/session.js'
import { approveReceiptArtifacts, reviewedArchive } from './context-artifact-approval.js'
import { localDeliveryKeys, refIdentity } from './tool-artifacts.js'
import { receiptAttempt, receiptProjection } from './tool-result-records.js'
import type { ToolSettlement } from './tool-settle.js'

type Approval = Awaited<ReturnType<typeof approveReceiptArtifacts>>
type Selection = { text: string; bounds: Bytes }
const denied: Selection = { text: '', bounds: [0, 0] }

type Attempt = ReturnType<typeof receiptAttempt>
function coversBusiness(state: Attempt, source: string, [lo, hi]: Bytes) {
  if (hi <= lo || state?.maintenance?.has(source)) return false
  const ranges = state?.businessRanges?.get(source)
  return !ranges || ranges.some(([start, end]) => Math.max(start, lo) < Math.min(end, hi))
}

function permittedRanges(authored: Approval, state: Attempt) {
  const visible = new Map<string, Selection>()
  const restricted = new Set<string>()
  for (const selection of authored.selections) {
    const prior = visible.get(selection.source)
    if (!prior) visible.set(selection.source, selection)
    else {
      const lo = Math.max(prior.bounds[0], selection.bounds[0]),
        hi = Math.min(prior.bounds[1], selection.bounds[1])
      visible.set(
        selection.source,
        hi <= lo
          ? denied
          : { text: Buffer.from(selection.source).subarray(lo, hi).toString(), bounds: [lo, hi] },
      )
    }
    if (!selection.whole) restricted.add(selection.objectSha)
  }
  // Intersect aliases before issuing either the artifact range or its inline counterpart.
  const authoredEvidence = authored.evidence.flatMap((item, i) => {
    const selection = authored.selections[i]!
    const allowed = visible.get(selection.source)!
    if (allowed.text !== selection.source) restricted.add(selection.objectSha)
    return coversBusiness(state, selection.source, allowed.bounds)
      ? [{ ...item, byteBounds: allowed.bounds, spanSha: sha256Hex(allowed.text) }]
      : []
  })
  return { visible, restricted, authoredEvidence }
}

async function unverifiedRefs(
  s: SessionImpl,
  call: ToolSettlement['call'],
  sources: ArtifactRef[],
  authored: Approval,
) {
  const reviewed = new Set(
    authored.evidence.map(({ artifact }) =>
      refIdentity({
        sha256: artifact.objectSha,
        size: artifact.objectSize,
        mime: artifact.mime,
      }),
    ),
  )
  const deliveries = localDeliveryKeys(s, call)
  const unknown = new Map(
    sources
      .filter((r) => !reviewed.has(refIdentity(r)) && !deliveries.has(refIdentity(r)))
      .map((r) => [refIdentity(r), r]),
  )
  if (unknown.size) {
    for await (const page of scanPages((q) => s.d.log.scan(q), {
      lane: s.lane,
      type: 'x/core/artifact.registered',
      toSeq: s.lastSeq,
    })) {
      for (const e of page) {
        const ref = (e.data as { artifact?: ArtifactRef }).artifact
        if (e.origin === 'system' && e.trust === 'trusted' && ref) unknown.delete(refIdentity(ref))
      }
      if (!unknown.size) break
    }
  }
  return unknown.values()
}

function projectSelection(state: NonNullable<Attempt>, content: ToolResult['content'], links: ArtifactRef[]) {
  const projection = receiptProjection(state)
  const prior = state.allocated ?? 0
  const room = Math.min(
    state.singleLimit ?? Infinity,
    Math.max(prior, state.retainedBytes ?? 0) + state.limit(),
  )
  if (state.archiveFailed && content.every((b) => b.type === 'text' && state.maintenance?.has(b.text))) {
    state.incompleteEvidence = true
    const text = '[Tool output unavailable. No approved text was retained.]'
    const notice = [{ type: 'text' as const, text }]
    if (retentionCost(notice, state) <= room && projection.fits(notice)) {
      state.maintenance = new Set(state.maintenance).add(text)
      content = notice
    }
  }
  for (const ref of links) {
    const next = [...content, { type: 'ref' as const, ref }]
    if (
      next.length <= 256 &&
      next.filter((b) => b.type !== 'text').length <= 64 &&
      retentionCost(next, state) <= room &&
      projection.fits(next)
    )
      content = next
  }
  delete state.retainedBytes
  delete state.retainedViewComplete
  const clipped = !projection.fits(content)
  if (clipped) {
    // Only an approved private selection may outlive its shorter wire view.
    // Hold its byte charge through commit and recovery, independently of the
    // measured model window and the public deliveredBytes field.
    if (state.archiveDigest) {
      state.retainedBytes = retentionCost(content, state)
      const source = content[0]
      state.retainedViewComplete =
        !state.cut &&
        !!state.captureComplete &&
        !!state.sourceViewComplete &&
        source?.type === 'text' &&
        sha256Hex(source.text) === state.archiveDigest &&
        content.slice(1).every((b) => b.type === 'text' && state.maintenance?.has(b.text))
    }
    content = projectRetention(content, state, Math.min(room, projection.remaining))
  }
  state.allocated = retentionCost(content, state)
  state.charge(state.allocated - prior)
  projection.reserve(content)
  return { content, clipped }
}

export async function reviewToolOutput<T>(
  s: SessionImpl,
  settlement: ToolSettlement,
  failed: boolean,
  rows: EventInput[],
  verifier: EventInput,
  deps: readonly AuthDep[] | undefined,
  write: (rows?: EventInput[], approval?: Approval) => Promise<T>,
) {
  const { effect, recordedResult: result, call, cancelled } = settlement
  const state = receiptAttempt(s, call.toolUseId)
  const resolve = s.d.contextArtifactApproval
  const identity = s.d.log.contextIdentity
  const row = rows.find((e) => e.type === 'tool/result')
  if (!identity || !row || cancelled) return write()
  const approved =
    !!deps?.length && !failed && !result.isError && (verifier.data as { verdict?: string }).verdict === 'pass'
  if (!approved && !state?.observedAt) return write()
  row.id ??= s.d.ids.ulid()
  const original = structuredClone(result)
  const originalRow = row.data as {
    content: ContentBlock[]
    artifactRefs?: ArtifactRef[]
    artifactRefsTruncated?: boolean
    structured?: unknown
  }
  const sources = [
    ...(state?.sourceRefs?.values() ?? []),
    ...original.content.flatMap((b) => (b.type === 'text' ? [] : [b.ref])),
  ]
  const authored: Approval = approved
    ? await approveReceiptArtifacts(s, row, effect.effectId, deps, sources)
    : { evidence: [], selections: [], check() {} }
  const { visible, restricted, authoredEvidence } = permittedRanges(authored, state)
  const displayed = new Set(original.content.flatMap((b) => (b.type === 'text' ? [] : [b.ref.sha256])))
  const authoredRefs = new Set(sources.map((r) => r.sha256))
  if (approved) for (const ref of await unverifiedRefs(s, call, sources, authored)) restricted.add(ref.sha256)
  const projection = state && receiptProjection(state)
  const project = projection && !projection.fits(original.content)
  const texts = [...new Set(original.content.flatMap((b) => (b.type === 'text' && b.text ? [b.text] : [])))]
  const candidates = texts.filter((text) => {
    if (!approved || visible.has(text)) return false
    const sha = sha256Hex(text)
    if (authoredRefs.has(sha) || (restricted.size && !state?.maintenance?.has(text))) {
      // A pruned rendering can combine pieces of a restricted object. It has no independent
      // source map proving that it lies inside the selected range.
      visible.set(text, denied)
      if (authoredRefs.has(sha)) restricted.add(sha)
      return false
    }
    return (
      state &&
      resolve?.withSettlement &&
      !state.maintenance?.has(text) &&
      (Buffer.byteLength(text) > 8192 || state.cut || project)
    )
  })
  if (!project && !visible.size && !candidates.length && !restricted.size) {
    projection?.reserve(original.content)
    return write(rows, authored)
  }
  const draft = {
    ...row,
    data: {
      content: candidates.map((text) => ({ type: 'text', text }) as ContentBlock),
      artifactRefs: [] as ArtifactRef[],
    },
  }
  const proofByBlock = new Map<number, NonNullable<typeof state>['proof']>()
  for (const span of state?.proof ?? []) {
    const group = proofByBlock.get(span.block) ?? []
    group.push(span)
    proofByBlock.set(span.block, group)
  }
  const settle = async () => {
    const evidence = authoredEvidence.filter((e) => displayed.has(e.artifact.objectSha))
    const checks = [authored.check]
    const links: ArtifactRef[] = []
    for (const [i, source] of candidates.entries()) {
      const link = draft.data.content[i]
      const ref =
        link?.type === 'resource_link' &&
        draft.data.artifactRefs?.find((r) => link.uri === 'artifact://' + r.sha256)
      if (ref && link && deps?.length) {
        const selection = await reviewedArchive(
          s,
          effect.effectId,
          { ...row, data: { content: [link], artifactRefs: [ref] } },
          source,
          deps,
        )
        visible.set(source, selection)
        checks.push(selection.check)
        if (coversBusiness(state, source, selection.bounds)) evidence.push(...selection.evidence)
        if (selection.text === source && row.origin !== 'tool:present') links.push(ref)
      } else {
        if (state) state.archiveFailed = true
        if (!visible.has(source)) visible.set(source, denied)
      }
    }
    let narrowed = restricted.size > 0
    const proof = []
    let content: ToolResult['content'] = []
    for (const [i, block] of original.content.entries()) {
      if (block.type !== 'text') {
        if (!restricted.has(block.ref.sha256)) content.push(block)
        continue
      }
      const selected = visible.get(block.text)
      const text = selected?.text ?? block.text
      narrowed ||= text !== block.text
      const index = content.length
      if (text) content.push({ type: 'text', text })
      const lo = selected?.bounds[0] ?? 0
      const hi = selected?.bounds[1] ?? Infinity
      const shift = lo ? Buffer.from(block.text).subarray(0, lo).toString().length : 0
      for (const p of proofByBlock.get(i) ?? [])
        if (p.bytes[0] >= lo && p.bytes[1] <= hi)
          proof.push({
            ...p,
            block: index,
            start: p.start - shift,
            end: p.end - shift,
            bytes: [p.bytes[0] - lo, p.bytes[1] - lo] as const,
          })
    }
    if (state) {
      if (evidence[0]) state.archiveDigest = evidence[0].artifact.objectSha
      else delete state.archiveDigest
      if (narrowed) {
        state.cut = true
        state.captureComplete = false
        state.sourceViewComplete = false
      }
      state.proof = proof
      const view = projectSelection(state, content, links)
      content = view.content
      narrowed ||= view.clipped
    }
    result.content = content
    if (narrowed) {
      delete result.details
      delete result.structured
    }
    const refs = content.flatMap((b) => (b.type === 'text' ? [] : [b.ref]))
    const { structured, artifactRefs: _refs, artifactRefsTruncated: _truncated, ...rest } = originalRow
    row.data = s.ev(row.type, {
      ...rest,
      ...(!narrowed && structured !== undefined ? { structured } : {}),
      content: toLedgerContent(content),
      ...(refs.length ? { artifactRefs: refs.slice(0, 64) } : {}),
      ...(refs.length > 64 ? { artifactRefsTruncated: true } : {}),
      ...(narrowed ? { partial: true } : {}),
    }).data
    const finalRows = rows.map((e) => {
      if (e.type === 'x/core/tool-response')
        return { ...e, data: s.ev(e.type, { version: 1, toolUseId: call.toolUseId, result }).data }
      if (narrowed && e.type === 'user/message')
        return {
          ...e,
          data: {
            ...(e.data as object),
            content: (e.data as { content: ContentBlock[] }).content.slice(0, 1),
          },
        }
      return { ...e }
    })
    return write(finalRows, {
      evidence,
      selections: [],
      check: () => {
        for (const check of checks) check()
      },
    })
  }
  if (!candidates.length || !resolve?.withSettlement) return settle()
  let entered = false
  try {
    return await resolve.withSettlement(
      { session: s.key, incarnation: identity.incarnation, lane: s.lane, effectId: effect.effectId },
      draft,
      () => {
        entered = true
        return settle()
      },
      candidates.map((_, i) => i),
    )
  } catch (error) {
    if (entered) throw error
    draft.data = { content: [], artifactRefs: [] }
    return settle()
  }
}
