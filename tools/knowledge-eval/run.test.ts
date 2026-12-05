import { describe, expect, it } from 'vitest'
import { anscheckPrompt } from './judge.js'
import { ARMS, buildPrompt, type Item, type RunResult, shardOf, summarizeLedger, unscoredReason } from './run.js'

const prompts = {
  longmemeval: '{material} Today is {date}. Question: {question}',
  longmemevalMaterialArmA: 'The folder `sessions/` holds my past chats.',
}
const item: Item = {
  id: 'lme:x',
  benchmark: 'longmemeval',
  stratum: 'knowledge-update',
  question: 'Where do I live now?',
  answer: 'Paris',
  material: 'lme_x',
  promptTemplate: 'longmemeval',
  promptFields: { date: '2023/06/25 (Sun) 13:22', question: 'Where do I live now?' },
}

describe('knowledge eval runner', () => {
  it('builds the prompt from the template, the arm sentence and the item fields only', () => {
    const arm = ARMS.a
    if (!arm) throw new Error('arm a is missing')
    expect(buildPrompt(item, prompts, arm)).toBe(
      'The folder `sessions/` holds my past chats. Today is 2023/06/25 (Sun) 13:22. Question: Where do I live now?',
    )
    expect(() => buildPrompt({ ...item, promptFields: {} }, prompts, arm)).toThrow(/date missing/)
  })

  it('splits items into disjoint shards that cover all of them', () => {
    const all = [1, 2, 3, 4, 5, 6, 7]
    const shards = [1, 2, 3].map((i) => shardOf(all, `${i}/3`))
    expect(shards.flat().sort()).toEqual(all)
    expect(shards[0]).toEqual([1, 4, 7])
    expect(() => shardOf(all, '4/3')).toThrow()
  })

  it('reads the last main-lane text, the tool calls with their results and the end reason', () => {
    const rows = [
      { seq: 1, ts: '', type: 'assistant/message', lane: null, origin: null, data: { content: [{ type: 'text', text: 'looking' }] } },
      { seq: 2, ts: '', type: 'tool/call', lane: null, origin: null, data: { name: 'grep', toolUseId: 't1', args: { pattern: 'Paris' } } },
      { seq: 3, ts: '', type: 'tool/result', lane: null, origin: null, data: { toolUseId: 't1', content: [{ type: 'text', text: 'hit' }] } },
      { seq: 4, ts: '', type: 'assistant/message', lane: 'side', origin: null, data: { content: [{ type: 'text', text: 'title' }] } },
      { seq: 5, ts: '', type: 'assistant/message', lane: 'main', origin: null, data: { content: [{ type: 'text', text: 'Paris' }] } },
      { seq: 6, ts: '', type: 'turn/end', lane: null, origin: null, data: { reason: 'completed' } },
    ]
    const s = summarizeLedger(rows)
    expect(s.answer).toBe('Paris')
    expect(s.endReason).toBe('completed')
    expect(s.calls).toEqual([{ name: 'grep', args: { pattern: 'Paris' }, isError: false, preview: 'hit', resultChars: 3 }])
  })

  it('leaves infrastructure ends, timeouts and blocked turns unscored, and scores the rest', () => {
    const base = { endReason: 'completed', timedOut: false } as RunResult
    expect(unscoredReason(base)).toBeUndefined()
    expect(unscoredReason({ ...base, timedOut: true })).toBe('timeout')
    expect(unscoredReason({ ...base, infraFailed: { reason: 'HTTP 502' } })).toBe('infra: HTTP 502')
    expect(unscoredReason({ ...base, blocked: ['x'] })).toBe('blocked: x')
  })

  it('uses the official judge template for each question kind', () => {
    expect(anscheckPrompt('knowledge-update', 'Q', 'A', 'R', false)).toContain('updated answer is the required answer')
    expect(anscheckPrompt('multi-session', 'Q', 'A', 'R', true)).toContain('correctly identifies the question as unanswerable')
    expect(() => anscheckPrompt('other', 'Q', 'A', 'R', false)).toThrow()
  })
})
