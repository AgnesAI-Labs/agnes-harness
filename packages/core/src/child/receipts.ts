import { requireChildControl } from '@agnes/core-child-control/child/store'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { Inbox } from '@agnes/core-ledger/reduce/shapes'
import { inboxEvent } from '../step/inbox.js'
import type { SessionImpl } from '../step/session.js'
import { pruneChildFromInbox } from './collected-result.js'

const STATE_OBSERVED = 'x/core/child-state-observed'

export async function hasStateObserved(
  parent: SessionImpl,
  childKey: string,
  state: 'waiting_approval' | 'paused' | 'disconnected',
  stateRevision: number,
): Promise<boolean> {
  if (typeof parent.scan !== 'function') return false
  for await (const rows of scanPages((query) => parent.scan(query), {
    type: STATE_OBSERVED,
    lane: parent.lane,
    toSeq: parent.lastSeq,
    order: 'desc',
  })) {
    for (const row of rows) {
      if (row.origin !== 'system' || row.trust !== 'trusted') continue
      const value = row.data as { childKey?: string; state?: string; stateRevision?: number } | undefined
      if (value?.childKey === childKey && value.state === state && value.stateRevision === stateRevision)
        return true
    }
  }
  return false
}

/** Record that explicit collect observed a waiting_approval revision without acknowledging any completion. */
export async function recordChildStateObserved(
  parent: SessionImpl,
  childKey: string,
  state: 'waiting_approval' | 'paused' | 'disconnected',
  stateRevision: number,
): Promise<void> {
  if (parent.closingOrClosed) return
  const record = await requireChildControl(parent.d.log.storage).lookupByKey(childKey)
  if (!record || (record.parentKey !== parent.key && record.runtimeOwnerSessionKey !== parent.key))
    throw new CoreError('E_CHILD_NOT_FOUND', `unknown child ${childKey}`, { childKey })
  await parent.locked(async () => {
    if (await hasStateObserved(parent, childKey, state, stateRevision)) return
    const commandId = `child-state:${sha256Hex(JSON.stringify([childKey, stateRevision, state]))}`
    const items = pruneChildFromInbox(
      parent.latest('inbox') as Inbox | undefined,
      (entry) => entry.commandId === commandId,
    )
    await parent.d.log.append([
      ...(items ? [inboxEvent(parent.lane, parent.d.actor, { items })] : []),
      parent.ev(STATE_OBSERVED, { childKey, state, stateRevision }, { ignorable: true }),
    ])
  })
}
