import type { SourceBlock } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import { isNestedCall, type SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ContextHistory } from '../../request/context-history.js'
import { originalBlockBytes } from '../../request/structured-history.js'
import type { Planning } from './structured-compaction.js'
import { independentProse, independentSentence, sourceParts, sourceSpans } from './summary-fidelity.js'

const hash = (obj: unknown) => sha256Hex(canonicalJson(obj))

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

export function sources(p: Planning, seqs: readonly number[]) {
  const blocks: SourceBlock[] = []
  const seen = new Set<string>()
  const roots: string[] = []
  const expanded = new Set<number>()
  const originals = new Map<number, SurfaceNode[]>()
  const authorized = new Map(p.history.deps.map((dep) => [canonicalJson(dep.origin), dep.requiredSeq]))
  const add = (b: Omit<SourceBlock, 'id'>) => {
    const key = canonicalJson([b.origin, b.block, b.bytes])
    if (seen.has(key)) return
    seen.add(key)
    const block = { ...b, id: blocks.length + 1 }
    blocks.push(block)
  }
  p.originalsIndex ??= indexOriginals(p.history)
  const index = p.originalsIndex
  const visit = (seq: number, pending: number[], leaves: SurfaceNode[]) => {
    if (expanded.has(seq)) return
    expanded.add(seq)
    const row = p.history.rows.get(seq)
    const physical = p.physical.physicalEvent(seq)
    if (!row || !physical || canonicalJson(row.origin) !== canonicalJson(physical.origin))
      throw new CoreError('E_ENVELOPE', 'missing physical context source')
    const { event, origin } = row
    const deps = p.physical.eventDependencies(origin)
    if (!deps || deps.some((dep) => (authorized.get(canonicalJson(dep.origin)) ?? -1) < dep.requiredSeq))
      throw new CoreError('E_ENVELOPE', 'expanded original exceeds the authorized history')
    roots.push(hash([origin, physical.digest, p.callHashes.get(seq) ?? []]))
    if (typeof event.surfaceOp === 'object') {
      const earlier = p.history.summaries.get(seq)?.summary
      if (row.structured && !earlier) throw new CoreError('E_ENVELOPE', 'missing structured companion')
      if (earlier) roots.push(hash(earlier))
      const children = index.children.get(seq)
      if (!children) throw new CoreError('E_ENVELOPE', 'missing replacement edge')
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!)
      return
    }
    const node = index.nodes.get(seq)
    if (!node) throw new CoreError('E_ENVELOPE', 'missing original surface node')
    leaves.push(node)
    const content = (event.data as { content?: { type: string; text: string }[] }).content ?? []
    for (const [block, value] of content.entries()) {
      if (value.type !== 'text' || !value.text) continue
      const role =
        event.type === 'user/message' ? 'user' : event.type === 'tool/result' ? 'tool' : 'assistant'
      let offset = 0
      const bytes = originalBlockBytes(value)
      for (const { text, purpose } of sourceParts(event, block, value.text)) {
        for (const span of sourceSpans(text, bytes.subarray(offset), purpose)) {
          add({
            origin,
            role,
            trust: event.trust,
            purpose,
            objectDigest: physical.digest,
            block,
            ...span,
            bytes: [offset + span.bytes[0], offset + span.bytes[1]],
            deps: p.history.deps,
          })
        }
        offset += Buffer.byteLength(text)
      }
    }
  }
  for (const seq of seqs) {
    const pending = [seq]
    const leaves: SurfaceNode[] = []
    while (pending.length) visit(pending.pop()!, pending, leaves)
    if (index.children.has(seq)) originals.set(seq, leaves)
  }
  return { blocks, sourceHash: hash(roots), expanded, originals }
}

// Keep compact prose addressable as a whole when sentence metadata would
// crowd out entire turns. A declaration and its correction must keep their
// separate identities. Never join turns, physical blocks or trust regions.
export function dialogueBlocks(history: ContextHistory, blocks: SourceBlock[]) {
  const result: SourceBlock[] = []
  const add = (b: SourceBlock) => result.push({ ...b, id: result.length + 1 })
  for (let i = 0; i < blocks.length; ) {
    const first = blocks[i]!
    let end = i + 1
    // A constraint or correction keeps its own identity without preventing
    // the independent prose on either side from sharing a citation.
    let paragraph = first.purpose === 'owner-task' && independentSentence(history, first)
    // A line break closes this group. Joining past it would disqualify
    // every otherwise compact line of a multi-line list.
    while (paragraph && !paragraph.endsWith('\n') && end < blocks.length) {
      const next = blocks[end]!
      if (
        next.purpose !== first.purpose ||
        next.origin !== first.origin ||
        next.block !== first.block ||
        next.bytes[0] !== blocks[end - 1]!.bytes[1]
      )
        break
      const piece = independentSentence(history, next)
      if (!piece) break
      paragraph += piece
      end++
    }
    const bytes = [first.bytes[0], blocks[end - 1]!.bytes[1]] as const
    // A byte limit must not manufacture a break in a long checklist.
    if (paragraph && end > i + 1 && bytes[1] - bytes[0] <= 1024 && independentProse(paragraph)) {
      add({ ...first, bytes, spanSha: sha256Hex(paragraph) })
      i = end
      continue
    }
    while (i < end) add(blocks[i++]!)
  }
  return result
}
