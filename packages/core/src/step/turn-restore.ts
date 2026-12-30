import type { OpStateObj } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { Actor } from '@agnes/protocol'
import { restoreTurnMcpCatalog } from '../execution/turn/mcp-catalog.js'
import type { RequestHeaderData } from '../request/derive.js'
import { isUnattendedRefuse, UNATTENDED_ACTOR_ATTR, unattendedTrigger } from './inbox.js'
import { shellWithoutDescription, toolsForAttendance } from './model-tools.js'
import type { SessionImpl, TurnMemory } from './session.js'
import { turnTimeLimit } from './time-limit.js'
import { liveTurn } from './turn-view.js'

const callbackTurns = new WeakSet<TurnMemory>()
export const hasClarificationCallback = (turn: TurnMemory) => callbackTurns.has(turn)

/** Turn attendance is rebuilt from its persisted trigger on recovery. */
const unattendedTurns = new WeakMap<TurnMemory, 'refuse' | 'notify' | undefined>()

type TurnTrigger = { actor?: Pick<Actor, 'attrs'> | undefined; origin?: string | undefined }

/**
 * A turn whose trigger input declared that nobody attends it (`agh -p`, `agh run`, `runHeadless`):
 * its frozen catalog holds no `requiresUser` tool, and request assembly adds the unattended-run
 * note (see `isUnattended`). An attended turn is returned unchanged.
 */
export function attend(
  turn: TurnMemory,
  source: TurnTrigger | Pick<Actor, 'attrs'> | undefined,
  s?: Pick<SessionImpl, 'preset' | 'yolo' | 'd'>,
): TurnMemory {
  const input = source && 'attrs' in source ? { actor: source } : source
  if (!unattendedTrigger(input)) return turn
  const refuse = isUnattendedRefuse(input)
  const callback = input?.actor?.attrs?.clarificationCallback === 'available'
  const snapshot = toolsForAttendance(turn.snapshot, true, callback)
  const narrowed = {
    ...turn,
    snapshot: s && !callback && hidesShellDescription(s) ? shellWithoutDescription(snapshot) : snapshot,
  }
  if (callback) callbackTurns.add(narrowed)
  unattendedTurns.set(
    narrowed,
    refuse ? 'refuse' : input?.actor?.attrs?.unattendedApproval === 'notify' ? 'notify' : undefined,
  )
  return narrowed
}

/** Under full access with no command rules nothing asks for approval, so nobody reads the text. */
function hidesShellDescription(s: Pick<SessionImpl, 'preset' | 'yolo' | 'd'>): boolean {
  return (
    s.preset.model.unattended === 'result' &&
    s.yolo &&
    !s.d.outwardCommandRules &&
    !s.preset.approval.commandTable?.length
  )
}

export const turnRefusesApproval = (turn: TurnMemory | null) =>
  turn !== null && unattendedTurns.get(liveTurn(turn)) === 'refuse'

export function isUnattended(turn: TurnMemory): boolean {
  return unattendedTurns.has(liveTurn(turn))
}

/** Nobody attends the turn and its preset asks such a run for its result only. */
export function resultOnly(s: Pick<SessionImpl, 'preset'>, turn: TurnMemory): boolean {
  return s.preset.model.unattended === 'result' && isUnattended(turn)
}

/** Whether the session's open turn has nobody attending it; no open turn is attended. */
export function sessionUnattended(s: Pick<SessionImpl, 'turn'>): boolean {
  return s.turn !== null && isUnattended(s.turn)
}

/**
 * Whether a decision nobody answered is refused back to the model instead of parking the turn: the
 * open turn is unattended and the preset does not park for approval (`limits."approval.park"` sets
 * `approval.onUnavailable: 'park'`). Nobody will answer before such a run ends, so parking it only
 * turns one refused step into a lost run.
 */
export function refusesUnanswered(s: Pick<SessionImpl, 'turn' | 'preset'>): boolean {
  return sessionUnattended(s) && s.preset.approval.onUnavailable !== 'park'
}

/**
 * A turn that gets progress checks: they are on (preset `loop.progress_check_steps`, off unless set),
 * and nobody attends the turn or its prompt set a limit of its own (time, steps or credits). An
 * ordinary interactive turn never does.
 */
export function progressChecked(s: Pick<SessionImpl, 'preset'>, turn: TurnMemory): boolean {
  return (
    s.preset.progressCheck.everySteps > 0 &&
    (isUnattended(turn) ||
      turnTimeLimit(turn) !== undefined ||
      turn.maxStepsCap !== undefined ||
      turn.budgetCap !== undefined)
  )
}

/**
 * The actor of an input a parent's turn hands to a child session it opened. A child cannot ask a
 * person when its parent cannot, so the input of a child opened from an unattended turn declares
 * the same and the child's turn is narrowed like its parent's. The declaration lands on the child's
 * own trigger row, so the child's recovery reads it back without the parent. A child of an attended
 * turn keeps the actor unchanged.
 */
export function childInputActor(parent: Pick<SessionImpl, 'turn'>, actor: Actor): Actor {
  if (!parent.turn || !isUnattended(parent.turn)) return actor
  const policy = unattendedTurns.get(parent.turn)
  return {
    ...actor,
    attrs: {
      ...actor.attrs,
      [UNATTENDED_ACTOR_ATTR.key]: UNATTENDED_ACTOR_ATTR.value,
      ...(policy === undefined ? {} : { unattendedApproval: policy }),
    },
  }
}

/** Recovery reads the declaration back from the trigger row itself, never from process memory. */
export async function attendRecovered(s: SessionImpl, op: OpStateObj, turn: TurnMemory): Promise<TurnMemory> {
  const attended = attend(turn, await inputTrigger(s, op), s)
  await restoreTurnMcpCatalog(s, op, attended)
  return attended
}

export async function inputTrigger(s: SessionImpl, op: OpStateObj) {
  const [row] = await s.d.log.scan({
    fromSeq: op.meta.triggerSeq,
    toSeq: op.meta.triggerSeq,
    lane: s.lane,
    limit: 1,
  })
  // An approval continuation opens from a trusted turn/start; it has no new input actor.
  if (row?.type === 'turn/start' && row.origin === 'system' && row.trust === 'trusted') {
    const start = row.data as { turn?: number; trigger?: string }
    if (start.turn === op.meta.turn && start.trigger === 'approval-resume') return undefined
  }
  if (row?.type !== 'user/message') throw new CoreError('E_RELATION', 'turn has no matching input trigger')
  return row
}

/** Restore request identity and tool ordinals from the persisted turn rather than a fresh counter. */
export async function rehydratedCallState(s: SessionImpl, op: OpStateObj) {
  const range = { fromSeq: op.meta.triggerSeq, toSeq: s.lastSeq, lane: s.lane }
  const [lastRow] = await s.d.log.scan({ ...range, type: 'request/header', order: 'desc', limit: 1 })
  const last = lastRow?.data as RequestHeaderData | undefined
  let calls = 0
  for await (const page of scanPages((q) => s.d.log.scan(q), { ...range, type: 'tool/call' }))
    calls += page.length
  const ordinal =
    op.phase.kind === 'tools' ? Math.max(calls, ...op.phase.batch.calls.map((c) => c.ordinal + 1)) : calls
  return { lastRow, last, ordinal }
}
