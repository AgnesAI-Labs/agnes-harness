import type { UINode, UITurn } from '@agnes/protocol'

const encoder = new TextEncoder()
type BoundedNodePage = {
  nodes: UINode[]
  hasEarlier: boolean
  startIndex: number
  totalNodes: number
}

/**
 * Selects a backwards page without cloning the full timeline. Nodes are indivisible protocol
 * values: an individually oversized node is returned alone so the transport can explicitly reject
 * it instead of silently skipping history or returning an empty, non-advancing page.
 */
export const boundedTimelinePage = (
  source: readonly UINode[],
  beforeIndex: number,
  maxNodes: number,
  maxBytes: number,
  extraBytes?: (node: UINode) => number,
): BoundedNodePage => {
  const totalNodes = source.length
  const end = Math.min(beforeIndex, totalNodes)
  let start = end
  let bytes = 2 // JSON array brackets
  while (start > 0 && end - start < maxNodes) {
    const next = source[start - 1]
    if (!next) break
    const nextBytes =
      encoder.encode(JSON.stringify(next)).byteLength + (start < end ? 1 : 0) + (extraBytes?.(next) ?? 0)
    if (start < end && bytes + nextBytes > maxBytes) break
    bytes += nextBytes
    start -= 1
  }
  return {
    nodes: source.slice(start, end).map((node) => structuredClone(node)),
    hasEarlier: start > 0,
    startIndex: start,
    totalNodes,
  }
}

/**
 * Page bytes for the turns a node brings into a page the first time, as a paging `extraBytes`.
 * Call it on nodes in paging order; each turn is charged once, by the given byte count.
 */
export const turnCharge = (
  turns: readonly UITurn[],
  turnBytes: (turn: UITurn) => number,
): ((node: UINode) => number) => {
  const byNode = new Map<string, UITurn[]>()
  for (const turn of turns)
    for (const id of turn.nodeIds) {
      const owners = byNode.get(id)
      if (owners) owners.push(turn)
      else byNode.set(id, [turn])
    }
  const charged = new Set<string>()
  return (node) => {
    let extra = 0
    for (const turn of byNode.get(node.id) ?? []) {
      if (charged.has(turn.id)) continue
      // The first turn brings the array brackets, each later one a comma.
      extra += (charged.size === 0 ? 2 : 1) + turnBytes(turn)
      charged.add(turn.id)
    }
    return extra
  }
}
