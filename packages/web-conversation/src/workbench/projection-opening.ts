import type { UITimeline } from '@agnes/protocol'

/** A workspace read can outlive a projection opening, even when the new cut is unchanged. */
export const projectionOpenings = new WeakMap<UITimeline, symbol>()
