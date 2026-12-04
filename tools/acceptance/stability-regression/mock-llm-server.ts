import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export const faults = [
  '503',
  '429',
  '408',
  '408-refused',
  'truncated-json',
  'reset',
  'pre-content-drop',
  'mid-stream-drop',
  'slow-drip',
  'missing-done',
  'empty',
  'length',
  'malformed',
] as const
type Fault = (typeof faults)[number]
type Prefix = { messages: string; tools: string | undefined }

// Extract the original wire bytes for each top-level value. Re-serializing JSON would
// conceal whitespace and escaping changes that invalidate a provider cache entry.
function fields(raw: string) {
  const result = new Map<string, string>()
  const tokens = /"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g
  let depth = 0
  let key: string | undefined
  let start = 0
  let reading = false
  for (const match of raw.matchAll(tokens)) {
    const token = match[0]
    if (depth === 1 && !key && token.startsWith('"')) {
      key = JSON.parse(token)
      continue
    }
    if (depth === 1 && key && !reading && token !== ':') {
      reading = true
      start = match.index
    }
    if (token === '{' || token === '[') depth++
    if (reading && key !== undefined && depth === 1 && (token === ',' || token === '}')) {
      result.set(key, raw.slice(start, match.index))
      key = undefined
      reading = false
    }
    if (token === '}' || token === ']') depth--
  }
  return result
}

export function validateExchange(raw: string, previous?: Prefix): Prefix {
  const pending = new Set<string>()
  const seen = new Set<string>()
  const { messages } = JSON.parse(raw)
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!pending.delete(message.tool_call_id)) throw new Error('orphan tool result')
    } else {
      if (pending.size) throw new Error('missing tool result')
      for (const call of message.tool_calls ?? []) {
        if (!call.id || seen.has(call.id)) throw new Error('invalid tool call ID')
        pending.add(call.id)
        seen.add(call.id)
      }
    }
  }
  if (pending.size) throw new Error('missing tool result')
  const values = fields(raw)
  const wireMessages = values.get('messages')
  if (!wireMessages) throw new Error('missing wire messages')
  const prefix = { messages: wireMessages.trimEnd().slice(0, -1), tools: values.get('tools') }
  if (previous && (!prefix.messages.startsWith(previous.messages) || prefix.tools !== previous.tools))
    throw new Error('cached wire prefix changed')
  return prefix
}

export async function startMock(options: {
  fault: Fault
  randomSeed: number
  oneshot: boolean
  firstFault?: Fault
  retryAfter?: string
  usageDelayMs?: number
  terminal?: 'reset' | 'empty-length' | 'responses' | 'responses-no-usage' | 'responses-zero'
}) {
  const sequence = options.firstFault ? [options.firstFault, options.fault] : [options.fault]
  let requests = 0
  let heartbeats = 0
  let messages: Array<{ role: string; tool_call_id?: string; tool_calls?: { id: string }[] }> = []
  let state = options.randomSeed >>> 0
  let previous: Prefix | undefined
  const violations: string[] = []
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const part of request) chunks.push(Buffer.from(part))
      const raw = Buffer.concat(chunks).toString()
      if (options.terminal?.startsWith('responses')) {
        if (!Array.isArray(JSON.parse(raw).input)) throw new Error('Missing Responses input')
      } else {
        previous = validateExchange(raw, previous)
        messages = JSON.parse(raw).messages
      }
      requests++
      const fault = sequence[requests - 1] ?? (options.oneshot ? undefined : options.fault)
      if (fault === '408' || fault === '408-refused') {
        response.writeHead(408, fault === '408-refused' ? { 'x-should-retry': 'false' } : {}).end()
        return
      }
      if (fault === '503' || fault === '429') {
        response.writeHead(Number(fault), {
          'content-type': 'application/json',
          'retry-after': options.retryAfter ?? '0',
        })
        response.end(JSON.stringify({ error: { message: fault + ' unavailable' } }))
        return
      }
      if (fault === 'reset') {
        request.socket.destroy()
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.flushHeaders()
      if (fault === 'pre-content-drop') {
        response.write(': open\n\n', () => response.destroy())
        return
      }
      if (fault === 'malformed') {
        response.end('data: {broken}\n\n')
        return
      }
      if (fault === 'empty') {
        response.end('data: [DONE]\n\n')
        return
      }
      const frame = (delta: object, reason: string | null = null) =>
        'data: ' +
        JSON.stringify({
          id: 'mock',
          model: 'local',
          choices: [{ index: 0, delta, finish_reason: reason }],
        }) +
        '\n\n'
      if (options.terminal?.startsWith('responses')) {
        const measured =
          options.terminal === 'responses'
            ? { input_tokens: 11, output_tokens: 2, total_tokens: 13 }
            : options.terminal === 'responses-zero'
              ? { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
              : undefined
        for (const item of [
          { type: 'response.created', response: { id: 'response' } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'message', id: 'message', role: 'assistant', content: [] },
          },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'real text' },
          {
            type: 'response.completed',
            response: { id: 'response', status: 'completed', output: [], usage: measured },
          },
        ])
          response.write('event: ' + item.type + '\ndata: ' + JSON.stringify(item) + '\n\n')
        return
      }
      if (options.terminal === 'reset') {
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'mock',
              choices: [{ index: 0, delta: { content: 'ready' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
            }) +
            '\n\n',
        )
        const timer = setTimeout(() => response.destroy(), 90)
        response.on('close', () => clearTimeout(timer))
        return
      }
      if (options.terminal === 'empty-length') {
        response.write(frame({}, 'length'))
        const timer = setTimeout(
          () =>
            response.end(
              'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":500}}\n\ndata: [DONE]\n\n',
            ),
          400,
        )
        response.on('close', () => clearTimeout(timer))
        return
      }
      const first = frame({
        content:
          fault === 'truncated-json' || fault === 'mid-stream-drop' ? 'discarded mock prefix' : 'ready',
      })
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const split = 1 + (state % (first.length - 1))
      response.write(first.slice(0, split))
      response.write(first.slice(split))
      if (fault === 'truncated-json') {
        response.end('data: {"choices":[\n\n')
        return
      }
      if (fault === 'mid-stream-drop') {
        response.end()
        return
      }
      if (fault === 'slow-drip') {
        const beat = () => {
          heartbeats++
          response.write(`: heartbeat ${heartbeats}\n\n`)
        }
        beat()
        const timer = setInterval(beat, 10)
        response.on('close', () => clearInterval(timer))
        return
      }
      if (fault === 'length')
        response.write(
          frame({
            tool_calls: [
              { index: 0, id: 'cut', type: 'function', function: { name: 'read', arguments: '{"path":' } },
            ],
          }),
        )
      response.write(frame({}, fault === 'length' ? 'length' : 'stop'))
      if (options.usageDelayMs !== undefined) {
        const timer = setTimeout(() => {
          response.write(
            'data: ' +
              JSON.stringify({
                id: 'mock',
                choices: [],
                usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
              }) +
              '\n\n',
          )
        }, options.usageDelayMs)
        response.on('close', () => clearTimeout(timer))
      }
      if (fault !== 'missing-done') response.end('data: [DONE]\n\n')
    } catch (error) {
      violations.push(error instanceof Error ? error.message : 'request failed')
      response.writeHead(400).end()
    }
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    violations,
    get messages() {
      return messages
    },
    get requests() {
      return requests
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
