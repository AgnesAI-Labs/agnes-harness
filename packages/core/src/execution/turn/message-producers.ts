import type { Event, Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import { isNestedCall, type SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { DeriveInput } from '../../request/derive.js'
import type { SessionImpl } from '../../step/session.js'

/** The route and model a request went to, as its `request/sent` receipt recorded them. */
export type MessageProducer = { route: string; model: string }

// What produced a written message never changes, so each one is looked up once per open session.
const looked = new WeakMap<SessionImpl, Map<Seq, MessageProducer | null>>()

/**
 * The model that produced each assistant message on `surface` whose reasoning carries a signature,
 * by the message's seq. `deriveRequest` sends a signature back only to that same route and model:
 * the history is labelled with the request's own model on the way out, so after a model switch the
 * wire library would otherwise write one model's signed reasoning into another model's request.
 *
 * Read from rows the ledger already has rather than stored with the message. A message's
 * `requestSeq` names its request's header, or a row after it (the default turn records the last
 * row before the message); that request's `request/sent` receipt is the newest one in the message's
 * lane before the message, and it names the header it answered. A message with no `requestSeq`, or
 * whose newest receipt answered a later header, has no producer here and keeps no signature.
 */
export async function surfaceProducers(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
): Promise<ReadonlyMap<Seq, MessageProducer>> {
  let memo = looked.get(s)
  if (!memo) {
    memo = new Map()
    looked.set(s, memo)
  }
  const out = new Map<Seq, MessageProducer>()
  for (const node of surface) {
    if (node.kind !== 'assistant' || node.seq < 1 || !signed(node.event)) continue
    let producer = memo.get(node.seq)
    if (producer === undefined) {
      producer = await producerOf(s, node.event)
      memo.set(node.seq, producer)
    }
    if (producer) out.set(node.seq, producer)
  }
  return out
}

/** Whether a trusted message holds a thinking block with a signature; only those need a producer. */
function signed(event: Event): boolean {
  if (event.trust === 'untrusted') return false
  const content = (event.data as { content?: unknown } | null)?.content
  return (
    Array.isArray(content) &&
    content.some(
      (b: { type?: unknown; signature?: unknown }) =>
        b?.type === 'thinking' && typeof b.signature === 'string' && b.signature !== '',
    )
  )
}

async function producerOf(s: SessionImpl, message: Event): Promise<MessageProducer | null> {
  const requestSeq = (message.data as { requestSeq?: unknown }).requestSeq
  if (typeof requestSeq !== 'number') return null
  const [sent] = await s.d.log.scan({
    type: 'request/sent',
    lane: message.lane ?? 'main',
    toSeq: message.seq - 1,
    order: 'desc',
    limit: 1,
  })
  const header = sent?.sourceEventSeqs?.[0]
  const model = (sent?.data as { model?: { route?: unknown; id?: unknown } } | undefined)?.model
  if (header === undefined || header > requestSeq) return null
  if (typeof model?.route !== 'string' || typeof model.id !== 'string') return null
  return { route: model.route, model: model.id }
}

/**
 * The tool uses the conversation already contains, each attributed to the assistant message that
 * asked for it. Read from the ledger rather than from folded state, because the fold keeps a call's
 * name but not its arguments, and it is the arguments the model has to see beside its own request.
 */
export async function surfaceToolCalls(
  s: SessionImpl,
  nodes = s.surface(),
  upto = s.lastSeq,
): Promise<NonNullable<DeriveInput['toolCalls']>> {
  const onSurface = nodes.filter((n) => n.kind === 'assistant').map((n) => n.seq)
  const first = onSurface[0]
  if (first === undefined) return []
  const visible = new Set(onSurface)
  // Ownership is read off the ledger, not off the surface. A call belongs to the assistant message
  // written in the same settlement transaction, and that is a fact about the rows; inferring it as
  // "the newest *surviving* assistant before this row" re-attributes a call to the previous
  // survivor the moment a summary masks a message in the middle. That is exactly the mis-attachment
  // the derive side drops calls to avoid, so it is settled here rather than left to hold by luck.
  const rows = await scanAll((q) => s.scan(q), {
    fromSeq: first,
    toSeq: upto,
    type: ['assistant/message', 'tool/call'],
    lane: s.lane,
  })
  const out: Array<{
    assistantSeq: Seq
    toolUseId: string
    name: string
    args: unknown
    ordinal: number
  }> = []
  // One ascending pass: the owner of a call is the newest assistant message before it.
  let owner: Seq | undefined
  for (const row of rows) {
    if (row.type === 'assistant/message') {
      owner = row.seq
      continue
    }
    // A call whose own assistant message is no longer on the surface has no landing site: it is
    // dropped with the message rather than moved onto one that did not ask for it.
    if (owner === undefined || !visible.has(owner)) continue
    // A nested call (a tool's own `ctx.tools.invoke`) was never asked for by the model.
    if (isNestedCall(row.data)) continue
    const d = row.data as { toolUseId?: unknown; name?: unknown; args?: unknown; ordinal?: unknown }
    out.push({
      assistantSeq: owner,
      toolUseId: String(d.toolUseId),
      name: String(d.name),
      args: d.args,
      // The turn-wide ordinal the id was minted from, carried rather than recomputed downstream:
      // an array index disagrees with it the moment one turn has two assistant messages with calls.
      ordinal: Number(d.ordinal ?? 0),
    })
  }
  return out
}

/**
 * What the ledger says about the history a request renders, beyond the rows themselves: which
 * assistant message asked for each tool use, and which model produced each signed message.
 */
export async function historyFacts(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
): Promise<Pick<DeriveInput, 'toolCalls' | 'producers'>> {
  return { toolCalls: await surfaceToolCalls(s), producers: await surfaceProducers(s, surface) }
}
