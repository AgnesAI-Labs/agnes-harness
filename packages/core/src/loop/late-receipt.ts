import type { CompactionTicket, DiscardReason, MissReason } from '@agnes/core-common/context-pipeline'
import { isDiscardReason, parseTicketId, ticketId } from '@agnes/core-common/context-pipeline'
import { CoreError, type Event } from '@agnes/core-common/types'
import { scanAll, scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { ToolResult } from '@agnes/extension-api'
import type { SessionImpl } from '../step/session.js'
import { namespacedInvocationId } from './scoped-side-call.js'

const ATTEMPT = 'x/core/compaction-attempt'
const USAGE = 'x/core/compaction-usage'
const DISPOSITION = 'x/core/compaction-disposition'

function paidRows(
  s: SessionImpl,
  type: string[],
  cut: number,
  fromSeq = (s.d.log.parent?.boundarySeq ?? 0) + 1,
) {
  return scanAll((query) => s.d.log.scan(query), { lane: s.lane, type, fromSeq, toSeq: cut }).then((rows) =>
    rows.filter((row) => row.origin === 'system' && row.trust === 'trusted'),
  )
}

type PaidRow = { effectId: string; attemptId: string; logicalId: string; ordinal: number }

function accounted(row: Pick<Event, 'type' | 'data'>, attempt: PaidRow) {
  const d = row.data as Partial<PaidRow> & {
    provider?: string
    account?: string
    inputTotal?: number
    output?: number
  }
  return (
    row.type === USAGE &&
    d.effectId === attempt.effectId &&
    d.attemptId === attempt.attemptId &&
    !!d.provider &&
    !!d.account &&
    [d.inputTotal, d.output].every((n) => Number.isSafeInteger(n) && n! >= 0)
  )
}

/** The fourth possibly-sent attempt belongs to foreground recovery. A concurrent reservation
 * invalidates this read at the original paid effect's queue-head check. */
export async function speculativeSpend(
  s: SessionImpl,
  logicalId: string,
  current: () => void,
  quote?: { credits: number | null; cap: number | null },
) {
  let moved = false
  const off = s.d.log.observeCommitted([ATTEMPT], (rows) => {
    if (rows.some((row) => row.lane === s.lane)) moved = true
  })
  try {
    const rows = await paidRows(s, quote ? [ATTEMPT, USAGE, 'cost/ledger'] : [ATTEMPT, USAGE], s.lastSeq)
    const attempts = rows.filter((r) => r.type === ATTEMPT)
    const reconciled = new Map(
      rows
        .filter((r) => r.type === USAGE)
        .map((r) => {
          const d = r.data as PaidRow
          return [JSON.stringify([d.effectId, d.attemptId]), r]
        }),
    )
    const unresolved = attempts.some((r) => {
      const d = r.data as PaidRow
      const usage = reconciled.get(JSON.stringify([d.effectId, d.attemptId]))
      return !usage || usage.seq <= r.seq || !accounted(usage, d)
    })
    const prior = attempts.filter((r) => (r.data as PaidRow).logicalId === logicalId)
    const costs = new Map(
      rows
        .filter((r) => r.type === 'cost/ledger')
        .map((r) => {
          const d = r.data as { effectId: string; credits?: number }
          return [d.effectId, d.credits]
        }),
    )
    let overBudget = false
    if (quote) {
      let estimate = 2 * (quote.credits ?? Infinity)
      for (const id of new Set(prior.map((r) => (r.data as PaidRow).effectId)))
        estimate += costs.get(id) ?? Infinity
      overBudget = !Number.isFinite(estimate) || (quote.cap !== null && estimate > quote.cap)
    }
    const check = () => {
      current()
      if (unresolved || moved || prior.length >= 3 || overBudget)
        throw new CoreError('E_BUDGET', 'background compaction spend is reserved or unresolved')
    }
    check()
    return { check, off }
  } catch (error) {
    off()
    throw error
  }
}

export const summaryCaller = 'core:compaction'
export interface SegmentReceipt {
  segment: number
  effectId: string
  requestHash: string
  attemptIds: string[]
}

type ReceiptOwner = Pick<
  CompactionTicket,
  'session' | 'incarnation' | 'lane' | 'baseUpto' | 'logicalId' | 'writerEpoch' | 'issueSeq'
>

/** Reconstruct accounting only. An abandoned intent can identify its original effect,
 * but it can never restore the previous writer's right to adopt a candidate. */
export async function recoverSummaryReceipts(s: SessionImpl, cut: number) {
  const incarnation = s.d.log.contextIdentity!.incarnation
  const rows = await paidRows(s, ['x/core/side-call-intent', DISPOSITION, 'turn/end'], cut)
  const pending = new Map<string, { ticket: ReceiptOwner; segment: SegmentReceipt; intentSeq: number }>()
  const settled = new Map<string, { reason: DiscardReason | 'adopted'; credits: number; completed: number }>()
  let completed = 0
  let unknown = false
  function settle(id: string, reason: DiscardReason | 'adopted', credits: number | null) {
    unknown ||= credits === null
    settled.set(id, { reason, credits: (settled.get(id)?.credits ?? 0) + (credits ?? 0), completed })
  }
  for (const row of rows) {
    if (row.type === 'turn/end' && s.state.completedTurns.has(row.seq)) completed++
    if (row.type === 'x/core/side-call-intent') {
      const d = row.data as {
        binding: {
          effectId: string
          auditBindingHash: string
          compaction?: { logicalId: string; segment: number }
        }
        audit: { caller?: string }
      }
      const { effectId, auditBindingHash, compaction } = d.binding
      if (!compaction || d.audit.caller !== summaryCaller) continue
      const parts = effectId.split(':')
      const id = parts.slice(2, -1).join(':')
      const prior = parseTicketId(id)
      if (
        !prior ||
        effectId !== 'side:' + namespacedInvocationId(summaryCaller, id + ':' + compaction.segment)
      )
        throw new CoreError('E_RELATION', 'invalid recovered compaction identity')
      pending.set(effectId, {
        ticket: {
          ...prior,
          incarnation,
          lane: s.lane,
          session: s.key,
          logicalId: compaction.logicalId,
          baseUpto: row.seq - 2,
        },
        segment: { effectId, segment: compaction.segment, requestHash: auditBindingHash, attemptIds: [] },
        intentSeq: row.seq - 1,
      })
    }
    if (row.type !== DISPOSITION) continue
    const d = row.data as {
      ticketId: string
      effectId: string
      logicalId: string
      requestHash: string
      reason: DiscardReason | 'adopted'
      credits: number | null
    }
    const receipt = pending.get(d.effectId)
    if (
      !receipt ||
      ticketId(receipt.ticket) !== d.ticketId ||
      receipt.ticket.logicalId !== d.logicalId ||
      receipt.segment.requestHash !== d.requestHash ||
      !row.sourceEventSeqs?.includes(receipt.intentSeq) ||
      (d.reason !== 'adopted' && !isDiscardReason(d.reason)) ||
      (d.credits !== null && (!Number.isFinite(d.credits) || d.credits < 0))
    )
      throw new CoreError('E_RELATION', 'unbound recovered compaction disposition')
    settle(d.ticketId, d.reason, d.credits)
    pending.delete(d.effectId)
  }
  for (const { ticket, segment } of pending.values()) {
    if (ticket.writerEpoch === s.contextWriter.writerEpoch) continue
    const id = ticketId(ticket)
    const reason = s.d.log.contextReplaceSeq(incarnation, s.lane, id) === undefined ? 'stale' : 'adopted'
    const receipt = await reconcileCompactionReceipt(s, ticket, segment, reason)
    settle(id, reason, receipt.credits)
  }
  return { settled: [...settled.values()], completed, unknown }
}

/** May run after the source turn ended. The raw terminal can arrive after logical revocation.
 * Bind every supplemental row to the original durable intent and physical attempt. */
export async function reconcileCompactionReceipt(
  s: SessionImpl,
  ticket: ReceiptOwner,
  seg: SegmentReceipt,
  reason: DiscardReason | 'adopted',
  raw: readonly import('@agnes/core-common/types').EventInput[] = [],
  miss: MissReason = reason === 'adopted' ? 'adopted' : 'stale',
) {
  const invocationId = namespacedInvocationId(summaryCaller, ticketId(ticket) + ':' + seg.segment)
  if (
    seg.effectId !== 'side:' + invocationId ||
    s.d.log.contextIdentity?.incarnation !== ticket.incarnation ||
    s.lane !== ticket.lane ||
    s.key !== ticket.session
  )
    throw new CoreError('E_RELATION', 'foreign summary receipt')
  return s.locked(async () => {
    const rows = await paidRows(
      s,
      ['x/core/side-call-intent', ATTEMPT, USAGE, DISPOSITION, 'cost/ledger'],
      s.lastSeq,
      ticket.baseUpto + 1,
    )
    const intent = rows.find((r) => {
      if (r.type !== 'x/core/side-call-intent') return false
      const d = r.data as {
        binding: {
          effectId: string
          auditBindingHash: string
          compaction?: { logicalId: string; segment: number }
        }
        audit?: { caller?: string }
      }
      return (
        d.binding.effectId === seg.effectId &&
        d.binding.auditBindingHash === seg.requestHash &&
        d.binding.compaction?.logicalId === ticket.logicalId &&
        d.binding.compaction.segment === seg.segment &&
        d.audit?.caller === summaryCaller
      )
    })
    if (!intent) {
      if (seg.attemptIds.length) throw new CoreError('E_RELATION', 'paid summary lacks its original intent')
      return { credits: 0 }
    }
    const sourceEventSeqs = [intent.seq - 1]
    const [effect] = await s.d.log.scan({ fromSeq: intent.seq - 1, toSeq: intent.seq - 1, limit: 1 })
    if (
      effect?.type !== 'effect/intent' ||
      effect.lane !== s.lane ||
      effect.origin !== 'system' ||
      effect.trust !== 'trusted' ||
      (effect.data as PaidRow).effectId !== seg.effectId
    )
      throw new CoreError('E_RELATION', 'missing original paid effect')
    const attempts = rows.filter((r) => r.type === ATTEMPT && (r.data as PaidRow).effectId === seg.effectId)
    const ids = attempts.map((r) => (r.data as PaidRow).attemptId)
    if (seg.attemptIds.some((id) => !ids.includes(id)))
      throw new CoreError('E_RELATION', 'unbound summary attempt')
    const extra = raw.filter((row) => {
      const d = row.data as PaidRow
      return (
        row.type === USAGE &&
        d.effectId === seg.effectId &&
        ids.includes(d.attemptId) &&
        accounted(row, d) &&
        !rows.some((r) => accounted(r, d))
      )
    })
    const credit = rows.find((r) => r.type === 'cost/ledger' && (r.data as PaidRow).effectId === seg.effectId)
      ?.data as { credits?: number; creditSource?: string } | undefined
    const known = attempts.every((r) =>
      [...rows, ...extra].some((usage) => accounted(usage, r.data as PaidRow)),
    )
    const credits = !ids.length ? 0 : known ? (credit?.credits ?? null) : null
    const recorded = rows.some((r) => r.type === DISPOSITION && (r.data as PaidRow).effectId === seg.effectId)
    if (!recorded)
      extra.push(
        s.ev(
          DISPOSITION,
          {
            effectId: seg.effectId,
            ticketId: ticketId(ticket),
            requestHash: seg.requestHash,
            logicalId: ticket.logicalId,
            attemptIds: ids,
            reason,
            miss,
            credits,
            creditSource: credits === null ? 'unknown' : (credit?.creditSource ?? 'unknown'),
          },
          { ignorable: true, sourceEventSeqs },
        ),
      )
    if (extra.length) await s.d.log.append(extra)
    return { credits }
  })
}

/** A closed turn stays closed; a late receipt adds evidence to its original effect. */
export async function lateToolResponse(s: SessionImpl, toolUseId: string): Promise<ToolResult | undefined> {
  for await (const page of scanPages((query) => s.d.log.scan(query), {
    type: 'x/core/late-effect-receipt',
    lane: s.lane,
    fromSeq: (s.d.log.parent?.boundarySeq ?? 0) + 1,
    toSeq: s.lastSeq,
    order: 'desc',
  })) {
    for (const event of page) {
      if (event.origin !== 'system' || event.trust !== 'trusted') continue
      const data = event.data as unknown as {
        version: number
        effects: { effectId: string }[]
        receipts: { type: string; data: { version?: number; toolUseId?: string; result?: ToolResult } }[]
      }
      if (data.version !== 1 || !Array.isArray(data.receipts) || !Array.isArray(data.effects)) continue
      const response = data.receipts.find(
        (row) =>
          row.type === 'x/core/tool-response' && row.data.version === 1 && row.data.toolUseId === toolUseId,
      )?.data.result
      if (!response) continue
      for (const seq of event.sourceEventSeqs ?? []) {
        const [intent] = await s.d.log.scan({ fromSeq: seq, toSeq: seq, limit: 1 })
        const body = intent?.data as { effectId?: string; tool?: { toolUseId?: string } } | undefined
        if (
          intent?.type === 'effect/intent' &&
          intent.origin === 'system' &&
          intent.trust === 'trusted' &&
          body?.tool?.toolUseId === toolUseId &&
          data.effects.some((effect) => effect.effectId === body.effectId)
        )
          return structuredClone(response)
      }
    }
  }
}
