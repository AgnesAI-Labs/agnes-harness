import { type EventEnvelope, validateEvent } from '@agnes/protocol'

/** Maximum revision of privileged revision-bearing facts in one exact source prefix. */
export function observerSourceRevision(maximum: number, row: Readonly<EventEnvelope>): number {
  if (
    row.origin !== 'system' ||
    row.trust !== 'trusted' ||
    row.lane !== 'main' ||
    (row.type !== 'x/observer/grant' && row.type !== 'x/observer/revoke')
  )
    return maximum
  if (!validateEvent(row).ok) throw Error('observerInvalidHistory')
  const revision = (row.data as { policyRevision: number }).policyRevision
  if (!Number.isSafeInteger(revision) || revision < 0) throw Error('observerInvalidHistory')
  return Math.max(maximum, revision)
}
