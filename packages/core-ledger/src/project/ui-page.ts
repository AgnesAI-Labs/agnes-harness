import type { UINode, UITurn } from '@agnes/protocol'

const encoder = new TextEncoder()
type TurnOwners = UITurn | readonly UITurn[]
const noOwners: readonly UITurn[] = []
const ownersOf = (owners: TurnOwners | undefined): readonly UITurn[] =>
  !owners ? noOwners : 'id' in owners ? [owners] : owners
const active = (turn: UITurn): boolean => turn.status === 'running' || turn.status === 'waiting'
// The contiguous fold appends each logical turn at its first start, including resumed turns.
const byStart = (a: UITurn, b: UITurn): number => a.startSeq - b.startSeq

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
  return chargeForOwners(byNode, turnBytes)
}

function chargeForOwners(
  byNode: ReadonlyMap<string, TurnOwners>,
  turnBytes: (turn: UITurn) => number,
): (node: UINode) => number {
  const charged = new Set<string>()
  return (node) => {
    let extra = 0
    for (const turn of ownersOf(byNode.get(node.id))) {
      if (charged.has(turn.id)) continue
      // The first turn brings the array brackets, each later one a comma.
      extra += (charged.size === 0 ? 2 : 1) + turnBytes(turn)
      charged.add(turn.id)
    }
    return extra
  }
}

export const turnMembers = Symbol('turn members')

/** Live membership for one projection, allocated on demand by its bounded page readers. */
export class TurnMembers {
  #index?: { byNode: Map<string, TurnOwners>; active: Set<UITurn> }

  constructor(private readonly turns: readonly UITurn[]) {}

  #readIndex() {
    if (!this.#index) {
      this.#index = { byNode: new Map(), active: new Set() }
      for (const turn of this.turns) this.addTurn(turn)
    }
    return this.#index
  }

  addTurn(turn: UITurn): void {
    if (!this.#index) return
    this.updateStatus(turn)
    for (const id of turn.nodeIds) this.addNode(turn, id)
  }

  addNode(turn: UITurn, id: string): void {
    const byNode = this.#index?.byNode
    if (!byNode) return
    const previous = byNode.get(id)
    // A resumed older turn can gain a node already owned by a newer turn. Replace shared owner lists
    // so a page's byte pass can keep the membership it captured before calling extensions.
    byNode.set(id, previous ? [...ownersOf(previous), turn].sort(byStart) : turn)
  }

  updateStatus(turn: UITurn): void {
    const running = this.#index?.active
    if (!running) return
    if (active(turn)) running.add(turn)
    else running.delete(turn)
  }

  page(
    nodes: readonly UINode[],
    beforeIndex: number,
    maxNodes: number,
    maxBytes: number,
    turnBytes?: (turn: UITurn) => number,
  ): BoundedNodePage {
    return boundedTimelinePage(
      nodes,
      beforeIndex,
      maxNodes,
      maxBytes,
      this.charge(nodes, turnBytes, beforeIndex, maxNodes),
    )
  }

  charge(
    nodes: readonly UINode[],
    turnBytes?: (turn: UITurn) => number,
    beforeIndex = nodes.length,
    maxNodes = nodes.length,
  ): ((node: UINode) => number) | undefined {
    if (!turnBytes) return undefined
    // Each pass pins just its bounded candidates' membership. Byte callbacks may apply events,
    // and inline cards can await a fold before re-cutting. The turn values themselves stay live.
    const members = new Map<string, TurnOwners>()
    const end = Math.min(beforeIndex, nodes.length)
    for (let start = end; start > 0 && end - start < maxNodes; start--) {
      const node = nodes[start - 1]
      if (!node) break
      const owners = this.#readIndex().byNode.get(node.id)
      if (owners) members.set(node.id, owners)
    }
    return chargeForOwners(members, turnBytes)
  }

  select(nodes: readonly UINode[], includeActive = true): UITurn[] {
    if (!includeActive && nodes.length === 0) return []
    const index = this.#readIndex()
    const selected = new Set(includeActive ? index.active : undefined)
    for (const node of nodes) for (const turn of ownersOf(index.byNode.get(node.id))) selected.add(turn)
    return [...selected].sort(byStart).map((turn) => structuredClone(turn))
  }
}
