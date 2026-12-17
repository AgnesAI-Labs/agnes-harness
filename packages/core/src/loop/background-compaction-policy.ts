import type { Candidate, DiscardReason, GateChoice } from '@agnes/core-common/context-pipeline'

export type TicketDisposition = DiscardReason | 'busy' | 'adopted'
export type PollResult = { state: 'empty' | 'closed' | 'running' } | { state: 'ready'; candidate: Candidate }
type Decision = (
  | { choice: 'continue-original' | 'await-running' | 'apply-ready' }
  | { choice: 'stop'; reason: 'budget' | 'no-safe-range' | 'cancelled' }
  | { choice: 'takeover'; reason: 'manual' | 'provider-overflow' | 'must-compact' }
) & { choice: GateChoice }
export type Pressure = { input: number; window: number; reserve: number }
type GateInput = Pressure & {
  cancelled?: boolean
  providerOverflow?: boolean
  manual?: boolean
  budget?: boolean
  safeRange?: boolean
  /** Product policy's single threshold observation. O leaves this absent and uses the strict line. */
  threshold?: boolean
}
export function compactionGate(
  input: GateInput,
  poll: PollResult | { state: PollResult['state'] },
): Decision {
  if (input.cancelled || poll.state === 'closed') return { choice: 'stop', reason: 'cancelled' }
  if (
    !(
      input.providerOverflow ||
      input.manual ||
      (input.threshold ?? input.input > input.window - input.reserve)
    )
  )
    return { choice: 'continue-original' }
  if (input.budget === false) return { choice: 'stop', reason: 'budget' }
  if (input.safeRange === false) return { choice: 'stop', reason: 'no-safe-range' }
  if (input.providerOverflow) return { choice: 'takeover', reason: 'provider-overflow' }
  if (input.manual) return { choice: 'takeover', reason: 'manual' }
  if (poll.state === 'ready') return { choice: 'apply-ready' }
  if (poll.state === 'running') return { choice: 'await-running' }
  return { choice: 'takeover', reason: 'must-compact' }
}

/** Only settled tickets enter the rolling window. A probe either reopens admission or starts a new cooldown. */
export class SpeculationHistory {
  private window: { reason: TicketDisposition; credits: number }[] = []
  private resumeAfter = 0
  allowed(completed: number) {
    return completed >= this.resumeAfter
  }
  settle(reason: TicketDisposition, credits: number, completed: number) {
    this.window.push({ reason, credits })
    if (this.window.length > 20) this.window.shift()
    const spent = this.window.reduce((sum, r) => sum + r.credits, 0)
    const wasted = this.window.reduce((sum, r) => sum + (r.reason === 'adopted' ? 0 : r.credits), 0)
    if (wasted > spent * 0.2 || (reason !== 'adopted' && this.window.at(-2)?.reason === reason))
      this.resumeAfter = completed + 2
  }
}
