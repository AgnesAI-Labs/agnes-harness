import { createServer, type Server } from 'node:http'
import type { RequestBody } from '@agnes/protocol'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { WireEvent } from '../src/index.js'
import { PiAdapter } from '../src/index.js'
import {
  assertLoopbackOnly,
  fakeModel,
  fakeRequest,
  installLoopbackOnly,
  restoreLoopbackOnly,
} from '../testkit/index.js'

/**
 * The previous step's reasoning must reach the model again. This runs two rounds against a real
 * socket speaking chat-completions: round one streams `reasoning_content`, round two replays that
 * history, and the second request body must carry the first round's reasoning as `reasoning_content`.
 */
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']
const savedEnv = new Map<string, string | undefined>()
let server: Server | undefined

beforeAll(() => {
  installLoopbackOnly()
  for (const key of [...PROXY_VARIABLES, 'NO_PROXY']) {
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.NO_PROXY = '127.0.0.1,localhost'
})

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  restoreLoopbackOnly()
})

afterEach(async () => {
  const closing = server
  server = undefined
  if (closing)
    await new Promise<void>((resolve) => {
      closing.closeAllConnections()
      closing.close(() => resolve())
    })
  assertLoopbackOnly()
})

const chunk = (body: object) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'flash', ...body })}\n\n`

type SentMessage = {
  role: string
  content?: unknown
  reasoning_content?: string
  reasoning?: string
  reasoning_details?: Array<{ type?: string; text?: string }>
  tool_calls?: Array<Record<string, unknown>>
}

async function listen(
  bodies: Array<{ messages: SentMessage[] }>,
  deltas: object[] = [
    { reasoning_content: 'first, ' },
    { reasoning_content: 'then this' },
    { content: 'answer' },
  ],
  finishReason = 'stop',
): Promise<string> {
  server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      bodies.push(JSON.parse(raw))
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const delta of deltas)
        response.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }))
      response.write(
        chunk({
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          usage: { prompt_tokens: 1, completion_tokens: 3, total_tokens: 4 },
        }),
      )
      response.end('data: [DONE]\n\n')
    })
  })
  const port = await new Promise<number>((resolve) =>
    server?.listen(0, '127.0.0.1', () => {
      const address = server?.address()
      resolve(typeof address === 'object' && address ? address.port : 0)
    }),
  )
  return `http://127.0.0.1:${port}/v1`
}

async function twoRounds(model: Parameters<typeof fakeModel>[0], deltas?: object[]) {
  const bodies: Array<{ messages: SentMessage[] }> = []
  const baseUrl = await listen(bodies, deltas)
  const adapter = new PiAdapter({
    manualRoutes: [
      {
        route: 'gw',
        api: 'openai-completions',
        baseUrl,
        credentialRef: 'secret://agnes/gateway',
        models: [fakeModel({ ...model, baseUrl })],
      },
    ],
    maxRetries: 0,
  })
  adapter.bindCredential('gw', 'sk-test')
  const run = async (messages: RequestBody['messages']) => {
    const events: WireEvent[] = []
    for await (const event of adapter.stream('gw', fakeRequest({ route: 'gw', model: 'flash', messages }), {
      signal: new AbortController().signal,
      toolNames: [],
      sessionKey: 'k',
      timeoutMs: { firstToken: 5_000, total: 5_000 },
    }))
      events.push(event)
    return events
  }
  const first = await run([{ role: 'user', content: [{ type: 'text', text: 'q' }] }])
  const done = first.at(-1)
  const thinking = first.flatMap((e) => (e.type === 'thinking_delta' ? [e.delta] : [])).join('')
  const signature = done?.type === 'done' ? done.thinkingSignature : undefined
  await run([
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', text: thinking, ...(signature ? { signature } : {}) },
        { type: 'text', text: 'answer' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'q2' }] },
  ])
  return { first, thinking, signature, bodies }
}

describe('replaying the previous step reasoning', () => {
  it('second request carries reasoning_content', async () => {
    const { thinking, signature, bodies } = await twoRounds({
      id: 'flash',
      route: 'gw',
      api: 'openai-completions',
      reasoning: true,
      thinkingReplay: 'native',
    })
    expect(thinking).toBe('first, then this')
    expect(signature).toBe('reasoning_content')
    expect(bodies).toHaveLength(2)
    const replayed = bodies[1]?.messages.find((m) => m.role === 'assistant')
    expect(replayed?.reasoning_content).toBe('first, then this')
  })

  it('second request carries the reasoning an aggregator streamed as reasoning plus reasoning_details', async () => {
    // An aggregator in front of several providers streams the text twice per chunk: as the plain
    // `reasoning` field and as a `reasoning_details` entry. The next request must carry all of it
    // once, in a form that aggregator reads back, or the model loses its own reasoning mid-task.
    const detail = (text: string) => ({ type: 'reasoning.text', text, format: 'unknown', index: 0 })
    const { thinking, signature, bodies } = await twoRounds(
      { id: 'flash', route: 'gw', api: 'openai-completions', reasoning: true, thinkingReplay: 'native' },
      [
        { reasoning: 'first, ', reasoning_details: [detail('first, ')] },
        { reasoning: 'then this', reasoning_details: [detail('then this')] },
        { content: 'answer' },
      ],
    )
    expect(thinking).toBe('first, then this')
    expect(signature).toEqual(expect.any(String))
    expect(bodies).toHaveLength(2)
    const replayed = bodies[1]?.messages.find((m) => m.role === 'assistant')
    const asDetails = (replayed?.reasoning_details ?? []).map((d) => d.text ?? '').join('')
    const asField = replayed?.reasoning ?? replayed?.reasoning_content ?? ''
    expect([asDetails, asField].filter((text) => text !== '')).toEqual(['first, then this'])
    expect(replayed?.content).toBe('answer')
  })

  it('compatible-account record (reasoning:false, thinkingReplay:native) still sends reasoning_content in round 2', async () => {
    const { signature, bodies } = await twoRounds({
      id: 'flash',
      route: 'gw',
      api: 'openai-completions',
      reasoning: false,
      thinkingReplay: 'native',
    })
    expect(signature).toBe('reasoning_content')
    const replayed = bodies[1]?.messages.find((m) => m.role === 'assistant')
    expect(replayed?.reasoning_content).toBe('first, then this')
  })
})

it.each([false, true])(
  'replays parallel Gemini calls after ids are reminted and the adapter reopens (visible reasoning %s)',
  async (visible) => {
    const bodies: Array<{ messages: SentMessage[] }> = []
    const fn = (name: string) => ({ name, arguments: '{}' })
    const id = 'google/gemini-3.7-flash'
    const baseUrl = await listen(
      bodies,
      [
        ...(visible ? [{ reasoning_content: 'why' }] : []),
        {
          tool_calls: [
            {
              index: 0,
              id: 'a',
              function: fn('read'),
              extra_content: { google: { thought_signature: 'first/==' } },
            },
            { index: 1, id: 'b', function: fn('read') },
            { index: 2, function: fn('read') },
          ],
        },
        { tool_calls: [{ index: 2, id: 'c', thought_signature: 'third+==' }] },
      ],
      'tool_calls',
    )
    const run = async (messages: RequestBody['messages'], thinkingReplay: 'native' | 'drop' = 'native') => {
      const model = fakeModel({ id, route: 'gw', baseUrl, thinkingReplay })
      const adapter = new PiAdapter({
        manualRoutes: [{ route: 'gw', api: model.api, baseUrl, models: [model], credentialRef: 'ref' }],
        maxRetries: 0,
      })
      adapter.bindCredential('gw', 'sk-test')
      const events: WireEvent[] = []
      for await (const e of adapter.stream('gw', fakeRequest({ route: 'gw', model: id, messages }), {
        signal: new AbortController().signal,
        toolNames: [],
        sessionKey: 'k',
        timeoutMs: { firstToken: 5000, total: 5000 },
      }))
        events.push(e)
      return events
    }
    const messages: RequestBody['messages'] = [{ role: 'user', content: [{ type: 'text', text: 'q' }] }]
    const first = await run(messages)
    const done = first.at(-1)
    expect(done).toMatchObject({ type: 'done', reason: 'toolUse', thinkingSignature: expect.any(String) })
    if (done?.type !== 'done' || !done.thinkingSignature) throw Error('missing signed terminal event')
    const calls = first.flatMap((e) =>
      e.type === 'toolcall_end' ? [{ ...e.call, toolUseId: 'local-' + e.call.ordinal }] : [],
    )
    messages.push({
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          text: first.flatMap((e) => (e.type === 'thinking_delta' ? [e.delta] : [])).join(''),
          signature: done.thinkingSignature,
        },
      ],
      toolCalls: calls,
    })
    for (const c of calls)
      messages.push({
        role: 'tool_result',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        toolUseId: c.toolUseId,
      })
    await run(messages)
    const assistant = bodies[1]?.messages.find((m) => m.role === 'assistant')
    expect(assistant?.reasoning_content).toBe(visible ? 'why' : undefined)
    expect(assistant?.tool_calls?.map((c) => [c.id, c.extra_content, c.thought_signature])).toEqual([
      ['local-0', { google: { thought_signature: 'first/==' } }, undefined],
      ['local-1', undefined, undefined],
      ['local-2', undefined, 'third+=='],
    ])
    await run(messages, 'drop')
    expect(JSON.stringify(bodies[2])).not.toContain('thought_signature')
  },
)
