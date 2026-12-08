import { type SessionLogImpl, sha256Hex } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import type { AuthDep, ContextSummaryData, SourceBlock } from '@agnes/protocol/gen/context-pipeline'
import { ev } from '../../host/test/adapters/events.js'

/** A real multi-source compaction batch. The marker's words differ from both physical selections. */
export async function issuePhysicalSummary(
  log: SessionLogImpl,
  text: string,
  extra: AuthDep[] = [],
  inherited?: SourceBlock,
) {
  const start = log.lastSeq + 1
  const support = 'calendar note'
  const user = ev('user/message', { content: [{ type: 'text', text: support }] })
  const original = ev(
    'assistant/message',
    { content: [{ type: 'text', text: '«' + text + '»' }], stopReason: 'end_turn' },
    { origin: 'model', sourceEventSeqs: [start] },
  )
  await log.append([user, original])
  const owner = { session: log.key, incarnation: log.contextIdentity!.incarnation, lane: 'main' }
  const dep = { origin: owner, requiredSeq: start }
  const block = async (
    id: number,
    body: string,
    lo: number,
    role: 'assistant' | 'user',
    eventId: string,
  ): Promise<SourceBlock> => {
    const seq = start + id - 1
    return {
      id,
      origin: { ...owner, seq, eventId },
      role,
      trust: 'trusted',
      purpose: 'owner-task',
      objectDigest: (await log.storage.integrityDigestAt!(log.key, seq))!,
      block: 0,
      bytes: [lo, lo + Buffer.byteLength(body)],
      spanSha: sha256Hex(body),
      deps: id === 1 ? [] : [dep, ...extra],
    }
  }
  const sources = [
    await block(1, support, 0, 'user', user.id),
    inherited ?? (await block(2, text, 2, 'assistant', original.id)),
  ]
  const batch = log.contextRefHighWater('main') + 1
  const prefix = 'r1.' + batch.toString(36) + '.'
  const rewrite = 'The calendar supports the recorded decision [1] [2].'
  const replace = ev(
    'assistant/message',
    { content: [{ type: 'text', text: rewrite }], stopReason: 'end_turn' },
    {
      origin: 'model',
      surfaceOp: { op: 'replace', start, end: start + 1 },
      sourceEventSeqs: [start, start + 1],
    },
  )
  const summary: ContextSummaryData['summary'] = {
    schema: 'agh.summary/1',
    language: 'en',
    rendererVersion: '1',
    sourceBlocks: sources,
    coreQuotes: [],
    effects: [],
    modelBlock: { text: rewrite, markers: [1, 2], deps: [dep, ...extra] },
    refTable: sources.map((s) => ({ source: s.id, provisionalId: s.id, ref: prefix + s.id })),
    coverage: { status: 'complete-for-range', omittedSources: [], gaps: [] },
  }
  const companion = ev(
    'x/core/context-summary',
    { ticketId: 'summary:' + batch, replaceEventId: replace.id, summary },
    { origin: 'system' },
  )
  await log.append(
    [
      ev('x/core/compaction-begin', {}, { origin: 'system', ignorable: true }),
      replace,
      companion,
      ev(
        'x/core/context-ref-batch',
        {
          batch,
          sourceEventId: companion.id,
          sourceOffset: -1,
          entries: sources.map((s) => ({
            source: s.id,
            block: s.block,
            byteBounds: s.bytes,
            spanSha: s.spanSha,
          })),
        },
        { origin: 'system' },
      ),
      ev('x/core/compaction-end', {}, { origin: 'system', ignorable: true }),
    ],
    { contextAuthority: createContextAppendAuthority(log) },
  )
  await log.fullVerified()
  const entry = log.contextRef('main', summary.refTable[1]!.ref!)!
  return { entry, companion, rewrite, sources }
}
