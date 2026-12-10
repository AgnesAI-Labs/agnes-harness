/** The pauses before each new attempt of a Superagent start that failed for a reason other than its setup. */

/** A failed start is tried again after these pauses, growing to every 10 minutes while it keeps failing. */
export const RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000,
]

/**
 * The next attempts of a failed start: each after the next pause of `delays` (the last repeats), running `due`. A reset
 * starts the pauses over; a cancel drops the attempt that waits.
 */
export function startRetries(delays: readonly number[], due: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  const cancel = (): void => {
    clearTimeout(timer)
    timer = undefined
  }
  return {
    /** Waits the next pause and returns it. */
    schedule(): number {
      const delay = delays[Math.min(failures, delays.length - 1)] ?? 600_000
      failures++
      cancel()
      timer = setTimeout(() => {
        timer = undefined
        due()
      }, delay)
      timer.unref?.()
      return delay
    },
    cancel,
    reset(): void {
      failures = 0
    },
  }
}
