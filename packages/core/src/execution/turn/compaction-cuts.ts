import { CoreError } from '@agnes/core-common/types'
import { pairClosed, type SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ContentBlock } from '@agnes/protocol'
import { isRebuiltContextNote } from '../../request/derive.js'
import type { SessionImpl } from '../../step/session.js'
import type { Attempt } from './compaction-commit.js'
import { type CompactionPlan, nodeTokens, summaryRange } from './compaction-summary.js'
import { evidenceBoundary, type Issued, type Planning } from './structured-compaction.js'

const isRuntimeContextNode = (node: SurfaceNode) =>
  node.kind === 'user' && (node.event.data as { kind?: string }).kind === 'runtime_context'

export function hasClosedTurnCut(surface: readonly SurfaceNode[], active: number): boolean {
  if (active <= 0 || surface[0]?.pinned || surface[0]?.kind === 'tool_result') return false
  const leadingSummary = surface[0]?.kind === 'summary'
  let sawContent = !leadingSummary
  for (let i = 0; i < active; i++) {
    const node = surface[i]!
    if (node.pinned) break
    if (leadingSummary && i > 0 && !isRebuiltContextNote(node) && !isRuntimeContextNode(node))
      sawContent = true
    const next = surface[i + 1]
    if (sawContent && (next?.kind === 'user' || next?.kind === 'assistant') && pairClosed(surface, 0, i))
      return true
  }
  return false
}

/**
 * Intra-turn compaction is allowed only when no closed prior turn remains to compact.
 * The range must stay strictly after the active turn's opening user message and strictly before
 * the latest assistant step, never masking pinned nodes, non-runtime user input, split tool
 * batches, or an existing intra-turn summary on its own.
 */
export function isIntraTurnRange(p: Planning, from: number, end: number): boolean {
  if (p.active < 0 || from <= p.active || end < from || end >= p.surface.length) return false
  if (!p.closedInsufficient && hasClosedTurnCut(p.surface, p.active)) return false
  const lastAssistant = p.surface.findLastIndex((n) => n.kind === 'assistant')
  if (lastAssistant <= p.active || end >= lastAssistant) return false
  const first = p.surface[from]
  const next = p.surface[end + 1]
  if (
    !first ||
    (first.kind !== 'assistant' && first.kind !== 'summary') ||
    !next ||
    (next.kind !== 'assistant' && next.kind !== 'user')
  )
    return false
  let hasContent = false
  for (let i = from; i <= end; i++) {
    const node = p.surface[i]!
    if (node.pinned) return false
    if (node.kind === 'user' && !isRuntimeContextNode(node)) return false
    if (node.kind !== 'summary' && !isRebuiltContextNote(node)) hasContent = true
  }
  return hasContent && pairClosed(p.surface, from, end)
}

/**
 * Widest safe intra-turn range strictly after `p.active` and strictly before the latest assistant
 * step. Used as a Core fallback when compacting every closed prior turn still cannot fit the
 * primary window.
 */
export function bestIntraTurnRange(
  p: Planning,
  argsTokens: Attempt['argsTokens'],
): [number, number] | undefined {
  const lastAssistant = p.surface.findLastIndex((n) => n.kind === 'assistant')
  if (p.active < 0 || lastAssistant <= p.active + 1) return undefined
  let best: { start: number; end: number; tokens: number } | undefined
  for (let start = p.active + 1; start < lastAssistant; start++) {
    const first = p.surface[start]!
    if (first.pinned || (first.kind !== 'assistant' && first.kind !== 'summary')) continue
    let end = start
    while (end < lastAssistant) {
      const node = p.surface[end]!
      if (node.pinned || (node.kind === 'user' && !isRuntimeContextNode(node))) break
      end++
    }
    let candidate = end - 1
    while (candidate >= start && !isIntraTurnRange(p, start, candidate)) candidate--
    if (candidate >= start) {
      let tokens = 0
      for (let i = start; i <= candidate; i++) tokens += nodeTokens(p.surface[i]!, argsTokens)
      if (!best || tokens > best.tokens) best = { start, end: candidate, tokens }
    }
    start = Math.max(start, end)
  }
  return best && [best.start, best.end]
}

/**
 * When every closed prior turn still cannot free enough primary-window room during automatic or
 * overflow compaction, fall back to completed earlier tool steps strictly inside the active turn.
 */
export async function tryIntraTurnFallback<T>(
  ctx: { p: Planning; initial: Attempt; failure: CoreError; intraTurn: boolean; hasFallback: boolean },
  ops: {
    subrange: (start: number, last: number) => Attempt | undefined
    prepare: (attempt: Attempt) => Promise<T>
    search: (cuts: [number, number][]) => Promise<T | undefined>
    expected: (err: unknown) => err is CoreError
  },
): Promise<T | undefined> {
  const { p, initial, failure, intraTurn, hasFallback } = ctx
  const recovery = failure.detail?.recovery
  if (
    intraTurn ||
    hasFallback ||
    (initial.phase.reason !== 'threshold' && initial.phase.reason !== 'overflow') ||
    (recovery !== 'primary-window' &&
      recovery !== 'projection' &&
      recovery !== 'summary-language' &&
      recovery !== 'visible-minimum' &&
      recovery !== 'persistence' &&
      failure.detail?.keepRefusal === undefined)
  )
    return undefined
  p.closedInsufficient = true
  const range = bestIntraTurnRange(p, initial.argsTokens)
  const candidate = range && ops.subrange(...range)
  if (candidate) {
    try {
      return await ops.prepare(candidate)
    } catch (error) {
      if (!ops.expected(error)) throw error
    }
    const narrowed = await ops.search(shortenCandidates(p, range[0], range[1] - 1, true))
    if (narrowed) return narrowed
  }
  p.closedInsufficient = false
  return undefined
}

export function intraTurnCitationId(
  issued: Issued,
  replace: Pick<Attempt['replace'], 'start' | 'end'>,
  prior?: Issued,
) {
  const from = issued.p.surface.findIndex((n) => n.seq === replace.start)
  const end = issued.p.surface.findIndex((n) => n.seq === replace.end)
  if (!isIntraTurnRange(issued.p, from, end)) return undefined
  const notes = new Set(issued.p.surface.filter(isRebuiltContextNote).map((node) => node.seq))
  const citable = [...issued.citable].filter((n) => {
    const block = issued.blocks[n - 1]
    return !!block && !notes.has(block.origin.seq)
  })
  return (prior ? citable.find((n) => prior.citable.has(n)) : undefined) ?? citable[0]
}

function cutBoundary(
  p: Planning,
  start: number,
  i: number,
  intraTurn: boolean,
  ends: ReadonlyMap<number | undefined, number>,
) {
  if (intraTurn) return isIntraTurnRange(p, start, i)
  return ends.has(p.surface[i]!.seq) && p.surface[i + 1]?.kind === 'user'
}

export function expansionStops(
  p: Planning,
  from: number,
  end: number,
  through: number,
  intraTurn: boolean,
  ends: ReadonlyMap<number | undefined, number>,
): number[] {
  const limit = intraTurn ? p.surface.findLastIndex((n) => n.kind === 'assistant') : p.active
  const stops: number[] = []
  for (let i = end + 1; i <= through && i < limit; i++) {
    if (p.surface[i]!.pinned) break
    if (cutBoundary(p, from, i, intraTurn, ends)) stops.push(i)
  }
  return stops
}

export function shortenCandidates(
  p: Planning,
  start: number,
  limit: number,
  intraTurn: boolean,
  closed?: ReadonlyMap<number | undefined, number>,
): [number, number][] {
  const cuts: [number, number][] = []
  for (let i = start; i <= limit; i++) {
    if (closed && !closed.has(p.surface[i]!.seq)) continue
    if (intraTurn && !isIntraTurnRange(p, start, i)) continue
    if (p.surface[i + 1]?.kind === 'user' || p.surface[i + 1]?.kind === 'assistant') cuts.push([start, i])
  }
  return cuts
}

export function suffixCandidates(
  p: Planning,
  from: number,
  end: number,
  intraTurn: boolean,
  closed: ReadonlyMap<number | undefined, number>,
  keepRefusal?: number,
): [number, number][] {
  const suffixes: [number, number][] = []
  let last: number | undefined
  for (let i = end; i > from; i--) {
    const node = p.surface[i]!
    if (node.pinned || node.kind === 'summary' || node.seq === keepRefusal) break
    if (intraTurn) {
      if (last === undefined && isIntraTurnRange(p, from, i)) last = i
      if (last !== undefined && isIntraTurnRange(p, i, last)) suffixes.push([i, last])
    } else {
      if (last === undefined && closed.has(node.seq)) last = i
      if (last !== undefined && node.kind === 'user' && closed.has(p.surface[i - 1]!.seq))
        suffixes.push([i, last])
    }
  }
  return suffixes
}

// Only a paid foreground failure in this lane and session can influence the
// next automatic choice. An adopted summary starts a new history.
export function priorSummaryAttempts(p: Planning) {
  type Intent = { ticketId: string; requestHash: string; effectId: string }
  let intent: Intent | undefined
  let paid = false
  const rejected = new Set<string>()
  let paidInTurn = false
  for (const { event, origin } of p.history.rows.values()) {
    if (
      origin.session !== p.history.session ||
      origin.incarnation !== p.history.incarnation ||
      origin.lane !== p.history.lane ||
      event.origin !== 'system' ||
      event.trust !== 'trusted'
    )
      continue
    if (event.type === 'x/core/compaction-attempt' && event.seq > (p.trigger ?? 0)) paidInTurn = true
    if (event.type === 'x/core/context-summary' || event.type === 'x/core/compaction-intent') {
      intent = event.type === 'x/core/compaction-intent' ? (event.data as Intent) : undefined
      paid = false
      if (!intent) rejected.clear()
    }
    if (!intent) continue
    if (event.type === 'x/core/compaction-attempt' && (event.data as Intent).effectId === intent.effectId)
      paid = true
    if (event.type !== 'x/core/compaction-ticket-end' || !paid) continue
    const end = event.data as { ticketId: string; sync?: boolean; reason: string }
    if (
      end.sync &&
      end.ticketId === intent.ticketId &&
      (end.reason === 'budget' || end.reason === 'invalid-output')
    )
      rejected.add(intent.requestHash)
  }
  return { rejected, paidInTurn }
}

/** Evidence capacity and an already rejected request both require a different cut. */
export function cutRefusal(issued: Issued, reason: { capacity: number } | { rejected: boolean }) {
  const detail =
    'capacity' in reason
      ? {
          evidenceStop: evidenceBoundary(
            issued.blocks.filter((b) => issued.citable.has(b.id)),
            reason.capacity,
          ),
        }
      : reason
  return new CoreError('E_BUDGET', 'looking for room for cited evidence', {
    recovery: 'persistence',
    cut: 'shorter',
    ...detail,
  })
}

// Documents and tool exchanges keep their original evidence treatment.
function plainDialogue(node: Attempt['replace']['nodes'][number], p: Planning, initial: Attempt) {
  const data = node.event.data as {
    content?: ContentBlock[]
    stopReason?: string
    system?: boolean
    kind?: string
  }
  const block = data.content?.[0]
  if (
    data.content?.length !== 1 ||
    block?.type !== 'text' ||
    block.reference ||
    data.system ||
    data.kind === 'runtime_context' ||
    node.event.trust !== 'trusted' ||
    initial.argsTokens.has(node.seq) ||
    p.history.rows.get(node.seq)?.origin.incarnation !== p.history.incarnation
  )
    return false
  if (node.kind === 'user')
    return (
      node.event.origin === 'principal' &&
      node.event.actor.role === 'owner' &&
      Buffer.byteLength(block.text) <= 2048
    )
  return node.kind === 'assistant' && node.event.origin === 'model' && data.stopReason === 'end_turn'
}

function replyVolume(nodes: Attempt['replace']['nodes'], argsTokens: Attempt['argsTokens']) {
  let count = 0
  let tokens = 0
  for (const node of nodes) {
    if (node.kind !== 'assistant') continue
    count++
    tokens += nodeTokens(node, argsTokens)
  }
  return { count, tokens }
}

// An evidence-heavy opening can make even an affordable cut release too
// little room. Try a later run of completed text exchanges in this offer.
// Runtime notes are rebuilt, so only estimate the two dialogue messages.
function laterDialogueRange(
  p: Planning,
  initial: Attempt,
  turns: ReadonlyMap<number | undefined, number>,
  after: number,
  end: number,
  target: number,
): [number, number] | undefined {
  let sufficientEnd = -1
  let start = -1
  let opening = -1
  let ownerTokens = 0
  let replyTokens = 0
  let best: [number, number] | undefined
  let bestVolume = target / 2
  const reset = () => {
    start = -1
    opening = -1
    sufficientEnd = -1
    ownerTokens = 0
    replyTokens = 0
  }
  for (let i = after + 1; i <= end && i < p.active; i++) {
    const node = p.surface[i]!
    if (node.pinned) break
    if (isRebuiltContextNote(node)) continue
    if (!plainDialogue(node, p, initial)) {
      reset()
      continue
    }
    if (node.kind === 'user') {
      if (opening !== -1) reset()
      opening = i
      continue
    }
    const user = p.surface[opening]
    if (!user || turns.get(node.seq) !== user.seq + 1) {
      reset()
      continue
    }
    const cost = nodeTokens(user, initial.argsTokens)
    const answer = nodeTokens(node, initial.argsTokens)
    // Protected user quotes stay visible. Keep their estimate small
    // relative to the space we are trying to recover.
    if (cost >= answer || ownerTokens + cost > target / 4) {
      reset()
      continue
    }
    if (start === -1) start = opening
    ownerTokens += cost
    replyTokens += answer
    opening = -1
    if (p.surface[i + 1]?.kind !== 'user') continue
    // Prefer a continuous stretch to avoid placing the next boundary at
    // another dense passage. Offer only enough of that stretch for one reserve.
    if (sufficientEnd < 0 && replyTokens >= target) sufficientEnd = i
    if (replyTokens > bestVolume) {
      bestVolume = replyTokens
      best = [start, sufficientEnd < 0 ? i : sufficientEnd]
    }
  }
  return best
}

/** Optional range choices belong to the engine's proposal, never to the stored plan. */
export type CutOffer = { completedThrough?: number; preferCompleteCitations?: boolean }

/** Candidate ranges never cross a pinned node or the active turn. The engine
 * can offer a later complete boundary for automatic compaction only. */
export function compactionCuts(s: SessionImpl, p: Planning, initial: Attempt, offer?: CutOffer) {
  const completedThrough =
    initial.phase.reason === 'threshold' || initial.phase.reason === 'overflow'
      ? offer?.completedThrough
      : undefined
  const preferCitations =
    initial.phase.reason === 'requested' &&
    !initial.phase.plan &&
    !initial.plan.customInstructions &&
    offer?.preferCompleteCitations === true
  const from = p.surface.findIndex((n) => n.seq === initial.replace.start)
  const end = p.surface.findIndex((n) => n.seq === initial.replace.end)
  const intraTurn = isIntraTurnRange(p, from, end)
  if (p.active < 0 || (end >= p.active && !intraTurn))
    throw new CoreError('E_ENVELOPE', 'selected range would mask the active turn')
  const subrange = (start: number, i: number) => {
    const keep = p.surface[i + 1]!
    const { turnPrefixRange: _split, previousSummarySeq: _previous, ...original } = initial.plan
    const plan: CompactionPlan = {
      ...original,
      keepFromSeq: keep.seq,
      summarizeRange: [p.surface[start]!.seq, p.surface[i]!.seq],
      details: { readFiles: [], modifiedFiles: [] },
    }
    try {
      return { ...initial, plan, replace: summaryRange(plan, p.surface) }
    } catch (error) {
      if (!(error instanceof CoreError && error.code === 'E_SURFACE_RANGE')) throw error
    }
  }
  let closed: ReadonlyMap<number | undefined, number> | undefined
  const completedEnds = () =>
    (closed ??= new Map(
      [...s.state.completedTurns]
        .filter(([seq, t]) => t.lane === s.lane && seq <= p.stamps.baseUpto)
        .map(([, t]) => [t.lastAssistantSeq, t.startSeq]),
    ))

  // Try one earlier closed turn of the same unpaid offer. An alternative
  // start must still cover more actual replies and more estimated reply text.
  function smallerCut(first: Attempt, offer: Attempt, error: unknown) {
    if (
      !p.budget ||
      (first.issued?.proseRoom ?? Infinity) >= p.budget.reserve ||
      !(error instanceof CoreError) ||
      error.code !== 'E_BUDGET' ||
      error.detail?.recovery !== 'persistence'
    )
      return
    // A rejected later run may still yield a useful, different request.
    // Compare only its preceding closed turn. Do not shorten the cheap prefix.
    const stopBefore =
      error.detail.rejected && first.replace.start !== offer.replace.start
        ? offer.replace.end
        : error.detail.evidenceStop
    if (typeof stopBefore !== 'number') return
    const { nodes, prefixNodes } = offer.replace
    const index = nodes.findIndex((node) => node.seq === stopBefore)
    if (
      index <= 0 ||
      prefixNodes ||
      s.turn?.hardBudgetCap !== undefined ||
      nodes.some(
        (node) =>
          node.pinned ||
          node.kind === 'summary' ||
          node.kind === 'tool_result' ||
          initial.argsTokens.has(node.seq),
      )
    )
      return
    const start = p.surface.findIndex((node) => node.seq === offer.replace.start)
    if (start < from || start + index > end) return
    const ends = completedEnds()
    for (let i = start + index - 1; i >= start; i--) {
      if (!ends.has(p.surface[i]!.seq) || p.surface[i + 1]?.kind !== 'user') continue
      const next = subrange(start, i)
      if (!next) return
      // A shorter forecast may still absorb a document that would otherwise
      // stay visible. Only add the same ordinary text allowed for dialogue.
      const keep = first.replace.start === next.replace.start ? first.replace.nodes.length : 0
      if (
        next.replace.nodes
          .slice(keep)
          .some((node) => !isRebuiltContextNote(node) && !plainDialogue(node, p, initial))
      )
        return
      if (first.replace.start === next.replace.start)
        return next.replace.nodes.length > first.replace.nodes.length ? next : undefined
      const before = replyVolume(first.replace.nodes, initial.argsTokens)
      const after = replyVolume(next.replace.nodes, initial.argsTokens)
      if (after.count > before.count && after.tokens > before.tokens) return next
      return
    }
  }

  function nextCut(
    issued: Issued,
    capacity: number,
    cuts: readonly [number, number][],
    mid: number,
    hi: number,
  ) {
    const { projectedSavings } = issued
    // The projection substitutes only a one-citation minimum. A finished draft
    // can consume its output allowance and leave less than one reserve free.
    if (!projectedSavings || !p.budget) return
    if (
      projectedSavings < p.budget.reserve / 2 &&
      s.turn?.hardBudgetCap === undefined &&
      cuts[mid]![1] < end
    ) {
      const [start, last] = cuts[mid]!
      const best = laterDialogueRange(p, initial, completedEnds(), last, end, p.budget.reserve)
      const later = best && subrange(...best)
      if (later) {
        // Compare just the proposed ranges, excluding regenerated notes and
        // the rest of the run. Keep the original expansion on a tie.
        const before = replyVolume(p.surface.slice(start, last + 1), initial.argsTokens)
        const after = replyVolume(later.replace.nodes, initial.argsTokens)
        if (after.count > before.count && after.tokens > before.tokens) return later
      }
    }
    const cutIsIntra = cuts[mid]![0] > p.active
    const goal = p.budget.reserve + issued.plan.maxSummaryTokens
    if (projectedSavings > goal && !issued.originals.size && !p.retained.size) {
      const ends = completedEnds()
      // Interleaved runtime notes vary in length and count. Estimate by complete
      // exchanges, then require a measured saving and a cheaper request.
      const boundaries = cuts
        .slice(0, mid + 1)
        .filter(([start, i]) => start === cuts[mid]![0] && cutBoundary(p, start, i, cutIsIntra, ends))
      const next = boundaries[Math.ceil((boundaries.length * goal) / projectedSavings) - 1]
      if (next && next[1] < cuts[mid]![1]) return subrange(...next)
      return
    }
    if (
      mid >= hi ||
      projectedSavings >= goal ||
      (projectedSavings >= p.budget.reserve && s.turn?.hardBudgetCap !== undefined)
    )
      return
    const room = Math.floor((mid + 1) * capacity) - 1
    // Candidate positions include runtime notes, but only physical citations
    // consume evidence. Probe inside the forecast instead of its uncertain edge.
    const limit =
      projectedSavings >= p.budget.reserve
        ? Math.ceil((mid + Math.min(hi, room)) / 2)
        : Math.min(Math.ceil((mid + hi) / 2), room)
    if (limit <= mid) return
    const ends = completedEnds()
    for (let i = limit; i > mid; i--) {
      const cut = cuts[i]!
      if (cut[0] !== cuts[mid]![0]) return
      if (cutBoundary(p, cut[0], cut[1], cutIsIntra, ends)) return subrange(...cut)
    }
  }

  // Only the engine may offer additional complete turns. A small first
  // saving can otherwise bring the very next exchange back to threshold.
  const through = completedThrough === undefined ? -1 : p.surface.findIndex((n) => n.seq === completedThrough)
  function expand(at: number, issued: Issued, capacity: number) {
    if (through <= at || !p.budget || (issued.projectedSavings ?? 0) >= p.budget.reserve / 2) return
    const ends = completedEnds()
    const limit = intraTurn ? p.surface.findLastIndex((n) => n.kind === 'assistant') : p.active
    const cuts: [number, number][] = []
    for (let i = from; i <= through && i < limit; i++) {
      const node = p.surface[i]!
      if (node.pinned) break
      if (i === at || cutBoundary(p, from, i, intraTurn, ends)) cuts.push([from, i])
    }
    const mid = cuts.findIndex(([, i]) => i === at)
    if (mid < 0) return
    return nextCut(issued, capacity, cuts, mid, cuts.length - 1)
  }
  return {
    from,
    end,
    through,
    intraTurn,
    subrange,
    completedEnds,
    nextCut,
    smallerCut,
    expand,
    preferCitations,
  }
}
