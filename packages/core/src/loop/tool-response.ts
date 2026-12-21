import type { Event } from '@agnes/core-common/types'
import { scanAll, scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { ToolResult } from '@agnes/extension-api'
import type { SessionImpl } from '../step/session.js'

/** V2 settlement batches carry verified physical member bounds. Older receipts
 * have only the adjacent author row and its original tool/call source. */
export async function authorResponse(s: SessionImpl, receipt: Event, toolUseId: string) {
  const log = s.d.log
  await log.fullVerified()
  const end = log.contextIdentity ? log.contextReceiptEnd(s.lane, receipt.id, receipt.seq) : receipt.seq + 1
  if (!end || end <= receipt.seq) return
  const rows = await scanAll((q) => log.scan(q), {
    fromSeq: receipt.seq + 1,
    toSeq: end,
    lane: s.lane,
    type: 'x/core/tool-response',
  })
  const matches = rows.filter(
    (row) =>
      row.origin === 'system' &&
      row.trust === 'trusted' &&
      receipt.sourceEventSeqs?.length === 1 &&
      row.sourceEventSeqs?.length === 1 &&
      row.sourceEventSeqs[0] === receipt.sourceEventSeqs[0] &&
      (row.data as { toolUseId?: string }).toolUseId === toolUseId,
  )
  const saved = matches.length === 1 && (matches[0]!.data as { version?: number; result?: ToolResult })
  return saved && saved.version === 1 ? saved.result : undefined
}

/** A closed turn stays closed; a late receipt adds evidence to its original effect. */
export async function lateToolResponse(s: SessionImpl, toolUseId: string): Promise<ToolResult | undefined> {
  for await (const page of scanPages((query) => s.d.log.scan(query), {
    type: 'x/core/late-effect-receipt',
    lane: s.lane,
    fromSeq: (s.d.log.parent?.boundarySeq ?? 0) + 1,
    toSeq: s.lastSeq,
    order: 'desc',
  })) {
    for (const event of page) {
      if (event.origin !== 'system' || event.trust !== 'trusted') continue
      const data = event.data as unknown as {
        version: number
        effects: { effectId: string }[]
        receipts: { type: string; data: { version?: number; toolUseId?: string; result?: ToolResult } }[]
      }
      if (data.version !== 1 || !Array.isArray(data.receipts) || !Array.isArray(data.effects)) continue
      const response = data.receipts.find(
        (row) =>
          row.type === 'x/core/tool-response' && row.data.version === 1 && row.data.toolUseId === toolUseId,
      )?.data.result
      if (!response) continue
      for (const seq of event.sourceEventSeqs ?? []) {
        const [intent] = await s.d.log.scan({ fromSeq: seq, toSeq: seq, limit: 1 })
        const body = intent?.data as
          | { effectId?: string; argsSeq?: number; kind?: string; tool?: { toolUseId?: string } }
          | undefined
        if (
          intent?.type === 'effect/intent' &&
          intent.seq < event.seq &&
          (intent.lane ?? 'main') === s.lane &&
          intent.origin === 'system' &&
          intent.trust === 'trusted' &&
          body?.kind === 'tool' &&
          body.tool?.toolUseId === toolUseId &&
          data.effects.some((effect) => effect.effectId === body.effectId)
        ) {
          const argsSeq = body.argsSeq
          if (!argsSeq || argsSeq >= intent.seq) continue
          const [call] = await s.d.log.scan({ fromSeq: argsSeq, toSeq: argsSeq, lane: s.lane, limit: 1 })
          if (
            call?.type !== 'tool/call' ||
            call.origin !== 'model' ||
            call.trust !== 'trusted' ||
            (call.data as { toolUseId: string }).toolUseId !== toolUseId
          )
            continue
          // Old writers could copy a provisional footer into a late receipt.
          if (
            response.content.some(
              (b) =>
                b.type === 'text' &&
                /\[Approved historical excerpt r1\.[1-9a-z][0-9a-z]{0,5}\.\d+\.\]/.test(b.text),
            )
          )
            return {
              content: [{ type: 'text', text: '[Historical excerpt unavailable after revocation.]' }],
              isError: !!response.isError,
            }
          return structuredClone(response)
        }
      }
    }
  }
}
