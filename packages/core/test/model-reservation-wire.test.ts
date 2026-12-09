import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider, NullContractStore, PARSER_VERSION, PiAdapter } from '@agnes/ai'
import { fakeModel } from '@agnes/ai/testkit'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { ReserveRequest } from '@agnes/extension-api'
import { createProductionImageInputTokenFallback } from '@agnes/host'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { Provider } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createSideCallPort } from '../src/loop/side-call.js'
import { actor, openSession } from './helpers/open-session.js'

const png = {
  type: 'image' as const,
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  mimeType: 'image/png',
}
function latch() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { resolve, promise }
}
const cases = [
  'side price change',
  'side output clamp',
  'side serializer override',
  'side final serializer override',
  'side responses minimum',
  'side responses unbounded',
  'primary uncapped responses bounded',
  'primary uncapped responses unbounded',
  'side image',
  'side image instructions',
  'side legacy replay',
  'side shared siblings',
  'side scoped siblings',
  'priced image instructions',
  'unlisted remint headroom',
  'side contract prefix',
  'primary dropped response',
  'primary reserve crash',
  'side reserve crash',
  'priced image',
  'priced image with contract',
  'unlisted window overflow',
  'unlisted window fits',
  'unlisted window implicit output',
] as const

it.each(cases)('funds the physical request across %s', async (mode) => {
  const bodies: Array<{ max_tokens?: number; max_completion_tokens?: number; max_output_tokens?: number }> =
    []
  const received = latch()
  const reply = latch()
  const siblings = mode.endsWith('siblings')
  const responses = mode.includes('responses') || mode.includes('instructions')
  const server = createServer(async (req, res) => {
    const bytes = []
    for await (const chunk of req) bytes.push(Buffer.from(chunk))
    bodies.push(JSON.parse(Buffer.concat(bytes).toString()))
    received.resolve()
    if (siblings) await reply.promise
    if (mode === 'primary dropped response') return req.socket.destroy()
    const chunk = {
      id: 'answer',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'm',
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (responses) {
      const frames = [
        { type: 'response.created', response: { id: 'resp' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: 'msg', role: 'assistant', content: [] },
        },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
        {
          type: 'response.completed',
          response: {
            id: 'resp',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1000, output_tokens: 1, total_tokens: 1001 },
          },
        },
      ]
      res.end(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
      return
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    res.end(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001 },
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  const dir = mkdtempSync(join(tmpdir(), 'agnes-model-reservation-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  let current: Awaited<ReturnType<typeof openSession>>['session'] | undefined
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('no loopback listener')
    const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
    const contractId = mode.includes('contract') ? 'model:contract' : null
    const unlisted = mode.startsWith('unlisted')
    const rates = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }
    const model = fakeModel({
      id: 'm',
      route: 'default',
      baseUrl,
      input: ['text', 'image'],
      cost: rates,
      contextWindow: 128000,
      maxTokens: 100,
      contract_id: contractId,
      ...(mode.includes('instructions') ? { samplingParams: { instructions: 'p'.repeat(63000) } } : {}),
      ...(mode.endsWith('serializer override') ? { samplingParams: { max_completion_tokens: 2000 } } : {}),
      ...(mode.endsWith('responses unbounded') ? { compat: { supportsMaxOutputTokens: false } } : {}),
    })
    const adapter = new PiAdapter({
      manualRoutes: [
        {
          route: 'default',
          api: responses ? 'openai-responses' : 'openai-completions',
          credentialRef: 'secret://fixture/model',
          baseUrl,
          models: [model],
        },
      ],
      maxRetries: 1,
    })
    const prefix = 'policy'.repeat(5000)
    const pricing = { creditsPerUsd: 1 }
    const physical = createProvider({
      adapters: [adapter],
      routes: { primary: { route: 'default', model: 'm' } },
      contract: contractId
        ? {
            prefixHash: () => sha256Hex(prefix),
            prefixBytes: () => new TextEncoder().encode(prefix),
            tools: () => [],
            syntax: () => ({ toolCallFormats: ['native'] }),
          }
        : new NullContractStore(),
      secrets: () => 'fixture',
      clock: Date.now,
      pricing,
    })
    const image = mode.includes('image')
    const measured = new Map<number | undefined, number>()
    const provider: Provider = unlisted
      ? {
          models: () => [],
          infer: physical.infer.bind(physical),
          ...(mode === 'unlisted remint headroom'
            ? {
                localBounds(wire: Parameters<NonNullable<Provider['localBounds']>>[0]) {
                  const bounds = physical.localBounds!(wire)
                  if (bounds) measured.set(wire.sampling?.maxTokens, bounds.inputTokens)
                  return bounds
                },
              }
            : {}),
        }
      : physical
    if (!image && mode !== 'side contract prefix' && mode !== 'unlisted remint headroom')
      provider.count = async (wire) => ({
        source: 'provider',
        boundHash: wire.derivedHash,
        tokens: unlisted ? 3000 : 1000,
      })
    if (mode === 'side final serializer override') {
      const measure = provider.localBounds!.bind(provider)
      provider.localBounds = (wire) => {
        const bounds = measure(wire)
        return bounds && { ...bounds, outputTokens: 100 }
      }
    }
    const preset = presetDefaults()
    preset.treeBudgetCredits = image || unlisted ? 1 : mode === 'side price change' ? 0.01 : 0.0012
    if (mode.startsWith('side image') || siblings || mode.startsWith('primary uncapped'))
      preset.treeBudgetCredits = null
    if (mode.startsWith('primary uncapped')) delete preset.model.maxTokens
    preset.model.id.primary = 'm'
    if (unlisted) {
      preset.model.contextWindow = { primary: mode === 'unlisted remint headroom' ? 8192 : 4096 }
      if (mode === 'unlisted window implicit output' || mode === 'unlisted remint headroom')
        delete preset.model.maxTokens
      else preset.model.maxTokens = mode === 'unlisted window fits' ? 100 : 4096
    }
    const open = async (writerRunId: string, key = 'root') => {
      const { session } = await openSession({
        provider,
        tracked: { storage },
        key,
        preset,
        writerRunId,
        contract: { contract_id: contractId, parser_version: PARSER_VERSION },
        imageInputTokenFallback: createProductionImageInputTokenFallback(),
      })
      vi.spyOn(session.d.runtime, 'billingProjected').mockResolvedValue({
        credits: unlisted ? 0.01 : 0,
        creditSource: 'estimated',
      })
      current = session
      return session
    }
    let session = await open('first')
    await session.enqueue('next-turn', { actor, content: image ? [png] : [{ type: 'text', text: 'Hello' }] })
    await session.acceptInput()
    const held: ReserveRequest[] = []
    const reserve = storage.reserve.bind(storage)
    let crash = mode.endsWith('reserve crash')
    vi.spyOn(storage, 'reserve').mockImplementation(async (q) => {
      const result = await reserve(q)
      if (result.ok) {
        held.push(q)
        if (mode === 'side price change') pricing.creditsPerUsd = 100
        if (crash) throw Error('writer lost after sqlite commit')
      }
      return result
    })
    const invoke = async (id: string, owner = session, message = 'hello') => {
      if (!mode.startsWith('side')) return session.runInference()
      const port = createSideCallPort(owner)
      const call = await port.prepare({
        invocationId: id,
        label: 'lookup',
        target: { route: 'default', model: 'm' },
        messages: [{ role: 'user', content: image ? [png] : [{ type: 'text', text: message }] }],
        ...(mode === 'side legacy replay' ? {} : { sampling: { maxTokens: responses ? 1 : 2000 } }),
      })
      if (mode === 'side legacy replay') {
        // A pre-clamp ledger hashed the caller's omitted sampling. Pin that historical contract.
        expect(call.requestHash).toBe(
          sha256Hex(
            canonicalJson({
              label: 'lookup',
              target: call.target,
              system: '',
              messages: [{ role: 'user', content: [{ type: 'text', text: message }] }],
              payload: undefined,
              sampling: undefined,
              output: 'text',
              deadlineMs: 10000,
            }),
          ),
        )
      }
      return port.invoke(call, owner.ac.signal)
    }
    const permit = (q: ReserveRequest) =>
      storage.lookupReservationByIdentity!(q.rootTaskId, q.effectId, q.requestHash)
    if (siblings) {
      const rootCap = mode === 'side shared siblings' ? 1200n : 10000n
      await storage.ensureRootScope('shared', rootCap)
      const child = async (key: string) => {
        const admitted = await storage.createDelegatedChild({
          fresh: true,
          parentKey: 'root',
          childKey: key,
          rootTaskId: 'shared',
          runtimeOwnerSessionKey: 'root',
          treeCapMicro: rootCap,
          childCapMicro: mode === 'side scoped siblings' ? 5000n : null,
          kind: 'spawn',
          boundarySeq: 1,
          creationId: key,
          generationDepth: 1,
          generationLimit: 2,
          maxFanOut: 4,
          inputHash: sha256Hex(key),
          inputText: 'fixture',
          cwd: '/w',
          actorId: 'u',
          isolation: 'shared',
          workspaceId: key,
          writerRunId: key,
        })
        expect(admitted.status).toBe('created')
        const childSession = await open(key, key)
        await childSession.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'lookup' }] })
        await childSession.acceptInput()
        return childSession
      }
      const a = await child('sibling-a'),
        b = await child('sibling-b')
      const pending = invoke('lookup-1', a)
      try {
        await Promise.race([
          received.promise,
          pending.then(() => {
            throw Error('sibling failed before dispatch')
          }),
        ])
        expect(await invoke('lookup-1', b)).toMatchObject({ status: 'refused' })
        await b.close()
        const reopened = await open('b-again', b.key)
        await reopened.close()
        expect(await permit(held[0]!)).toMatchObject({ status: 'held', qMicro: 1100n })
        reply.resolve()
        expect(await pending).toMatchObject({ status: 'ok' })
        expect(await permit(held[0]!)).toMatchObject({ status: 'settled' })
        expect(bodies).toHaveLength(1)
      } finally {
        reply.resolve()
        await pending
        await a.close()
        await b.close()
        await session.close()
      }
      return
    }
    if (crash) {
      await expect(invoke('first')).rejects.toThrow('writer lost')
      expect(held).toHaveLength(1)
      expect(await permit(held[0]!)).toMatchObject({ status: 'held', qMicro: 1100n })
      expect(bodies).toHaveLength(0)
      await session.close()
      crash = false
      session = await open('second')
      expect(await permit(held[0]!)).toMatchObject({ status: 'released' })
      if (session.op() && !session.turn) await session.rehydrateTurn(session.op()!)
      await invoke('fresh')
      expect(bodies).toHaveLength(1)
      return
    }
    const outcome = await invoke('first')
    if (mode === 'side legacy replay') {
      await session.close()
      session = await open('upgraded')
      expect(await invoke('first')).toMatchObject({ status: 'ok', replayed: true })
      await expect(invoke('first', session, 'different')).rejects.toMatchObject({ code: 'E_RELATION' })
      expect(bodies).toHaveLength(1)
    } else if (mode === 'side price change' || mode === 'side final serializer override') {
      expect(bodies).toHaveLength(0)
      expect(await permit(held[0]!)).toMatchObject({ status: 'released', qMicro: 1100n })
    } else if (
      mode.includes('instructions') ||
      mode === 'side serializer override' ||
      mode.endsWith('responses unbounded') ||
      mode === 'side contract prefix' ||
      mode === 'priced image with contract' ||
      mode === 'unlisted window overflow'
    ) {
      expect(bodies).toHaveLength(0)
      expect(held).toHaveLength(0)
    } else {
      expect(bodies).toHaveLength(1)
      if (mode === 'primary uncapped responses bounded') expect(bodies[0]?.max_output_tokens).toBe(100)
      if (mode === 'side responses minimum') {
        expect(outcome).toMatchObject({ status: 'ok' })
        expect(bodies[0]?.max_output_tokens).toBe(16)
        expect(await permit(held[0]!)).toMatchObject({ qMicro: 1016n })
      }
      if (mode === 'side image') {
        expect(outcome).toMatchObject({ status: 'ok' })
        expect(JSON.stringify(bodies[0])).toContain(png.data)
      }
      if (mode === 'unlisted remint headroom') {
        const sentCap = bodies[0]?.max_tokens ?? bodies[0]?.max_completion_tokens
        expect(sentCap).toBeGreaterThan(0)
        const firstCap = 8192 - measured.get(undefined)!
        expect(measured.get(firstCap)! + firstCap).toBeGreaterThan(8192)
        expect(measured.get(sentCap)! + sentCap!).toBeLessThanOrEqual(8192)
      }
      if (mode === 'side output clamp') {
        expect(outcome).toMatchObject({ status: 'ok' })
        expect(bodies[0]?.max_tokens ?? bodies[0]?.max_completion_tokens).toBe(100)
        expect(await permit(held[0]!)).toMatchObject({ qMicro: 1100n })
      }
      if (mode === 'unlisted window implicit output')
        expect(bodies[0]?.max_tokens ?? bodies[0]?.max_completion_tokens).toBe(1096)
      if (mode === 'primary dropped response') expect(held).toHaveLength(1)
      if (mode === 'priced image') expect(JSON.stringify(bodies[0])).toContain(png.data)
    }
  } finally {
    await current?.close()
    await storage.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    rmSync(dir, { recursive: true, force: true })
  }
})
