import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import { isEventType, normalize, type SessionStart } from '@agnes/protocol'
import { isRegisterTombstone, registerKey } from '../log/storage.js'
import { addCredits } from '../project/credits-math.js'
import { contextAnchorOf } from './anchor.js'
import { ChunkedMap } from './chunked-map.js'
import { reduceDecision } from './decision.js'
import { foldEntryMeta, foldEntryTombstone, REFINEMENT_ENTRY_META_EVENT } from './refinement-entry-meta.js'
import { foldRefinementRun, REFINEMENT_RUN_EVENT } from './refinement-run.js'
import { foldRefinementSave, REFINEMENT_SAVE_EVENT } from './refinement-save.js'
import type {
  ArtifactJob,
  BudgetState,
  CostLedger,
  EffectIntent,
  HarnessEntry,
  Inbox,
  PlanItems,
} from './shapes.js'
import { initialState, type LedgerState, MAINTENANCE_LANE, type RegisterCell } from './state.js'

type Tables =
  | 'openTurn'
  | 'openStep'
  | 'lastTurn'
  | 'lastStep'
  | 'pendingEffects'
  | 'securityRevision'
  | 'pendingReminder'
  | 'taint'
  | 'refinementRuns'
  | 'refinementEntryMeta'
  | 'refinementTombstones'
  | 'refinementSaves'
type Registers = LedgerState['registers']
type Writable<T> = T extends ReadonlyMap<infer K, infer V> ? Map<K, V> : never

/**
 * The next state, sharing every table with `prev` until the row writes to it. `reduce` promises a new
 * state and an untouched input: a caller holding a state from `upto` must not see it change under a
 * later fold, and the relation check simulates a batch on top of live state. So a table is copied the
 * first time this row writes it, and a table the row does not write is shared, never changed.
 */
function successor(prev: LedgerState) {
  const s: LedgerState = { ...prev, registers: { ...prev.registers } }
  const copied = new Set<string>()
  const table = <K extends Tables>(name: K): Writable<LedgerState[K]> => {
    if (!copied.has(name)) {
      copied.add(name)
      ;(s as Record<K, unknown>)[name] = new Map(prev[name] as ReadonlyMap<unknown, unknown>)
    }
    return s[name] as Writable<LedgerState[K]>
  }
  const register = <K extends keyof Registers>(name: K): Writable<Registers[K]> => {
    const key = `registers.${name}`
    if (!copied.has(key)) {
      copied.add(key)
      ;(s.registers as Record<K, unknown>)[name] = new Map(
        prev.registers[name] as ReadonlyMap<unknown, unknown>,
      )
    }
    return s.registers[name] as Writable<Registers[K]>
  }
  const resumed = (): Set<string> => {
    if (!copied.has('resumedRequests')) {
      copied.add('resumedRequests')
      s.resumedRequests = new Set(prev.resumedRequests)
    }
    return s.resumedRequests as Set<string>
  }
  /**
   * Starts a table over for this row and marks it copied, so a later write in the same row lands in
   * the empty table instead of copying the old contents back in.
   */
  const reset = (name: Tables | `registers.${keyof Registers}` | 'resumedRequests'): void => {
    copied.add(name)
    if (name === 'resumedRequests') s.resumedRequests = new Set()
    else if (name.startsWith('registers.'))
      (s.registers as Record<string, unknown>)[name.slice('registers.'.length)] = new Map()
    else (s as Record<string, unknown>)[name] = new Map()
  }
  /** Removes `key` from a table, copying the table only when the key is there to remove. */
  const remove = <K extends Tables>(name: K, key: string): void => {
    if (s[name].has(key)) table(name).delete(key)
  }
  return { s, table, register, resumed, remove, reset }
}

/**
 * The five registers the fold materializes, whose payload nothing else checks. (The program counter
 * is not among them: it is a register cell written beside the rows, never folded from them.) These
 * reach the fold as an unchecked payload that is then presented under a precise type. The cast below cannot be made sound here — that is a schema's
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
  current: ReadonlyMap<string, RegisterCell<T>>,
  writable: () => Map<string, RegisterCell<T>>,
  register: string,
  key: string,
  seq: Seq,
  data: unknown,
): void {
  if (isRegisterTombstone(register, data)) {
    if (current.has(key)) writable().delete(key)
    return
  }
  if (OBJECT_REGISTERS.has(register) && (typeof data !== 'object' || Array.isArray(data)))
    throw new CoreError('E_ENVELOPE', `${register} data must be an object`, { register, key, seq })
  writable().set(key, { seq, value: data as T })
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
  const { s, table, register, resumed, remove, reset } = successor(prev)
  s.lastSeq = e.seq
  const lane = e.lane ?? 'main'
  const d = e.data as Record<string, unknown> | null
  if (e.register) {
    const key = registerKey(e)
    const reg = e.register
    switch (reg) {
      case 'decision/state': {
        const value = reduceDecision(s.registers.decisionStates.get(key)?.value, e)
        register('decisionStates').set(key, { seq: e.seq, value })
        break
      }
      case 'plan.items':
        setRegister<PlanItems>(s.registers.planItems, () => register('planItems'), reg, key, e.seq, d)
        break
      case 'budget.state':
        setRegister<BudgetState>(s.registers.budgetState, () => register('budgetState'), reg, key, e.seq, d)
        break
      case 'artifact/job':
        setRegister<ArtifactJob>(s.registers.artifactJobs, () => register('artifactJobs'), reg, key, e.seq, d)
        break
      case 'inbox':
        setRegister<Inbox>(s.registers.inbox, () => register('inbox'), reg, key, e.seq, d)
        break
      case 'harness/entry':
        setRegister<HarnessEntry>(
          s.registers.harnessEntries,
          () => register('harnessEntries'),
          reg,
          key,
          e.seq,
          d,
        )
        break
    }
  }
  switch (e.type) {
    case 'session/start': {
      s.completedTurns = ChunkedMap.empty()
      s.humanFork = false
      const start = d as unknown as SessionStart
      if (start.parent) {
        // A fork starts these over; lastTurn, planItems, artifactJobs, harnessEntries with their
        // refinement metadata and the last ledger tokens carry across from the parent, except for a
        // fresh spawned conversation.
        reset('registers.decisionStates')
        reset('registers.budgetState')
        reset('registers.inbox')
        reset('openTurn')
        reset('openStep')
        reset('lastStep')
        reset('pendingEffects')
        reset('resumedRequests')
        reset('taint')
        reset('securityRevision')
        reset('pendingReminder')
        // A child never takes over the parent's runs, planned or pending, nor the receipts of its saves.
        reset('refinementRuns')
        reset('refinementSaves')
        s.toolCalls = ChunkedMap.empty()
        s.budgetEffects = ChunkedMap.empty()
        delete s.exactCreditsUsed
        s.creditsUsed = 0
        if (start.delegation?.kind === 'spawn') s.lastLedgerTokens = null
      }
      s.session = { ...start, ...(start.loop ? { loop: { ...start.loop } } : {}) }
      break
    }
    case 'turn/start': {
      // A rebuild that meets a second turn/start on an open lane stops: the append path rejects that
      // batch before it is written, so a ledger holding one is not a history this reducer can fold.
      if (s.openTurn.has(lane)) throw new CoreError('E_RELATION', 'turn already open', { seq: e.seq, lane })
      const requestId = (d?.continues as { requestId?: unknown } | undefined)?.requestId
      if (requestId !== undefined) {
        const durable =
          typeof requestId === 'string' ? s.registers.decisionStates.get(requestId)?.value : undefined
        if (durable) {
          // This also verifies pre-retirement histories. The live append
          // check rejects new continuations of retired decisions.
          if (
            d?.trigger !== 'approval-resume' ||
            !['core/tool-permission', 'core/gate', 'core/unknown-outcome'].includes(durable.request.owner) ||
            durable.request.sourcePackage !== '@agnes/core' ||
            durable.request.lane !== lane ||
            durable.consumption ||
            (['core/tool-permission', 'core/unknown-outcome'].includes(durable.request.owner) &&
              durable.request.operationId !== (d?.continues as { toolUseId?: string })?.toolUseId)
          )
            throw new CoreError('E_RELATION', 'continuation does not match the original decision gate', {
              seq: e.seq,
              lane,
            })
          if (durable.request.owner === 'core/gate') {
            if (s.resumedRequests.has(requestId as string))
              throw new CoreError('E_RELATION', 'approval decision already consumed')
            resumed().add(requestId as string)
          }
        } else
          throw new CoreError('E_RELATION', 'continuation requires a decision on this lane', {
            seq: e.seq,
            lane,
          })
      }

      table('openTurn').set(lane, { turn: Number(d?.turn), startSeq: e.seq, trigger: String(d?.trigger) })
      table('lastTurn').set(lane, Number(d?.turn))
      table('taint').set(lane, e.origin === 'system' && e.trust === 'trusted' && d?.inputTainted === true)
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
        s.completedTurns = s.completedTurns.set(e.seq, {
          lane,
          turn: source.turn,
          startSeq: source.startSeq,
          lastAssistantSeq: d.lastAssistantSeq,
        })
      remove('openTurn', lane)
      remove('openStep', lane)
      remove('lastStep', lane)
      break
    }
    case 'step/start':
      table('openStep').set(lane, { turn: Number(d?.turn), step: Number(d?.step), startSeq: e.seq })
      table('lastStep').set(lane, Number(d?.step))
      break
    case 'step/end':
      remove('openStep', lane)
      break
    case 'request/header': {
      const turn = s.openTurn.get(lane)
      if (turn) table('openTurn').set(lane, { ...turn, lastHeaderSeq: e.seq })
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
      table('pendingEffects').set(pending.effectId, { ...pending, receiptSeq: e.seq })
      break
    }
    case 'assistant/output': {
      const effectId = typeof d?.effectId === 'string' ? d.effectId : undefined
      const pending = effectId === undefined ? undefined : s.pendingEffects.get(effectId)
      if (pending?.kind !== 'inference' || pending.lane !== lane) break
      const first = pending.firstOutputSeq === undefined
      const cut = d?.state === 'interrupted' && pending.interruptedSeq === undefined
      if (first || cut)
        table('pendingEffects').set(pending.effectId, {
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
      if (pending) table('pendingEffects').set(pending.effectId, { ...pending, firstOutputSeq: e.seq })
      break
    }
    case 'effect/intent': {
      const effectId = lifecycleId(d, 'effectId', e.type, e.seq)
      const i = d as unknown as EffectIntent
      table('pendingEffects').set(effectId, {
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
    case 'x/core/late-effect-receipt': {
      if (e.origin !== 'system' || e.trust !== 'trusted' || d?.version !== 1 || !Array.isArray(d.effects))
        break
      for (const receipt of d.effects) {
        if (!receipt || typeof receipt !== 'object') continue
        const { effectId, outcome } = receipt as { effectId?: unknown; outcome?: unknown }
        if (typeof effectId !== 'string' || !['ok', 'error', 'aborted', 'unknown'].includes(String(outcome)))
          continue
        const pending = s.pendingEffects.get(effectId)
        if (pending?.lane === lane && e.sourceEventSeqs?.includes(pending.intentSeq))
          remove('pendingEffects', effectId)
      }
      break
    }
    case 'effect/settled':
      remove('pendingEffects', lifecycleId(d, 'effectId', e.type, e.seq))
      break
    case REFINEMENT_RUN_EVENT: {
      const runId = typeof d?.runId === 'string' ? d.runId : undefined
      const run = runId === undefined ? undefined : foldRefinementRun(s.refinementRuns.get(runId), e)
      if (run) table('refinementRuns').set(run.runId, run)
      break
    }
    case REFINEMENT_ENTRY_META_EVENT: {
      const key = `${String(d?.kind ?? '')}\u0000${String(d?.id ?? '')}`
      const cell = s.registers.harnessEntries.get(key)
      const meta = foldEntryMeta(cell, e)
      if (meta) table('refinementEntryMeta').set(key, meta)
      const tombstone = foldEntryTombstone(cell, e)
      if (tombstone) table('refinementTombstones').set(key, tombstone)
      break
    }
    case REFINEMENT_SAVE_EVENT: {
      const saved = foldRefinementSave(e)
      if (saved) table('refinementSaves').set(saved.receiptId, saved)
      break
    }
    case 'tool/call': {
      const step = s.openStep.get(lane)
      const turn = s.openTurn.get(lane)
      s.toolCalls = s.toolCalls.set(String(d?.toolUseId), {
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
      // Background maintenance has its own budget root; its spend never counts against a turn's cap.
      if (!inherited && lane !== MAINTENANCE_LANE && !s.budgetEffects.has(c.effectId)) {
        s.budgetEffects = s.budgetEffects.set(c.effectId, true)
        if (!c.adjustment || !s.session?.parent || c.adjustment.of > s.session.parent.boundarySeq) {
          const total = addCredits(s.exactCreditsUsed ?? s.creditsUsed, c.adjustment?.delta ?? c.credits ?? 0)
          s.creditsUsed = Number(total)
          if (typeof total === 'string') s.exactCreditsUsed = total
          else delete s.exactCreditsUsed
        }
      }
      break
    }
    case 'subagent/cost':
      break
  }
  if (e.origin === 'system' && e.trust === 'trusted') {
    if (e.type === 'x/core/human-fork') s.humanFork = true
    if (e.type === 'x/core/tool-reminder') table('pendingReminder').set(lane, e.seq)
    if (
      e.type === 'x/core/reminder-delivered' &&
      (s.pendingReminder.get(lane) ?? Infinity) <= (typeof d?.through === 'number' ? d.through : e.seq)
    )
      table('pendingReminder').delete(lane)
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
    table('securityRevision').set(lane, e.seq)
  const anchor = contextAnchorOf(e)
  if (anchor) s.lastLedgerTokens = anchor
  // Taint is a property of the turn in progress, so a row arriving outside one taints nothing, and
  // turn/start seeds it from the accepted input, which is recorded before that row.
  if (
    (e.type === 'user/message' || e.type === 'tool/result') &&
    (e.trust === 'untrusted' ||
      (e.type === 'user/message' &&
        (d?.content as { type?: string; reference?: unknown }[] | undefined)?.some(
          (block) => block.type === 'text' && block.reference !== undefined,
        ))) &&
    s.openTurn.has(lane)
  )
    table('taint').set(lane, true)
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

export { initialState }
