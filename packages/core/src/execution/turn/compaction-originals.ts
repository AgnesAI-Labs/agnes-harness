import { CoreError } from '@agnes/core-common/types'
import { isNestedCall, type SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ContextHistory } from '../../request/context-history.js'

/** Index direct replacement edges while folding the authorized history. Each masked node
 * leaves the linked surface exactly once, even when later generations mask its replacement. */
export function indexOriginals(history: ContextHistory) {
  const nodes = new Map<number, SurfaceNode>()
  const children = new Map<number, readonly number[]>()
  const next = new Map<number, number | undefined>()
  const previous = new Map<number, number | undefined>()
  const nested = new Set<string>()
  let tail: number | undefined
  for (const { event } of history.rows.values()) {
    const { seq, type } = event
    const data = event.data as { parent?: unknown; delegation?: { kind: string }; toolUseId?: string }
    if (type === 'session/start' && data.parent && data.delegation?.kind === 'spawn') {
      previous.clear()
      next.clear()
      tail = undefined
    }
    if (type === 'tool/call' && data.toolUseId && isNestedCall(data)) nested.add(data.toolUseId)
    if (type === 'tool/result' && data.toolUseId && nested.has(data.toolUseId)) continue
    const kind =
      type === 'user/message'
        ? 'user'
        : type === 'assistant/message'
          ? 'assistant'
          : type === 'tool/result'
            ? 'tool_result'
            : undefined
    if (!kind) continue
    let left = tail
    let right: number | undefined
    const op = event.surfaceOp
    if (typeof op === 'object') {
      const edge = event.sourceEventSeqs
      if (!edge?.length || edge[0] !== op.start || edge.at(-1) !== op.end)
        throw new CoreError('E_ENVELOPE', 'unmappable replacement boundaries')
      left = previous.get(op.start)
      right = op.start
      for (const child of edge) {
        if (right !== child || !next.has(child))
          throw new CoreError('E_ENVELOPE', 'unmappable replacement sequence')
        right = next.get(child)
        previous.delete(child)
        next.delete(child)
      }
      children.set(seq, edge)
    } else nodes.set(seq, { seq, event, kind, pinned: false })
    if (left !== undefined) next.set(left, seq)
    if (right !== undefined) previous.set(right, seq)
    else tail = seq
    previous.set(seq, left)
    next.set(seq, right)
  }
  return { nodes, children }
}
