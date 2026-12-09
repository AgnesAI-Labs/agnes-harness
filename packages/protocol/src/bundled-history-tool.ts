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
    [
      'session_ref_read',
      'session_search',
      'session_recall',
      'session_event_search',
      'session_event_read',
      'session_trace',
      'session_event_trace',
    ].includes(name)
  )
}
