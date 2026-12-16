import { describe, expect, it } from 'vitest'
import { prepareInferenceRequest } from '../src/execution/turn/inference.js'
import type { PromptSection } from '../src/request/contribute.js'
import { sentPrefixOf } from '../src/request/prefix-window.js'
import { CompactionRunner } from '../src/step/compaction.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

const skills = (lines: string): PromptSection => ({
  id: 'skills',
  source: 'agnes/skills',
  order: 160,
  text: `Skills\n<available_skills>\n${lines}\n</available_skills>`,
})
const deferred = (lines: string): PromptSection => ({
  id: 'core:deferred-tools',
  source: 'core',
  order: 155,
  text: `Discover\n<available_deferred_tools>\n${lines}\n</available_deferred_tools>`,
})

async function fixture() {
  const provider = fakeProvider(Array.from({ length: 9 }, () => textTurn('reply')))
  const { session } = await openSession({ provider })
  let live: PromptSection[] = []
  const context = async (sections: PromptSection[]) => ({
    sections: [...sections, ...live],
    additionalContext: '',
    untrustedContext: '',
  })
  session.hooks = { ...session.hooks, context, refreshContext: context }
  async function enqueue() {
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hello' }], actor })
  }
  async function turn(sections: PromptSection[], queued = false) {
    live = sections
    if (!queued) await enqueue()
    const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(result.reason).toBe('completed')
    const last = provider.requests.at(-1)
    if (!last) throw new Error('missing request')
    return {
      system: last.system,
      tail: JSON.stringify(last.messages),
      target: { route: last.route, model: last.model },
    }
  }
  return {
    session,
    enqueue,
    turn,
    preview: async (sections: PromptSection[]) => {
      live = sections
      return prepareInferenceRequest(session)
    },
  }
}

describe('sent prefix windows', () => {
  it('keeps both catalogs on the first sent version and sends the entire difference once per change', async () => {
    const { turn } = await fixture()
    const baseline = [deferred('alpha — first'), skills('one\tfirst\ntwo\tsecond')]
    const first = await turn(baseline)
    const later = [deferred('bravo — late'), skills('one\tupdated\nthree\tthird')]
    const second = await turn(later)
    expect(second.system).toBe(first.system)
    expect(second.tail).toContain('core:skills-delta')
    expect(second.tail).toContain('updated')
    expect(second.tail).toContain('third')
    expect(second.tail).toContain('two')
    expect(second.tail).toContain('core:deferred-tools-delta')
    expect(second.tail).toContain('bravo')
    expect(second.tail).toContain('alpha')
    expect((await turn(later)).tail.match(/core:skills-delta/g)).toHaveLength(1)
    const third = await turn([later[0]!, skills('one\tupdated\nthree\tthird\nfour\tfourth')])
    expect(third.system).toBe(first.system)
    expect(third.tail.match(/one\\tupdated/g)).toHaveLength(2)
    expect(third.tail.match(/third/g)).toHaveLength(2)
    expect(third.tail).toContain('fourth')
    const clear = await turn(baseline)
    expect(clear.tail.match(/This context item no longer applies/g)).toHaveLength(2)
    expect((await turn(baseline)).tail.match(/This context item no longer applies/g)).toHaveLength(2)
  })

  it('ignores abandoned preparations, freezes empty sections and refreshes after a replacement', async () => {
    const { session, enqueue, turn, preview } = await fixture()
    await enqueue()
    await session.acceptInput()
    const draft = await preview([skills('abandoned\tnever sent')])
    if ('phase' in draft) throw new Error('missing preview')
    expect(sentPrefixOf(session, draft.request.model, session.lastSeq)).toBeUndefined()
    const first = await turn([], true)
    expect(first.system).not.toContain('abandoned')
    expect(first.tail).not.toContain('never sent')
    const next = [skills('late\tfrom workspace'), deferred('search — connected')]
    const second = await turn(next)
    expect(second.system).toBe(first.system)
    expect(second.tail).toContain('late')
    expect(second.tail).toContain('connected')
    expect(sentPrefixOf(session, second.target, session.lastSeq)).toBeDefined()
    expect(sentPrefixOf(session, second.target, 0)).toBeUndefined()
    expect(sentPrefixOf(session, { ...second.target, route: 'other' }, session.lastSeq)).toBeUndefined()
    session.compaction = new CompactionRunner({
      plan: async ({ getSurface }) => {
        const nodes = getSurface()
        const first = nodes[0]
        const last = nodes.find((n) => n.type === 'assistant/message')
        const kept = nodes.find((n) => n.seq > (last?.seq ?? 0))
        if (!first || !last || !kept) throw new Error('missing complete turn')
        return {
          keepFromSeq: kept.seq,
          summarizeRange: [first.seq, last.seq],
          prompts: { system: 'Summary', history: 'Summarize the previous turn' },
          maxTokens: 100,
          details: { readFiles: [], modifiedFiles: [] },
        }
      },
      onCompact: async () => undefined,
    })
    await session.requestCompaction({ actor, admissionId: 'refresh-window' })
    await expect(
      session.run({ until: 'turn-end', signal: new AbortController().signal }),
    ).resolves.toMatchObject({ reason: 'completed' })
    expect(session.surface().some((n) => n.kind === 'summary')).toBe(true)
    expect(sentPrefixOf(session, second.target, session.lastSeq)).toBeUndefined()
    const fresh = await turn(next)
    expect(fresh.system).toContain('from workspace')
    expect(fresh.system).toContain('connected')
  })
})
