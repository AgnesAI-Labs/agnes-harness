import type { EventInput } from '@agnes/core-common/types'
import {
  type ContextEntry,
  contextEvent,
  contextMessage,
  dateEntry,
  roleEntry,
  runEntry,
} from '../../request/session-context.js'
import { isChildSession } from '../../step/child-session.js'
import type { OpContext, SessionImpl, TurnMemory } from '../../step/session.js'
import { turnTimeLimit } from '../../step/time-limit.js'
import { isUnattended } from '../../step/turn-restore.js'
import { resolveModel } from './inference.js'

/**
 * The entries Core itself states: the model, the date, how the turn runs and, for a session another
 * agent started, its role. A child has no user to ask, so it always runs unattended.
 */
export function coreContextEntries(s: SessionImpl, t: TurnMemory): ContextEntry[] {
  const child = isChildSession(s)
  const time = turnTimeLimit(t)
  return [
    { name: 'model', text: resolveModel(s, 'primary').model },
    dateEntry(s.d.clock()),
    runEntry({
      unattended: child || isUnattended(t),
      ...(time ? { timeLimitMs: time.timeLimitMs } : {}),
    }),
    ...(child ? [roleEntry()] : []),
  ]
}

/** Every entry in force for a turn: the Operations', Core's, then what the `context` hooks state. */
export async function sessionContextEntries(
  s: SessionImpl,
  t: TurnMemory,
  ctx: OpContext = s.operationContext(),
): Promise<ContextEntry[]> {
  const contributed = s.d.operations.flatMap((op) => op.contribute?.(ctx).contextEntries ?? [])
  return hookedContextEntries(s, t, [...contributed, ...coreContextEntries(s, t)])
}

/**
 * Runs the `context` hooks over the entries so far. A foreground assembly keeps what went in and
 * what came out, so a projection can state the same without running the hooks again.
 */
export async function hookedContextEntries(
  s: SessionImpl,
  t: TurnMemory,
  base: readonly ContextEntry[],
  mode: 'request' | 'projection' = 'request',
): Promise<ContextEntry[]> {
  const hooks = s.hooks
  const entries = await hooks.context(base)
  if (mode === 'request') t.context = { hooks, base: [...base], entries }
  return entries
}

/**
 * What the hooks stated at the last foreground assembly, for entries that have since changed: an
 * entry whose value differs from the one the hooks were given takes the new value.
 */
export function statedContextEntries(
  stated: NonNullable<TurnMemory['context']>,
  base: readonly ContextEntry[],
): ContextEntry[] {
  const given = new Map(stated.base.map((entry) => [entry.name, entry.text]))
  const changed = base.filter((entry) => given.get(entry.name) !== entry.text)
  const names = new Set(changed.map((entry) => entry.name))
  return [...stated.entries.filter((entry) => !names.has(entry.name)), ...changed]
}

/**
 * The context message due before input is written for a turn: what the visible conversation has not
 * been told. Written in the same transaction as that input and before it, so what the model must
 * answer comes last.
 */
export async function pendingContextEvent(s: SessionImpl, t: TurnMemory): Promise<EventInput | undefined> {
  let entries: ContextEntry[]
  try {
    entries = await sessionContextEntries(s, t)
  } catch {
    // A hook that refuses or fails does so again when the request is assembled, where a refusal or
    // a failure ends the turn; the context is written with that request instead.
    return undefined
  }
  const message = contextMessage(entries, s.surface())
  return message && { ...contextEvent(message), actor: s.d.actor, lane: s.lane }
}
