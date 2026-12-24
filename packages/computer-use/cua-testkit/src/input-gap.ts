import type { wireMethods } from '@agnes/cua-contract/wire'

type Plan = {
  platform: 'darwin' | 'win32'
  method: (typeof wireMethods)[number]
  mechanism: 'background' | 'restore' | 'focus' | 'foreground' | 'system_input' | 'release'
}
type Sample = {
  keyboard: number | null
  pointer: number | null
  target: 'clear' | 'busy' | 'unknown' | 'handoff' | 'locked' | 'revoked'
}

// Independent reference for platform input admission tests. Times use a
// single monotonic clock. A zero delay only permits a fresh admission check.
export function inputWait(plan: Plan, now: () => number, deadline: number, signal: AbortSignal) {
  const { platform, method, mechanism } = plan
  const start = now()
  const activate = mechanism === 'focus' || method === 'activate'
  const restore = mechanism === 'restore' && platform === 'darwin'
  const all =
    mechanism === 'system_input' ||
    mechanism === 'foreground' ||
    (platform === 'win32' && ['typeText', 'paste', 'scroll'].includes(method))
  const keyboard = activate ? 1000 : restore ? 500 : 0
  const windowDeadline = start + (activate ? 4000 : 2000)
  const inputDeadline = start + 1000
  return (sample: Sample) => {
    if (mechanism === 'release') return 0
    if (signal.aborted) throw Error('CANCELLED')
    if (sample.target === 'revoked' || sample.target === 'handoff') throw Error('DENIED')
    if (sample.target === 'locked') throw Error('SESSION_LOCKED')
    if (sample.target !== 'clear') throw Error('USER_BUSY')
    const tick = now()
    if (!Number.isFinite(tick) || tick < start || tick > deadline) throw Error('TIMEOUT')
    function remaining(last: number | null, quiet: number, limit: number) {
      if (!quiet) return 0
      if (last === null || !Number.isFinite(last) || last > tick) throw Error('USER_BUSY')
      const needed = Math.max(0, last + quiet - tick)
      const available = Math.min(limit, deadline) - tick
      if (needed > 0 && available <= 0) throw Error('USER_BUSY')
      return Math.max(0, Math.min(needed, available))
    }
    const waits = [
      remaining(sample.keyboard, keyboard, windowDeadline),
      remaining(sample.keyboard, all ? 500 : 0, inputDeadline),
      remaining(sample.pointer, all ? 500 : 0, inputDeadline),
    ].filter((ms) => ms > 0)
    return waits.length ? Math.min(...waits) : 0
  }
}
