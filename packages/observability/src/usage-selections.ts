import type { ObserverGrant } from '@agnes/protocol'
import { jcs } from '@agnes/protocol'
import { type UsagePreparationCheckpoint, usageDigest, usageFailure } from './usage-journal.js'
import type { UsagePair } from './usage-store.js'

export type UsagePreparationSelection = Readonly<{
  pairs: readonly UsagePair[]
  firstPreparedAt: string
  accepted: readonly UsagePair[]
}>
export type UsagePreparationPage = Readonly<{
  selection?: UsagePreparationSelection
  cursor?: string
  remainingFirstPreparedAt?: string
  checkpoint: UsagePreparationCheckpoint
}>
/** The store's derived metadata tree: point reads, keyset successors and transactional writes. */
type SelectionIndex = {
  get<T>(key: string): T | undefined
  set(key: string, value: unknown): Promise<void>
  next<T>(prefix: string, after?: string): Promise<[string, T] | undefined>
}
const prefix = (grant: ObserverGrant) => `s|${usageDigest(Buffer.from(jcs(grant)))}|`
type Selection = Omit<UsagePreparationSelection, 'accepted'>

/** Derived keys in the existing metadata tree; the enrolled preparation log remains authority. */
export async function indexUsageSelection(
  metadata: SelectionIndex,
  grant: ObserverGrant,
  selection: Selection,
  sequence: number,
): Promise<void> {
  const identity = `b|${usageDigest(Buffer.from(jcs({ grant, ...selection })))}`
  if (metadata.get(identity)) return
  const order = `${prefix(grant)}${String(sequence).padStart(16, '0')}`
  await metadata.set(identity, order)
  await metadata.set(order, selection)
}
export async function readUsageSelection(
  metadata: SelectionIndex,
  grant: ObserverGrant,
  checkpoint: UsagePreparationCheckpoint,
  cursor: string | undefined,
  prepared: (id: string) => { digest: string; firstPreparedAt: string; acceptedAt?: string } | undefined,
  eligible: (id: string) => Promise<boolean>,
): Promise<UsagePreparationPage> {
  const start = prefix(grant)
  if (cursor !== undefined && (!cursor.startsWith(start) || !/^[0-9]{16}$/.test(cursor.slice(start.length))))
    throw usageFailure('usageCursorInvalid')
  const next = await metadata.next<Selection>(start, cursor)
  if (!next) return { checkpoint }
  const accepted: UsagePair[] = [],
    remainingTimes: string[] = []
  for (const pair of next[1].pairs) {
    const proof = prepared(pair.recordId)
    if (proof?.digest !== pair.digest) throw usageFailure('replayWindowUnknown')
    if (proof.acceptedAt) accepted.push(pair)
    else {
      if (!(await eligible(pair.recordId))) throw usageFailure('observerNotEligible')
      remainingTimes.push(proof.firstPreparedAt)
    }
  }
  remainingTimes.sort()
  return {
    selection: { ...next[1], accepted },
    cursor: next[0],
    checkpoint,
    ...(remainingTimes[0] ? { remainingFirstPreparedAt: remainingTimes[0] } : {}),
  }
}
