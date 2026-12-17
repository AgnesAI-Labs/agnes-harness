import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { CompactionInput, CompactionModelPort } from '@agnes/extension-api'
import type { SessionImpl } from '../../step/session.js'
import { rangePlan } from './compaction-commit.js'
import {
  type BeforeCompactPayload,
  hookSurface,
  nodeTokens,
  type Prefix,
  type SummarySegment,
  summarizeWithRetry,
  summaryRange,
  type ToolCallForSummary,
} from './compaction-summary.js'
import { summaryInputTokens, summaryRequest } from './compaction-summary-request.js'
import { archivedFile } from './file-read-excerpt.js'
import { contextWindowFor } from './gate.js'
import { resolveModel } from './inference.js'
import { type Issued, issueStructured, type Planning, rangeLanguage } from './structured-compaction.js'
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
            if (first < 0 || last < first) return undefined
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

/** Model access for independent engines shares safe derivation, tree budget and durable spend. */
export function engineModel(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
  calls: readonly ToolCallForSummary[],
  prefix: Prefix,
  signal: AbortSignal,
  planning?: Planning,
  remember?: (issued: Issued) => void,
): CompactionModelPort {
  return {
    async summarize(request, requestSignal) {
      const callSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal
      callSignal.throwIfAborted()
      const plan = {
        ...rangePlan(request.range, surface),
        prompts: { system: request.system, history: request.instruction },
        maxTokens: request.maxTokens,
      }
      const replace = summaryRange(plan, surface)
      const target = resolveModel(s, 'compaction')
      const record = s.d.provider
        .models()
        .find((record) => record.route === target.route && record.id === target.model)
      if (record?.maxTokens && record.maxTokens > 0)
        plan.maxTokens = Math.min(plan.maxTokens, record.maxTokens)
      const selectedCalls = calls.filter((call) => replace.seqs.includes(call.assistantSeq))
      const segment: SummarySegment = { nodes: replace.nodes, instruction: request.instruction, wide: false }
      if (planning) {
        const issued = await issueStructured(s, planning, { replace, plan })
        segment.issued = issued
        segment.paid = { logicalId: issued.plan.ticket.logicalId, segment: 0 }
      }
      const prepared = await summaryRequest(s, plan, segment, selectedCalls, target, prefix)
      const { wire } = prepared
      if (planning) segment.frozen = prepared
      if (
        !planning &&
        summaryInputTokens(wire) + plan.maxTokens >
          contextWindowFor(s, target.route, target.model, 'compaction')
      )
        throw new CoreError('E_ENVELOPE', 'engine summary request exceeds the compaction model window')
      const effect = s.effects.start({ kind: 'compaction', replay: 'never', slot: 'compaction' })
      const current = s.op() as OpStateObj
      if (current.phase.kind !== 'compaction')
        throw new CoreError('E_RELATION', 'engine model call outside compaction')
      await s.transition(
        [effect.intent],
        withPhase(current, {
          ...current.phase,
          effectIds: [...(current.phase.effectIds ?? []), effect.effectId],
        }),
      )
      let settled = false
      try {
        const result = await summarizeWithRetry(s, plan, segment, selectedCalls, target, prefix, callSignal)
        if (segment.issued) remember?.(segment.issued)
        const recorded = !s.turn?.ledgerFailed
        await s.d.log.append([effect.settle(callSignal.aborted ? 'aborted' : result.failed ? 'error' : 'ok')])
        settled = true
        callSignal.throwIfAborted()
        if (!recorded) throw new CoreError('E_ENVELOPE', 'engine summary usage could not be recorded')
        if (result.reservationRefused) {
          if (!result.ended && s.op()) await s.endTurn('budget')
          throw new CoreError('E_BUDGET', 'engine summary budget refused', {
            ended: result.ended ?? 'budget',
          })
        }
        if (result.failed) throw new CoreError('E_ENVELOPE', result.cause ?? 'engine summary request failed')
        return result.text
      } finally {
        if (!settled) await s.d.log.append([effect.settle(callSignal.aborted ? 'aborted' : 'error')])
      }
    },
  }
}
