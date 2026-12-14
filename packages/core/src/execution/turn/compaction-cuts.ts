import { isHarnessNote } from '@agnes/protocol'
import { CoreError } from '@agnes/core-common/types'
import type { ContentBlock } from '@agnes/protocol'
import { isRebuiltContextNote } from '../../request/derive.js'
import type { SessionImpl } from '../../step/session.js'
import type { Attempt } from './compaction-commit.js'
import { type CompactionPlan, nodeTokens, summaryRange } from './compaction-summary.js'
import { evidenceBoundary, type Issued, type Planning } from './structured-compaction.js'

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
    isHarnessNote(data.kind) ||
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

/** Optional range choices belong to the engine's proposal, never to the stored plan. */
export type CutOffer = { completedThrough?: number; preferCompleteCitations?: boolean }

/** Candidate ranges never cross a pinned node or the active turn. The engine
 * can offer a later complete boundary for automatic compaction only. */
export function compactionCuts(s: SessionImpl, p: Planning, initial: Attempt, offer?: CutOffer) {
  const completedThrough = initial.phase.reason === 'threshold' ? offer?.completedThrough : undefined
  const preferCitations =
    initial.phase.reason === 'requested' &&
    !initial.phase.plan &&
    !initial.plan.customInstructions &&
    offer?.preferCompleteCitations === true
  const from = p.surface.findIndex((n) => n.seq === initial.replace.start)
  const end = p.surface.findIndex((n) => n.seq === initial.replace.end)
  if (p.active < 0 || end >= p.active)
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
  // An evidence-heavy opening can make even an affordable cut release too
  // little room. Try a later run of completed text exchanges in this offer.
  // Runtime notes are rebuilt, so only estimate the two dialogue messages.
  function laterDialogue(after: number, target: number) {
    const turns = completedEnds()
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
    return best && subrange(...best)
  }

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
      const later = laterDialogue(last, p.budget.reserve)
      if (later) {
        // Compare just the proposed ranges, excluding regenerated notes and
        // the rest of the run. Keep the original expansion on a tie.
        const before = replyVolume(p.surface.slice(start, last + 1), initial.argsTokens)
        const after = replyVolume(later.replace.nodes, initial.argsTokens)
        if (after.count > before.count && after.tokens > before.tokens) return later
      }
    }
    const goal = p.budget.reserve + issued.plan.maxSummaryTokens
    if (projectedSavings > goal && !issued.originals.size && !p.retained.size) {
      const ends = completedEnds()
      // Interleaved runtime notes vary in length and count. Estimate by complete
      // exchanges, then require a measured saving and a cheaper request.
      const boundaries = cuts
        .slice(0, mid + 1)
        .filter(
          ([start, i]) =>
            start === cuts[mid]![0] && ends.has(p.surface[i]!.seq) && p.surface[i + 1]?.kind === 'user',
        )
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
      if (ends.has(p.surface[cut[1]]!.seq) && p.surface[cut[1] + 1]?.kind === 'user') return subrange(...cut)
    }
  }

  // Only the engine may offer additional complete turns. A small first
  // saving can otherwise bring the very next exchange back to threshold.
  const through = completedThrough === undefined ? -1 : p.surface.findIndex((n) => n.seq === completedThrough)
  function expand(at: number, issued: Issued, capacity: number) {
    if (through <= at || !p.budget || (issued.projectedSavings ?? 0) >= p.budget.reserve / 2) return
    const ends = completedEnds()
    const cuts: [number, number][] = []
    for (let i = from; i <= through && i < p.active; i++) {
      const node = p.surface[i]!
      if (node.pinned) break
      if (i === at || (ends.has(node.seq) && p.surface[i + 1]?.kind === 'user')) cuts.push([from, i])
    }
    const mid = cuts.findIndex(([, i]) => i === at)
    if (mid < 0) return
    return nextCut(issued, capacity, cuts, mid, cuts.length - 1)
  }
  return { from, end, through, subrange, completedEnds, nextCut, smallerCut, expand, preferCitations }
}
