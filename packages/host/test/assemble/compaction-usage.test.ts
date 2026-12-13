import { createProvider, NullContractStore } from '@agnes/ai'
import { PiAdapter } from '@agnes/ai/model-adapter'
import { fakeModel } from '@agnes/ai/testkit'
import { createDefaultCompactionEngine } from '@agnes/base'
import { CompactionRunner } from '@agnes/core'
import { actor, testModelRecord, textTurn } from '@agnes/core/testkit'
import { fixture } from '@agnes/core/testkit/context-pipeline'
import { expect, it, vi } from 'vitest'

it.each(['structured-sync', 'structured-async'] as const)(
  'compacts a large completed turn when the retained tail would include its opening (%s)',
  async (summary) => {
    const received = (input: number) =>
      textTurn('Received.').map((e) => (e.type === 'usage' ? { ...e, tokens: { ...e.tokens, input } } : e))
    const repeat = summary === 'structured-async'
    const { session, provider, fake, log } = await fixture(
      [
        ...(repeat ? [received(6000), textTurn('The first batch was received [1].')] : []),
        received(21000),
        textTurn('The latest laboratory results are on file [1].'),
        textTurn('Continued.'),
      ],
      { summary },
    )
    provider.models = () => [testModelRecord({ contextWindow: 128000, maxTokens: 8192 })]
    session.preset.model.contextWindow = { primary: 32000 }
    session.preset.compaction.reserveTokens = 8000
    session.compaction = new CompactionRunner({
      engine: await createDefaultCompactionEngine().create(),
      onCompact: async () => {},
    })
    const turn = async (text: string) => {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
      const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect((await log.scan({ type: 'x/core/compaction-failed', limit: 3 })).map((e) => e.data)).toEqual([])
      expect(outcome.reason).toBe('completed')
    }
    if (repeat) await turn('The first batch was received by the laboratory. '.repeat(500))
    const large = 'The laboratory has recorded the latest results. '.repeat(1700)
    await turn(large)
    expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain(large)
    const current = 'Check the current batch against the previous results. '.repeat(350)
    await turn(current)
    const summaries = fake.requests.filter((wire) => wire.kind === 'summary')
    expect(summaries).toHaveLength(repeat ? 2 : 1)
    const sources = JSON.stringify(summaries.at(-1)?.messages)
    expect(sources).toContain(large)
    expect(sources).not.toContain('Check the current batch')
    const final = fake.requests.at(-1)
    const primary = JSON.stringify(final?.messages)
    expect(primary).toContain(current)
    expect(primary).not.toContain(large)
    expect(primary).toContain('The latest laboratory results are on file')
    expect(final?.sampling?.maxTokens).toBe(8192)
  },
)

it('settles three consecutive compactions with OpenAI inclusive usage and no write counter', async () => {
  const route = 'default',
    id = 'summary-test',
    baseUrl = 'http://127.0.0.1:1/v1',
    api = 'openai-completions'
  const model = fakeModel({
    id,
    route,
    api,
    baseUrl,
    contextWindow: 128000,
    maxTokens: 4096,
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
  })
  const adapter = new PiAdapter({
    manualRoutes: [{ route, baseUrl, api, models: [model], credentialRef: 'fixture' }],
    maxRetries: 0,
  })
  const target = { route, model: id }
  const provider = createProvider({
    adapters: [adapter],
    routes: { primary: target, compaction: target },
    contract: new NullContractStore(),
    secrets: () => 'fixture',
    parserVersion: '1',
    clock: Date.now,
    pricing: { creditsPerUsd: 1 },
  })
  const answer = 'The document records an observation [1].'
  const usage = { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens: 10 }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const data = { id: 'reply', object: 'chat.completion.chunk', model: id, created: 1 }
    const frames = [
      {
        ...data,
        choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }],
      },
      { ...data, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
    ]
    return new Response(
      frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  try {
    const { session: s, log } = await fixture([], { assembly: 'legacy', deps: { provider } })
    await s.setModel({ slot: 'primary', ...target })
    await s.setModel({ slot: 'compaction', ...target })
    s.compaction = new CompactionRunner({
      plan: async (p) => {
        const nodes = p.getSurface()
        return {
          keepFromSeq: nodes.at(-1)!.seq,
          summarizeRange: [nodes[0]!.seq, nodes.at(-2)!.seq],
          maxTokens: 400,
          prompts: { system: 'Summarize the document.', history: 'Preserve the facts.' },
          details: { readFiles: [], modifiedFiles: [] },
        }
      },
      onCompact: async () => {},
    })
    for (let i = 0; i < 3; i++) {
      await s.enqueue('next-turn', {
        actor,
        content: [
          { type: 'text', text: ('The document records the observation from day ' + i + '. ').repeat(250) },
        ],
      })
      const outcome = await s.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(
        outcome.reason,
        JSON.stringify((await log.scan({ type: 'turn/end', limit: 4 })).map((e) => e.data)),
      ).toBe('completed')
      await s.requestCompaction({ actor, admissionId: 'summary-' + i })
      await s.runCompaction()
      if (s.op()) await s.run({ until: 'turn-end', signal: new AbortController().signal })
      const summaries = await log.scan({ type: 'x/core/context-summary', limit: 4 })
      expect(
        summaries,
        JSON.stringify((await log.scan({ type: 'x/core/compaction-failed', limit: 4 })).map((e) => e.data)),
      ).toHaveLength(i + 1)
      expect(summaries.at(-1)?.data).toMatchObject({ summary: { modelBlock: { text: answer } } })
    }
    expect((await log.scan({ type: 'x/core/compaction-usage', limit: 4 })).map((r) => r.data)).toMatchObject(
      Array.from({ length: 3 }, () => ({
        buckets: { input: 600, cacheRead: 400, cacheWrite: 0, output: 10 },
      })),
    )
    const spend = (await log.scan({ type: 'cost/ledger', limit: 30 }))
      .map((r) => r.data as { purpose: string })
      .filter((d) => d.purpose === 'compaction')
    expect(spend).toMatchObject(
      Array.from({ length: 3 }, () => ({ creditSource: 'estimated', credits: expect.any(Number) })),
    )
  } finally {
    fetch.mockRestore()
  }
})
