import type { Seq } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RequestMessage } from './mint.js'

/** The user line placed between a summary and an assistant message that directly follows it. */
export const SUMMARY_BRIDGE_TEXT =
  '[harness] Earlier context was compacted into the summary above; the current turn continues.'

const isBridged = (surface: readonly SurfaceNode[], index: number) =>
  surface[index]?.kind === 'summary' && surface[index + 1]?.kind === 'assistant'

/** The summaries of a surface that the line above follows in a request. */
export const bridgedSummaries = (surface: readonly SurfaceNode[]): Seq[] =>
  surface.filter((_, index) => isBridged(surface, index)).map((node) => node.seq)

export type ToolCallOrderEntry = {
  readonly assistantSeq: Seq
  readonly toolUseId: string
  readonly ordinal: number
}

/**
 * Mint surface nodes as provider messages, with two reorders: an assistant that asked for tools
 * keeps its results immediately after it, and those results follow the order of its calls.
 *
 * A concurrent batch writes each result when its call finishes, so the ledger holds them in
 * completion order. The model reads them back against the calls it made, in the order it made them.
 *
 * A steer or a runtime note is a real surface row and may land between the call and its results.
 * Pairing already treats that row as inside the pair. OpenAI-style providers do not: a user
 * message between `tool_calls` and the tool result is rejected. The ledger order stays; only the
 * minted request closes the pair and then emits the notes. A span with no result, or no note
 * inside it, is left in surface order so an already-valid prefix does not move.
 */
export function closeToolResultMessages(
  surface: readonly SurfaceNode[],
  render: (node: SurfaceNode) => RequestMessage,
  toolCalls?: Iterable<ToolCallOrderEntry>,
): RequestMessage[] {
  const owners = new Map<Seq, Map<string, number>>()
  for (const call of toolCalls ?? []) {
    const calls = owners.get(call.assistantSeq) ?? new Map<string, number>()
    calls.set(call.toolUseId, call.ordinal)
    owners.set(call.assistantSeq, calls)
  }
  const messages: RequestMessage[] = []
  for (let k = 0; k < surface.length; k++) {
    const node = surface[k]
    if (node === undefined) continue
    if (isBridged(surface, k)) {
      messages.push(render(node), {
        role: 'user',
        seq: 0,
        content: [{ type: 'text', text: SUMMARY_BRIDGE_TEXT }],
      })
      continue
    }
    if (node.kind !== 'assistant' || !owners.has(node.seq)) {
      messages.push(render(node))
      continue
    }
    const results: SurfaceNode[] = []
    const between: SurfaceNode[] = []
    let end = k + 1
    while (end < surface.length) {
      const next = surface[end]
      if (next === undefined || next.kind === 'assistant' || next.kind === 'summary') break
      if (next.kind === 'tool_result') results.push(next)
      else between.push(next)
      end++
    }
    messages.push(render(node))
    if (results.length === 0) continue
    const calls = owners.get(node.seq)
    const ordinal = (n: SurfaceNode) =>
      calls?.get(String((n.event.data as { toolUseId?: unknown } | null)?.toolUseId)) ??
      Number.MAX_SAFE_INTEGER
    const ordered = results.toSorted((a, b) => ordinal(a) - ordinal(b))
    if (between.length === 0 && ordered.every((result, i) => result === results[i])) continue
    for (const result of ordered) messages.push(render(result))
    for (const note of between) messages.push(render(note))
    k = end - 1
  }
  return messages
}
