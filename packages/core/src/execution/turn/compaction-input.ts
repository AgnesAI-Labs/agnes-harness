import { CoreError } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { CompactionInput } from '@agnes/extension-api'
import type { SessionImpl } from '../../step/session.js'
import { type BeforeCompactPayload, hookSurface, nodeTokens } from './compaction-summary.js'
import { archivedFile } from './file-read-excerpt.js'
import { type Planning, rangeLanguage } from './structured-compaction.js'
import { disposableReceipt } from './summary-fidelity.js'

function planningNodeData(node: SurfaceNode, planning?: Planning) {
  const data = structuredClone(node.event.data)
  if (!planning || node.kind !== 'tool_result' || !data || typeof data !== 'object' || Array.isArray(data))
    return data
  const record = planning.retained.get(node.seq)
  // A tool-supplied field is never authority for a cheap cut.
  delete data.resultPolicy
  if (disposableReceipt(record)) data.resultPolicy = { volatility: 'transient', rereadCost: 'cheap' }
  else if (archivedFile(planning, node.seq))
    data.resultPolicy = { volatility: 'volatile', rereadCost: 'cheap' }
  return data
}

export async function engineInput(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
  argsTokens: ReadonlyMap<number, number>,
  payload: BeforeCompactPayload,
  system: string,
  budget: CompactionInput['budget'],
  planning?: Planning,
): Promise<CompactionInput> {
  const starts = await scanAll((query) => s.d.log.scan(query), {
    type: 'turn/start',
    lane: s.lane,
    toSeq: planning?.stamps.baseUpto ?? s.lastSeq,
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
    ...(s.d.log.contextIdentity ? { contextPipeline: s.d.log.contextIdentity.metadata.contextPipeline } : {}),
    conversation: surface.map((node, index) => ({
      seq: node.seq,
      kind: node.kind,
      turn:
        node.kind === 'summary'
          ? 0
          : planning && index >= planning.active && planning.active >= 0
            ? s.op()!.meta.turn
            : turnAt(node.seq),
      pinned: node.pinned,
      tokensEstimate: nodeTokens(node, argsTokens),
      data: planningNodeData(node, planning),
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
  planning?: Planning,
) {
  return {
    ...budget,
    getSurface: () =>
      hookSurface(surface, argsTokens).map((n, i) =>
        planning && i >= planning.active ? { ...n, pinned: true } : n,
      ),
    toolCalls: [],
    ...(planning
      ? {
          summaryLanguageFor: (range: readonly [number, number]) => {
            const first = surface.findIndex((n) => n.seq === range[0])
            const last = surface.findIndex((n) => n.seq === range[1])
            try {
              return rangeLanguage(
                planning,
                surface.slice(first, last + 1).map((n) => n.seq),
                budget.customInstructions,
              )
            } catch (error) {
              if (error instanceof CoreError && (error.code === 'E_ENVELOPE' || error.code === 'E_BUDGET'))
                return undefined
              throw error
            }
          },
        }
      : {}),
  }
}
