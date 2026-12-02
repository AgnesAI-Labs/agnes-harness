import type { EventInput } from '@agnes/core-common/types'
import type { SessionImpl } from '../../src/step/session.js'
import { prepareSessionRules } from '../../src/step/session-rules.js'

/** Write a compact transaction around the test's chosen surface, just as commitReplace does. */
export async function checkpointRules(
  s: SessionImpl,
  text = 'summary',
  cut = s.surface(),
  edit: (event: EventInput) => EventInput = (event) => event,
  settlement?: 'matching' | 'foreign',
) {
  const { event } = await prepareSessionRules(s, cut)
  const start = cut[0]!.seq
  const end = cut.at(-1)!.seq
  const prev = (await s.scan({ type: 'turn/start', order: 'desc', limit: 1 }))[0]?.data as
    | { turn: number }
    | undefined
  const effect = () => s.effects.start({ kind: 'compaction', replay: 'never', slot: 'compaction' })
  const owner = settlement ? effect() : undefined
  const foreign = settlement === 'foreign' ? effect() : undefined
  const id = owner ? { effectId: owner.effectId } : {}
  await s.append([
    s.ev('turn/start', { turn: (prev?.turn ?? 0) + 1, trigger: 'prompt' }),
    ...(owner ? [owner.intent] : []),
    ...(foreign ? [foreign.intent] : []),
    s.ev('x/core/compaction-begin', { ...id, range: [start, end] }, { ignorable: true }),
    s.ev(
      'assistant/message',
      { content: [{ type: 'text', text }], stopReason: 'end_turn' },
      {
        origin: 'model',
        surfaceOp: { op: 'replace', start, end },
        sourceEventSeqs: cut.map((n) => n.seq),
      },
    ),
    ...(owner ? [(foreign ?? owner).settle('ok')] : []),
    s.ev('x/core/compaction-end', { ...id, tokensAfter: 1 }, { ignorable: true }),
    edit(event),
    ...(foreign && owner ? [owner.settle('ok')] : []),
    s.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
  ])
  return event
}
