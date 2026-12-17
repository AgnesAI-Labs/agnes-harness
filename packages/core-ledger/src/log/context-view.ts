import {
  type AuthDep,
  type Coord,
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
import { ContextPhysicalHistory } from './context-physical.js'
import { type ContextToolRetention, RETENTION, type ToolRetentionData } from './context-retention.js'
import { type ContextIdentity, checkPhysicalRow, contextFailure, privateFields } from './context-storage.js'
import type { IntegrityRow, StorageAdapter } from './storage.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const key = (...parts: string[]) => JSON.stringify(parts)

function selection(
  row: IntegrityRow,
  item: ContextRefBatchData['entries'][number],
  blocks: Map<string, Uint8Array>,
  deps: readonly AuthDep[] = [],
) {
  const { block, byteBounds, spanSha, source } = item
  if (!isBytes(byteBounds)) relation('invalid context byte bounds')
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
    deps = [...approved.deps, ...deps]
    if (approved.artifact) {
      const { objectSha, objectSize, codec, mime } = approved.artifact
      return { objectDigest: objectSha, objectSize, codec, mime, deps, objectKind: 'artifact' as const }
    }
  }
  const value = (row.event.data as { content?: { type: string; text?: string }[] }).content?.[block]
  const text = value?.type === 'text' && value.text
  if (typeof text !== 'string' || !row.integrity) relation('missing physical text block')
  let bytes = blocks.get(text)
  if (!bytes) {
    bytes = encoder.encode(text)
    if (decoder.decode(bytes) !== text) relation('source block contains invalid Unicode')
    blocks.set(text, bytes)
  }
  if (byteBounds.some((at) => at < bytes.length && (bytes[at]! & 0xc0) === 0x80))
    relation('selection splits a UTF-8 code point')
  if (byteBounds[1] > bytes.length || sha256Hex(decoder.decode(bytes.subarray(...byteBounds))) !== spanSha)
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
  readonly physical: ContextPhysicalHistory
  private readonly receiptEnds = new Map<number, { lane: string; id: string; end: number }>()
  receiptEnd(lane: string, id: string, seq: number) {
    const receipt = this.receiptEnds.get(seq)
    return receipt?.lane === lane && receipt.id === id ? receipt.end : undefined
  }
  private readonly retentions = new Map<string, ContextToolRetention>()
  private readonly receiptIds = new Map<string, number | null>()
  constructor(storage: StorageAdapter, key: string) {
    this.physical = new ContextPhysicalHistory(storage, key)
  }
  retention(lane: string, sourceEventId: string, seq = this.receiptIds.get(key(lane, sourceEventId))) {
    if (seq == null) return
    const record = this.retentions.get(key(lane, String(seq)))
    return record?.sourceEventId === sourceEventId ? structuredClone(record) : undefined
  }
  toolRetentions(lane: string) {
    return structuredClone([...this.retentions.values()].filter((r) => r.origin.lane === lane))
  }
  record(rows: readonly IntegrityRow[], retention?: ContextToolRetention) {
    this.physical.record(rows, retention)
    for (const { event } of rows) {
      if (event.type !== 'tool/result') continue
      const lane = event.lane ?? 'main'
      const member = privateFields(event)?.member
      // Framed rows reach record only after validation of the complete physical batch.
      // An unframed writer can only attest its adjacent author response.
      const end = member ? event.seq + member.count - member.index - 1 : event.seq + 1
      this.receiptEnds.set(event.seq, { lane, id: event.id, end })
      const id = key(lane, event.id)
      this.receiptIds.set(id, this.receiptIds.has(id) ? null : event.seq)
    }
  }
  private readonly owners = new Map<string, ContextIdentity>()
  private readonly versions = new Set<string>()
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

  async loadOriginals(events: readonly { type: string; data: unknown }[], session: string) {
    const originals = new Map<number, IntegrityRow>()
    const companion = events.find((e) => e.type === SUMMARY)?.data as ContextSummaryData | undefined
    if (!companion) return originals
    const sources = new Map(companion.summary.sourceBlocks.map((source) => [source.id, source]))
    for (const e of events) {
      if (e.type !== REFS) continue
      for (const entry of (e.data as ContextRefBatchData).entries) {
        if (originals.has(entry.source)) continue
        const source = sources.get(entry.source)
        if (!source) relation('unknown summary reference source')
        let current = session
        const visited = new Set<string>()
        while (current !== source.origin.session) {
          if (visited.has(current)) relation('cyclic physical source ancestry')
          visited.add(current)
          const anchor = this.owners.get(current)?.metadata.parentAnchor
          if (anchor?.delegationKind !== 'fork' || source.origin.seq > anchor.boundarySeq)
            relation('source is outside inherited fork history')
          current = anchor.parentKey
        }
        originals.set(source.id, await this.physical.original(source))
      }
    }
    return originals
  }
  private resolveSelection(
    source: IntegrityRow,
    origin: Coord,
    item: ContextRefBatchData['entries'][number],
    blocks: Map<string, Uint8Array>,
    summary: ContextSummaryData['summary'] | undefined,
    originals: Map<number, IntegrityRow>,
  ) {
    let physical = source,
      selected = item
    let deps: readonly AuthDep[] = []
    if (summary) {
      const evidence = summary.sourceBlocks.find((b) => b.id === item.source)
      const original = originals.get(item.source)
      if (
        !evidence ||
        !original ||
        evidence.origin.lane !== origin.lane ||
        evidence.block !== item.block ||
        evidence.spanSha !== item.spanSha ||
        jcs(evidence.bytes) !== jcs(item.byteBounds)
      )
        relation('ref differs from its physical source block')
      origin = evidence.origin
      deps = evidence.deps
      physical = original
      if (original.event.type === 'tool/result') {
        const approved = privateFields(original.event)?.approval?.evidence.findIndex(
          (e) =>
            !e.artifact &&
            e.block === item.block &&
            e.spanSha === item.spanSha &&
            jcs(e.byteBounds) === jcs(item.byteBounds),
        )
        if (approved === undefined || approved < 0) relation('summary ref lacks approved tool evidence')
        selected = { ...item, source: approved }
      }
    }
    return { origin, object: selection(physical, selected, blocks, deps) }
  }
  stage(rows: readonly IntegrityRow[], originals = new Map<number, IntegrityRow>()) {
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
    let retention: ContextToolRetention | undefined
    const entries: RefEntry[] = []
    const batchId = jcs([first.sessionKey, owner.incarnation, first.event.seq])
    const blocks = new Map<string, Uint8Array>()
    const newVersions = new Set<string>()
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
      if (event.type === RETENTION) {
        const data = event.data as unknown as ToolRetentionData
        const receipt = rows[i + data.sourceOffset]!.event
        retention = structuredClone({
          ...data,
          origin: {
            session: row.sessionKey,
            incarnation: owner.incarnation,
            lane,
            seq: receipt.seq,
            eventId: receipt.id,
          },
        })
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
        const { origin, object } = this.resolveSelection(
          source,
          coord(source.event),
          item,
          blocks,
          summary,
          originals,
        )
        if (!isBytes(item.byteBounds)) relation('invalid reference bounds')
        const fields = {
          ...object,
          origin,
          byteBounds: item.byteBounds,
          spanSha: item.spanSha,
          block: item.block,
        }
        const version = refEntryVersion(fields)
        const versionKey = key(lane, version)
        if (summary && (this.versions.has(versionKey) || newVersions.has(versionKey)))
          relation('summary must reuse the previously issued selection')
        newVersions.add(versionKey)
        const ref = formatShortRef(high, slot + 1)
        issuedSources.set(ref, item.source)
        entries.push({
          ...fields,
          viewIncarnation: owner.incarnation,
          viewLane: lane,
          ref,
          issuance: coord(event),
          version,
          expiresAt: null,
        })
      }
    }
    if (retention?.archiveState === 'verified') {
      const archive = entries.find((e) => e.ref === retention!.stamp.archive)
      if (
        archive?.objectKind !== 'artifact' ||
        issuedSources.get(archive.ref) !== retention.archiveEvidenceIndex
      )
        relation('retention archive differs from same-batch artifact issuance')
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
        if (issuedSources.get(mapping.ref) === mapping.source) {
          issuedSources.delete(mapping.ref)
          continue
        }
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
      if (issuedSources.size) relation('unmapped summary reference issuance')
    }
    return () => {
      for (const version of newVersions) this.versions.add(version)
      this.record(rows, retention)
      if (retention) this.retentions.set(key(lane, String(retention.origin.seq)), retention)
      if (ticket && replaceSeq !== undefined) this.tickets.set(ticket, replaceSeq)
      for (const entry of entries) {
        // The recorded origin now includes its coordinate and the validated batch's retention.
        const deps = this.physical.dependenciesAt(entry.origin, entry.deps)
        if (!deps) contextFailure('missing physical origin for context reference')
        this.refs.set(key(lane, entry.ref), { ...structuredClone(entry), deps })
      }
      this.high.set(lane, high)
    }
  }

  private pending: IntegrityRow[] = []
  async replay(rows: readonly IntegrityRow[]) {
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
          const originals = await this.loadOriginals(
            this.pending.map((r) => r.event),
            row.sessionKey,
          )
          this.stage(this.pending, originals)()
          this.pending = []
        }
      } else {
        if (this.pending.length || fields?.approval) contextFailure('missing context batch member')
        classifyContextBatch([row.event], this.owners.get(row.sessionKey)?.metadata.contextPipeline, false)
        this.record([row])
      }
    }
  }
  finish() {
    if (this.pending.length) contextFailure('truncated protocol batch')
  }
}
