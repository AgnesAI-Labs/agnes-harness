import type { Translate } from '../locales/index.js'

/** Whole seconds split into units, so a remainder never reaches 60: 59 s, 1 min 0 s, 1 h 30 min 0 s. */
export function secondsLabel(seconds: number, t: Translate): string {
  if (seconds < 60) return t('turn.duration.s', { n: seconds })
  const sec = seconds % 60
  const min = Math.floor(seconds / 60)
  if (min < 60) return t('turn.duration.minSec', { min, sec })
  return t('turn.duration.hourMinSec', { h: Math.floor(min / 60), min: min % 60, sec })
}

/** Rounds once, before splitting into units. The recorded `durationMs` itself stays as it is. */
export function durationLabel(ms: number | undefined, t: Translate): string | undefined {
  if (ms === undefined) return undefined
  if (ms < 1000) return t('turn.duration.ms', { n: ms })
  if (ms < 10_000) return t('turn.duration.s', { n: (ms / 1000).toFixed(1) })
  return secondsLabel(Math.round(ms / 1000), t)
}
