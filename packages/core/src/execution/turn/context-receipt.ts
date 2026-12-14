import type { AuthDep } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type EventInput } from '@agnes/core-common/types'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { sessionIdentity } from '../../loop/scope.js'
import type { SessionImpl } from '../../step/session.js'
import { approveReceiptArtifacts } from './context-artifact-approval.js'
import { bindRetentionArchive, receiptAttempt, retentionRecord } from './tool-result-records.js'

/** Only approve the final text blocks in the settled receipt. Artifact locators
 * alone convey no approval over the object they name. The ledger computes its
 * physical identity and repeats selection validation at the drain head. */
export async function contextReceipt(
  s: SessionImpl,
  events: EventInput[],
  effectId: string,
  deps?: readonly AuthDep[],
  ...settlement:
    | []
    | [
        settlementKind: 'observation' | 'synthetic',
        approval?: Awaited<ReturnType<typeof approveReceiptArtifacts>> | undefined,
      ]
) {
  const pins = s.d.log.contextIdentity?.metadata.contextPipeline
  if (!pins || settlement[0] !== 'observation') return {}
  const index = events.findIndex((e) => e.type === 'tool/result')
  if (index < 0) return {}
  if (!deps?.length) throw new CoreError('E_RELATION', 'context receipt lacks input provenance')
  const row = events[index]!
  row.id ??= s.d.ids.ulid()
  const contents = (row.data as { content: { type: string; text?: string }[] }).content
  const attempt = receiptAttempt(s, (row.data as { toolUseId: string }).toolUseId)
  const inline = contents.flatMap((b, block) => {
    if (b.type !== 'text' || !b.text || attempt?.maintenance?.has(b.text)) return []
    const bytes = new TextEncoder().encode(b.text)
    if (new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) !== b.text)
      throw new CoreError('E_ENVELOPE', 'receipt text cannot be encoded exactly')
    return [{ block, byteBounds: [0, bytes.length] as const, spanSha: sha256Hex(b.text), deps }]
  })
  const staged = settlement[1] ?? (await approveReceiptArtifacts(s, row, effectId, deps))
  const object = attempt?.archiveDigest
  const archived = object
    ? staged.evidence.findIndex((e) => e.artifact.objectSha === object)
    : !attempt?.archiveFailed
      ? staged.selections.findIndex((e) => e.text.length > 0 && !attempt?.maintenance?.has(e.text))
      : -1
  const record =
    pins.results === 'typed'
      ? retentionRecord(
          s,
          row,
          deps,
          archived >= 0 && pins.refs === 'scoped-v1' ? archived : -1,
          pins.refs === 'scoped-v1',
        )
      : undefined
  const selected = record?.evidence ?? []
  const evidence = [
    ...staged.evidence,
    ...inline,
    ...selected
      .filter(
        (span) =>
          !inline.some(
            (b) =>
              b.block === span.block &&
              b.byteBounds[0] === span.bytes[0] &&
              b.byteBounds[1] === span.bytes[1],
          ),
      )
      .map((span) => ({ block: span.block, byteBounds: span.bytes, spanSha: span.spanSha, deps })),
  ]
  if (record) events.push(record.event)
  const log = (sessionIdentity(s) as SessionImpl).d.log
  const authority = createContextAppendAuthority(log, new Map([[row.id, { effectId, evidence }]]))
  // A schema or an inline history lookup is not another primary observation.
  // Retain the approved bytes so a later summary can cite the exact receipt.
  // Artifacts, partial results and declared evidence need their own references now.
  const inlineLookup =
    record &&
    attempt?.lookup &&
    attempt.sourceViewComplete &&
    !attempt.cut &&
    !attempt.policy.evidenceFields?.length &&
    !staged.evidence.length &&
    inline.length === 1
  if (pins.refs === 'scoped-v1' && evidence.length && !inlineLookup) {
    const entries = evidence.map(({ block, byteBounds, spanSha }, source) => ({
      source,
      block,
      byteBounds,
      spanSha,
    }))
    events.splice(
      index + 1,
      0,
      s.ev('x/core/context-ref-batch', {
        sourceEventId: row.id,
        sourceOffset: -1,
        batch: 1,
        entries,
      }),
    )
  }
  return { contextAuthority: authority, commitCheck: staged.check }
}

/** Called inside the foreground transition queue. Concurrent sibling receipts never reserve
 * the same batch. Physical source coordinates and digests are still assigned by the ledger. */
export function numberReceiptRefs(s: SessionImpl, rows: EventInput[]) {
  if (!rows.some((r) => r.type === 'tool/result')) return
  const ref = rows.find((r) => r.type === 'x/core/context-ref-batch')
  if (ref) {
    const batch = s.d.log.contextRefHighWater(s.lane) + 1
    ;(ref.data as { batch: number }).batch = batch
    bindRetentionArchive(rows, batch)
  }
}
