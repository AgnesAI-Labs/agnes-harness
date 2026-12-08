import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { actor, offlineBounds } from '@agnes/core/testkit'
import type { Provider } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createProvider, NullContractStore, PiAdapter } from '../../ai/src/index.js'
import {
  assertLoopbackOnly,
  fakeModel,
  installLoopbackOnly,
  restoreLoopbackOnly,
} from '../../ai/testkit/index.js'
import { layeredSession } from './fixtures/layered-session.js'

it('joins Core attempt fences to real Pi retries and the bytes received on each route', async () => {
  installLoopbackOnly()
  const hashes: string[] = []
  const replay: (string | undefined)[][] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = Buffer.concat(chunks)
    hashes.push(createHash('sha256').update(body).digest('hex'))
    if (hashes.length === 1) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"try again"}}')
      return
    }
    const { model, messages } = JSON.parse(body.toString()) as {
      model: string
      messages: { role: string; reasoning_content?: string }[]
    }
    replay.push(messages.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = {
      id: 'local',
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
    }
    if (hashes.length === 2)
      res.write(
        'data: ' +
          JSON.stringify({
            ...chunk,
            choices: [{ index: 0, delta: { reasoning_content: 'prior reasoning' }, finish_reason: null }],
          }) +
          '\n\n',
      )
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    res.write(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          ...(hashes.length === 2 || hashes.length === 5
            ? {
                usage: {
                  prompt_tokens: 17,
                  completion_tokens: 1,
                  total_tokens: 18,
                  prompt_tokens_details: { cached_tokens: hashes.length === 5 ? 0 : 8 },
                },
              }
            : {}),
        }) +
        '\n\n',
    )
    res.end('data: [DONE]\n\n')
  })
  let close: (() => Promise<void>) | undefined
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('loopback listener failed')
    const adapters = ['default', 'second'].map((route) => {
      const baseUrl = 'http://127.0.0.1:' + address.port + '/' + route
      const adapter = new PiAdapter({
        manualRoutes: [
          {
            route,
            baseUrl,
            api: 'openai-completions',
            credentialRef: 'secret://fixture/local',
            models: [fakeModel({ id: 'm', route, baseUrl })],
          },
        ],
        maxRetries: 1,
        sleep: async () => {},
      })
      return Object.assign(adapter, {
        localBounds: (_route: string, wire: Parameters<Provider['infer']>[0]) => offlineBounds(wire),
      })
    })
    const provider = createProvider({
      adapters,
      routes: { primary: { route: 'default', model: 'm' } },
      contract: new NullContractStore(),
      secrets: () => 'local-fixture',
      parserVersion: '1',
      clock: Date.now,
    })
    let refuse = false
    let delayReceipt = false
    let deliver: (() => unknown) | undefined
    let receiptReady!: () => void
    let resume!: () => void
    const captured = new Promise<void>((r) => {
      receiptReady = r
    })
    const interruptedStream = new Promise<void>((r) => {
      resume = r
    })
    const observedProvider: Provider = {
      ...provider,
      async *infer(wire, options) {
        if (!delayReceipt || !options.observeTerminal) {
          yield* provider.infer(wire, options)
          return
        }
        const observer = options.observeTerminal
        // Only delivery timing is controlled here. The real Pi decoder supplies the usage and attempt ID.
        const deferred = Object.assign((receipt: Parameters<typeof observer>[0]) => {
          deliver = () => observer(receipt)
          receiptReady()
        }, observer)
        for await (const event of provider.infer(wire, { ...options, observeTerminal: deferred })) {
          if (event.type === 'done') await interruptedStream
          yield event
        }
      },
    }
    const opened = await layeredSession({
      provider: observedProvider,
      beforePhysicalSend: async () => {
        if (refuse) throw new Error('gate closed')
      },
    })
    close = opened.close
    const { session } = opened
    const run = async () => {
      await opened.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
      return opened.session.run({ until: 'turn-end', signal: new AbortController().signal })
    }
    expect((await run()).reason).toBe('completed')
    expect((await run()).reason).toBe('completed')
    await session.setModel({ slot: 'primary', route: 'second', model: 'm' })
    expect((await run()).reason).toBe('completed')
    delayReceipt = true
    const interrupted = run()
    await captured
    const abort = session.abort(actor)
    resume()
    await Promise.all([interrupted, abort])
    await deliver!()
    delayReceipt = false
    refuse = true
    await run()
    expect(hashes).toHaveLength(5)
    expect(replay[1]).toContain('prior reasoning')
    expect(replay[2]).not.toContain('prior reasoning')
    const diagnostics = (
      await opened.log.scan({ type: 'x/core/context-breakdown', toSeq: session.lastSeq })
    ).flatMap(
      (e) =>
        (e.data as import('@agnes/core-common/context-diagnostics').ContextBreakdownDiag).diagnostics ?? [],
    )
    const ledger = diagnostics
      .filter((d) => d.decision === 'physical-attempt')
      .map((d) => JSON.parse(d.reason))
    const observations = diagnostics
      .filter((d) => d.decision === 'physical-prefix')
      .map((d) => JSON.parse(d.reason))
    expect(ledger.filter((d) => d.phase !== 'not_sent').map((d) => d.sentHash)).toEqual(hashes)
    expect(ledger.filter((d) => d.phase === 'not_sent')).toHaveLength(1)
    expect(observations.slice(0, 5).map((d) => d.sentHash)).toEqual(hashes)
    expect(observations.slice(0, 4).map((d) => [d.inputTotal, d.cachedRead, d.conditional])).toEqual([
      [null, null, false],
      [17, 8, true],
      [null, null, true],
      [null, null, false],
    ])
    const last = observations.filter((d) => d.sentHash === hashes[4])
    expect(last.map((d) => [d.inputTotal, d.cachedRead])).toEqual([
      [null, null],
      [17, 0],
    ])
    assertLoopbackOnly()
  } finally {
    await close?.()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    restoreLoopbackOnly()
  }
})
