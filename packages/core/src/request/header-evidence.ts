import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import type { Event } from '@agnes/core-common/types'
import type { ContextHistory } from './context-history.js'

export function headerEvidence(history: ContextHistory, seq: number | undefined) {
  if (!seq) return
  const header = history.rows.get(seq)
  const note = history.rows.get(seq - 1)
  if (
    header?.origin.incarnation !== history.incarnation ||
    header.event.type !== 'request/header' ||
    header.event.origin !== 'system' ||
    header.event.trust !== 'trusted' ||
    note?.origin.incarnation !== history.incarnation ||
    note.event.type !== 'x/core/context-breakdown' ||
    note.event.origin !== 'system' ||
    note.event.trust !== 'trusted'
  )
    return
  const hash = (header.event.data as { derived_hash: string }).derived_hash
  return (note.event.data as ContextBreakdownDiag).diagnostics?.filter((d) => d.requestHash === hash)
}

export function callHeader(history: ContextHistory, call?: Event) {
  return call?.sourceEventSeqs?.length === 1 ? headerEvidence(history, call.sourceEventSeqs[0]) : undefined
}
