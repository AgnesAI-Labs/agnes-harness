import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider, NullContractStore, PARSER_VERSION, PiAdapter } from '@agnes/ai'
import { fakeModel } from '@agnes/ai/testkit'
import { sha256Hex } from '@agnes/core-common/request/hash'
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
const cases = [
  'side price change',
  'side output clamp',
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
  const bodies: Array<{ max_tokens?: number; max_completion_tokens?: number }> = []
  const server = createServer(async (req, res) => {
    const bytes = []
    for await (const chunk of req) bytes.push(Buffer.from(chunk))
    bodies.push(JSON.parse(Buffer.concat(bytes).toString()))
    if (mode === 'primary dropped response') return req.socket.destroy()
    const chunk = {
      id: 'answer',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'm',
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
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
    })
    const adapter = new PiAdapter({
      manualRoutes: [
        {
          route: 'default',
          api: 'openai-completions',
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
    const image = mode.startsWith('priced image')
    const provider: Provider = unlisted
      ? { models: () => [], infer: physical.infer.bind(physical) }
      : physical
    if (!image && mode !== 'side contract prefix')
      provider.count = async (wire) => ({
        source: 'provider',
        boundHash: wire.derivedHash,
        tokens: unlisted ? 3000 : 1000,
      })
    const preset = presetDefaults()
    preset.treeBudgetCredits = image || unlisted ? 1 : mode === 'side price change' ? 0.01 : 0.0012
    preset.model.id.primary = 'm'
    if (unlisted) {
      preset.model.contextWindow = { primary: 4096 }
      if (mode === 'unlisted window implicit output') delete preset.model.maxTokens
      else preset.model.maxTokens = mode === 'unlisted window fits' ? 100 : 4096
    }
    const open = async (writerRunId: string) => {
      const { session } = await openSession({
        provider,
        tracked: { storage },
        key: 'root',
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
    const invoke = async (id: string) => {
      if (!mode.startsWith('side')) return session.runInference()
      const port = createSideCallPort(session)
      const call = await port.prepare({
        invocationId: id,
        label: 'lookup',
        target: { route: 'default', model: 'm' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        sampling: { maxTokens: 2000 },
      })
      return port.invoke(call, session.ac.signal)
    }
    const permit = (q: ReserveRequest) =>
      storage.lookupReservationByIdentity!(q.rootTaskId, q.effectId, q.requestHash)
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
    if (mode === 'side price change') {
      expect(bodies).toHaveLength(0)
      expect(await permit(held[0]!)).toMatchObject({ status: 'released', qMicro: 1100n })
    } else if (
      mode === 'side contract prefix' ||
      mode === 'priced image with contract' ||
      mode === 'unlisted window overflow'
    ) {
      expect(bodies).toHaveLength(0)
      expect(held).toHaveLength(0)
    } else {
      expect(bodies).toHaveLength(1)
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
