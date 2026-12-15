import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { CompactionInput } from '@agnes/extension-api'
import type { SessionImpl } from '../../step/session.js'
import { type BeforeCompactPayload, hookSurface, nodeTokens } from './compaction-summary.js'

export async function engineInput(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
  argsTokens: ReadonlyMap<number, number>,
  payload: BeforeCompactPayload,
  system: string,
  budget: CompactionInput['budget'],
): Promise<CompactionInput> {
  const starts = await scanAll((query) => s.d.log.scan(query), {
    type: 'turn/start',
    lane: s.lane,
    toSeq: s.lastSeq,
  })
  const userSeqs = new Set(surface.filter((n) => n.kind === 'user').map((n) => n.seq))
  const boundaries = starts.map((event) => ({
    seq: userSeqs.has(event.seq - 1) ? event.seq - 1 : event.seq,
    turn: (event.data as { turn: number }).turn,
  }))
  const turnAt = (seq: number) => {
    let lo = 0,
      hi = boundaries.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (boundaries[mid]!.seq <= seq) lo = mid + 1
      else hi = mid
    }
    return boundaries[lo - 1]?.turn ?? 0
  }
  return {
    conversation: surface.map((node) => ({
      seq: node.seq,
      kind: node.kind,
      turn: node.kind === 'summary' ? 0 : turnAt(node.seq),
      pinned: node.pinned,
      tokensEstimate: nodeTokens(node, argsTokens),
      data: structuredClone(node.event.data),
    })),
    system,
    budget,
    beforeCompact: payload,
  }
}

export function plannerPayload(
  surface: readonly SurfaceNode[],
  argsTokens: ReadonlyMap<number, number>,
  budget: Omit<BeforeCompactPayload, 'getSurface'>,
) {
  return { ...budget, getSurface: () => hookSurface(surface, argsTokens), toolCalls: [] }
}
