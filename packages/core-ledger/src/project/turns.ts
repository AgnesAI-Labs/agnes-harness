import type { CostLedger, EventEnvelope, UINode, UITurn, UITurnCall, UITurnUsage } from '@agnes/protocol'
import { callTiming } from './call-timing.js'
import { clipUtf16 } from './clip.js'
import {
  addPublicTextCall,
  createPublicTextSelection,
  selectedPublicTextTiming,
} from './public-text-timing.js'
import { createTraceState, hydrateTraceState, type TraceFoldState, traceFold } from './trace.js'
import { applyUsageAccounting, createUsageAccountingState, usageAccountingView } from './usage-accounting.js'

type TurnEndReason = NonNullable<UITurn['reason']>

const emptyTotals = (): UITurnUsage['totals'] => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
})

const emptyUsage = (): UITurnUsage => ({
  totals: emptyTotals(),
  reasoningComplete: false,
  billingComplete: false,
  calls: [],
})

const statusFor = (reason: TurnEndReason): UITurn['status'] => {
  if (reason === 'completed') return 'completed'
  if (reason === 'aborted' || reason === 'interrupted') return 'cancelled'
  if (reason === 'parked') return 'waiting'
  return 'failed'
}

/**
 * A turn's usage, summed one call at a time: adding a call touches only that call, so a turn with many
 * calls costs the same per call as a short one. `view` reads the sums out in the shape the turn keeps.
 */
class UsageSum {
  private readonly accounting = createUsageAccountingState()
  private readonly selection = createPublicTextSelection()
  private readonly pending = new Set<string>()
  private readonly invocationQueue: { effectId: string; order: number; ordinal: number }[] = []
  private invocationHead = 0
  begin(effectId: string, order: number, ordinal: number): void {
    this.pending.add(effectId)
    this.invocationQueue.push({ effectId, order, ordinal })
  }
  add(call: UITurnCall): void {
    this.pending.delete(call.id)
    applyUsageAccounting(this.accounting, call.seq, 'main', { ...call, effectId: call.id })
    if (!call.adjustment && call.purpose !== 'title' && call.purpose !== 'subagent')
      addPublicTextCall(this.selection, {
        order: call.invocationSeq ?? 0,
        ordinal: call.callOrdinal ?? null,
        ...(call.invocationSeq === undefined
          ? { timing: { publicText: 'unknown' as const } }
          : call.timing
            ? { timing: call.timing }
            : {}),
      })
  }
  view(calls: UITurnCall[]): UITurnUsage {
    while (
      this.invocationHead < this.invocationQueue.length &&
      !this.pending.has(this.invocationQueue[this.invocationHead]?.effectId ?? '')
    )
      this.invocationHead++
    // Reclaim a consumed prefix only after it pays for copying the remaining suffix.
    if (this.invocationHead > 0 && this.invocationHead * 2 >= this.invocationQueue.length) {
      this.invocationQueue.splice(0, this.invocationHead)
      this.invocationHead = 0
    }
    const selection = { ...this.selection }
    const firstPending = this.invocationQueue[this.invocationHead]
    if (firstPending) addPublicTextCall(selection, firstPending)
    return {
      ...usageAccountingView(this.accounting),
      calls,
      publicTextTiming: selectedPublicTextTiming(selection),
    }
  }
}

const callFrom = (event: EventEnvelope, row: CostLedger): UITurnCall => ({
  id: row.effectId,
  seq: event.seq,
  purpose: row.purpose,
  model: row.model,
  creditSource: row.creditSource,
  ...(row.creditObservation ? { creditObservation: row.creditObservation } : {}),
  ...(row.tokenObservation ? { tokenObservation: structuredClone(row.tokenObservation) } : {}),
  ...(row.callOrdinal !== undefined ? { callOrdinal: row.callOrdinal } : {}),
  ...(row.invocationSeq !== undefined ? { invocationSeq: row.invocationSeq } : {}),
  ...(!row.adjustment ? { tokens: structuredClone(row.tokens) } : {}),
  ...(row.credits !== undefined ? { credits: row.credits } : {}),
  ...(row.billing ? { billing: structuredClone(row.billing) } : {}),
  ...(row.interrupted !== undefined ? { interrupted: row.interrupted } : {}),
  ...(row.timing ? { timing: callTiming(row.timing) } : {}),
  ...(row.adjustment ? { adjustment: structuredClone(row.adjustment) } : {}),
})

/** Stable turn ownership and billing derived only from committed ledger rows. */
export class TurnProjection {
  private readonly values: UITurn[] = []
  private readonly byId = new Map<string, UITurn>()
  private readonly physicalTurns = new Map<number, string>()
  private readonly effectTurns = new Map<string, string>()
  private readonly effectSequences = new Map<string, number>()
  private readonly effectOrdinals = new Map<string, number>()
  private readonly invocationCounts = new Map<string, number>()
  private readonly costTurns = new Map<number, string>()
  private readonly requestModels = new Map<number, string>()
  private readonly assistantRows = new Map<number, { id: string; model?: string }>()
  private pendingNodes: string[] = []
  private current: string | undefined
  private readonly traces = new Map<string, TraceFoldState>()
  private readonly traceFailed = new Set<string>()
  // Per turn: the running usage sum and the effect ids already counted, built from the turn's calls
  // the first time they are needed (a turn restored from a checkpoint arrives with calls already).
  private readonly usageSums = new Map<string, { sum: UsageSum; counted: Set<string> }>()

  get turns(): readonly UITurn[] {
    return this.values
  }

  apply(event: EventEnvelope): { changed: Set<string>; owner?: string } {
    const changed = new Set<string>()
    let owner = this.current
    const data = event.data as Record<string, unknown> | null
    switch (event.type) {
      case 'session/start': {
        if (data?.parent) {
          for (const turn of this.values) {
            if (turn.inherited) continue
            turn.inherited = true
            changed.add(turn.id)
          }
        }
        break
      }
      case 'turn/start': {
        const number = Number(data?.turn)
        const continued = (data?.continues as { turn?: unknown } | undefined)?.turn
        const continuedId =
          data?.trigger === 'approval-resume' && typeof continued === 'number'
            ? this.physicalTurns.get(continued)
            : undefined
        if (continuedId) {
          const turn = this.byId.get(continuedId)
          if (!turn) throw new TypeError(`missing continued UI turn ${continued}`)
          this.physicalTurns.set(number, continuedId)
          turn.status = 'running'
          turn.forkable = false
          delete turn.endSeq
          delete turn.endedAt
          delete turn.durationMs
          delete turn.reason
          delete turn.error
          this.current = continuedId
          owner = continuedId
          changed.add(continuedId)
          break
        }
        const id = `turn:${number}`
        if (this.byId.has(id)) throw new TypeError(`duplicate UI turn ${number}`)
        const turn: UITurn = {
          id,
          turn: number,
          startSeq: event.seq,
          startedAt: event.ts,
          status: 'running',
          nodeIds: [...this.pendingNodes],
          usage: emptyUsage(),
          inherited: false,
          forkable: false,
        }
        this.pendingNodes = []
        this.values.push(turn)
        this.byId.set(id, turn)
        this.physicalTurns.set(number, id)
        this.current = id
        owner = id
        changed.add(id)
        break
      }
      case 'turn/end': {
        const turn = this.current ? this.byId.get(this.current) : undefined
        if (!turn) break
        const reason = data?.reason as TurnEndReason
        turn.endSeq = event.seq
        turn.endedAt = event.ts
        const start = Date.parse(turn.startedAt)
        const end = Date.parse(event.ts)
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) turn.durationMs = end - start
        turn.reason = reason
        turn.status = statusFor(reason)
        const error = data?.error as { code?: unknown; message?: unknown } | undefined
        if (typeof error?.code === 'string' && typeof error.message === 'string')
          turn.error = { code: clipUtf16(error.code, 64), message: clipUtf16(error.message, 4096) }
        else delete turn.error
        turn.forkable = reason === 'completed'
        const finalSeq = data?.lastAssistantSeq
        const final = typeof finalSeq === 'number' ? this.assistantRows.get(finalSeq) : undefined
        if (final) {
          turn.finalAssistantId = final.id
          if (final.model) turn.finalModel = final.model
        }
        owner = turn.id
        changed.add(turn.id)
        this.current = undefined
        break
      }
      case 'effect/intent': {
        const effectId = data?.effectId
        if (typeof effectId === 'string' && this.current) {
          this.effectTurns.set(effectId, this.current)
          this.effectSequences.set(effectId, event.seq)
          if (['inference', 'side-call', 'compaction', 'media'].includes(String(data?.kind))) {
            const ordinal = this.invocationCounts.get(this.current) ?? 0
            this.effectOrdinals.set(effectId, ordinal)
            this.invocationCounts.set(this.current, ordinal + 1)
            const turn = this.byId.get(this.current)
            if (turn) {
              const usage = this.usageOf(turn)
              usage.sum.begin(effectId, event.seq, ordinal)
              turn.usage = usage.sum.view(turn.usage.calls)
              changed.add(turn.id)
            }
          }
        }
        break
      }
      case 'request/header': {
        const model = data?.model
        if (typeof model === 'string') this.requestModels.set(event.seq, model)
        break
      }
      case 'cost/ledger': {
        const row = event.data as CostLedger
        const target = row.adjustment
          ? this.costTurns.get(row.adjustment.of)
          : row.purpose === 'title'
            ? this.physicalTurns.get(row.sourceTurn ?? -1)
            : (this.effectTurns.get(row.effectId) ?? this.current)
        const turn = target ? this.byId.get(target) : undefined
        if (!turn) break
        const usage = this.usageOf(turn)
        if (usage.counted.has(row.effectId)) break
        const call = callFrom(event, row)
        const invocationSeq = row.invocationSeq ?? this.effectSequences.get(row.effectId)
        if (invocationSeq !== undefined) call.invocationSeq = invocationSeq
        const ordinal = row.callOrdinal ?? this.effectOrdinals.get(row.effectId)
        if (ordinal !== undefined) call.callOrdinal = ordinal
        turn.usage.calls.push(call)
        usage.counted.add(call.id)
        usage.sum.add(call)
        turn.usage = usage.sum.view(turn.usage.calls)
        if (!row.adjustment && row.purpose === 'inference' && turn.finalModel !== row.model)
          turn.finalModel = row.model
        this.costTurns.set(event.seq, turn.id)
        owner = turn.id
        changed.add(turn.id)
        break
      }
      case 'x/core/verifier-recovery': {
        const turn = this.current ? this.byId.get(this.current) : undefined
        if (!turn || event.origin !== 'system' || event.trust !== 'trusted') break
        const handling = data?.handling
        if (handling === 'blocked' || handling === 'unavailable' || handling === 'complete') {
          turn.verification = handling === 'complete' ? 'unverified' : handling
          changed.add(turn.id)
        }
        break
      }
      case 'x/core/tool-argument-recovery': {
        const fact = event.data as {
          name?: string
          toolUseId?: string
          failures?: number
          disabled?: boolean
          presentational?: boolean
          hint?: string
        }
        const turn = this.current ? this.byId.get(this.current) : undefined
        if (
          turn &&
          event.origin === 'system' &&
          event.trust === 'trusted' &&
          !fact.toolUseId &&
          fact.failures &&
          typeof fact.name === 'string' &&
          typeof fact.disabled === 'boolean' &&
          typeof fact.presentational === 'boolean'
        ) {
          turn.argumentRecovery = [
            ...(turn.argumentRecovery ?? []),
            {
              name: fact.name.slice(0, 64),
              seq: event.seq,
              disabled: fact.disabled,
              presentational: fact.presentational,
              hint: (fact.hint ?? '').slice(0, 2000),
            },
          ].slice(-16)
          changed.add(turn.id)
        }
        break
      }
      case 'decision/state': {
        const value = event.data as import('@agnes/protocol').DecisionSnapshot
        const turn = this.current ? this.byId.get(this.current) : undefined
        if (turn && !value.consumption) {
          if (!value.result && !value.invalidation) turn.status = 'waiting'
          else if (turn.status === 'waiting') turn.status = 'running'
          changed.add(turn.id)
        }
        break
      }
    }
    this.applyTrace(event, owner)
    return { changed, ...(owner ? { owner } : {}) }
  }

  private usageOf(turn: UITurn): { sum: UsageSum; counted: Set<string> } {
    let usage = this.usageSums.get(turn.id)
    if (!usage) {
      usage = { sum: new UsageSum(), counted: new Set() }
      for (const call of turn.usage.calls) {
        usage.sum.add(call)
        usage.counted.add(call.id)
      }
      this.usageSums.set(turn.id, usage)
    }
    return usage
  }

  private applyTrace(event: EventEnvelope, owner: string | undefined): void {
    const turnId = owner ?? this.current
    if (!turnId || this.traceFailed.has(turnId)) return
    const turn = this.byId.get(turnId)
    if (!turn) return
    try {
      if (event.type === 'turn/start') {
        let state = this.traces.get(turnId)
        if (!state && turn.trace) {
          delete turn.trace.endSeq
          delete turn.trace.endedAt
          delete turn.trace.durationMs
          turn.trace.status = 'running'
          state = hydrateTraceState(turn.trace, turn.turn)
          this.traces.set(turnId, state)
        }
        if (!state) {
          state = createTraceState(turn.turn, event, turn.id)
          this.traces.set(turnId, state)
          turn.trace = state.root
        } else turn.trace = state.root
        return
      }
      const state = this.traces.get(turnId)
      if (!state || state.failed) return
      traceFold.applyTraceEvent(state, event)
      if (event.type === 'turn/end') {
        turn.trace = traceFold.closeTurnTrace(state, turn.reason, event)
        this.traces.delete(turnId)
      } else turn.trace = state.root
    } catch {
      this.traceFailed.add(turnId)
      this.traces.delete(turnId)
      delete turn.trace
    }
  }

  associate(event: EventEnvelope, nodeIds: Iterable<string>, owner?: string): Set<string> {
    const changed = new Set<string>()
    const ids = [...nodeIds]
    if (event.type === 'user/message' && !owner) {
      for (const id of ids) if (!this.pendingNodes.includes(id)) this.pendingNodes.push(id)
      return changed
    }
    const turn = owner ? this.byId.get(owner) : undefined
    if (turn) {
      for (const id of ids) if (!turn.nodeIds.includes(id)) turn.nodeIds.push(id)
      if (ids.length > 0) changed.add(turn.id)
    }
    if (event.type === 'assistant/message') {
      const message = event.data as { requestSeq?: number }
      const id = ids[0]
      if (id) {
        const model =
          message.requestSeq === undefined ? undefined : this.requestModels.get(message.requestSeq)
        this.assistantRows.set(event.seq, { id, ...(model ? { model } : {}) })
        const state = turn ? this.traces.get(turn.id) : undefined
        const generation = state?.lastGenerationId ? state.spans.get(state.lastGenerationId) : undefined
        if (turn && generation && !generation.nodeIds?.includes(id)) {
          generation.nodeIds = [...(generation.nodeIds ?? []), id]
          changed.add(turn.id)
        }
      }
    }
    if (event.type === 'tool/call' || event.type === 'tool/result') {
      const toolUseId = (event.data as { toolUseId?: string } | null)?.toolUseId
      const state = turn ? this.traces.get(turn.id) : undefined
      const spanId = toolUseId ? state?.toolToSpan.get(toolUseId) : undefined
      const span = spanId ? state?.spans.get(spanId) : undefined
      const nodeId = ids[0]
      if (span && nodeId && !span.nodeIds?.includes(nodeId)) {
        span.nodeIds = [...(span.nodeIds ?? []), nodeId]
        if (turn) changed.add(turn.id)
      }
    }
    return changed
  }
}

/** The turn a timeline reader files a seq under: the first turn whose seq range holds it. */
export function turnAt(turns: readonly UITurn[], seq: number): string | undefined {
  return turns.find((turn) => seq >= turn.startSeq && (turn.endSeq === undefined || seq <= turn.endSeq))?.id
}

export function turnsForNodes(
  turns: readonly UITurn[],
  nodes: readonly UINode[],
  includeActive = true,
): UITurn[] {
  const ids = new Set(nodes.map((node) => node.id))
  return turns
    .filter(
      (turn) =>
        turn.nodeIds.some((id) => ids.has(id)) ||
        (includeActive && (turn.status === 'running' || turn.status === 'waiting')),
    )
    .map((turn) => structuredClone(turn))
}
