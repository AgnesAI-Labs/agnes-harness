import type { SurfaceNode } from '@agnes/extension-api'

export type Cut = {
  keepFromSeq: number
  summarizeRange: [number, number]
  turnPrefixRange?: [number, number]
  /** The single summarized range ends inside the turn that is still running. */
  inProgressTail?: true
}

const isCutPoint = (node: SurfaceNode): boolean =>
  node.type === 'user/message' || node.type === 'assistant/message'

const isRuntimeNote = (node: SurfaceNode): boolean =>
  node.type === 'user/message' && node.messageKind === 'runtime_context'

const isActiveUser = (node: SurfaceNode): boolean =>
  node.type === 'user/message' && node.messageKind !== 'runtime_context'

export function nodeTokensEstimate(node: SurfaceNode): number {
  const estimate = node.tokensEstimate
  return typeof estimate === 'number' && Number.isFinite(estimate) && estimate >= 0 ? estimate : 64
}

function previousCutPoint(nodes: readonly SurfaceNode[], from: number): number {
  for (let index = from; index >= 0; index--) if (isCutPoint(nodes[index] as SurfaceNode)) return index
  return -1
}

/** The turn's input: the nearest user message that is not a runtime note written after it. */
function turnStart(nodes: readonly SurfaceNode[], from: number): number {
  for (let index = from; index >= 0; index--) {
    const node = nodes[index]
    if (node && isActiveUser(node)) return index
  }
  return -1
}

function onlyPriorSummary(nodes: readonly SurfaceNode[], end: number, keepActiveTurn: boolean): boolean {
  if (nodes[0]?.type !== 'summary') return false
  if (end === 0) return true
  return keepActiveTurn && nodes.slice(1, end + 1).every(isRuntimeNote)
}

function hasClosedTurnCut(nodes: readonly SurfaceNode[], active: number): boolean {
  if (active <= 0 || nodes[0]?.pinned === true || nodes[0]?.type === 'tool/result') return false
  for (let i = 0; i < active; i++) {
    const node = nodes[i] as SurfaceNode
    if (node.pinned === true) break
    if (onlyPriorSummary(nodes, i, true)) continue
    const next = nodes[i + 1]
    if (next && isCutPoint(next) && pairClosed(nodes, 0, i)) return true
  }
  return false
}

/**
 * Fallback inside the active turn when no closed prior turn remains to compact: selects completed
 * earlier steps strictly after the turn opening and strictly before the latest assistant step,
 * never masking the opening prompt, any non-runtime user input, any pinned node, or an existing
 * intra-turn summary on its own.
 */
function chooseIntraTurnCut(nodes: readonly SurfaceNode[], active: number, rawCut: number): Cut | null {
  const lastAssistant = nodes.findLastIndex((node) => node.type === 'assistant/message')
  const limit = Math.min(rawCut, lastAssistant)
  if (lastAssistant <= active || limit <= active + 1) return null
  let best: { start: number; end: number; tokens: number } | undefined
  for (let start = active + 1; start < limit; start++) {
    const first = nodes[start] as SurfaceNode
    if (first.pinned === true || (first.type !== 'assistant/message' && first.type !== 'summary')) continue
    let end = start
    while (end < limit) {
      const node = nodes[end] as SurfaceNode
      if (node.pinned === true || isActiveUser(node)) break
      end++
    }
    let candidate = end - 1
    while (candidate >= start) {
      const next = nodes[candidate + 1]
      if (next && isCutPoint(next) && pairClosed(nodes, start, candidate)) break
      candidate--
    }
    if (candidate >= start) {
      let hasContent = false
      let tokens = 0
      for (let i = start; i <= candidate; i++) {
        const node = nodes[i] as SurfaceNode
        if (node.type !== 'summary' && !isRuntimeNote(node)) hasContent = true
        tokens += nodeTokensEstimate(node)
      }
      if (hasContent && (!best || tokens > best.tokens)) best = { start, end: candidate, tokens }
    }
    start = Math.max(start, end)
  }
  if (!best) return null
  return {
    keepFromSeq: (nodes[best.end + 1] as SurfaceNode).seq,
    summarizeRange: [(nodes[best.start] as SurfaceNode).seq, (nodes[best.end] as SurfaceNode).seq],
  }
}

/**
 * Whether masking `nodes[i..j]` keeps every tool call and its results on the same side, judged by
 * position exactly as core judges a replace: a result belongs to the nearest assistant before it,
 * looking back past results and users and stopping at a summary. The range may not start on a
 * result, and the node after it may not be one. Proposing only ranges this accepts is what keeps
 * core from refusing the plan.
 */
export function pairClosed(nodes: readonly SurfaceNode[], i: number, j: number): boolean {
  if (nodes[i]?.type === 'tool/result' || nodes[j + 1]?.type === 'tool/result') return false
  let owner = -1
  for (let k = 0; k < nodes.length; k++) {
    const type = nodes[k]?.type
    if (type === 'assistant/message') owner = k
    else if (type === 'summary') owner = -1
    else if (type === 'tool/result' && owner >= 0 && (k >= i && k <= j) !== (owner >= i && owner <= j))
      return false
  }
  return true
}

/**
 * Selects the oldest node in the retained suffix: the closest user or assistant message at or after
 * the token threshold or, when the budget is already crossed inside the trailing results, the last
 * one before it, so only the final step is kept. Starting at an assistant summarizes the turn's
 * opening separately as a prefix or, when there is no earlier history to pair it with, as one range
 * marked as ending inside a running turn. Pinned nodes are always kept.
 */
export function chooseCut(
  nodes: readonly SurfaceNode[],
  keepRecentTokens: number,
  keepActiveTurn = false,
  openingSeq?: number,
): Cut | null {
  if (nodes.length < 2) return null

  const budget = Number.isFinite(keepRecentTokens) ? Math.max(0, keepRecentTokens) : 0
  let accumulated = 0
  let thresholdIndex = nodes.length - 1
  let reached = false
  for (; thresholdIndex >= 0; thresholdIndex--) {
    accumulated += nodeTokensEstimate(nodes[thresholdIndex] as SurfaceNode)
    if (accumulated >= budget) {
      reached = true
      break
    }
  }
  if (!reached || thresholdIndex <= 0) return null

  let cut = nodes.findIndex((node, index) => index >= thresholdIndex && isCutPoint(node))
  if (cut < 0) cut = previousCutPoint(nodes, thresholdIndex - 1)
  const rawCut = cut
  let active = -1
  if (keepActiveTurn) {
    active =
      openingSeq === undefined
        ? nodes.findLastIndex(isActiveUser)
        : nodes.findIndex((n) => n.seq === openingSeq)
    if (active < 0) return null
    cut = Math.min(cut, active)
    if (nodes[cut]?.type === 'assistant/message') {
      const opening = turnStart(nodes, cut)
      if (opening >= 0) cut = opening
    }
  }
  const pinned = nodes.findIndex((node, index) => index < cut && node.pinned === true)
  if (pinned >= 0) cut = previousCutPoint(nodes, pinned)
  // Only a batch whose results sit on both sides of a runtime note moves the cut back here.
  while (cut > 0 && !pairClosed(nodes, 0, cut - 1)) cut = previousCutPoint(nodes, cut - 1)
  // An existing summary stays inside the range, so repeated compaction replaces it rather than
  // stacking summaries. A range holding nothing else would only summarize it again, which cannot
  // come out smaller.
  if (
    cut <= 0 ||
    nodes[0]?.type === 'tool/result' ||
    nodes.slice(0, cut).some((node) => node.pinned) ||
    onlyPriorSummary(nodes, cut - 1, keepActiveTurn)
  ) {
    if (keepActiveTurn && !hasClosedTurnCut(nodes, active)) return chooseIntraTurnCut(nodes, active, rawCut)
    return null
  }

  const at = (index: number) => (nodes[index] as SurfaceNode).seq
  const whole: Cut = { keepFromSeq: at(cut), summarizeRange: [at(0), at(cut - 1)] }
  if (keepActiveTurn || nodes[cut]?.type !== 'assistant/message') return whole
  const start = turnStart(nodes, cut)
  if (
    start > 0 &&
    !onlyPriorSummary(nodes, start - 1, false) &&
    pairClosed(nodes, 0, start - 1) &&
    pairClosed(nodes, start, cut - 1)
  )
    return { ...whole, summarizeRange: [at(0), at(start - 1)], turnPrefixRange: [at(start), at(cut - 1)] }
  return { ...whole, inProgressTail: true }
}

export function activeOpening(conversation: readonly { seq: number; turn: number; kind: string }[]) {
  const active = conversation.at(-1)?.turn
  return conversation.find((n) => n.turn === active && n.kind !== 'summary')?.seq
}

/** Restore true ledger pins on active-turn nodes, which Core marks pinned for third-party hooks. */
export function planningSurface(
  surface: readonly SurfaceNode[],
  conversation?: readonly { seq: number; pinned?: boolean }[],
  openingSeq?: number,
): readonly SurfaceNode[] {
  if (!conversation || openingSeq === undefined) return surface
  const active = surface.findIndex((node) => node.seq === openingSeq)
  if (active < 0) return surface
  const pinned = new Map(conversation.map((node) => [node.seq, node.pinned === true]))
  return surface.map((node, index) =>
    index >= active ? { ...node, pinned: pinned.get(node.seq) === true } : node,
  )
}
