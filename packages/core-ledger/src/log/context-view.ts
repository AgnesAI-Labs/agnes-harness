import {
  type AuthDep,
  formatShortRef,
  isBytes,
  type RefEntry,
  refEntryVersion,
} from '@agnes/core-common/context-pipeline'
import { CoreError, type Event } from '@agnes/core-common/types'
import { jcs, sha256Hex, validateAgainst } from '@agnes/protocol'
import {
  type ContextMetadataV2,
  type ContextRefBatchData,
  type ContextSummaryData,
  AuthDep as DepSchema,
} from '@agnes/protocol/gen/context-pipeline'
import { classifyContextBatch, REFS, relation, SUMMARY } from './context-batch.js'
import { type ContextIdentity, checkPhysicalRow, contextFailure, privateFields } from './context-storage.js'
import type { IntegrityRow } from './storage.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const key = (...parts: string[]) => JSON.stringify(parts)

function selection(
  row: IntegrityRow,
  selection: ContextRefBatchData['entries'][number],
  blocks: Map<string, Uint8Array>,
) {
  const { block, byteBounds, spanSha, source } = selection
  if (!isBytes(byteBounds)) relation('invalid context byte bounds')
  let text: string | undefined
  let deps: readonly AuthDep[] = []
  const approval = privateFields(row.event)?.approval
  if (approval) {
    const approved = approval.evidence[source]
    if (
      !approved ||
      approved.block !== block ||
      approved.spanSha !== spanSha ||
      jcs(approved.byteBounds) !== jcs(byteBounds)
    )
      relation('selection is outside approved receipt evidence')
    deps = approved.deps
    if (approved.artifact) {
      const { objectSha, objectSize, codec, mime } = approved.artifact
      return { objectDigest: objectSha, objectSize, codec, mime, deps, objectKind: 'artifact' as const }
    }
    const item = (row.event.data as { content?: { type: string; text?: string }[] }).content?.[block]
    if (item?.type === 'text') text = item.text
  } else {
    const summary = (row.event.data as ContextSummaryData).summary
    const evidence = summary.sourceBlocks.find((b) => b.id === source)
    if (!evidence || block !== 0) relation('unknown summary selection')
    text = summary.modelBlock.text
    const { seq, session, incarnation, lane } = evidence.origin
    deps = [
      ...summary.modelBlock.deps,
      ...evidence.deps,
      { origin: { session, incarnation, lane }, requiredSeq: seq },
    ]
  }
  if (typeof text !== 'string' || !row.integrity) relation('missing physical text block')
  let bytes = blocks.get(text)
  if (!bytes) {
    bytes = encoder.encode(text)
    if (decoder.decode(bytes) !== text) relation('source block contains invalid Unicode')
    blocks.set(text, bytes)
  }
  let selected: string
  try {
    selected = decoder.decode(bytes.subarray(...byteBounds))
  } catch {
    return relation('selection splits a UTF-8 code point')
  }
  if (byteBounds[1] > bytes.length || sha256Hex(selected) !== spanSha)
    relation('selected UTF-8 span differs from its evidence')
  return {
    objectKind: 'ledger-block' as const,
    objectDigest: row.integrity.digest,
    objectSize: bytes.length,
    codec: 'utf8' as const,
    mime: 'text/plain',
    deps,
  }
}

/** Append-only projection. Only committed creation and issuance rows advance it, regardless of surface replacement. */
export class ContextLedgerView {
  private readonly owners = new Map<string, ContextIdentity>()
  private readonly refs = new Map<string, RefEntry>()
  private readonly high = new Map<string, number>()
  private readonly tickets = new Map<string, number>()
  highWater(lane: string) {
    return this.high.get(lane) ?? 0
  }
  replaceSeq(incarnation: string, lane: string, ticketId: string) {
    return this.tickets.get(key(incarnation, lane, ticketId))
  }
  resolve(view: string, lane: string, ref: string) {
    const entry = this.refs.get(key(lane, ref))
    return entry && structuredClone({ ...entry, viewIncarnation: view })
  }

  matchesOwner(key: string, identity: ContextIdentity) {
    const owner = this.owners.get(key)
    return !!owner && jcs(owner) === jcs(identity)
  }

  addOwner(key: string, incarnation: string, metadata: ContextMetadataV2) {
    if (this.owners.has(key)) contextFailure('duplicate physical context creation')
    this.owners.set(key, { incarnation, metadata })
  }

  stage(rows: readonly IntegrityRow[]) {
    const first = rows[0]!
    const owner = this.owners.get(first.sessionKey)
    if (!owner) relation('unknown context issuance incarnation')
    const lane = first.event.lane ?? 'main'
    const events = rows.map((r) => r.event)
    if (!classifyContextBatch(events, owner.metadata.contextPipeline, true).protocol)
      relation('empty context protocol batch')
    let high = this.highWater(lane)
    let ticket: string | undefined, replaceSeq: number | undefined
    let summary: ContextSummaryData['summary'] | undefined
    const issuedSources = new Map<string, number>()
    const entries: RefEntry[] = []
    const batchId = jcs([first.sessionKey, owner.incarnation, first.event.seq])
    const blocks = new Map<string, Uint8Array>()
    const mapped = new Set<string>()
    for (const [i, row] of rows.entries()) {
      const { event } = row
      const member = privateFields(event)?.member
      if (
        !member ||
        member.id !== batchId ||
        member.index !== i ||
        member.count !== rows.length ||
        row.sessionKey !== first.sessionKey ||
        event.seq !== first.event.seq + i ||
        !row.integrity
      )
        relation('incomplete or mixed physical context batch')
      const approval = privateFields(event)?.approval
      if (approval) {
        if (
          typeof approval.effectId !== 'string' ||
          !approval.effectId ||
          Object.keys(approval).some((k) => !['effectId', 'evidence'].includes(k)) ||
          !Array.isArray(approval.evidence)
        )
          relation('invalid receipt approval')
        for (const [source, e] of approval.evidence.entries()) {
          if (
            Object.keys(e).some((k) => !['block', 'byteBounds', 'spanSha', 'deps', 'artifact'].includes(k)) ||
            !Number.isSafeInteger(e.block) ||
            e.block < 0 ||
            !isBytes(e.byteBounds) ||
            !/^[a-f0-9]{64}$/.test(e.spanSha) ||
            !Array.isArray(e.deps) ||
            e.deps.some((dep: unknown) => !validateAgainst(DepSchema, dep).ok)
          )
            relation('invalid approved selection')
          if (
            e.artifact &&
            (Object.keys(e.artifact).some((k) => !['objectSha', 'objectSize', 'codec', 'mime'].includes(k)) ||
              !/^[a-f0-9]{64}$/.test(e.artifact.objectSha) ||
              !Number.isSafeInteger(e.artifact.objectSize) ||
              e.artifact.objectSize < e.byteBounds[1] ||
              !['utf8', 'content-json-v1'].includes(e.artifact.codec) ||
              !e.artifact.mime)
          )
            relation('invalid approved artifact')
          selection(row, { ...e, source, byteBounds: [...e.byteBounds] }, blocks)
        }
      }
      if (event.type === SUMMARY) {
        const d = event.data as ContextSummaryData
        summary = d.summary
        ticket = key(owner.incarnation, lane, d.ticketId)
        const previous = this.tickets.get(ticket)
        if (previous !== undefined)
          throw new CoreError('E_CAS', 'context ticket already committed', { replaceSeq: previous })
        replaceSeq = events.find((e) => e.id === d.replaceEventId)!.seq
      }
      if (event.type !== REFS) continue
      const d = event.data as ContextRefBatchData
      if (high === 36 ** 6 - 1) relation('short ref batch space exhausted')
      if (d.batch <= high) relation('short ref batch already issued in this view')
      high = d.batch
      const source = rows[i + d.sourceOffset]!
      const coord = (e: Event) => ({
        session: row.sessionKey,
        incarnation: owner.incarnation,
        lane,
        seq: e.seq,
        eventId: e.id,
      })
      for (const [slot, item] of d.entries.entries()) {
        const mapping = jcs(item)
        if (mapped.has(mapping)) relation('duplicate reference selection in protocol batch')
        mapped.add(mapping)
        const object = selection(source, item, blocks),
          origin = coord(source.event)
        if (!isBytes(item.byteBounds)) relation('invalid reference bounds')
        const fields = {
          ...object,
          origin,
          byteBounds: item.byteBounds,
          spanSha: item.spanSha,
          block: item.block,
        }
        const ref = formatShortRef(high, slot + 1)
        issuedSources.set(ref, item.source)
        entries.push({
          ...fields,
          viewIncarnation: owner.incarnation,
          viewLane: lane,
          ref,
          issuance: coord(event),
          version: refEntryVersion(fields),
          deps: [
            ...object.deps,
            {
              origin: { session: origin.session, incarnation: origin.incarnation, lane },
              requiredSeq: origin.seq,
            },
          ],
          expiresAt: null,
        })
      }
    }
    if (summary) {
      const blocks = new Map(summary.sourceBlocks.map((block) => [block.id, block]))
      const provisional = new Set<number>()
      if (blocks.size !== summary.sourceBlocks.length) relation('ambiguous summary source block')
      for (const mapping of summary.refTable) {
        const source = blocks.get(mapping.source)
        if (!source || !mapping.ref || provisional.has(mapping.provisionalId))
          relation('unresolved summary reference')
        provisional.add(mapping.provisionalId)
        if (issuedSources.get(mapping.ref) === mapping.source) continue
        const prior = this.refs.get(key(lane, mapping.ref))
        if (
          !prior ||
          jcs(source.origin) !== jcs(prior.origin) ||
          source.objectDigest !== prior.objectDigest ||
          source.block !== prior.block ||
          jcs(source.bytes) !== jcs(prior.byteBounds) ||
          source.spanSha !== prior.spanSha
        )
          relation('summary reference disagrees with the original issuance')
      }
    }
    return () => {
      if (ticket && replaceSeq !== undefined) this.tickets.set(ticket, replaceSeq)
      for (const e of entries) this.refs.set(key(lane, e.ref), e)
      this.high.set(lane, high)
    }
  }

  private pending: IntegrityRow[] = []
  replay(rows: readonly IntegrityRow[]) {
    for (const row of rows) {
      const fields = privateFields(row.event)
      if (fields?.creation) {
        checkPhysicalRow(row)
        if (row.event.type !== 'session/start' || (row.event.data as { key: string }).key !== row.sessionKey)
          contextFailure('invalid context start in prefix')
        this.addOwner(row.sessionKey, row.event.id, fields.creation)
      }
      const m = fields?.member
      if (m) {
        checkPhysicalRow(row)
        if (m.index !== this.pending.length || !Number.isSafeInteger(m.count) || m.count <= m.index || !m.id)
          contextFailure('invalid context batch interval')
        this.pending.push(row)
        if (m.index === m.count - 1) {
          this.stage(this.pending)()
          this.pending = []
        }
      } else {
        if (this.pending.length || fields?.approval) contextFailure('missing context batch member')
        classifyContextBatch([row.event], this.owners.get(row.sessionKey)?.metadata.contextPipeline, false)
      }
    }
  }
  finish() {
    if (this.pending.length) contextFailure('truncated protocol batch')
  }
}
