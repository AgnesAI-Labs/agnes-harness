import { CoreError } from '@agnes/core-common/types'
import type { SessionImpl } from '../../step/session.js'
import type { Attempt } from './compaction-commit.js'
import { type CompactionPlan, summaryRange } from './compaction-summary.js'
import type { Issued, Planning } from './structured-compaction.js'

/** Candidate ranges never cross a pinned node or the active turn. The engine
 * can offer a later complete boundary for automatic compaction only. */
export function compactionCuts(s: SessionImpl, p: Planning, initial: Attempt, completedThrough?: number) {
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
  let closed: ReadonlySet<number | undefined> | undefined
  const completedEnds = () =>
    (closed ??= new Set(
      [...s.state.completedTurns]
        .filter(([seq, t]) => t.lane === s.lane && seq <= p.stamps.baseUpto)
        .map(([, t]) => t.lastAssistantSeq),
    ))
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
  return { from, end, through, subrange, completedEnds, nextCut, expand }
}
