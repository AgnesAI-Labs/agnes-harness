import { CoreError, type Seq } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { Inbox } from '@agnes/core-ledger/reduce/shapes'
import type { SessionImpl } from './session.js'

export type FirstInput = { seq: Seq; commandId?: string; pending: boolean }
export type InputAdmissionOptions = {
  dedupeByCommandId?: boolean
  requireFirst?: boolean
  skipIf?: () => boolean | Promise<boolean>
}

export async function firstQueuedInput(session: SessionImpl): Promise<FirstInput | undefined> {
  for await (const page of scanPages(
    (query) => session.scan(query),
    {
      type: 'inbox',
      lane: session.lane,
      toSeq: session.lastSeq,
    },
    16,
  )) {
    for (const row of page) {
      const item = (row.data as Inbox | null)?.items[0]
      if (!item) continue
      const commandId = item.origin === 'system' && item.system ? item.commandId : undefined
      return {
        seq: row.seq,
        ...(commandId ? { commandId } : {}),
        pending:
          (session.latest('inbox') as Inbox | undefined)?.items.some(
            (queued) => queued.itemId === item.itemId,
          ) === true,
      }
    }
  }
  return undefined
}

/** Runs under the existing Core inbox lock; an original durable receipt wins over retries. */
export async function admitQueuedInput(
  session: SessionImpl,
  commandId: string | undefined,
  structured: boolean,
  options: InputAdmissionOptions,
): Promise<Seq | undefined> {
  if (options.requireFirst) {
    if (!structured || !commandId || !session.d.inputAdmission)
      throw new CoreError('E_ENVELOPE', 'first input requires a bound platform command')
    const first = await firstQueuedInput(session)
    if (first?.commandId === commandId) return first.seq
    if (first)
      throw new CoreError('E_RELATION', 'first input already committed', { reason: 'FIRST_INPUT_TAKEN' })
  }
  if (session.d.inputAdmission) await session.d.inputAdmission(commandId, options.requireFirst === true)
  if (options.dedupeByCommandId) {
    if (!commandId) throw new CoreError('E_ENVELOPE', 'input deduplication requires commandId')
    for await (const page of scanPages((query) => session.scan(query), {
      type: 'inbox',
      lane: session.lane,
      toSeq: session.lastSeq,
    })) {
      const original = page.find(
        (row) =>
          row.origin === 'system' &&
          row.trust === 'trusted' &&
          (row.data as Inbox | null)?.items.some((item) => item.commandId === commandId),
      )
      if (original) return original.seq
    }
  }
  return undefined
}
