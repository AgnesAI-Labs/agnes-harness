import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolCall, ToolResult } from '@agnes/protocol'
import { isRebuiltContextNote } from '../../request/derive.js'
import { callHeader } from '../../request/header-evidence.js'
import type { SessionImpl } from '../../step/session.js'
import { toolFilterRule } from '../../step/tool-filter.js'
import type { Issued, Planning } from './structured-compaction.js'

// Never infer repeatability from a tool name or from the text of a receipt.
// fileReads contains only observations with a bound, verified read descriptor.
export function archivedFile(p: Planning, seq: number) {
  const record = p.retained.get(seq)
  if (
    record?.decision !== 'require-source' ||
    !record.viewComplete ||
    record.archiveState !== 'verified' ||
    !record.stamp.archive ||
    record.stamp.evidence.length ||
    record.stamp.policy.volatility !== 'volatile' ||
    record.stamp.policy.maxAgeMs !== undefined
  )
    return
  return p.history.fileReads.get(seq)
}

/** A local checkpoint for completed, read-only work. All dialogue survives
 * verbatim. Only large, archived file bodies can become excerpts. */
export function fileReadExcerpt(s: SessionImpl, issued: Issued) {
  const { p, selected } = issued
  const tool = s.turn?.snapshot.byName.get('read')
  if (
    issued.originals.size ||
    issued.attemptIds.length ||
    !tool ||
    toolFilterRule(s.toolFilter, 'read') ||
    p.history.assembly !== 'layered' ||
    p.physical.identity.metadata.contextPipeline.results !== 'typed' ||
    p.physical.identity.metadata.contextPipeline.refs !== 'scoped-v1' ||
    tool.definitionFingerprint !== s.currentTools().resolve('read')?.definitionFingerprint ||
    !p.budget?.prefix.tools.some((t) => t.name === 'read')
  )
    return
  const citations: string[] = []
  const previews = new Map<number, (readonly [number, number])[]>()
  const receipts = new Map(
    issued.blocks.filter((b) => b.role === 'tool' && b.block === 0).map((b) => [b.origin.seq, b]),
  )
  for (const node of p.surface) {
    if (!selected.has(node.seq) || isRebuiltContextNote(node)) continue
    if (node.pinned) return
    if (node.kind !== 'tool_result') {
      const contents = (node.event.data as { content?: { type: string }[] }).content
      if (!contents || contents.some((b) => b.type !== 'text' || 'reference' in b)) return
      if (
        node.kind === 'user' &&
        issued.blocks.some((b) => b.origin.seq === node.seq && b.purpose !== 'owner-task')
      )
        return
      continue
    }
    const file = archivedFile(p, node.seq)
    const body = receipts.get(node.seq)
    if (!file || !body || !issued.citable.has(body.id) || !node.event.sourceEventSeqs?.includes(file.callSeq))
      return
    const call = p.history.rows.get(file.callSeq)?.event
    if (
      (call?.data as ToolCall | undefined)?.definitionFingerprint !== tool.definitionFingerprint ||
      !callHeader(p.history, call)?.some(
        (d) => d.decision === 'auth-epoch' && d.reason === p.history.authEpoch,
      )
    )
      return
    const result = node.event.data as ToolResult
    const archive = p.retained.get(node.seq)!.stamp.archive!
    const entry = s.d.log.contextRef(s.lane, archive)
    if (
      result.isError !== false ||
      result.partial ||
      result.transformedBy ||
      result.interrupted ||
      result.cancelledBy ||
      entry?.objectKind !== 'artifact' ||
      result.content.some(
        (b) =>
          b.type !== 'text' && (b.type !== 'resource_link' || b.uri !== 'artifact://' + entry.objectDigest),
      ) ||
      entry.codec !== 'utf8' ||
      entry.expiresAt !== null ||
      canonicalJson(entry.origin) !== canonicalJson(body.origin) ||
      entry.byteBounds[0] !== 0 ||
      entry.byteBounds[1] !== entry.objectSize ||
      entry.spanSha !== body.spanSha ||
      entry.objectDigest !== sha256Hex(file.text)
    )
      return
    p.history.checkReplayRead(entry.deps)
    const bytes = Buffer.from(file.text)
    if (bytes.length < 8192) return
    const head = bytes.indexOf(10)
    const tailEnd = bytes.length > 0 && bytes[bytes.length - 1] === 10 ? bytes.length - 1 : bytes.length
    const tail = tailEnd > 0 ? bytes.lastIndexOf(10, tailEnd - 1) + 1 : 0
    const spans: (readonly [number, number])[] = []
    if (head > 0 && head <= 512) spans.push([0, head])
    if (tail > 0 && tail < tailEnd && tailEnd - tail <= 512) spans.push([tail, tailEnd])
    previews.set(body.id, spans)
    citations.push('[' + body.id + ']')
  }
  if (!citations.length) return
  issued.filePreviews = previews
  issued.excerpt = 'direct'
  return (
    (issued.plan.language === 'zh'
      ? '历史文件读取已节选，未展示的内容仍在原始记录中。先前答复描述的是当时的观察，核实现值需要重新获准读取。'
      : 'Historical file reads are excerpted. Omitted text remains in the original record. Prior replies describe past observations. Use an authorized read to verify current values.') +
    ' ' +
    citations.join(' ')
  )
}
