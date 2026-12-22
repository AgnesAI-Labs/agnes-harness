import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { turnTimeLimit } from '../../step/time-limit.js'
import { isUnattended } from '../../step/turn-restore.js'

/** What a call's timeout leaves before the turn's deadline, so a result can still reach the model. */
const DEADLINE_MARGIN_MS = 5_000
/** The shortest timeout a call is told near the deadline, so a quick check can still run. */
const DEADLINE_FLOOR_MS = 1_000
const TIMED_DV_LOW_TIME_FRACTION = 0.35
const TIMED_DV_LOW_TIME_FLOOR_MS = 240_000

/**
 * The limits a tool call is handed: its own timeout, the preset's default timeout and output cap,
 * and the turn's wall-clock limit when the prompt set one, so a tool that waits (a foreground
 * command) can stop short of the turn's deadline. In such a turn the timeout itself is also cut to
 * the time left less a small margin, so a tool that only honours its timeout cannot wait past the
 * deadline either; tools that read the limit (the shell) leave a wider margin of their own.
 */
export function toolCallLimits(
  s: SessionImpl,
  t: TurnMemory | null,
  timeoutMs: number,
  call?: { name: string; toolUseId: string },
) {
  const sections = s.preset.model.promptSections
  const delivery =
    call &&
    sections?.includes('delivery-review') &&
    sections.includes('tools-direct') &&
    ['shell', 'job_output', 'job_list', 'job_kill'].includes(call.name)
  const phase = delivery && call.name === 'shell' ? s.op()?.phase : undefined
  const multiShell =
    phase?.kind === 'tools' &&
    phase.batch.calls.some((other) => other.name === 'shell' && other.toolUseId !== call?.toolUseId)
  const limit = turnTimeLimit(t)
  const left = limit && Math.max(1, limit.deadlineAt - s.d.clock())
  const unattendedDv = s.preset.name === 'minimal-code-dv' && !!t && isUnattended(t)
  const baseTimeoutMs =
    left !== undefined
      ? Math.min(timeoutMs, left, Math.max(DEADLINE_FLOOR_MS, left - DEADLINE_MARGIN_MS))
      : timeoutMs
  const lowTimeShell =
    unattendedDv &&
    call?.name === 'shell' &&
    limit !== undefined &&
    left !== undefined &&
    (left <= Math.floor(limit.timeLimitMs * TIMED_DV_LOW_TIME_FRACTION) ||
      (limit.timeLimitMs > TIMED_DV_LOW_TIME_FLOOR_MS * 2 && left <= TIMED_DV_LOW_TIME_FLOOR_MS))
  const effectiveTimeoutMs = lowTimeShell
    ? Math.min(baseTimeoutMs, Math.max(30_000, Math.min(90_000, Math.floor(left * 0.5))))
    : baseTimeoutMs
  const defaultTimeoutMs = lowTimeShell
    ? Math.min(
        s.preset.tools.timeoutMs,
        effectiveTimeoutMs,
        Math.max(15_000, Math.min(45_000, Math.floor(left * 0.35))),
      )
    : s.preset.tools.timeoutMs
  return {
    ...(delivery ? { deliveryShell: multiShell ? ('batch' as const) : ('single' as const) } : {}),
    ...(delivery && call.name === 'shell' && unattendedDv ? { restrictDeliveryLookup: true } : {}),
    ...(call?.name === 'read' && unattendedDv ? { compactReadImage: true } : {}),
    timeoutMs: effectiveTimeoutMs,
    defaultTimeoutMs,
    outputMaxBytes: s.preset.tools.outputMaxBytes,
    collapseRepeatedOutput: s.preset.tools.collapseRepeatedOutput,
    ...(limit ? { turnTimeLimit: limit } : {}),
  }
}
