import type { PromptSection } from '../../request/contribute.js'
import { withNoteLanguage } from '../../request/note-language.js'
import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { turnTimeLimit } from '../../step/time-limit.js'

/**
 * The limits a prompt set for its own turn that the model is told about: the wall-clock limit
 * (`agh -p --timeout`) and the credit limit (`--max-budget`). They are stated once, as facts, when
 * the turn opens; nothing is said as a limit runs down. A step ceiling is never stated: it is a
 * runaway guard that ends the turn with `max_steps`, not a budget for the task.
 */
export type TurnLimits = {
  time?: { timeLimitMs: number; deadlineAt: number }
  credits?: { cap: number }
}

/** The stated limits in force for the open turn, read from turn memory only. */
export function currentTurnLimits(s: SessionImpl, t: TurnMemory): TurnLimits {
  const limits: TurnLimits = {}
  const time = turnTimeLimit(t)
  if (time) limits.time = time
  // Only a prompt's own credit limit is a turn total; the preset's per-request cap is not.
  if (t.budgetCap !== undefined) {
    const cap = s.turnBudgetCap()
    if (cap !== null) limits.credits = { cap }
  }
  return limits
}

/** `11m30s`, `45s`, `1h05m`: whole seconds, rounded down so the model never hears it has more. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m${String(sec).padStart(2, '0')}s`
  return `${sec}s`
}

const deadline = (at: number) => `${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`

export function limitNoteText(limits: TurnLimits, language?: string): string {
  const parts: string[] = []
  if (limits.time)
    parts.push(
      `a time limit of ${formatDuration(limits.time.timeLimitMs)} (until ${deadline(limits.time.deadlineAt)})`,
    )
  if (limits.credits) parts.push(`a credit limit of ${Math.round(limits.credits.cap * 100) / 100}`)
  return withNoteLanguage(
    `Turn limits\nThis turn has ${parts.join(' and ')}. The turn ends when a limit is reached.`,
    language,
  )
}

/**
 * The turn-limits live note, or none when the prompt set no limit. Its text depends only on the
 * limits, so live-note delivery sends it once when the turn opens and a recovered turn, which
 * rebuilds the same text, does not send it again. The system prompt, and so its cache, is untouched.
 */
export function turnLimitSection(
  s: SessionImpl,
  t: TurnMemory,
  language?: string,
): PromptSection | undefined {
  const limits = currentTurnLimits(s, t)
  if (!limits.time && !limits.credits) return undefined
  return {
    id: 'core:turn-limits',
    order: 114,
    source: 'core',
    text: limitNoteText(limits, language),
    delivery: 'live-note',
  }
}
