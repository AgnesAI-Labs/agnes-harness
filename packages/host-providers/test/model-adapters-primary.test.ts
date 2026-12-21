import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createProvider, NullContractStore, PiAdapter } from '@agnes/ai'
import { FakeAdapter, fakeModel } from '@agnes/ai/testkit'
import { Context } from '@agnes/cordis'
import { actor, fakeSeams, openSession } from '@agnes/core/testkit'
import { modelAdapterKind } from '@agnes/extension-api'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { expect, it, vi } from 'vitest'
import { ModelAdapterRegistry } from '../src/assemble/model-adapters.js'
import { modelRuntime } from '../src/assemble/model-runtime.js'

const scenarios = [
  ['v1', 'bounds'],
  ['structured', 'bounds'],
  ['v1', 'unpriced'],
  ['v1', 'invalid price'],
  ['v1', 'unit'],
  ['v1', 'hundred'],
  ['v1', 'reprice'],
  ['structured', 'reprice'],
  ['v1', 'late reprice'],
  ['structured', 'late reprice'],
  ['structured', 'bytes'],
  ['structured', 'window'],
  ['structured', 'small prompt'],
  ['v1', 'balance'],
  ['v1', 'ungated'],
  ['v1', 'missing output evidence'],
  ['v1', 'unproven route'],
  ['v1', 'window'],
  ['v1', 'small prompt'],
  ['v1', 'bytes'],
] as const

it.each(scenarios)(
  'admits the registered primary transport against its held quote (%s, %s)',
  async (format, mode) => {
    let sent = 0,
      body = ''
    const prefix = 'test model contract '.repeat(200)
    const contractId = mode === 'bounds' ? 'fixture@1' : null
    const server = createServer(async (req, res) => {
      for await (const part of req) body += part.toString()
      sent++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = {
        id: 'loopback',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'm',
        choices: [{ index: 0, delta: { content: 'ready' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
      }
      res.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing loopback port')
    const root = new Context()
    const registry = new ModelAdapterRegistry(root)
    const storage = createSqliteStorage({ file: ':memory:' })
    let close: (() => Promise<void>) | undefined
    try {
      const route = 'default',
        api = mode === 'unproven route' ? 'bedrock-converse-stream' : 'openai-completions',
        baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
      const record = fakeModel({
        id: 'm',
        route,
        api,
        baseUrl,
        maxTokens: 100,
        contextWindow: mode === 'window' || mode === 'small prompt' ? 768 : 128000,
        contract_id: contractId,
        ...(mode !== 'ungated' ? { inputLimits: { maxRequestBytes: mode === 'bytes' ? 1 : 131072 } } : {}),
        cost: { input: 1, output: 1, cacheWrite: 1, cacheRead: 1 },
      })
      const decl = { route, api, baseUrl, credentialRef: 'secret://fixture/key', models: [record] }
      root.providers.registerHost(modelAdapterKind, '@agnes/host', {
        id: api,
        version: '1.0.0',
        wireApi: api,
        capabilities: { tools: true, streaming: true, imageInput: false },
        create: (config) => {
          if (mode !== 'ungated' && mode !== 'missing output evidence')
            return new PiAdapter({ manualRoutes: [...config.routes], maxRetries: 0 })
          const fake = new FakeAdapter({ id: api, routes: [decl], models: { [route]: [record] } })
          fake.localBounds = (_route, wire) => ({
            inputTokens: 1000,
            requestBytes: Buffer.byteLength(JSON.stringify(wire)),
            ...(mode === 'ungated' ? { outputTokens: wire.sampling?.maxTokens ?? null } : {}),
          })
          return fake
        },
      })
      const instance = await registry.create(api, { routes: [decl] })
      let factor = mode === 'hundred' ? 100 : mode === 'invalid price' ? Number.NaN : 1
      const provider = createProvider({
        adapters: [instance.adapter],
        routes: { primary: { route, model: 'm' } },
        contract: contractId
          ? {
              prefixHash: () => createHash('sha256').update(prefix).digest('hex'),
              prefixBytes: () => Buffer.from(prefix),
              tools: () => [],
              syntax: () => ({ toolCallFormats: ['native'] }),
            }
          : new NullContractStore(),
        secrets: () => 'loopback-key',
        parserVersion: '1',
        clock: Date.now,
        ...(mode === 'unpriced'
          ? {}
          : {
              pricing: {
                get creditsPerUsd() {
                  return factor
                },
              },
            }),
      })
      if (
        ['unit', 'hundred', 'reprice', 'late reprice', 'unpriced', 'invalid price', 'ungated'].includes(mode)
      )
        provider.count = async (wire) => ({ source: 'provider', boundHash: wire.derivedHash, tokens: 1000 })
      // Exercise transport bounds independently of a route's optional text counter.
      if (mode === 'bounds') delete provider.count
      if (mode === 'late reprice') {
        const infer = provider.infer.bind(provider)
        provider.infer = (wire, opts) =>
          infer(wire, {
            ...opts,
            beforePhysicalSend: async (attempt, transport) => {
              const verify = await opts.beforePhysicalSend!(attempt, transport)
              factor = 100
              return verify
            },
          })
      }
      const runtime = modelRuntime(
        {
          provider,
          contractForModel: () => ({ contract_id: contractId, parser_version: '1' }),
          dispose: instance.dispose,
        },
        () => {},
      )
      const pins = {
        assembly: 'layered',
        summary: 'structured-sync',
        refs: 'scoped-v1',
        results: 'typed',
      } as const
      const { session } = await openSession({
        provider: runtime.provider,
        seams: fakeSeams(),
        contract: { contract_id: contractId, parser_version: '1' },
        tracked: {
          storage,
          ...(format === 'structured'
            ? {
                contextPipeline: pins,
                contextStart: [
                  {
                    type: 'session/start',
                    actor,
                    origin: 'system',
                    trust: 'trusted',
                    data: {
                      key: 'k',
                      agnesVersion: 'test',
                      contextPipeline: pins,
                      preset: null,
                      resolvedProfileHash: null,
                    },
                  },
                ],
              }
            : {}),
        },
        ...(format === 'structured'
          ? {
              historyAuthorizer: { authorize: () => ({ allow: true, authEpoch: 'a'.repeat(64) }) },
              resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => ({
                ctx: {
                  principal: 'p',
                  workspace: 'w',
                  workspaceBindingHash: 'a'.repeat(64),
                  viewSession: session,
                  viewIncarnation: incarnation,
                  lane,
                  purpose,
                },
                current: () => true,
                deps: [],
                snapshot: {} as import('@agnes/core-common/context-pipeline').VerifiedAuthSnapshot,
              }),
            }
          : {}),
      })
      close = async () => {
        await session.close()
        await runtime.dispose()
      }
      const debits: { permitId: string; qMicro: bigint }[] = []
      const reserve = storage.reserve.bind(storage)
      vi.spyOn(storage, 'reserve').mockImplementation(async (q) => {
        const result = await reserve(q)
        if (result.ok) debits.push({ permitId: result.permitId, qMicro: q.qMicro })
        if (mode === 'reprice') factor = 100
        return result
      })
      session.preset.treeBudgetCredits = mode === 'balance' ? 0.000001 : mode.endsWith('reprice') ? 0.01 : 2
      vi.spyOn(session.d.runtime, 'billingProjected').mockResolvedValue({
        credits: 0,
        creditSource: 'estimated',
      })
      const prompt = mode === 'window' ? 'Read status. '.repeat(200) : 'Read status.'
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: prompt }] })
      const result = await runtime.run(() =>
        session.run({ until: 'turn-end', signal: new AbortController().signal }),
      )
      if (mode === 'bounds') {
        expect(body).toContain(prefix)
        const probe = {
          kind: 'inference' as const,
          slot: 'primary' as const,
          route,
          model: 'm',
          sessionKey: 'test',
          contractId,
          system: 'check',
          sections: [],
          messages: [],
          tools: [],
          derivedHash: 'a'.repeat(64),
        }
        expect(runtime.provider.localBounds!(probe)!.requestBytes).toBeGreaterThan(Buffer.byteLength(prefix))
        await instance.dispose()
        expect(() => instance.adapter.localBounds!(route, probe)).toThrow(/disposed/)
      }
      const success = ['unit', 'hundred', 'bounds', 'small prompt', 'unpriced'].includes(mode)
      expect(sent).toBe(success ? 1 : 0)
      if (success) expect(result.reason).toBe('completed')
      if (mode === 'unit' || mode === 'hundred' || mode === 'unpriced' || mode.endsWith('reprice'))
        expect(debits[0]?.qMicro).toBe(1100n * BigInt(mode === 'hundred' ? 100 : 1))
      if (mode.endsWith('reprice') || mode === 'invalid price')
        expect(await storage.peekReservation!(debits[0]!.permitId)).toMatchObject({ status: 'released' })
      if (mode === 'unpriced' || mode === 'invalid price')
        expect(runtime.provider.catalogPricing?.(route, 'm')).toBeUndefined()
      if (mode === 'unproven route' || mode === 'missing output evidence') {
        expect(result.reason).toBe('budget')
        expect(debits).toEqual([])
      }
      if (mode === 'ungated')
        expect(result).toMatchObject({
          reason: 'error',
          error: { code: 'AUTH', message: 'Physical model send unavailable' },
        })
    } finally {
      await close?.()
      await storage.close()
      await root.fiber.dispose()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  },
)
