import type { HostSession } from '@agnes/host'

export function hasTurnWork(session: HostSession): boolean {
  return (
    session.turn !== null ||
    session.op() !== null ||
    ((session.latest('inbox') as { items?: unknown[] } | undefined)?.items?.length ?? 0) > 0
  )
}

export function hasSessionActivity(session: HostSession): boolean {
  if (session.hasActiveProcesses?.() || session.isRunning || hasTurnWork(session)) return true
  for (const { value } of session.state.registers.decisionStates.values())
    if (!value.consumption && !value.invalidation && (!value.result || value.result.reason === 'answered'))
      return true
  return false
}
