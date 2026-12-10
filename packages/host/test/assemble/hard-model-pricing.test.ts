import { CompactionRunner } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, textTurn } from '@agnes/core/testkit'
import { modelRuntime } from '@agnes/host-providers/assemble/model-runtime'
import { localOpenAIAdapter } from '@agnes/model-adapters'
import { expect, it, vi } from 'vitest'

it.each(['primary', 'summary'] as const)(
  'enforces the discovered tariff through the Host wrapper for %s dispatch',
  async (kind) => {
    vi.stubGlobal('fetch', async () => Response.json({ data: [{ id: 'default' }] }))
    try {
      for (const rate of [undefined, 0, 1, 1_000_000]) {
        const adapter = await localOpenAIAdapter.create({
          routes: [
            {
              route: 'default',
              baseUrl: 'http://localhost/v1',
              api: 'local-openai',
              models: [],
              compat: {
                keyless: true,
                discover: true,
                modelDefaults: {
                  contextWindow: 128000,
                  maxTokens: 256,
                  ...(rate === undefined
                    ? {}
                    : { cost: { input: rate, output: rate, cacheRead: rate, cacheWrite: rate } }),
                },
              },
            },
          ],
        })
        const rows = [...(await adapter.models('default'))]
        const provider = fakeProvider([
          textTurn('A concise summary.').map((e) => (e.type === 'usage' ? { ...e, credits: 0 } : e)),
        ])
        provider.models = () => rows
        provider.bindPricing = vi.fn(() => 10)
        provider.count = vi.fn(async (req) => ({
          source: 'provider' as const,
          tokens: 501,
          boundHash: req.derivedHash,
        }))
        const wrapped = modelRuntime(
          {
            provider,
            contractForModel: () => ({ contract_id: null, parser_version: '1' }),
            dispose: async () => {},
          },
          () => {},
        )
        try {
          const { session, log } = await openSession({
            provider: wrapped.provider,
            seams: fakeSeams({
              billing: { projected: async () => ({ credits: 0, creditSource: 'estimated' }) },
            }),
          })
          const turn = (hard: boolean) =>
            session.enqueue('next-turn', {
              actor,
              content: [{ type: 'text', text: 'Describe the scene.' }],
              ...(hard ? { budget: 5, hardBudget: true } : {}),
            })
          if (kind === 'summary') {
            await turn(false)
            await session.run({ until: 'turn-end', signal: session.ac.signal })
            session.preset.model.id.compaction = 'default'
            session.preset.model.route.compaction = 'default'
            session.compaction = new CompactionRunner({
              plan: async (payload) => {
                const nodes = payload.getSurface()
                return {
                  keepFromSeq: nodes.at(-1)!.seq,
                  summarizeRange: [nodes[0]!.seq, nodes.at(-2)!.seq],
                  prompts: { system: 'Summarize.', history: 'Prior history.' },
                  details: { readFiles: [], modifiedFiles: [] },
                  maxTokens: 64,
                }
              },
              onCompact: async () => {},
            })
          }
          await turn(true)
          const before = provider.calls
          await wrapped.run(async () => {
            if (kind === 'primary') {
              await session.run({ until: 'turn-end', signal: session.ac.signal })
              return
            }
            await session.step()
            const op = session.op()!
            if (op.phase.kind !== 'checkpoint') throw Error('expected a checkpoint')
            await session.transition([], {
              ...op,
              phase: { kind: 'compaction', reason: 'requested', resumeAfter: op.phase },
            })
            await session.runCompaction()
          })
          const allowed = rate === 0 || rate === 1
          expect(provider.calls - before, `rate=${rate}`).toBe(allowed ? 1 : 0)
          if (rate === 1 || rate === 1_000_000) expect(provider.bindPricing).toHaveBeenCalled()
          const ends = await log.scan({ type: 'turn/end', limit: 1, order: 'desc' })
          if (!allowed) expect(ends[0]?.data).toMatchObject({ reason: 'budget' })
          await log.close()
        } finally {
          await wrapped.dispose()
        }
      }
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
