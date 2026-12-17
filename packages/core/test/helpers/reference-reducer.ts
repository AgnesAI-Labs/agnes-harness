// The ledger reducer as it stood before the fold stopped copying every table on every row, kept
// verbatim as the reference the equivalence tests compare the product reducer against. Do not change
// it along with the product code; change it only when the ledger format itself changes, so it keeps
// describing the fold the product must still produce. (Changed once for that reason: the program
// counter left the ledger rows and the fold; once more when background refinement runs began to
// be folded from their Core rows; once more for refinement entries' metadata rows; once more for
// the removal those rows can record; once more for the receipts of saves into the workspace; and
// once more for per-lane security revision and tool-reminder horizons.)

import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import { isRegisterTombstone, registerKey } from '@agnes/core-ledger/log/storage'
import {
  foldEntryMeta,
  foldEntryTombstone,
  REFINEMENT_ENTRY_META_EVENT,
  type RefinementEntryMeta,
  type RefinementEntryTombstone,
} from '@agnes/core-ledger/reduce/refinement-entry-meta'
import {
  foldRefinementRun,
  REFINEMENT_RUN_EVENT,
  type RefinementRunRecord,
} from '@agnes/core-ledger/reduce/refinement-run'
import {
  foldRefinementSave,
  REFINEMENT_SAVE_EVENT,
  type RefinementSaveRecord,
} from '@agnes/core-ledger/reduce/refinement-save'
import type {
  ArtifactJob,
  BudgetState,
  CostLedger,
  EffectIntent,
  HarnessEntry,
  Inbox,
  PlanItems,
} from '@agnes/core-ledger/reduce/shapes'
import type { EffectNode, RegisterCell } from '@agnes/core-ledger/reduce/state'
import { type DecisionSnapshot, isEventType, normalize, type SessionStart } from '@agnes/protocol'

/** The ledger state as the reference folds it: every table a plain, writable Map or Set. */
export type LedgerState = {
  lastSeq: Seq
  session: SessionStart | null
  humanFork: boolean
  registers: {
    decisionStates: Map<string, RegisterCell<DecisionSnapshot>>
    planItems: Map<string, RegisterCell<PlanItems>>
    budgetState: Map<string, RegisterCell<BudgetState>>
    artifactJobs: Map<string, RegisterCell<ArtifactJob>>
    inbox: Map<string, RegisterCell<Inbox>>
    harnessEntries: Map<string, RegisterCell<HarnessEntry>>
  }
  openTurn: Map<string, { turn: number; startSeq: Seq; trigger: string; lastHeaderSeq?: Seq }>
  openStep: Map<string, { turn: number; step: number; startSeq: Seq }>
  // The last turn number seen on the lane, and the last step number opened inside the current turn.
  // Both outlive the open* maps on purpose: the step machine numbers the next turn from lastTurn,
  // and the relation check numbers the next step from lastStep, which openStep can no longer answer
  // once step/end has closed it — reading openStep there numbers every second step back to 1.
  lastTurn: Map<string, number>
  // Successful turn boundaries keyed by their turn/end seq, which replay checks detached effect provenance against.
  completedTurns: Map<number, { lane: string; turn: number; startSeq: number; lastAssistantSeq: number }>
  lastStep: Map<string, number>
  pendingEffects: Map<string, Omit<EffectNode, 'children'>>
  resumedRequests: Set<string>
  pendingReminder: Map<string, number>
  securityRevision: Map<string, number>
  taint: Map<string, boolean>
  toolCalls: Map<string, { seq: Seq; name: string; turn: number; step: number; lane: string }>
  budgetEffects: Set<string>
  creditsUsed: number
  refinementRuns: Map<string, RefinementRunRecord>
  refinementEntryMeta: Map<string, RefinementEntryMeta>
  refinementTombstones: Map<string, RefinementEntryTombstone>
  refinementSaves: Map<string, RefinementSaveRecord>
  // The most recent non-interrupted `cost/ledger` entry's token total, with the seq it landed at,
  // and that same entry's cache-read/input breakdown. `contextTokens` starts counting surface nodes
  // after this seq instead of from the top of the ledger, so a long session's preflight cost stays
  // bounded by what changed since the last request; `cacheRead`/`input` are what the compaction
  // trigger's hysteresis reads to tell whether the cache it is about to discard is currently warm.
  lastLedgerTokens: { seq: Seq; total: number; cacheRead: number; input: number } | null
}

/**
 * Copies the collections a fold writes to. `reduce` promises a new state and an untouched input, so
 * every Map is rebuilt rather than aliased: a caller holding a state from `upto` must not see it
 * change under a later fold, and the relation check simulates a batch on top of live state.
 */
function cloneMaps(s: LedgerState): LedgerState {
  return {
    ...s,
    registers: {
      decisionStates: new Map(s.registers.decisionStates),
      planItems: new Map(s.registers.planItems),
      budgetState: new Map(s.registers.budgetState),
      artifactJobs: new Map(s.registers.artifactJobs),
      inbox: new Map(s.registers.inbox),
      harnessEntries: new Map(s.registers.harnessEntries),
    },
    openTurn: new Map(s.openTurn),
    openStep: new Map(s.openStep),
    lastTurn: new Map(s.lastTurn),
    completedTurns: new Map(s.completedTurns),
    lastStep: new Map(s.lastStep),
    pendingEffects: new Map(s.pendingEffects),
    resumedRequests: new Set(s.resumedRequests),
    budgetEffects: new Set(s.budgetEffects),
    pendingReminder: new Map(s.pendingReminder),
    securityRevision: new Map(s.securityRevision),
    taint: new Map(s.taint),
    toolCalls: new Map(s.toolCalls),
    refinementRuns: new Map(s.refinementRuns),
    refinementEntryMeta: new Map(s.refinementEntryMeta),
    refinementTombstones: new Map(s.refinementTombstones),
    refinementSaves: new Map(s.refinementSaves),
  }
}

/**
 * The five registers the fold materializes, whose payload nothing else checks (the program counter
 * is a register cell written beside the rows, never folded from them); these five reach the fold as an unchecked payload that is
 * then presented under a precise type. The cast below cannot be made sound here — that is a schema's
 * job, and until these five have one, a cell can still read back as a shape it does not have: an
 * `inbox` of `{}` whose `.items` is undefined, a `harness/entry` whose `version` is a string. What
 * is refused here is only the cheap half, a payload that is not even an object, which turns a
 * scalar, a string or an array into a rejection carrying the register, the key and the seq.
 */
const OBJECT_REGISTERS = new Set(['plan.items', 'budget.state', 'artifact/job', 'inbox', 'harness/entry'])

/**
 * Reads the id a lifecycle row is keyed by. These four rows open or close an entry in a map that
 * only the matching row can clear, so a payload that does not name one is refused rather than
 * folded: an intent keyed under `undefined` is a pending effect no `effect/settled` can ever reach,
 * and an ask keyed the same way is an approval that stays pending for the life of the session.
 */
function lifecycleId(data: unknown, field: string, type: string, seq: Seq): string {
  const v = (data as Record<string, unknown> | null)?.[field]
  if (typeof v !== 'string' || v.length === 0)
    throw new CoreError('E_ENVELOPE', `${type} data.${field} must be a non-empty string`, {
      type,
      field,
      seq,
    })
  return v
}

function setRegister<T>(
  map: Map<string, RegisterCell<T>>,
  register: string,
  key: string,
  seq: Seq,
  data: unknown,
): void {
  if (isRegisterTombstone(register, data)) {
    map.delete(key)
    return
  }
  if (OBJECT_REGISTERS.has(register) && (typeof data !== 'object' || Array.isArray(data)))
    throw new CoreError('E_ENVELOPE', `${register} data must be an object`, { register, key, seq })
  map.set(key, { seq, value: data as T })
}

/**
 * The one place ledger state is computed. Pure: the input state is never touched and a fresh one is
 * returned. Rows are normalized to the current shape first, so a fold reads one vocabulary no matter
 * which version wrote the row. An unknown type without `ignorable` stops the rebuild rather than
 * being skipped — a state folded past a row nobody understands is not the session's state.
 */
export function reduce(prev: LedgerState, raw: Event): LedgerState {
  const known = isEventType(raw.type)
  if (!known && raw.ignorable !== true) throw new CoreError('E_UNKNOWN_EVENT', raw.type, { seq: raw.seq })
  // An ignorable row of an unknown type has no migration path to walk, so it skips normalize, which
  // would reject it on the same unknown type.
  const e = known ? normalize(raw) : raw
  const s = cloneMaps(prev)
  s.lastSeq = e.seq
  const lane = e.lane ?? 'main'
  const d = e.data as Record<string, unknown> | null
  if (e.register) {
    const key = registerKey(e)
    const reg = e.register
    switch (reg) {
      case 'decision/state':
        setRegister<DecisionSnapshot>(s.registers.decisionStates, reg, key, e.seq, d)
        break
      case 'plan.items':
        setRegister<PlanItems>(s.registers.planItems, reg, key, e.seq, d)
        break
      case 'budget.state':
        setRegister<BudgetState>(s.registers.budgetState, reg, key, e.seq, d)
        break
      case 'artifact/job':
        setRegister<ArtifactJob>(s.registers.artifactJobs, reg, key, e.seq, d)
        break
      case 'inbox':
        setRegister<Inbox>(s.registers.inbox, reg, key, e.seq, d)
        break
      case 'harness/entry':
        setRegister<HarnessEntry>(s.registers.harnessEntries, reg, key, e.seq, d)
        break
    }
  }
  switch (e.type) {
    case 'session/start': {
      s.completedTurns.clear()
      s.humanFork = false
      const start = d as unknown as SessionStart
      if (start.parent) {
        s.registers.budgetState.clear()
        s.registers.decisionStates.clear()
        s.registers.inbox.clear()
        s.openTurn.clear()
        s.openStep.clear()
        s.lastStep.clear()
        s.pendingEffects.clear()
        s.resumedRequests.clear()
        s.taint.clear()
        s.securityRevision.clear()
        s.pendingReminder.clear()
        s.toolCalls.clear()
        s.refinementRuns.clear()
        s.refinementSaves.clear()
        s.budgetEffects.clear()
        s.creditsUsed = 0
      }
      s.session = start
      break
    }
    case 'turn/start': {
      // A rebuild that meets a second turn/start on an open lane stops: the append path rejects that
      // batch before it is written, so a ledger holding one is not a history this reducer can fold.
      if (s.openTurn.has(lane)) throw new CoreError('E_RELATION', 'turn already open', { seq: e.seq, lane })
      const requestId = (d?.continues as { requestId?: unknown } | undefined)?.requestId
      if (requestId !== undefined) {
        const value =
          typeof requestId === 'string' ? s.registers.decisionStates.get(requestId)?.value : undefined
        if (d?.trigger !== 'approval-resume' || !value || value.request.lane !== lane || value.consumption)
          throw new CoreError('E_RELATION', 'continuation requires a decision on this lane')
        if (value.request.owner === 'core/gate') {
          if (s.resumedRequests.has(requestId as string))
            throw new CoreError('E_RELATION', 'approval decision already consumed')
          s.resumedRequests.add(requestId as string)
        }
      }
      s.openTurn.set(lane, { turn: Number(d?.turn), startSeq: e.seq, trigger: String(d?.trigger) })
      s.lastTurn.set(lane, Number(d?.turn))
      s.taint.set(lane, false)
      break
    }
    case 'turn/end': {
      const source = s.openTurn.get(lane)
      if (
        source &&
        e.origin === 'system' &&
        e.trust === 'trusted' &&
        d?.reason === 'completed' &&
        typeof d.lastAssistantSeq === 'number'
      )
        s.completedTurns.set(e.seq, {
          lane,
          turn: source.turn,
          startSeq: source.startSeq,
          lastAssistantSeq: d.lastAssistantSeq,
        })
      s.openTurn.delete(lane)
      s.openStep.delete(lane)
      s.lastStep.delete(lane)
      break
    }
    case 'step/start':
      s.openStep.set(lane, { turn: Number(d?.turn), step: Number(d?.step), startSeq: e.seq })
      s.lastStep.set(lane, Number(d?.step))
      break
    case 'step/end':
      s.openStep.delete(lane)
      break
    case 'request/header': {
      const turn = s.openTurn.get(lane)
      if (turn) s.openTurn.set(lane, { ...turn, lastHeaderSeq: e.seq })
      break
    }
    case 'request/sent': {
      const sources = e.sourceEventSeqs ?? []
      const [headerSeq, intentSeq] = sources
      const turn = s.openTurn.get(lane)
      const invalidBinding =
        sources.length !== 2 ||
        headerSeq === undefined ||
        intentSeq === undefined ||
        !(headerSeq < intentSeq && intentSeq < e.seq) ||
        turn?.lastHeaderSeq !== headerSeq ||
        !s.openStep.has(lane)
      if (invalidBinding) break
      const pending = [...s.pendingEffects.values()].find(
        (effect) => effect.intentSeq === intentSeq && effect.kind === 'inference' && effect.lane === lane,
      )
      if (!pending || pending.receiptSeq !== undefined) break
      s.pendingEffects.set(pending.effectId, { ...pending, receiptSeq: e.seq })
      break
    }
    case 'assistant/output': {
      const effectId = typeof d?.effectId === 'string' ? d.effectId : undefined
      const pending = effectId === undefined ? undefined : s.pendingEffects.get(effectId)
      if (pending?.kind !== 'inference' || pending.lane !== lane) break
      const first = pending.firstOutputSeq === undefined
      const cut = d?.state === 'interrupted' && pending.interruptedSeq === undefined
      if (first || cut)
        s.pendingEffects.set(pending.effectId, {
          ...pending,
          ...(first ? { firstOutputSeq: e.seq } : {}),
          ...(cut ? { interruptedSeq: e.seq } : {}),
        })
      break
    }
    case 'assistant/message': {
      const pending = [...s.pendingEffects.values()].find(
        (effect) =>
          effect.kind === 'inference' && effect.lane === lane && effect.firstOutputSeq === undefined,
      )
      if (pending) s.pendingEffects.set(pending.effectId, { ...pending, firstOutputSeq: e.seq })
      break
    }
    case 'effect/intent': {
      const effectId = lifecycleId(d, 'effectId', e.type, e.seq)
      const i = d as unknown as EffectIntent
      s.pendingEffects.set(effectId, {
        effectId,
        lane,
        ...(i.parentEffectId === undefined ? {} : { parentEffectId: i.parentEffectId }),
        kind: i.kind,
        ...(i.tool === undefined ? {} : { tool: i.tool }),
        replay: i.replay,
        intentSeq: e.seq,
        ...(i.argsSeq === undefined ? {} : { argsSeq: i.argsSeq }),
        ...(i.slot === undefined ? {} : { slot: i.slot }),
      })
      break
    }
    case 'effect/settled':
      s.pendingEffects.delete(lifecycleId(d, 'effectId', e.type, e.seq))
      break
    case REFINEMENT_RUN_EVENT: {
      const run = foldRefinementRun(s.refinementRuns.get(String(d?.runId)), e)
      if (run) s.refinementRuns.set(run.runId, run)
      break
    }
    case REFINEMENT_ENTRY_META_EVENT: {
      const key = `${String(d?.kind ?? '')}\u0000${String(d?.id ?? '')}`
      const meta = foldEntryMeta(s.registers.harnessEntries.get(key), e)
      if (meta) s.refinementEntryMeta.set(key, meta)
      const tombstone = foldEntryTombstone(s.registers.harnessEntries.get(key), e)
      if (tombstone) s.refinementTombstones.set(key, tombstone)
      break
    }
    case REFINEMENT_SAVE_EVENT: {
      const saved = foldRefinementSave(e)
      if (saved) s.refinementSaves.set(saved.receiptId, saved)
      break
    }
    case 'tool/call': {
      const step = s.openStep.get(lane)
      const turn = s.openTurn.get(lane)
      s.toolCalls.set(String(d?.toolUseId), {
        seq: e.seq,
        name: String(d?.name),
        turn: turn?.turn ?? 0,
        step: step?.step ?? 0,
        lane,
      })
      break
    }
    case 'cost/ledger': {
      const c = d as unknown as CostLedger
      const inherited = s.session?.parent !== undefined && e.seq <= s.session.parent.boundarySeq
      if (!inherited && lane !== 'refinement' && !s.budgetEffects.has(c.effectId)) {
        s.budgetEffects.add(c.effectId)
        if (!c.adjustment || !s.session?.parent || c.adjustment.of > s.session.parent.boundarySeq)
          s.creditsUsed += c.adjustment?.delta ?? c.credits ?? 0
      }
      if (
        c.purpose !== 'title' &&
        c.purpose !== 'approval-guardian' &&
        c.purpose !== 'media' &&
        c.purpose !== 'side-call' &&
        !c.interrupted &&
        !c.adjustment
      )
        s.lastLedgerTokens = {
          seq: e.seq,
          total: c.tokens.input + c.tokens.output + c.tokens.cacheRead + c.tokens.cacheWrite,
          cacheRead: c.tokens.cacheRead,
          input: c.tokens.input,
        }
      break
    }
    case 'subagent/cost':
      break
  }
  if (e.origin === 'system' && e.trust === 'trusted') {
    if (e.type === 'x/core/human-fork') s.humanFork = true
    if (e.type === 'x/core/tool-reminder') s.pendingReminder.set(lane, e.seq)
    if (
      e.type === 'x/core/reminder-delivered' &&
      (s.pendingReminder.get(lane) ?? Infinity) <= (typeof d?.through === 'number' ? d.through : e.seq)
    )
      s.pendingReminder.delete(lane)
  }
  if (
    e.type === 'turn/start' ||
    (s.openTurn.has(lane) &&
      ((e.type === 'tool/result' && e.trust === 'untrusted') ||
        (e.type === 'user/message' &&
          ['prompt', 'steer', 'follow_up'].includes(String(d?.kind ?? 'prompt'))) ||
        (e.origin === 'system' &&
          e.trust === 'trusted' &&
          ['x/core/tool-reminder', 'x/core/reminder-delivered'].includes(e.type))))
  )
    s.securityRevision.set(lane, e.seq)
  // Taint is a property of the turn in progress, so a row arriving outside one taints nothing, and
  // turn/start above clears it for the turn it opens.
  if (
    (e.type === 'user/message' || e.type === 'tool/result') &&
    e.trust === 'untrusted' &&
    s.openTurn.has(lane)
  )
    s.taint.set(lane, true)
  return s
}

export function foldEvents(events: Iterable<Event>, upto?: Seq): LedgerState {
  let s = initialState()
  for (const e of events) {
    if (upto !== undefined && e.seq > upto) break
    s = reduce(s, e)
  }
  return s
}

/** The empty state the reference folds from: plain Maps and Sets throughout. */
export function initialState(): LedgerState {
  return {
    lastSeq: 0,
    session: null,
    humanFork: false,
    registers: {
      decisionStates: new Map(),
      planItems: new Map(),
      budgetState: new Map(),
      artifactJobs: new Map(),
      inbox: new Map(),
      harnessEntries: new Map(),
    },
    openTurn: new Map(),
    openStep: new Map(),
    lastTurn: new Map(),
    completedTurns: new Map(),
    lastStep: new Map(),
    pendingEffects: new Map(),
    resumedRequests: new Set(),
    securityRevision: new Map(),
    pendingReminder: new Map(),
    taint: new Map(),
    toolCalls: new Map(),
    budgetEffects: new Set(),
    creditsUsed: 0,
    refinementRuns: new Map(),
    refinementEntryMeta: new Map(),
    refinementTombstones: new Map(),
    refinementSaves: new Map(),
    lastLedgerTokens: null,
  }
}
