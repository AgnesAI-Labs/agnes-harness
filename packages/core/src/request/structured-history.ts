import type { Event } from '@agnes/core-common/types'
import { historyToolKind } from '@agnes/protocol/bundled-history-tool'

// Successful reads from older sessions may have no structured metadata.
// Frame those too. The boundary grants no capability or approval.
export function historyEvidence(event: Pick<Event, 'type' | 'origin' | 'data'>) {
  if (event.type !== 'tool/result' || !event.origin.startsWith('tool:')) return false
  const kind = historyToolKind(event.origin.slice(5))
  if (!kind) return false
  const data = event.data as {
    isError?: boolean
    partial?: boolean
    structured?: { historyMatches?: number; historyEvidence?: boolean }
  }
  // Partial receipts lose their structured payload. Only an explicit
  // failure or an attested empty search has no retrieved text.
  if (data.partial || data.structured?.historyEvidence) return true
  if (kind === 'search' && data.structured?.historyMatches === 0) return false
  return data.isError !== true
}
