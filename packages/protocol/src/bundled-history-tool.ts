/** Names classify the data a receipt can carry. They grant no access. */
export function historyToolKind(name: string) {
  switch (name) {
    case 'session_search':
    case 'session_recall':
    case 'session_event_search':
      return 'search'
    case 'session_ref_read':
    case 'session_event_read':
    case 'session_trace':
    case 'session_event_trace':
      return 'read'
  }
}

/** Identity entitled to the bundled session history reader. Checked by Host and Core independently. */
export function bundledHistoryTool(
  source: string,
  trust: string,
  identity: string | undefined,
  name: string,
) {
  return (
    trust === 'builtin' &&
    source === 'agnes/session-query' &&
    identity === '@agnes/base' &&
    historyToolKind(name) !== undefined
  )
}
