import { chargeToMicrocredits } from '@agnes/core-child-control/child/credits'
import { hasDurableReservations } from '@agnes/core-child-control/child/store'
import type { CompactionTicket, MissReason } from '@agnes/core-common/context-pipeline'
import { isDiscardReason, parseTicketId, ticketId } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import type { EventInput } from '@agnes/core-common/types'
import { CoreError, type Event } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import { recordCostRow } from '@agnes/core-ledger/project/usage'
import type { ToolResult } from '@agnes/extension-api'
import type { CostLedger } from '@agnes/extension-api/seams'
import { type CatalogPricing, catalogCredits, type TokenCounts } from '@agnes/protocol'
import { excludedAttempts, NOT_SENT } from '../orchestrator/context-paid-attempt.js'
import type { SessionImpl } from '../step/session.js'
import type { TicketDisposition } from './background-compaction-policy.js'
import { namespacedInvocationId } from './scoped-side-call.js'

export async function claimedCompaction(s: SessionImpl, trigger: number, fromSeq = trigger) {
  for await (const rows of scanPages((q) => s.scan(q), {
    lane: s.lane,
    type: 'x/core/compaction-takeover',
    fromSeq,
    toSeq: s.lastSeq,
  })) {
    if (
      rows.some((row) => {
        const d = row.data as { opTrigger?: number; trigger: number }
        return row.origin === 'system' && row.trust === 'trusted' && (d.opTrigger ?? d.trigger) === trigger
      })
    )
      return true
  }
  return false
}

export const TICKET_AUDIT = 'x/core/compaction-ticket-end'
const ATTEMPT = 'x/core/compaction-attempt'
const USAGE = 'x/core/compaction-usage'
const DISPOSITION = 'x/core/compaction-disposition'

async function paidRows(
  s: SessionImpl,
  type: string[],
  cut: number,
  fromSeq = (s.d.log.parent?.boundarySeq ?? 0) + 1,
  select?: (row: Event) => boolean,
) {
  const rows: Event[] = []
  for await (const page of scanPages((q) => s.d.log.scan(q), { lane: s.lane, type, fromSeq, toSeq: cut })) {
    for (const row of page)
      if (row.origin === 'system' && row.trust === 'trusted' && (!select || select(row))) rows.push(row)
  }
  return rows
}

function costRows(rows: Event[]) {
  const seen = new Map<string, number>()
  return rows.filter((row) => {
    if (row.type !== 'cost/ledger') return false
    return recordCostRow(row.data as CostLedger, row.seq, seen) !== undefined
  })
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
  quote?: { credits: number | null; takeover?: number; cap: number | null },
) {
  let moved = false
  const off = s.d.log.observeCommitted([ATTEMPT], (rows) => {
    if (rows.some((row) => row.lane === s.lane)) moved = true
  })
  try {
    const rows = await paidRows(
      s,
      quote ? [ATTEMPT, USAGE, NOT_SENT, 'cost/ledger'] : [ATTEMPT, USAGE, NOT_SENT],
      s.lastSeq,
    )
    const excluded = excludedAttempts(rows)
    const attempts = rows.filter((r) => r.type === ATTEMPT && !excluded.has(r.seq))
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
    const costs = new Map<string, number>()
    const owners = new Map<number, string>()
    for (const row of costRows(rows)) {
      const d = row.data as CostLedger
      if (d.adjustment) {
        const id = owners.get(d.adjustment.of)
        if (id) costs.set(id, (costs.get(id) ?? Infinity) + d.adjustment.delta)
      } else if (d.effectId) {
        owners.set(row.seq, d.effectId)
        costs.set(d.effectId, d.credits ?? Infinity)
      }
    }
    let overBudget = false
    if (quote) {
      let estimate = (quote.credits ?? Infinity) + (quote.takeover ?? 0)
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

type ReceiptSpool = {
  receiptWatermark(owner: string): number
  pendingReceiptEffects(owner: string): string[]
  keepReceipt(owner: string, effect: string, attempt: string, data: string): void
  readReceipts(owner: string, effect: string): string[]
  ackReceipt(owner: string, effect: string, attempt: string, receipt?: string): void
}
const spoolOwner = (ticket: Pick<ReceiptOwner, 'session' | 'incarnation' | 'lane'>) =>
  JSON.stringify([ticket.session, ticket.incarnation, ticket.lane])
function spool(s: SessionImpl) {
  return s.d.sideCallQuota as SessionImpl['d']['sideCallQuota'] & Partial<ReceiptSpool>
}
function spoolKey(row: PaidRow & { buckets?: TokenCounts }) {
  return row.buckets ? JSON.stringify(['observed-buckets', row.attemptId]) : row.attemptId
}
export function keepRawReceipt(
  s: SessionImpl,
  ticket: ReceiptOwner,
  seg: SegmentReceipt,
  rows: EventInput[],
) {
  for (const row of rows) {
    const d = row.data as PaidRow
    if (
      row.type === USAGE &&
      d.effectId === seg.effectId &&
      seg.attemptIds.includes(d.attemptId) &&
      accounted(row, d)
    )
      spool(s)?.keepReceipt?.(spoolOwner(ticket), seg.effectId, spoolKey(d), JSON.stringify(d))
  }
}
export function scheduleReceiptReplay(s: SessionImpl) {
  const store = spool(s)
  const identity = s.d.log.contextIdentity
  if (
    identity?.metadata.contextPipeline.summary !== 'structured-async' ||
    !store?.readReceipts ||
    s.catchUpSummaryReceipts
  )
    return
  const owner = spoolOwner({ session: s.key, incarnation: identity.incarnation, lane: s.lane })
  let processed = -1
  let evidenceRevision = 0
  let reconciledEvidence = 0
  const detach = s.d.log.observeCommitted(['effect/settled', 'cost/ledger', TICKET_AUDIT], (rows) => {
    if (rows.some((r) => r.lane === s.lane)) evidenceRevision++
  })
  s.onClosed(detach)
  let work: Promise<void> | undefined
  const watermark = () => store.receiptWatermark?.(owner) ?? 0
  const replay = async (required = false) => {
    while (!s.closingOrClosed) {
      const revision = watermark()
      const evidence = evidenceRevision
      if (processed >= revision && reconciledEvidence === evidence) return
      if ((processed >= 0 || !required) && !store.pendingReceiptEffects?.(owner).length) {
        if (required && work) await work
        return
      }
      if (!work) {
        const cut = s.lastSeq
        work = s.d.log
          .fullVerified()
          .then(async () => {
            if (!s.closingOrClosed) await recoverSummaryReceipts(s, cut)
            processed = revision
            reconciledEvidence = evidence
          })
          .finally(() => {
            work = undefined
          })
      }
      await work
    }
  }
  s.catchUpSummaryReceipts = replay
  const warn = (error: unknown) => s.d.logger.warn('summary receipt replay failed', { error: String(error) })
  void replay(true).catch(warn)
  if (store.receiptWatermark) {
    // Another worker may still own an old transport. SQLite commits its receipt and revision atomically.
    const timer = setInterval(() => {
      if (!work) void replay().catch(warn)
    }, 1000)
    timer.unref()
    s.onClosed(() => clearInterval(timer))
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

const receiptTypes = [
  'effect/intent',
  'effect/settled',
  'x/core/side-call-intent',
  ATTEMPT,
  USAGE,
  NOT_SENT,
  DISPOSITION,
  'cost/ledger',
]

/** Index adjustments by their original cost sequence, even when the adjustment has its own effect ID. */
function receiptIndex() {
  const groups = new Map<string, Event[]>()
  const origins = new Map<number, string>()
  function add(row: Event) {
    const d = row.data as { effectId?: string; binding?: PaidRow; adjustment?: { of: number } }
    const effect = d.adjustment ? origins.get(d.adjustment.of) : (d.binding?.effectId ?? d.effectId)
    if (!effect) return
    if (row.type === 'cost/ledger' && !d.adjustment) origins.set(row.seq, effect)
    const group = groups.get(effect)
    if (group) group.push(row)
    else groups.set(effect, [row])
  }
  return { groups, add }
}

/** Recover original-effect accounting. Adoption authority stays with its issuing writer. */
export async function recoverSummaryReceipts(s: SessionImpl, cut: number) {
  const index = receiptIndex()
  const end = s.lastSeq
  let buffered: Event[] | undefined = []
  const off = s.d.log.observeCommitted(receiptTypes, (events) => {
    for (const row of events)
      if (row.seq > end && row.lane === s.lane && row.trust === 'trusted' && row.origin === 'system') {
        if (buffered) buffered.push(row)
        else index.add(row)
      }
  })
  try {
    const rows = await paidRows(s, [...receiptTypes, TICKET_AUDIT, 'turn/end'], end)
    for (const row of rows) index.add(row)
    for (const row of buffered) index.add(row)
    buffered = undefined
    return await recoverAtCut(s, rows, cut, index.groups)
  } finally {
    off()
  }
}

async function recoverAtCut(s: SessionImpl, rows: Event[], cut: number, groups: Map<string, Event[]>) {
  const incarnation = s.d.log.contextIdentity!.incarnation
  const owner = spoolOwner({ session: s.key, incarnation, lane: s.lane })
  const pendingEffects = spool(s)?.pendingReceiptEffects?.(owner)
  const spooled = pendingEffects && new Set(pendingEffects)
  const pending = new Map<string, { ticket: ReceiptOwner; segment: SegmentReceipt; intentSeq: number }>()
  type Settled = { reason: TicketDisposition; credits: number; completed: number }
  const settled = new Map<string, Settled>()
  const final = new Map<string, { reason: TicketDisposition; completed: number }>()
  const disposition = new Map<
    string,
    { reason: TicketDisposition; completed: number; credits: number | null }
  >()
  let completed = 0
  let unknown = false
  function settle(id: string, reason: TicketDisposition, credits: number | null) {
    unknown ||= credits === null
    settled.set(id, { reason, credits: (settled.get(id)?.credits ?? 0) + (credits ?? 0), completed })
  }
  for (const row of rows) {
    if (row.seq > cut) break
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
    if (row.type === TICKET_AUDIT) {
      const d = row.data as {
        ticketId: string
        reason: TicketDisposition
        completed: number
        incarnation: string
      }
      if (
        d.incarnation !== incarnation ||
        !parseTicketId(d.ticketId) ||
        (d.reason !== 'busy' && d.reason !== 'adopted' && !isDiscardReason(d.reason)) ||
        !Number.isSafeInteger(d.completed) ||
        d.completed < 0 ||
        d.completed > completed
      )
        throw new CoreError('E_RELATION', 'invalid summary ticket audit')
      final.set(d.ticketId, { reason: d.reason, completed: d.completed })
    }
    if (row.type !== DISPOSITION) continue
    const d = row.data as {
      ticketId: string
      effectId: string
      logicalId: string
      requestHash: string
      reason: TicketDisposition
      credits: number | null
    }
    const receipt = pending.get(d.effectId)
    if (
      !receipt ||
      ticketId(receipt.ticket) !== d.ticketId ||
      receipt.ticket.logicalId !== d.logicalId ||
      receipt.segment.requestHash !== d.requestHash ||
      !row.sourceEventSeqs?.includes(receipt.intentSeq) ||
      (d.reason !== 'busy' && d.reason !== 'adopted' && !isDiscardReason(d.reason)) ||
      (d.credits !== null && (!Number.isFinite(d.credits) || d.credits < 0))
    )
      throw new CoreError('E_RELATION', 'unbound recovered compaction disposition')
    disposition.set(d.effectId, { reason: d.reason, completed, credits: d.credits })
  }
  for (const { ticket, segment, intentSeq } of pending.values()) {
    if (ticket.writerEpoch === s.contextWriter.writerEpoch && !final.has(ticketId(ticket))) continue
    const id = ticketId(ticket)
    const prior = disposition.get(segment.effectId)
    const reason =
      s.d.log.contextReplaceSeq(incarnation, s.lane, id) === undefined
        ? (final.get(id)?.reason ?? prior?.reason ?? 'stale')
        : 'adopted'
    const group = groups.get(segment.effectId)!
    if (!group.some((r) => r.seq === intentSeq && r.type === 'effect/intent'))
      throw new CoreError('E_RELATION', 'missing original paid effect')
    const saved =
      spooled && !spooled.has(segment.effectId)
        ? []
        : (spool(s)?.readReceipts?.(owner, segment.effectId) ?? [])
    const version = group.length
    const attempts = group.filter((r) => r.type === ATTEMPT)
    const bill = receiptCost(group, [], attempts, segment.effectId)
    let credits = bill.credits
    let complete =
      !saved.length &&
      prior?.reason === reason &&
      credits !== null &&
      prior.credits === credits &&
      bill.charged !== null &&
      Math.abs(bill.charged - credits) <= 1e-12
    const tree = receiptTree(attempts)
    if (complete && tree)
      complete = (await boundTreeReceipt(s, segment.effectId, tree)).permit.status === 'settled'
    if (!complete || version !== group.length) {
      const raw = saved.map((data) => s.ev(USAGE, JSON.parse(data), { ignorable: true }))
      credits = (await reconcileCompactionReceipt(s, ticket, segment, reason, raw, undefined, false, group))
        .credits
    }
    settle(id, reason, credits)
    settled.get(id)!.completed = final.get(id)?.completed ?? prior?.completed ?? completed
  }
  for (const [id, audit] of final) {
    const reason = s.d.log.contextReplaceSeq(incarnation, s.lane, id) === undefined ? audit.reason : 'adopted'
    const previous = settled.get(id)
    settled.set(id, { reason, credits: previous?.credits ?? 0, completed: audit.completed })
  }
  const byCompletion = new Map<number, Settled[]>()
  for (const id of [...Array.from(settled.keys()).filter((id) => !final.has(id)), ...final.keys()]) {
    const entry = settled.get(id)!
    const bucket = byCompletion.get(entry.completed)
    if (bucket) bucket.push(entry)
    else byCompletion.set(entry.completed, [entry])
  }
  const ordered = []
  for (let turn = 0; turn <= completed; turn++)
    for (const entry of byCompletion.get(turn) ?? []) ordered.push(entry)
  return { settled: ordered, completed, unknown }
}

function supplementalUsage(rows: Event[], attempts: Event[], raw: readonly EventInput[]) {
  const supplemental: EventInput[] = []
  for (const attempt of attempts) {
    const bound = attempt.data as PaidRow
    const prior = rows.filter((r) => r.seq > attempt.seq && accounted(r, bound))
    const fresh = raw.filter((r) => accounted(r, bound))
    const observed = [...prior, ...fresh]
    const identities = new Set(
      observed.map((r) => {
        const { provider, account, attemptId, inputTotal, output } = r.data as {
          provider: string
          account: string
          attemptId: string
          inputTotal: number
          output: number
        }
        return JSON.stringify([provider, account, attemptId, inputTotal, output])
      }),
    )
    if (identities.size > 1)
      throw new CoreError('E_RELATION', 'conflicting original physical summary evidence')
    const split = observed.filter((u) => measuredBuckets(u.data as RawUsage) !== undefined)
    if (
      new Set(
        split.map((u) =>
          JSON.stringify(measuredBuckets(u.data as RawUsage), ['input', 'output', 'cacheRead', 'cacheWrite']),
        ),
      ).size > 1
    )
      throw new CoreError('E_RELATION', 'conflicting physical usage buckets')
    const richer = fresh.find((u) => measuredBuckets(u.data as RawUsage))
    const add = !prior.length
      ? (richer ?? fresh[0])
      : !prior.some((u) => measuredBuckets(u.data as RawUsage)) && richer
    if (add) supplemental.push({ ...add, sourceEventSeqs: [attempt.seq] })
  }
  return supplemental
}

type RawUsage = { inputTotal: number; output: number; buckets?: TokenCounts; bucketSource?: 'transport' }
function measuredBuckets(u: RawUsage) {
  return u.bucketSource === 'transport' ? u.buckets : undefined
}

function priceObserved(pricing: CatalogPricing | undefined, u: RawUsage) {
  if (
    pricing?.unit !== 'USD/1M tokens' ||
    pricing.rounding !== 'nearest-microcredit' ||
    !Number.isFinite(pricing.creditsPerUsd) ||
    pricing.creditsPerUsd <= 0
  )
    return NaN
  const rates = pricing.rates
  if (
    !rates ||
    [rates.input, rates.output, rates.cacheRead, rates.cacheWrite].some((r) => !Number.isFinite(r) || r < 0)
  )
    return NaN
  const measured = measuredBuckets(u)
  const buckets = measured ?? { input: u.inputTotal, output: u.output, cacheRead: 0, cacheWrite: 0 }
  if (!measured && (rates.input !== rates.cacheRead || rates.input !== rates.cacheWrite)) return NaN
  if (
    [buckets.input, buckets.output, buckets.cacheRead, buckets.cacheWrite].some(
      (n) => !Number.isSafeInteger(n) || n < 0,
    ) ||
    buckets.input + buckets.cacheRead + buckets.cacheWrite !== u.inputTotal ||
    buckets.output !== u.output
  )
    return NaN
  return catalogCredits(rates, buckets, pricing.creditsPerUsd, 'itemized').microCredits
}

type ReceiptTree = { permitId: string; writerGeneration: number; requestHash: string; rootTaskId: string }

function receiptTree(attempts: Event[]) {
  return (attempts[0]?.data as { tree?: ReceiptTree } | undefined)?.tree
}

async function boundTreeReceipt(s: SessionImpl, effectId: string, tree: ReceiptTree) {
  const store = s.d.log.storage
  if (!hasDurableReservations(store)) throw new CoreError('E_BUDGET', 'summary tree owner unavailable')
  const permit = await store.peekReservation(tree.permitId)
  if (
    permit?.rootTaskId !== tree.rootTaskId ||
    permit.effectId !== effectId ||
    permit.requestHash !== tree.requestHash
  )
    throw new CoreError('E_RELATION', 'unbound summary tree receipt')
  return { store, permit }
}

function receiptCost(rows: Event[], extra: EventInput[], attempts: Event[], effectId: string) {
  const excluded = excludedAttempts(rows)
  const possible = attempts.filter((r) => !excluded.has(r.seq))
  const costs = costRows(rows)
  const original = costs.find(
    (r) => (r.data as CostLedger).effectId === effectId && !(r.data as CostLedger).adjustment,
  )
  const cost = original?.data as CostLedger | undefined
  const adjustments = costs.filter((r) => original && (r.data as CostLedger).adjustment?.of === original.seq)
  const charged =
    cost?.credits === undefined
      ? null
      : adjustments.reduce((v, r) => v + (r.data as CostLedger).adjustment!.delta, cost.credits)
  let microCredits: number | null = possible.length ? null : 0
  const usage = possible.map(
    (r) =>
      extra.findLast((u) => accounted(u, r.data as PaidRow)) ??
      rows.findLast((u) => u.seq > r.seq && accounted(u, r.data as PaidRow)),
  )
  if (possible.length && cost && usage.every(Boolean)) {
    if (
      cost.creditSource === 'gateway' ||
      adjustments.some((r) => (r.data as CostLedger).creditSource === 'gateway')
    )
      microCredits = charged === null ? null : Math.round(charged * 1e6)
    else {
      let total = 0
      for (const [i, row] of possible.entries()) {
        total += priceObserved((row.data as { pricing?: CatalogPricing }).pricing, usage[i]!.data as RawUsage)
      }
      if (Number.isSafeInteger(total) && total >= 0) microCredits = total
    }
  }
  if (microCredits !== null && (!Number.isSafeInteger(microCredits) || microCredits < 0)) microCredits = null
  return { original, cost, charged, microCredits, credits: microCredits === null ? null : microCredits / 1e6 }
}

/** May run after the source turn ended. The raw terminal can arrive after logical revocation.
 * Bind every supplemental row to the original durable intent and physical attempt. */
export async function reconcileCompactionReceipt(
  s: SessionImpl,
  ticket: ReceiptOwner,
  seg: SegmentReceipt,
  reason: TicketDisposition,
  raw: readonly EventInput[] = [],
  miss: MissReason = reason === 'adopted' ? 'adopted' : 'stale',
  usageOnly = false,
  indexed?: readonly Event[],
) {
  const invocationId = namespacedInvocationId(summaryCaller, ticketId(ticket) + ':' + seg.segment)
  if (
    seg.effectId !== 'side:' + invocationId ||
    s.d.log.contextIdentity?.incarnation !== ticket.incarnation ||
    s.lane !== ticket.lane ||
    s.key !== ticket.session
  )
    throw new CoreError('E_RELATION', 'foreign summary receipt')
  const moved = new Error('summary receipts advanced')
  const types = receiptTypes
  for (;;) {
    let stale = false
    const off = s.d.log.observeCommitted(types, (events) => {
      if (
        events.some(
          (r) =>
            r.lane === s.lane &&
            ((r.data as PaidRow).effectId === seg.effectId ||
              (r.data as { binding?: PaidRow }).binding?.effectId === seg.effectId ||
              (r.type === 'cost/ledger' && !!(r.data as CostLedger).adjustment)),
        )
      )
        stale = true
    })
    try {
      const rows = indexed
        ? [...indexed]
        : await paidRows(
            s,
            types,
            s.lastSeq,
            ticket.baseUpto + 1,
            (r) =>
              (r.data as PaidRow).effectId === seg.effectId ||
              (r.data as { binding?: PaidRow }).binding?.effectId === seg.effectId ||
              (r.type === 'cost/ledger' && !!(r.data as CostLedger).adjustment),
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
      const effect = rows.find((r) => r.seq === intent.seq - 1)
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
      const extra = supplementalUsage(rows, attempts, raw)
      const { original, cost, charged, credits, microCredits } = receiptCost(
        rows,
        extra,
        attempts,
        seg.effectId,
      )
      if (
        !usageOnly &&
        original &&
        cost &&
        credits !== null &&
        charged !== null &&
        Math.abs(credits - charged) > 1e-12
      )
        extra.push(
          s.ev('cost/ledger', {
            ...cost,
            effectId:
              'summary-adjust-' +
              sha256Hex(
                JSON.stringify([
                  seg.effectId,
                  original.seq,
                  charged,
                  credits,
                  rows.findLast(
                    (r) => r.type === 'cost/ledger' && (r.data as CostLedger).adjustment?.of === original.seq,
                  )?.seq ?? 0,
                ]),
              ),
            credits,
            adjustment: {
              of: original.seq,
              delta: credits - charged,
              reason: 'Reconciled physical summary usage',
            },
          }),
        )
      const recorded = rows.findLast(
        (r) => r.type === DISPOSITION && (r.data as PaidRow).effectId === seg.effectId,
      )?.data as { reason?: string; credits?: number | null } | undefined
      const replace = s.d.log.contextReplaceSeq(ticket.incarnation, ticket.lane, ticketId(ticket))
      if (replace !== undefined) {
        reason = 'adopted'
        miss = 'adopted'
      }
      if (!usageOnly && (!recorded || recorded.reason !== reason || recorded.credits !== credits))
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
              creditSource: credits === null ? 'unknown' : (cost?.creditSource ?? 'unknown'),
            },
            { ignorable: true, sourceEventSeqs },
          ),
        )
      if (extra.length)
        await s.d.log.append(extra, {
          commitCheck: () => {
            if (
              stale ||
              s.d.log.contextReplaceSeq(ticket.incarnation, ticket.lane, ticketId(ticket)) !== replace
            )
              throw moved
          },
        })
      if (!usageOnly && original && microCredits !== null) {
        const tree = receiptTree(attempts)
        if (tree) {
          const { store } = await boundTreeReceipt(s, seg.effectId, tree)
          await store.settleOrigin({
            permitId: tree.permitId,
            writerGeneration: tree.writerGeneration,
            originSessionKey: s.key,
            originCostSeq: original.seq,
            actualMicro: chargeToMicrocredits({ microCredits }),
            complete: true,
            creditSource: cost?.creditSource ?? 'estimated',
          })
        }
      }
      for (const row of raw) {
        const d = row.data as PaidRow
        if (
          !usageOnly &&
          original &&
          credits !== null &&
          ids.includes(d.attemptId) &&
          [...rows, ...extra].some((r) => accounted(r, d))
        )
          spool(s)?.ackReceipt?.(spoolOwner(ticket), seg.effectId, spoolKey(d), JSON.stringify(d))
      }
      return { credits }
    } catch (error) {
      if (error !== moved) throw error
    } finally {
      off()
    }
  }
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
        const body = intent?.data as
          | { effectId?: string; argsSeq?: number; kind?: string; tool?: { toolUseId?: string } }
          | undefined
        if (
          intent?.type === 'effect/intent' &&
          intent.seq < event.seq &&
          (intent.lane ?? 'main') === s.lane &&
          intent.origin === 'system' &&
          intent.trust === 'trusted' &&
          body?.kind === 'tool' &&
          body.tool?.toolUseId === toolUseId &&
          data.effects.some((effect) => effect.effectId === body.effectId)
        ) {
          const argsSeq = body.argsSeq
          if (!argsSeq || argsSeq >= intent.seq) continue
          const [call] = await s.d.log.scan({ fromSeq: argsSeq, toSeq: argsSeq, lane: s.lane, limit: 1 })
          if (
            call?.type !== 'tool/call' ||
            call.origin !== 'model' ||
            call.trust !== 'trusted' ||
            (call.data as { toolUseId: string }).toolUseId !== toolUseId
          )
            continue
          // Old writers could copy a provisional footer into a late receipt.
          if (
            response.content.some(
              (b) =>
                b.type === 'text' &&
                /\[Approved historical excerpt r1\.[1-9a-z][0-9a-z]{0,5}\.\d+\.\]/.test(b.text),
            )
          )
            return {
              content: [{ type: 'text', text: '[Historical excerpt unavailable after revocation.]' }],
              isError: !!response.isError,
            }
          return structuredClone(response)
        }
      }
    }
  }
}
