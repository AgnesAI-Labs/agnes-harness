/** Which view (conversation or trace) each session was last left in, kept for this tab only. */
export const TRACE_VIEWS_STORAGE_KEY = 'agnes.web.traceViews'
export const TRACE_PANEL_STORAGE_KEY = 'agnes.web.tracePanel'
const LIMIT = 50

type Store = Pick<Storage, 'getItem' | 'setItem'>

function defaultTraceStore(): Store | undefined {
  try {
    return sessionStorage
  } catch {
    // Browser policy can block the storage getter itself.
    return undefined
  }
}

/** Create once per region registration to retain only view choices across slot remounts. */
export function createTraceViewPreferences(store = defaultTraceStore()) {
  let legacy = false
  try {
    legacy = store?.getItem(TRACE_PANEL_STORAGE_KEY) === 'open'
  } catch {
    // The per-session choices may still be readable.
  }
  const memory = createTraceViewMemory(store, legacy)
  return {
    ...memory,
    remember(sessionId: string | undefined, trace: boolean): void {
      try {
        store?.setItem(TRACE_PANEL_STORAGE_KEY, trace ? 'open' : 'closed')
      } catch {
        // A blocked legacy write must not discard the per-session choice.
      }
      memory.remember(sessionId, trace)
    },
  }
}

/**
 * The trace is a per-session choice. A new session, or any session with nothing recorded yet,
 * always opens on the conversation so there is a composer to start from; a session with records
 * returns to the view it was left in. Before any session has been chosen in this tab, the last
 * global choice (from before a reload) stands in for the first session shown.
 */
export function createTraceViewMemory(store: Store | undefined, legacy: boolean | undefined) {
  let views: Array<[string, boolean]> = []
  try {
    const parsed: unknown = JSON.parse(store?.getItem(TRACE_VIEWS_STORAGE_KEY) ?? '[]')
    if (Array.isArray(parsed))
      views = parsed.filter(
        (entry): entry is [string, boolean] =>
          Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'boolean',
      )
  } catch {
    // Unreadable or malformed views still allow the first session to use the legacy choice.
  }
  let fallback = legacy
  const keyOf = (sessionId: string | undefined) => sessionId ?? ''
  return {
    initialOpen: () => fallback ?? false,
    /** Whether the trace should show for this session, given whether it has any records. */
    viewFor(sessionId: string | undefined, hasRecords: boolean): boolean {
      // The pre-reload choice only answers the very first decision in this tab.
      const first = fallback ?? false
      fallback = undefined
      if (!hasRecords) return false
      const remembered = views.find(([key]) => key === keyOf(sessionId))
      return remembered ? remembered[1] : first
    },
    /** The person chose a view for this session. */
    remember(sessionId: string | undefined, trace: boolean): void {
      fallback = undefined
      const key = keyOf(sessionId)
      views = [...views.filter(([item]) => item !== key), [key, trace] as [string, boolean]].slice(-LIMIT)
      try {
        store?.setItem(TRACE_VIEWS_STORAGE_KEY, JSON.stringify(views))
      } catch {
        // Keep the updated views in memory when persistence is blocked.
      }
    },
  }
}
